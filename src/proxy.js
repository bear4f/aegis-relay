import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import dnsPromises from 'node:dns/promises';
import { isPrivateIP } from './security.js';
import { isRouteAuthKey, matchRouteChannel, verifyRouteToken } from './route-auth.js';
import { ThrottleTransform } from './metrics.js';
import { MachineThrottle, StreamPacer, machineLimiter } from './bandwidth.js';
import { performance } from 'node:perf_hooks';
import { collectImage, imageCacheKey, imageCacheLifetime, serveCachedImage, sharedImageCache } from './image-cache.js';
import { guardedLookup } from './lookup.js';

const HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
const RETRY_STATUS = new Set([502, 503, 504]);
const RELAY_REDIRECT_SEGMENT = '.aegis-relay';
// A playback redirect (Emby -> CDN / cloud-drive link) is followed inside the relay instead of being
// bounced back to the player: the player would only come straight back to this relay with the sealed
// URL, so following here saves one full client<->relay round trip on every start and seek. Bounded,
// and any failure falls back to the old bounce so the outcome is never worse than before.
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_MEDIA_FOLLOW_HOPS = 5;
// Front/back-split Emby servers hand the client a stream URL on a *different* domain than the one it
// logged in through. We rewrite those absolute URLs in text/API responses to route through this
// relay under a dedicated path so the client never leaves our domain, and proxy the path back to the
// real stream domain. Only operator-declared stream hosts are ever reachable through it (SSRF guard).
const RELAY_VOD_SEGMENT = '.aegis-vod';
const runtime = new Map();
// A larger socket backpressure window avoids repeatedly stopping the zero-copy pipeline after only
// a few small chunks on high-bandwidth/high-latency routes. It is a threshold (allocated on demand),
// not a per-connection reservation, and stays deliberately bounded for small VPSes.
export const RELAY_HIGH_WATER_MARK=256*1024;
export const RELAY_SERVER_OPTIONS=Object.freeze({highWaterMark:RELAY_HIGH_WATER_MARK,noDelay:true,keepAlive:true,keepAliveInitialDelay:15_000});
// Two warm pools, so playback and control never poison each other's sockets. API/control traffic is
// short and bursty; media bodies, HLS segments and Range seeks are long. Fresh sockets are murder on
// startup and seek latency because every one repays TCP slow-start from a tiny congestion window
// ("shows a few dozen KiB and can't ramp up"), so media keeps its own keep-alive pool to stay warm.
// The invisible byte-resume net below opens a one-shot socket the moment a reused connection stalls,
// so the specific frontends/CDNs that deliver only a few KiB on a re-used socket still recover cleanly
// — pooling gives the fast warm-window path without ever trapping playback on a misbehaving origin.
const API_AGENT_OPTIONS = { keepAlive:true, keepAliveMsecs:15_000, maxSockets:512, maxFreeSockets:64, maxTotalSockets:1024, timeout:75_000, scheduling:'lifo', highWaterMark:RELAY_HIGH_WATER_MARK };
const MEDIA_AGENT_OPTIONS = { keepAlive:true, keepAliveMsecs:30_000, maxSockets:256, maxFreeSockets:48, maxTotalSockets:512, timeout:75_000, scheduling:'lifo', highWaterMark:RELAY_HIGH_WATER_MARK };
const httpAgent = new http.Agent(API_AGENT_OPTIONS);
const httpsAgent = new https.Agent(API_AGENT_OPTIONS);
const httpMediaAgent = new http.Agent(MEDIA_AGENT_OPTIONS);
const httpsMediaAgent = new https.Agent(MEDIA_AGENT_OPTIONS);
// Plain integer counters, read with every heartbeat so a slow start or a stall can be traced to its
// cause (stale pooled sockets, resumes, breaker trips, stuck clients) instead of guessed at.
export const relayCounters={probationHeaders:0,staleRetries:0,sameRetries:0,resumeAttempts:0,lineSwitches:0,resumeExhausted:0,pipelineStalls:0,drainTimeouts:0,circuitOpens:0};
const poolCount=table=>Object.values(table||{}).reduce((n,list)=>n+(list?.length||0),0);
const poolStats=(...agents)=>({active:agents.reduce((n,a)=>n+poolCount(a.sockets),0),free:agents.reduce((n,a)=>n+poolCount(a.freeSockets),0),queued:agents.reduce((n,a)=>n+poolCount(a.requests),0)});
export function dataPlaneStats(){
  let warmActive=0;for(const state of warmState.values())warmActive+=state.active;
  return {api:poolStats(httpAgent,httpsAgent),media:poolStats(httpMediaAgent,httpsMediaAgent),...relayCounters,runtimeKeys:runtime.size,warmOrigins:warmState.size,warmActive};
}
// Clean media sockets still resume the cached TLS session, avoiding a full handshake without
// reintroducing unsafe HTTP connection reuse. API traffic and every completed HTTPS media request
// feed this cache.
const TLS_SESSION_MAX=1024;
const tlsSessions=new Map();
function tlsSessionKey(target){ return `${target.hostname}\0${target.port||'443'}`; }
function rememberTlsSession(key,session){ if(!key||!session)return; tlsSessions.delete(key); tlsSessions.set(key,session); if(tlsSessions.size>TLS_SESSION_MAX)tlsSessions.delete(tlsSessions.keys().next().value); }
export function clearTlsSessions(){ tlsSessions.clear(); }
export function clearImageCache(){ sharedImageCache.clear(); }
// Warm spares: keep idle, already-handshaken sockets ready in the media pool per upstream origin.
// Without them the media pool is empty at the two moments latency matters most: pressing play
// (browsing only ever warmed the separate API pool) and seeking (the player aborts the old request,
// which destroys its socket). Both then paid a full TCP + TLS handshake — two extra round trips,
// ~250ms on a cross-region line — before the first byte. A PlaybackInfo call announces an imminent
// stream, so two spares are opened (the stream, plus the follow-up range request players make right
// after starting, e.g. for an MP4 index stored at the end of the file); whenever a stream takes the
// pool's last idle socket, one more is opened for the seek that follows. Spares are a tiny anonymous
// GET of the public server-info endpoint, never carry credentials, are bounded by what is already
// idle or in flight, back off when the upstream refuses them, and idle out with the pool's timeout.
const WARM_TIMEOUT_MS=10_000,WARM_FAIL_BACKOFF_MS=30_000,WARM_STATE_MAX=256,WARM_MAX_SPARES=2;
const warmState=new Map();
function poolName(agent,options){
  // Mirror ClientRequest's normalisation so this is the exact key the pool files the socket under.
  return agent.getName({...options,host:options.hostname,port:options.port||(options.protocol==='https:'?443:80)});
}
function warmEntry(name){
  let state=warmState.get(name);
  if(!state){
    state={inflight:0,failedAt:0,active:0,args:null};warmState.set(name,state);
    // Never evict an origin that is streaming right now; its refresh would silently stop.
    if(warmState.size>WARM_STATE_MAX)for(const [key,value] of warmState)if(!value.active&&!value.inflight&&key!==name){warmState.delete(key);break;}
  }
  return state;
}
function warmMediaSocket(options,basePath,userAgent,want=1,refresh=false){
  const agent=options.agent;
  if(!agent||typeof agent.getName!=='function')return 0;
  let name;try{name=poolName(agent,options)}catch{return 0}
  const state=warmEntry(name);
  if(state.failedAt&&Date.now()-state.failedAt<WARM_FAIL_BACKOFF_MS)return 0;
  const idle=agent.freeSockets?.[name]?.length||0;
  // A refresh sends one request whatever is idle: it rides the idle spare (resetting the upstream's
  // keep-alive timer) or, if the upstream already closed it, dials a replacement.
  const open=refresh?(state.inflight?0:1):Math.max(0,Math.min(WARM_MAX_SPARES,want)-idle-state.inflight);
  const headers={host:options.headers?.host||options.hostname,accept:'application/json',connection:'keep-alive'};
  if(userAgent)headers['user-agent']=userAgent;
  for(let i=0;i<open;i++){
    state.inflight++;
    let settled=false;
    const settle=failed=>{if(settled)return;settled=true;state.inflight=Math.max(0,state.inflight-1);if(failed)state.failedAt=Date.now();};
    const req=(options.protocol==='https:'?https:http).request({...options,method:'GET',path:`${basePath.replace(/\/+$/,'')}/System/Info/Public`,headers},res=>{
      res.on('end',()=>settle(false));res.on('error',()=>settle(true));res.on('aborted',()=>settle(true));res.resume();
    });
    req.setTimeout(WARM_TIMEOUT_MS,()=>req.destroy());
    req.on('error',()=>settle(true));req.on('close',()=>settle(false));
    req.end();
  }
  return open;
}
// Upstreams close idle keep-alive sockets after a while (nginx 75s, many fronts far less), so a spare
// opened at play-start is long gone when the viewer drags the progress bar twenty minutes in — and
// that seek starts cold again. While a stream is open on an origin, one spare is refreshed every
// WARM_REFRESH_MS. It costs one tiny request per actively streaming origin and stops by itself once
// the last stream on that origin closes.
const WARM_REFRESH_MS=15_000;
let warmRefreshTimer=null;
function refreshActiveSpares(){
  let any=false;
  for(const state of warmState.values()){
    if(state.active<=0||!state.args)continue;
    any=true;const {options,basePath,userAgent}=state.args;
    warmMediaSocket(options,basePath,userAgent,1,true);
  }
  if(!any){clearInterval(warmRefreshTimer);warmRefreshTimer=null;}
}
function trackActiveStream(options,basePath,userAgent){
  const agent=options.agent;
  if(!agent||typeof agent.getName!=='function')return ()=>{};
  let name;try{name=poolName(agent,options)}catch{return ()=>{}}
  const state=warmEntry(name);
  // Keep only what a warm request needs: never the viewer's credential-bearing headers.
  state.args={options:{...options,headers:{host:options.headers?.host||options.hostname}},basePath,userAgent};
  state.active++;
  if(!warmRefreshTimer){warmRefreshTimer=setInterval(refreshActiveSpares,WARM_REFRESH_MS);warmRefreshTimer.unref?.();}
  let released=false;
  return ()=>{if(released)return;released=true;state.active=Math.max(0,state.active-1);};
}
// Who is using a node — for the operator to spot a relay that has been redistributed. The real client
// IP comes from the X-Real-IP the fronting Nginx sets (the relay strips it before going upstream, so
// the upstream never sees it); the device fields come from the Emby headers / auth line / query.
const clipText=(v,n=80)=>String(v||'').replace(/[\r\n\0]/g,'').trim().slice(0,n);
const firstForwarded=v=>String(v||'').split(',')[0].trim();
function hasViewerIdentity(req,incoming){ const h=req.headers,q=incoming.searchParams; return !!(h['x-emby-authorization']||h['x-emby-token']||h.authorization||q.get('api_key')||q.get('X-Emby-Token')||q.get('X-MediaBrowser-Token')); }
function accessInfoFrom(req,incoming){
  const h=req.headers;
  const ip=firstForwarded(h['x-real-ip'])||firstForwarded(h['x-forwarded-for'])||String(req.socket?.remoteAddress||'').replace(/^::ffff:/,'');
  if(!ip)return null;
  const auth=String(h['x-emby-authorization']||h.authorization||''),q=incoming.searchParams;
  const field=re=>{const m=auth.match(re);return m?m[1]:'';};
  return { ip:clipText(ip,45),
    deviceName:clipText(h['x-emby-device-name']||field(/Device="([^"]*)"/i)||q.get('X-Emby-Device-Name')||''),
    client:clipText(h['x-emby-client']||field(/Client="([^"]*)"/i)||q.get('X-Emby-Client')||''),
    deviceId:clipText(h['x-emby-device-id']||field(/DeviceId="([^"]*)"/i)||q.get('X-Emby-Device-Id')||q.get('DeviceId')||''),
    ua:clipText(h['user-agent']||'',160) };
}
const CONNECT_TIMEOUT_MS=10_000;
const RESPONSE_HEADER_TIMEOUT_MS=60_000;
const FAILOVER_HEADER_TIMEOUT_MS=15_000;
const PLAYBACK_HEADER_TIMEOUT_MS=45_000;
// Byte-addressable media can be resumed safely. Do not leave the player frozen for the previous
// 30-second window after an origin has stopped producing bytes — but on-the-fly transcode legitimately
// pauses for several seconds while it renders ahead, so the watchdog must be slower than a transcode
// gap or it churns needless reconnects mid-play.
const MEDIA_STALL_TIMEOUT_MS=15_000;
const MEDIA_RESUME_HEADER_TIMEOUT_MS=8_000;
// A *reused* pooled media socket is on probation: if a warm connection stalls before headers, or
// dribbles only a few KiB before the stream has ramped up, that is the "delivers a handful of KiB then
// hangs" frontend/CDN pathology — not a slow transcode (which is slow on a fresh socket too). Give it
// a short leash and reconnect clean once. Fresh sockets keep the full patient windows below, so slow
// transcode starts and paused streams are never clipped.
const MEDIA_REUSED_PROBATION_MS=8_000;
// API calls (PlaybackInfo is the first step of every start) ride the API pool and hit the same
// half-dead reused sockets; without a leash they waited the full 60s header window, then 502.
// Longer than the media leash, since a cold library query can legitimately take several seconds.
const API_REUSED_PROBATION_MS=10_000;
// A viewer that stops reading (paused, half-open connection) holds an upstream socket and a pool slot.
// Bound that wait; the player simply reconnects when it resumes.
const MEDIA_DRAIN_TIMEOUT_MS=300_000;
// Responses that cannot be byte-resumed (chunked transcode, throttled nodes) had only the one-hour idle
// timeout: an origin that went silent froze the player for that long.
const MEDIA_PIPELINE_STALL_MS=90_000;
// The first slice of a body is the ramp-up window where "only a few dozen KiB then it won't speed up"
// shows itself; past it a reused socket has proven healthy and reverts to the normal stall timeout.
const MEDIA_STARTUP_BYTES=512*1024;
// Consecutive resume attempts allowed *without meaningful forward progress*. The budget is refunded
// only after the stream advances at least MEDIA_RESUME_PROGRESS_BYTES (see deliverResumable), so a long
// movie tolerates unlimited real hiccups while an origin that trickles a few bytes per socket cannot
// spin the resume loop forever.
const MEDIA_RESUME_ATTEMPTS=3;
const MEDIA_RESUME_PROGRESS_BYTES=512*1024;
// Absolute safety rails independent of progress, all scoped to a single client playback request: bound
// the resume frequency and the lifetime total so even an origin advancing >512 KiB each time cannot
// reopen sockets without limit.
const MEDIA_RESUME_PER_MINUTE=8;
const MEDIA_RESUME_TOTAL_CAP=48;
// An origin that cannot be reached at all (restarting, a dropped route) is asked again after these
// pauses for up to MEDIA_OUTAGE_MS, which a player's own buffer usually covers. Trying three times
// within a few milliseconds, as before, ended the film for a two-second restart.
const MEDIA_OUTAGE_BACKOFF_MS=[500,1000,2000,4000];
const MEDIA_OUTAGE_MS=25_000;
// How much of what was already sent is compared before another address continues the same file.
const RESUME_TAIL_BYTES=64*1024;
// Quick re-tries of a lone upstream that answered 502/503/504 or refused/reset a connection, before
// any byte reached the client. Kept short: a genuinely dead upstream must still fail fast.
const SAME_UPSTREAM_RETRIES=2;
const SAME_UPSTREAM_BACKOFF_MS=[200,600];
const SAME_UPSTREAM_RETRY_ERRORS=new Set(['ECONNREFUSED','ECONNRESET','EPIPE','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH']);

const strip = headers => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k.toLowerCase()) && !['cookie2','x-forwarded-host'].includes(k.toLowerCase())));
const safeMethod = method => method === 'GET' || method === 'HEAD';
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const routesFrom = source => typeof source?.getRoutes==='function'?source.getRoutes():source?.data?.routes||[];

export function stripAdminCredentials(headers) {
  delete headers['x-csrf-token'];
  if (!headers.cookie) return headers;
  const cookies=String(headers.cookie).split(';').map(value=>value.trim()).filter(Boolean).filter(value=>!value.toLowerCase().startsWith('aegis_session='));
  if(cookies.length)headers.cookie=cookies.join('; ');else delete headers.cookie;
  return headers;
}

export function stripAdminSetCookies(headers) {
  const current=headers['set-cookie'];
  if(!current)return headers;
  const safe=(Array.isArray(current)?current:[current]).filter(value=>!/^\s*aegis_session=/i.test(String(value)));
  if(!safe.length)delete headers['set-cookie'];else headers['set-cookie']=safe;
  return headers;
}

export function parseUpstreamList(value) {
  const values = (Array.isArray(value) ? value : String(value || '').split(/[;\n]+/)).map(v => String(v).trim()).filter(Boolean);
  if (!values.length) throw new Error('at least one upstream is required');
  if (values.length > 8) throw new Error('a node supports at most 8 upstreams');
  return [...new Set(values)];
}

export async function validateUpstream(value, allowPrivate = false) {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('upstream must be http(s) without credentials');
  if (u.search || u.hash) throw new Error('upstream must not include a query or fragment');
  const answers = await dnsPromises.lookup(u.hostname, { all: true });
  if (!answers.length) throw new Error('upstream DNS has no records');
  if (!allowPrivate && answers.some(a => isPrivateIP(a.address))) throw new Error('private, loopback and link-local upstreams are blocked');
  return u.toString().replace(/\/$/, '');
}

export async function validateUpstreamList(value, allowPrivate = false) {
  const list = parseUpstreamList(value), result = [];
  for (const item of list) result.push(await validateUpstream(item, allowPrivate));
  return result;
}

function normalizedUpstreams(route) {
  if (route.upstreams?.length) return route.upstreams;
  return route.upstream ? [route.upstream] : [];
}

function isStopReport(method,pathname){
  return (method==='POST'&&/\/Sessions\/Playing\/Stopped\/?$/i.test(pathname))||(method==='DELETE'&&/\/Users\/[^/]+\/PlayingItems\/[^/]+\/?$/i.test(pathname));
}
function playbackTag(req,incoming){
  const h=req.headers,q=incoming.searchParams,auth=String(h['x-emby-authorization']||h.authorization||'');
  const m=auth.match(/DeviceId="([^"]*)"/i);
  const device=String(h['x-emby-device-id']||(m?m[1]:'')||q.get('X-Emby-Device-Id')||q.get('DeviceId')||q.get('deviceId')||'').slice(0,120);
  const ip=String(firstForwarded(h['x-real-ip'])||firstForwarded(h['x-forwarded-for'])||req.socket?.remoteAddress||'').replace(/^::ffff:/,'').slice(0,45);
  return{device,ip};
}
// Which file a playback request reads and from which byte, so consecutive requests of one player can
// be recognised as one continuous read.
function mediaPosition(req,rest,incoming){
  const m=/^bytes=(\d+)-/.exec(String(req.headers.range||'').trim());
  return{resource:rest+' '+(incoming.searchParams.get('MediaSourceId')||incoming.searchParams.get('mediaSourceId')||''),offset:m?Number(m[1]):0};
}
// Media served from a path isPlaybackPath does not know. Used for the live rate only; how the request
// is proxied does not change.
function looksLikeMedia(method,status,headers){
  if(method!=='GET'||(status!==200&&status!==206))return false;
  const type=String(headers['content-type']||'').toLowerCase();
  return /^(?:video|audio)\//.test(type)||(Number(headers['content-length'])>=8*1024*1024&&!type.startsWith('image/'));
}
function isPlaybackPath(pathname) {
  return /\/(?:emby\/)?(?:Videos|Audio|LiveTV)\//i.test(pathname) || /\/Items\/[^/]+\/Download/i.test(pathname);
}

function contentRange(value) {
  const match=/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value||'').trim());
  if(!match)return null;
  const start=Number(match[1]),end=Number(match[2]),total=match[3]==='*'?null:Number(match[3]);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start||total!==null&&(!Number.isSafeInteger(total)||total<=end))return null;
  return {start,end,total};
}

// A response can be resumed invisibly only when its exact remaining byte interval is known. We keep
// the original downstream headers/status and append validated 206 bodies behind them.
function mediaResumePlan(method,status,headers) {
  if(String(method).toUpperCase()!=='GET'||![200,206].includes(status))return null;
  const length=Number(headers['content-length']);
  if(!Number.isSafeInteger(length)||length<=0||String(headers['content-encoding']||'identity').toLowerCase()!=='identity')return null;
  if(status===206){
    const range=contentRange(headers['content-range']);
    if(!range||range.end-range.start+1!==length)return null;
    return {...range,length,validator:String(headers.etag||headers['last-modified']||'')};
  }
  return {start:0,end:length-1,total:length,length,validator:String(headers.etag||headers['last-modified']||'')};
}

function compatibleResume(status,headers,plan,next,same=true) {
  const range=contentRange(headers['content-range']),length=Number(headers['content-length']);
  if(status!==206||!range||range.start!==next||range.end>plan.end||!Number.isSafeInteger(length)||length!==range.end-range.start+1)return false;
  // Another address may label the same file differently; there the size and the bytes decide.
  if(!same)return plan.total!==null&&range.total===plan.total;
  if(plan.validator){const current=String(headers.etag||headers['last-modified']||'');if(current&&current!==plan.validator)return false;}
  return true;
}

// Reads the first bytes of another address's answer and compares them with the last ones the viewer got.
async function continuesWith(source,tail) {
  if(!tail.length)return false;
  let got=Buffer.alloc(0);
  for(;;){
    // Take whatever is there: asking for more than has arrived reports "readable" again at once, forever.
    const chunk=source.read();
    if(chunk){
      got=Buffer.concat([got,chunk]);
      if(got.length>=tail.length){ if(got.length>tail.length)source.unshift(got.subarray(tail.length)); return got.subarray(0,tail.length).equals(tail); }
      continue;
    }
    if(source.destroyed||source.readableEnded)return false;
    await new Promise(resolve=>{const done=()=>{for(const name of ['readable','end','error','close'])source.off(name,done);resolve()};for(const name of ['readable','end','error','close'])source.on(name,done)});
  }
}

const pause=(ms,res)=>new Promise(resolve=>{const done=()=>{clearTimeout(timer);res.off('close',done);resolve()},timer=setTimeout(done,ms);res.once('close',done)});

// stall is the idle-watchdog duration for this leg; a function so the caller can shorten it during the
// reused-socket startup window and widen it once the stream has proven healthy.
function waitForDrain(res,source,stall) {
  return new Promise((resolve,reject)=>{
    if(res.destroyed||res.writableEnded)return reject(Object.assign(new Error('client closed'),{code:'ECLIENTGONE'}));
    const restore=(typeof stall==='function'?stall():stall)??MEDIA_STALL_TIMEOUT_MS;
    const deadline=setTimeout(()=>{relayCounters.drainTimeouts++;cleanup();reject(Object.assign(new Error('downstream drain timeout'),{code:'ECLIENTGONE'}))},MEDIA_DRAIN_TIMEOUT_MS);
    deadline.unref?.();
    const cleanup=()=>{clearTimeout(deadline);res.off('drain',drain);res.off('close',closed);res.off('error',failed)};
    const drain=()=>{cleanup();source?.socket?.setTimeout?.(restore);resolve()};
    const closed=()=>{cleanup();reject(Object.assign(new Error('client closed'),{code:'ECLIENTGONE'}))};
    const failed=error=>{cleanup();reject(error)};
    // A paused/slow client is legitimate backpressure, not an upstream stall. Suspend the source
    // idle watchdog until Nginx/the client can accept more bytes.
    source?.socket?.setTimeout?.(0);
    res.once('drain',drain);res.once('close',closed);res.once('error',failed);
  });
}

// limits: what may hold bytes back (the node's own limit, this machine's cap). waiting: told whenever the
// stream starts or stops waiting for something other than the origin.
async function pumpMedia(source,res,onBytes,stall,limits=[],waiting=()=>{}) {
  let armed;
  // Re-arm only when the phase value actually changes (setTimeout on every chunk would be wasteful).
  const arm=()=>{ const v=typeof stall==='function'?stall():stall; if(v!==undefined&&v!==armed){armed=v;source?.socket?.setTimeout?.(v);} };
  arm();
  for await (const chunk of source) {
    if(res.destroyed)throw Object.assign(new Error('client closed'),{code:'ECLIENTGONE'});
    if(!chunk.length)continue;
    let wait=0;for(const limit of limits)wait=Math.max(wait,limit.take(chunk.length));
    if(wait){
      // Held back by us: the origin is not the one being slow, so its watchdog rests.
      waiting('cap');source?.socket?.setTimeout?.(0);armed=undefined;
      while(wait&&!res.destroyed){await new Promise(resolve=>setTimeout(resolve,wait));wait=0;for(const limit of limits)wait=Math.max(wait,limit.wait());}
      waiting('up');if(res.destroyed)throw Object.assign(new Error('client closed'),{code:'ECLIENTGONE'});
    }
    if(!res.write(chunk)){waiting('down');await waitForDrain(res,source,stall);waiting('up');}
    onBytes(chunk.length,chunk);
    arm();
  }
}

function accessPrefix(route, suppliedKey = '') {
  return route.accessMode === 'alias_only' ? `/${route.alias}` : `/${route.alias}/${suppliedKey}`;
}

function routeFor(req, routes, key) {
  const parts = new URL(req.url, 'http://relay.invalid').pathname.split('/').filter(Boolean);
  const offset = parts[0] === 'r' ? 1 : 0;
  const route = routes.find(r => r.enabled && r.alias === parts[offset]);
  if (!route) return null;
  if (route.accessMode === 'alias_only') return { route, rest:`/${parts.slice(offset + 1).join('/')}`, suppliedKey:'', prefix:accessPrefix(route), channelId:'default' };
  if (parts.length <= offset + 1) return null;
  const suppliedKey = parts[offset + 1], channel = matchRouteChannel(route, suppliedKey, key);
  if (!channel) return null;
  return { route, rest:`/${parts.slice(offset + 2).join('/')}`, suppliedKey, prefix:accessPrefix(route, suppliedKey), channelId:channel.id };
}

function stateKey(route, target) { return `${route.id || route.alias}\0${target}`; }
// Circuit state would otherwise outlive its route forever: every delete or upstream edit left an
// orphan entry in the map for the lifetime of the process.
export function dropRouteRuntime(routeId) {
  const prefix = `${routeId}\0`;
  for (const key of runtime.keys()) if (key.startsWith(prefix)) runtime.delete(key);
  sharedImageCache.dropPrefix(prefix);
}
function stateFor(route, target) {
  const k = stateKey(route, target);
  if (!runtime.has(k)) runtime.set(k, { failures:0, openUntil:0, lastError:'', lastSuccess:null });
  return runtime.get(k);
}
function markSuccess(route, target) { const s=stateFor(route,target); s.failures=0; s.openUntil=0; s.lastError=''; s.lastSuccess=new Date().toISOString(); }
function markFailure(route, target, reason) {
  // Only trip after several consecutive genuine upstream failures. A short fuse used to open the
  // circuit on transient blips and then serve 502s to healthy nodes, which read as instability.
  const s=stateFor(route,target); s.failures++; s.lastError=String(reason || 'request failed').slice(0,120);
  if (s.failures >= 4) { if (s.openUntil<=Date.now()) relayCounters.circuitOpens++; s.openUntil=Date.now() + Math.min(120_000, 10_000 * 2 ** Math.min(s.failures - 4, 4)); }
}
// Writing to a response the client already dropped throws and would take the process down.
function failResponse(res, status, body) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  try { res.writeHead(status,{'cache-control':'no-store','content-type':'text/plain; charset=utf-8'}); res.end(body); } catch {}
}
function safeUpstreamError(error) {
  const code=String(error?.code||''),message=String(error?.message||'').toLowerCase();
  if(code==='ECONNREFUSED')return'上游拒绝连接，请检查地址、端口和防火墙';
  if(code==='ENOTFOUND'||code==='EAI_AGAIN')return'上游域名解析失败';
  if(code==='ETIMEDOUT'||message.includes('timeout'))return'上游连接超时';
  if(code==='ECONNRESET'||message.includes('socket hang up'))return'上游提前断开连接';
  if(code.includes('CERT')||message.includes('certificate')||message.includes('self-signed'))return'上游 TLS 证书验证失败';
  if(code==='EPROTO'||message.includes('wrong version number')||message.includes('ssl routines'))return'上游协议不匹配，请检查 HTTP/HTTPS';
  return'上游连接失败';
}
function orderedTargets(route) {
  // Deterministic order — always prefer the primary line. Rotating upstreams per request sent a
  // client's seeks to a different Emby server than the one holding its playback/transcode session,
  // which showed up as long buffering and dropped streams. Extra lines are failover, not balancing.
  const all=normalizedUpstreams(route);
  if (!all.length) return [];
  const available=all.filter(t=>stateFor(route,t).openUntil<=Date.now());
  return available.length?available:all;
}

export function getRuntimeStatus(routes) {
  return routes.map(route => ({ id:route.id, alias:route.alias, upstreams:normalizedUpstreams(route).map(target=>{
    const s=stateFor(route,target); return { target:'[encrypted upstream]', failures:s.failures, circuitOpen:s.openUntil>Date.now(), retryAt:s.openUntil?new Date(s.openUntil).toISOString():null, lastSuccess:s.lastSuccess, lastError:s.lastError };
  }) }));
}

// Optional client-compatibility hint for upstreams you own or are authorized to proxy. This only
// sets the declared X-Emby-* hint headers when the operator enables the profile; it deliberately
// never rewrites the MediaBrowser auth header, the tokens, or the identity carried in query params.
// Rewriting the authenticated Client/Device/Version desynchronizes the request from Emby's
// token/session binding, which is exactly what broke playback on servers running device-management
// or anti-proxy plugins — so the authenticated identity and tokens are always left untouched.
function applyClientProfile(headers, profile = {}) {
  if (!profile || profile.enabled !== true) return;
  const mapping = { userAgent:'user-agent', client:'x-emby-client', deviceName:'x-emby-device-name', deviceId:'x-emby-device-id' };
  for (const [field,header] of Object.entries(mapping)) if (profile[field]) headers[header]=profile[field];
}

function publicIndex(routes) {
  const visible=routes.filter(r=>r.enabled&&r.showOnHome);
  const cards=visible.map(r=>`<li><strong>${escapeHtml(r.name||r.alias)}</strong><code>/${escapeHtml(r.alias)}/${r.accessMode==='alias_only'?'':'••••••/'}</code><span>${r.accessMode==='alias_only'?'公开别名':'需要访问密钥'}</span></li>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>AegisRelay 节点</title><style>body{max-width:720px;margin:60px auto;padding:0 20px;background:#08111e;color:#e8eef8;font:16px system-ui}h1{color:#54d1b2}ul{padding:0}li{list-style:none;border:1px solid #24344b;border-radius:12px;padding:18px;margin:12px 0;background:#111d2e}strong,code,span{display:block;margin:5px 0}code{color:#54d1b2}span{color:#91a0b7;font-size:13px}</style><h1>AegisRelay</h1><p>可用 Emby 节点</p><ul>${cards||'<li>暂无公开展示的节点</li>'}</ul></html>`;
}

function joinTarget(target, rest, search) {
  const base=new URL(target), left=base.pathname.replace(/\/$/,''), right=rest.startsWith('/')?rest:`/${rest}`;
  base.pathname=`${left}${right}`.replace(/\/{2,}/g,'/'); base.search=search; return base;
}

// Operator-declared backend stream hosts for this node (host or host:port), only when the feature is
// enabled. These are the sole domains the /.aegis-vod/ path may reach and the only ones we rewrite.
function streamRewriteDomains(route) {
  const sr=route&&route.streamRewrite;
  if(!sr||sr.enabled!==true||!Array.isArray(sr.domains))return [];
  return sr.domains.map(d=>String(d||'').trim().toLowerCase()).filter(Boolean);
}
// Resolve a /.aegis-vod/<scheme>/<host>/<rest> request back to the real stream domain. The scheme is
// the upstream transport (http|https) and the host must be one the operator declared for this node —
// anything else is rejected so the path can't be turned into an open proxy. Returns null when the
// request is not a stream-relay path.
function vodTarget(found, search) {
  const rest=found.rest||'', marker=`/${RELAY_VOD_SEGMENT}/`;
  if(!rest.startsWith(marker))return null;
  const allowed=streamRewriteDomains(found.route);
  if(!allowed.length)throw new Error('stream rewrite disabled');
  const seg=rest.slice(marker.length).split('/');
  const scheme=(seg[0]||'').toLowerCase(), token=(seg[1]||'').toLowerCase(), name=token.split(':')[0];
  if(scheme!=='http'&&scheme!=='https')throw new Error('invalid stream scheme');
  if(!token||!(allowed.includes(token)||allowed.includes(name)))throw new Error('stream host not allowed');
  const target=new URL(`${scheme}://${token}`);
  if(target.username||target.password||target.pathname!=='/'||target.hostname!==name)throw new Error('invalid stream host');
  target.pathname='/'+seg.slice(2).join('/'); target.search=search||'';
  return {target,token};
}
// A text/manifest rewriter that turns absolute stream-domain URLs into paths on this relay, or null
// when the feature is off or the public host is unknown. Scheme-qualified and boundary-guarded so a
// declared host is never matched as a suffix of a lookalike domain (e.g. vod.example inside
// vod.example.evil). The upstream scheme is preserved in the path; ws/wss map to the relay's own
// websocket scheme so live sockets stay on our domain too.
function buildStreamRewriter(route, publicContext, prefix) {
  const domains=streamRewriteDomains(route);
  if(!domains.length||!publicContext.host)return null;
  const base=`${publicContext.proto}://${publicContext.host}${prefix}/${RELAY_VOD_SEGMENT}/`;
  const wsBase=`${publicContext.proto==='https'?'wss':'ws'}://${publicContext.host}${prefix}/${RELAY_VOD_SEGMENT}/`;
  const alt=domains.map(d=>d.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
  const regex=new RegExp('(https?|wss?):\\/\\/('+alt+')(:\\d+)?(?=[/"\'?#\\\\]|$)','g');
  const replacer=m=>{ const s=m[1].toLowerCase(), secure=s==='https'||s==='wss', ws=s==='ws'||s==='wss';
    return (ws?wsBase:base)+(secure?'https':'http')+'/'+m[2]+(m[3]||''); };
  // Longest possible match: scheme + longest declared host + ":65535". Carry this many trailing chars
  // between chunks so a URL split across chunk boundaries is never mis-emitted.
  const keep=Math.max(...domains.map(d=>d.length))+16;
  return { regex, replacer, keep };
}
function isRewritableType(contentType) {
  const ct=String(contentType||'').toLowerCase();
  return /^text\//.test(ct) || /(json|xml|javascript|ecmascript|mpegurl|dash\+xml)/.test(ct);
}
function isManifestResponse(contentType, pathname='') {
  const ct=String(contentType||'').toLowerCase(),path=String(pathname||'').toLowerCase();
  return /(mpegurl|dash\+xml)/.test(ct)||/\.(?:m3u8|mpd)(?:$|[?#])/i.test(path);
}
// A playback URL is a byte stream unless it is unmistakably an HLS/DASH manifest. Some Emby/CDN
// stacks return a first, non-Range media response as HTTP 200 and occasionally mislabel it as
// text/plain or application/json. Sending that body through StringDecoder/RegExp corrupts bytes,
// burns CPU and throttles the stream. Keep the entire media path zero-copy by default; API responses
// such as PlaybackInfo are not classified as playback and remain eligible for URL rewriting.
export function shouldRewriteStreamBody({method='GET',status=200,headers={},playback=false,pathname=''}) {
  if(String(method).toUpperCase()==='HEAD'||headers.range||headers['content-range']||status===206||status===204||status===304)return false;
  if(!isRewritableType(headers['content-type']))return false;
  if(playback&&!isManifestResponse(headers['content-type'],pathname))return false;
  return true;
}
// A streaming stream-URL rewriter. It never buffers the whole body — it rewrites matches as bytes
// flow through and only holds back a short tail (a possible partial URL at a chunk boundary), so the
// client starts receiving the response immediately. This keeps playback start fast and can never
// stall a stream, even if a body is large or a response is misclassified as rewritable.
class StreamRewrite extends Transform {
  constructor({regex,replacer,keep}){ super(); this.regex=regex; this.replacer=replacer; this.keep=keep; this.decoder=new StringDecoder('utf8'); this.carry=''; }
  _transform(chunk,_enc,cb){
    const s=this.carry+this.decoder.write(chunk);
    if(s.length<=this.keep){ this.carry=s; return cb(); }
    const safe=s.length-this.keep; this.regex.lastIndex=0;
    let out='',lastEnd=0,m;
    while((m=this.regex.exec(s))){
      if(m.index>=safe)break;              // starts in the carry zone — might be incomplete, defer it
      out+=s.slice(lastEnd,m.index)+this.replacer(m); lastEnd=m.index+m[0].length;
    }
    const emitEnd=Math.max(lastEnd,safe);
    out+=s.slice(lastEnd,emitEnd); this.carry=s.slice(emitEnd);
    if(out)this.push(out); cb();
  }
  _flush(cb){ const s=this.carry+this.decoder.end(); this.regex.lastIndex=0; this.push(s.replace(this.regex,(...a)=>this.replacer(a))); cb(); }
}
// Streaming decompressor matched to the body's encoding, or null for identity/none. Undefined return
// means an encoding we can't decode — the caller then streams the body through untouched.
function decompressor(encoding){
  const e=String(encoding||'').toLowerCase();
  if(!e||e==='identity')return null;
  if(e==='gzip'||e==='x-gzip')return zlib.createGunzip();
  if(e==='deflate')return zlib.createInflate();
  if(e==='br')return zlib.createBrotliDecompress();
  return undefined;
}

function externalRedirectPath(location, base) {
  const basePath=base.pathname.replace(/\/$/,'');
  if(basePath&&basePath!=='/'&&(location.pathname===basePath||location.pathname.startsWith(`${basePath}/`))){
    return location.pathname.slice(basePath.length)||'/';
  }
  if(!basePath||basePath==='/')return location.pathname;
  return null;
}

function redirectSecret(route, appKey) {
  if(isRouteAuthKey(route.routeAuthKey))return Buffer.from(route.routeAuthKey,'base64url');
  if(isRouteAuthKey(route.linkKey))return Buffer.from(route.linkKey,'base64url');
  if(Buffer.isBuffer(appKey)&&appKey.length===32)return appKey;
  throw new Error('redirect relay key unavailable');
}

function redirectAad(route) {
  return Buffer.from(`AegisRelay:redirect:v1:${route.id||route.alias}`,'utf8');
}

function sealRedirectTarget(route, target, appKey, playback) {
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',redirectSecret(route,appKey),iv);
  cipher.setAAD(redirectAad(route));
  const encrypted=Buffer.concat([cipher.update(JSON.stringify({target:target.href,playback:playback===true}),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}

function openRedirectTarget(route, token, appKey) {
  if(!route.linkKey)return unsealRedirectTarget(route,token,appKey);
  // Links given out before the machine learned the shared key are still in players' hands.
  try{return unsealRedirectTarget(route,token,appKey)}catch{return unsealRedirectTarget({...route,linkKey:''},token,appKey)}
}

function unsealRedirectTarget(route, token, appKey) {
  const payload=Buffer.from(String(token||''),'base64url');
  if(payload.length<29||payload.toString('base64url')!==token)throw new Error('invalid redirect relay token');
  const decipher=crypto.createDecipheriv('aes-256-gcm',redirectSecret(route,appKey),payload.subarray(0,12));
  decipher.setAAD(redirectAad(route));decipher.setAuthTag(payload.subarray(12,28));
  const decoded=JSON.parse(Buffer.concat([decipher.update(payload.subarray(28)),decipher.final()]).toString('utf8'));
  const target=new URL(decoded.target);
  if(!['http:','https:'].includes(target.protocol)||target.username||target.password)throw new Error('invalid redirect relay target');
  return {target,playback:decoded.playback===true};
}

function continuationTarget(found, appKey) {
  const parts=found.rest.split('/').filter(Boolean);
  if(parts[0]!==RELAY_REDIRECT_SEGMENT)return null;
  if(parts.length!==2)throw new Error('invalid redirect relay path');
  return openRedirectTarget(found.route,parts[1],appKey);
}

function publicRelayLocation(found, target, context, appKey, playback) {
  const token=sealRedirectTarget(found.route,target,appKey,playback),path=`${found.prefix}/${RELAY_REDIRECT_SEGMENT}/${token}`;
  return context.host?`${context.proto}://${context.host}${path}`:path;
}

function publicRequestContext(req) {
  const host=String(req.headers.host||'').trim();
  const forwarded=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim().toLowerCase();
  const proto=forwarded==='https'||forwarded==='http'?forwarded:(req.socket.encrypted?'https':'http');
  return {host,proto};
}

function cleanResponseHeaders(input) {
  const out=strip(input); delete out.server; delete out.via; delete out['x-powered-by'];
  stripAdminSetCookies(out);out['referrer-policy']='no-referrer'; out['x-content-type-options']='nosniff'; return out;
}

export function makeProxyHandler(routeSource, key, metrics = null) {
  return async (req, res) => {
    const incoming=new URL(req.url,'http://relay.invalid');
    if (req.method==='GET' && (incoming.pathname==='/' || incoming.pathname==='/index.html' || incoming.pathname==='/gateway' || incoming.pathname==='/gateway/')) {
      res.writeHead(200, { 'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-frame-options':'DENY','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" });
      return res.end(publicIndex(routesFrom(routeSource)));
    }
    const found=routeFor(req,routesFrom(routeSource),key);
    if (!found) { res.writeHead(404,{'cache-control':'no-store'}); return res.end('not found'); }
    let continuation, vod;
    try { continuation=continuationTarget(found,key); vod=vodTarget(found,incoming.search); }
    catch { res.writeHead(404,{'cache-control':'no-store'});return res.end('not found'); }
    const {route}=found, playback=continuation?.playback===true||!!vod||isPlaybackPath(found.rest), requestStart=performance.now();
    const configured=continuation?[continuation.target.href]:vod?[vod.target.href]:orderedTargets(route);
    if(metrics&&!metrics.canServe(route)){res.writeHead(509,{'cache-control':'no-store','retry-after':'3600'});return res.end('monthly traffic quota exceeded');}
    // Who a playback stream belongs to, so the player's own "stopped" report can retire it at once.
    const viewerTag=metrics?playbackTag(req,incoming):null;
    const metricDone=metrics?.begin(route,{playback,bytesIn:Number(req.headers['content-length']||0),viewer:viewerTag,...(playback?mediaPosition(req,found.rest,incoming):{})});
    // Emby players report a stop through the API. That is the precise moment viewing ended, while the
    // player's media sockets may linger open for a while; the live view stops counting them now.
    if(metrics&&req.method!=='GET'&&isStopReport(req.method,found.rest))metrics.playbackStopped?.(route,viewerTag);
    // Log the viewer (IP + device) once per identifiable request, before the client IP is stripped.
    if (metrics && (playback || hasViewerIdentity(req,incoming))) { const info=accessInfoFrom(req,incoming); if(info){ info.channelId=found.channelId||'default'; metrics.recordAccess(route,info); } }
    // Tagged artwork is content-addressed: answer repeats from memory instead of a WAN round trip.
    const imageKey=(continuation||vod)?null:imageCacheKey(req.method,route.id||route.alias,found.rest,incoming.search,req.headers);
    if (imageKey) { const hit=sharedImageCache.get(imageKey); if(hit){ const sent=serveCachedImage(req,res,hit); metricDone?.(sent.status,sent.bytes,false); return; } }
    if (!configured.length) { metricDone?.(502,0,true);res.writeHead(502,{'cache-control':'no-store'}); return res.end('no upstream available'); }
    // Mirror the proven Nginx gateway: advertise the public host/scheme so the upstream builds
    // correct redirects, but strip the client IP for privacy.
    const publicContext=publicRequestContext(req);
    const originalHeaders=stripAdminCredentials(strip(req.headers));
    delete originalHeaders['x-forwarded-for']; delete originalHeaders.forwarded; delete originalHeaders['x-real-ip'];
    if(publicContext.host)originalHeaders['x-forwarded-host']=publicContext.host;
    originalHeaders['x-forwarded-proto']=publicContext.proto;
    // Apply the optional client-compat header hint (owned/authorized upstreams only). Query string
    // is relayed verbatim — we never rewrite the authenticated identity or tokens.
    applyClientProfile(originalHeaders,route.clientProfile);
    // Prepared only when the node opts into stream-URL rewriting; null (no effect) otherwise. We do
    // NOT touch Accept-Encoding here — the media path and every non-rewritten response keep their
    // normal compression, so playback speed on a rewrite-enabled node matches one without it.
    const rewriter=buildStreamRewriter(route,publicContext,found.prefix);
    const relaySearch=incoming.search;
    const canRetry=safeMethod(req.method); let finished=false, clientGone=false, activeUp=null, retryTimer=null;
    // Emby clients abort constantly (seeking, stopping, backgrounding). Nginx tears the upstream
    // down with the client; without this the upstream kept streaming into a dead socket and leaked
    // sockets and memory until the process fell over.
    // A viewer leaving during a retry backoff or before upstream headers used to skip the metric close,
    // leaving the node's live-connection count stuck one higher for the life of the process.
    const releaseClient=()=>{ if(clientGone||res.writableFinished)return; clientGone=true; clearTimeout(retryTimer); metricDone?.clientAborted?.(); if(activeUp&&!activeUp.destroyed)activeUp.destroy(); if(!finished){finished=true;metricDone?.(499,0,false);} };
    res.on('close',releaseClient);
    res.on('error',()=>{});
    req.on('error',()=>{});

    // Declared stream hosts are trusted parts of the same deployment, so keep credentials flowing to
    // them just like the configured upstreams (the /.aegis-vod/ proxy target lives on one of these).
    const routeOrigins=new Set([...normalizedUpstreams(route),...streamRewriteDomains(route).flatMap(h=>[`https://${h}`,`http://${h}`])].map(value=>{try{return new URL(value).origin}catch{return''}}).filter(Boolean));
    const announcesPlayback=/\/playbackinfo\/?$/i.test(found.rest);
    // sameRetry counts quick re-tries of the SAME upstream (see retrySame below).
    const attempt=(targetValue,index,freshSocket=false,sameRetry=0,follow=null)=>{
      if (finished || clientGone) return;
      // A followed CDN hop is not one of the node's upstreams: its errors must not trip the node's
      // circuit breaker or trigger failover to another line.
      // Sealed continuation / stream-host URLs carry per-video paths and signatures. Keyed into the
      // breaker table they grew it without bound (one entry per URL, forever), so only the node's
      // configured upstreams are tracked there.
      const dynamic=!!(follow||continuation||vod),okMark=dynamic?()=>{}:markSuccess,failMark=dynamic?()=>{}:markFailure;
      const directTarget=(follow&&follow.target)||(continuation&&index===0&&continuation.target)||(vod&&index===0&&vod.target)||null;
      const target=directTarget||joinTarget(targetValue,found.rest,relaySearch), base=new URL(targetValue), requestHeaders={...originalHeaders};
      requestHeaders.host=target.host;
      if (!routeOrigins.has(target.origin)) { delete requestHeaders.authorization; delete requestHeaders.cookie; delete requestHeaders['x-emby-token']; }
      const secure=target.protocol==='https:';
      // A failover/stale-socket retry (freshSocket) forces a clean one-shot socket; otherwise media
      // rides its own warm pool and control traffic rides the API pool. Keeping the two pools apart
      // means a long media body can never inherit — or hand off — a poisoned API socket.
      const pool=freshSocket?null:(playback?(secure?httpsMediaAgent:httpMediaAgent):(secure?httpsAgent:httpAgent));
      const usesPool=!!pool;
      requestHeaders.connection=usesPool?'keep-alive':'close';
      const tlsKey=secure?tlsSessionKey(target):'';
      const options={protocol:target.protocol,hostname:target.hostname,port:target.port,method:req.method,path:target.pathname+target.search,headers:requestHeaders,servername:target.hostname,rejectUnauthorized:route.tlsVerify!==false,lookup:guardedLookup(route.allowPrivate),highWaterMark:RELAY_HIGH_WATER_MARK,agent:pool||false};
      // Pooled agents handle TLS resumption themselves. The one-shot recovery/failover sockets fall
      // back to the shared session cache so even a fresh connection skips the full handshake.
      if(secure&&!usesPool){ const sess=tlsSessions.get(tlsKey); if(sess)options.session=sess; }
      // Warm spares only ever target a configured upstream origin (never a followed CDN redirect).
      const warmSpare=(want=1)=>{ if(!directTarget)warmMediaSocket({...options,agent:secure?httpsMediaAgent:httpMediaAgent},base.pathname,requestHeaders["user-agent"],want); };
      if(announcesPlayback&&sameRetry===0&&!freshSocket)warmSpare(2);
      // A lone upstream that briefly answers 502/503/504 or refuses/resets a fresh connection (restart,
      // overloaded front proxy) used to hand that error straight to the player, which then shows
      // "playback failed". Before any byte is forwarded, a safe request is re-tried on the same
      // upstream after a short backoff. When another upstream exists, failover still takes precedence.
      const retrySame=()=>{
        if(!canRetry||sameRetry>=SAME_UPSTREAM_RETRIES||(!follow&&index+1<configured.length)||clientGone||res.headersSent)return false;
        relayCounters.sameRetries++;
        retryTimer=setTimeout(()=>{retryTimer=null;attempt(targetValue,index,false,sameRetry+1,follow)},SAME_UPSTREAM_BACKOFF_MS[sameRetry]);
        retryTimer.unref?.();return true;
      };
      // Short guard for the TCP connect only; once connected, allow a long idle window so slow
      // transcode starts and paused streams are not killed (Nginx uses proxy_read_timeout 3600s).
      const up=(target.protocol==='https:'?https:http).request(options,upRes=>{
        clearTimeout(connectTimer);
        const status=upRes.statusCode||502,upstreamHeadersAt=performance.now();
        // An abandoned error body is destroyed, not drained: an origin that never finishes a 503 body
        // would otherwise keep that socket (and a pool slot) open behind the retry.
        if (!follow && canRetry && RETRY_STATUS.has(status) && index+1<configured.length) { failMark(route,targetValue,`HTTP ${status}`); upRes.destroy(); return attempt(configured[index+1],index+1); }
        if (RETRY_STATUS.has(status) && retrySame()) { upRes.destroy(); return; }
        // This stream just took the pool's idle socket; open the next spare now so the seek that
        // follows (players abort the old request, destroying its socket) does not start cold.
        if (playback && usesPool && status<300 && !directTarget) {
          warmSpare();
          const releaseActive=trackActiveStream({...options,agent:secure?httpsMediaAgent:httpMediaAgent},base.pathname,requestHeaders['user-agent']);
          res.once('close',releaseActive);
        }
        if(RETRY_STATUS.has(status))failMark(route,targetValue,`HTTP ${status}`);else okMark(route,targetValue); const out=cleanResponseHeaders(upRes.headers);
        if (out.location) {
          try {
            const loc=new URL(out.location,target);
            if(!['http:','https:'].includes(loc.protocol)||loc.username||loc.password)delete out.location;
            else {
              // Keep ordinary login/navigation redirects readable. A redirect outside the configured
              // upstream base is wrapped below so the client must return through this relay.
              const redirectedPath=(!continuation&&!vod&&!follow&&loc.origin===base.origin)?externalRedirectPath(loc,base):null;
              if(redirectedPath!==null)out.location=publicContext.host?`${publicContext.proto}://${publicContext.host}${found.prefix}${redirectedPath}${loc.search}${loc.hash}`:`${found.prefix}${redirectedPath}${loc.search}${loc.hash}`;
              // Opt-in per node: hand the media link straight to the player so video bytes bypass the
              // relay entirely (peak speed = player<->CDN). Everything else stays proxied.
              else if(playback&&route.mediaDirect===true)out.location=loc.href;
              else{
                const relayLocation=publicRelayLocation(found,loc,publicContext,key,playback),hops=follow?.hops||0;
                if(playback&&canRetry&&REDIRECT_STATUS.has(status)&&hops<MAX_MEDIA_FOLLOW_HOPS){
                  upRes.resume();
                  return attempt(targetValue,index,false,0,{target:loc,hops:hops+1,fallback:{status,headers:{...out,location:relayLocation}}});
                }
                out.location=relayLocation;
              }
            }
          }
          catch { delete out.location; }
        }
        finished=true;
        if (res.destroyed || res.headersSent) { up.destroy(); metricDone?.(status,0,false); return; }
        const speed=Number(route.speedLimitMbps||0);
        let measured=false,streamed=0;
        const finishMetric=(failed=false)=>{if(measured)return;measured=true;metricDone?.(status,metricDone?.addBytes?0:streamed,failed||status>=500)};
        // pipeline (unlike .pipe) tears every stream down on failure and never leaves a dangling
        // half-open response. Short API responses return to the API pool; media responses are
        // intentionally one-shot so the next segment/seek cannot inherit a poisoned connection.
        // pipe upRes through any transforms, then to the client. `stages` is [source, ...transforms];
        // nothing is ever fully buffered, so the client starts receiving bytes immediately.
        // Startup broken into where the time went: reaching the origin (connect + TLS, or ~0 on a warm
        // pooled socket, including any retries before it), the origin preparing headers (Emby opening
        // or transcoding the file), and the first body bytes leaving the relay.
        let firstSent=false;
        const firstChunk=()=>{ firstSent=true; if(!playback||status>=400)return; const at=connectedAt||upstreamHeadersAt; metricDone?.phases?.({connect:at-requestStart,wait:upstreamHeadersAt-at,first:performance.now()-upstreamHeadersAt,warm:up.reusedSocket===true}); };
        // Machine-wide cap (set per machine in the panel), shared by this machine's playback streams.
        if(playback)machineLimiter.setCapMbps(route.machineCapMbps||0);
        const share=playback&&status<300?machineLimiter.open({priority:route.priority===true}):null;
        if(share)res.once('close',()=>share.close());
        if(!playback&&looksLikeMedia(req.method,status,out))metricDone?.media?.();
        const sendHeaders=()=>{ res.writeHead(status,out);res.flushHeaders?.();if(status<400)metricDone?.firstByte?.(); };
        const waiting=who=>metricDone?.waiting?.(who);
        const deliver=(...stages)=>{
          sendHeaders();
          if(playback)res.on('drain',()=>waiting('up'));
          const held=()=>{if(playback&&res.writableNeedDrain)waiting('down')};
          const done=err=>{ if(err&&!up.destroyed)up.destroy(); finishMetric(); };
          const tail=stages[stages.length-1];
          if(speed>0){
            const counter=new ThrottleTransform(speed*1024*1024/8,bytes=>{if(!firstSent)firstChunk();streamed+=bytes;metricDone?.addBytes?.(bytes);held()},waiting);
            if(share)pipeline(...stages,counter,new MachineThrottle(share,waiting),res,done);else pipeline(...stages,counter,res,done);
          }else{
            // No rate limit means no throttling transform. Count bytes off the last stage (what the
            // client actually receives) with a listener instead of parking a transform in the path.
            // Attach pipeline first: adding a data listener puts a pre-buffered IncomingMessage into
            // flowing mode, so the destination must already be subscribed before accounting begins.
            if(share){const gate=new MachineThrottle(share,waiting);pipeline(...stages,gate,res,done);gate.on('data',chunk=>{if(!firstSent)firstChunk();streamed+=chunk.length;metricDone?.addBytes?.(chunk.length);held()});}
            else{pipeline(...stages,res,done);tail.on('data',chunk=>{if(!firstSent)firstChunk();streamed+=chunk.length;metricDone?.addBytes?.(chunk.length);held()});}
          }
          if(playback)watchPipeline(stages[0]);
        };
        // Idle guard for media that cannot be resumed. Time spent waiting on a full client buffer is not
        // an origin stall (a paused player), but is itself bounded by the drain limit.
        const watchPipeline=source=>{
          let last=Date.now(),blockedSince=0;
          source.on('data',()=>{last=Date.now()});
          const guard=setInterval(()=>{
            const now=Date.now();
            if(res.destroyed||res.writableEnded){clearInterval(guard);return;}
            if(res.writableNeedDrain){blockedSince||=now;last=now;if(now-blockedSince>MEDIA_DRAIN_TIMEOUT_MS){relayCounters.drainTimeouts++;clearInterval(guard);up.destroy(timeoutError('downstream drain timeout'));}return;}
            blockedSince=0;
            if(now-last>MEDIA_PIPELINE_STALL_MS){relayCounters.pipelineStalls++;clearInterval(guard);up.destroy(timeoutError('media stalled'));}
          },5_000);
          guard.unref?.();res.once('close',()=>clearInterval(guard));
        };
        // Where the rest of the file can be read from when the current read breaks: the same address
        // again; the node's own URL, when that address was a followed link that may have expired; then
        // the node's other upstreams. All but the first must prove they serve the same file.
        const resumeLines=[{target,node:targetValue,same:true}];
        if(!continuation&&!vod){
          if(follow)resumeLines.push({target:joinTarget(targetValue,found.rest,relaySearch),node:targetValue,same:false});
          for(const other of configured)if(other!==targetValue)resumeLines.push({target:joinTarget(other,found.rest,relaySearch),node:other,same:false});
        }
        const openResume=(plan,next,line,tail,hops=0,at=line.target)=>new Promise((resolve,reject)=>{
          const from=line.same?next:next-tail.length,https_=at.protocol==='https:',sessionKey=https_?tlsSessionKey(at):'';
          const resumeHeaders={...(line.same?requestHeaders:originalHeaders),host:at.host,range:`bytes=${from}-${plan.end}`,connection:'close'};
          if(!routeOrigins.has(at.origin)){ delete resumeHeaders.authorization; delete resumeHeaders.cookie; delete resumeHeaders['x-emby-token']; }
          for(const name of ['if-none-match','if-modified-since','if-range'])delete resumeHeaders[name];
          if(line.same&&plan.validator)resumeHeaders['if-range']=plan.validator;
          const resumeOptions={...options,protocol:at.protocol,hostname:at.hostname,port:at.port,path:at.pathname+at.search,servername:at.hostname,method:'GET',headers:resumeHeaders,agent:false};
          delete resumeOptions.session;
          if(https_){const sess=tlsSessions.get(sessionKey);if(sess)resumeOptions.session=sess;}
          let settled=false,connectGuard,headerGuard;
          const fail=error=>{clearTimeout(connectGuard);clearTimeout(headerGuard);if(settled)return;settled=true;reject(error)};
          const rejected=()=>Object.assign(new Error('upstream rejected byte resume'),{code:'ERESUMEREJECTED'});
          const resumeReq=(https_?https:http).request(resumeOptions,async resumeRes=>{
            clearTimeout(connectGuard);clearTimeout(headerGuard);
            const resumeStatus=resumeRes.statusCode||0,resumeHeadersOut=cleanResponseHeaders(resumeRes.headers);
            if(!line.same&&REDIRECT_STATUS.has(resumeStatus)&&resumeHeadersOut.location&&hops<MAX_MEDIA_FOLLOW_HOPS){
              resumeRes.destroy();let to;try{to=new URL(resumeHeadersOut.location,at)}catch{return fail(rejected())}
              if(!['http:','https:'].includes(to.protocol)||to.username||to.password)return fail(rejected());
              settled=true;return resolve(openResume(plan,next,line,tail,hops+1,to));
            }
            if(resumeStatus>=500||resumeStatus===429||resumeStatus===408){ resumeRes.destroy();return fail(new Error(`HTTP ${resumeStatus}`)); }
            if(!compatibleResume(resumeStatus,resumeHeadersOut,plan,from,line.same)){ resumeRes.destroy();return fail(rejected()); }
            if(!line.same&&!await continuesWith(resumeRes,tail)){ resumeRes.destroy();return fail(rejected()); }
            if(settled)return;
            settled=true;activeUp=resumeReq;resolve(resumeRes);
          });
          activeUp=resumeReq;
          connectGuard=setTimeout(()=>resumeReq.destroy(timeoutError('resume connect timeout')),CONNECT_TIMEOUT_MS);
          headerGuard=setTimeout(()=>resumeReq.destroy(timeoutError('resume headers timeout')),MEDIA_RESUME_HEADER_TIMEOUT_MS);
          connectGuard.unref?.();headerGuard.unref?.();
          resumeReq.on('socket',socket=>{
            socket.setNoDelay(true);socket.setKeepAlive(true,15_000);
            if(https_&&socket.connecting)socket.on('session',session=>rememberTlsSession(sessionKey,session));
            if(socket.connecting)socket.once(https_?'secureConnect':'connect',()=>clearTimeout(connectGuard));else clearTimeout(connectGuard);
          });
          resumeReq.setTimeout(MEDIA_STALL_TIMEOUT_MS,()=>resumeReq.destroy(timeoutError('resumed media stalled')));
          resumeReq.on('error',fail);resumeReq.end();
        });
        const deliverResumable=(source,plan)=>{
          sendHeaders();
          // Only watchdog a byte-addressable body. During downstream backpressure pumpMedia disables
          // this timer, so a paused/slow viewer is not mistaken for a dead origin. The original leg may
          // be a warm pooled socket: give it the short probation leash until the stream ramps past the
          // startup window, so "a few dozen KiB then it hangs" is evicted fast and re-fetched clean.
          // openResume always dials a fresh clean socket, so resume legs keep the full stall timeout.
          const sourceReused=up.reusedSocket===true;
          const sourceStall=()=>(sourceReused&&streamed<MEDIA_STARTUP_BYTES)?MEDIA_REUSED_PROBATION_MS:MEDIA_STALL_TIMEOUT_MS;
          const limits=[speed>0?new StreamPacer(speed*1024*1024/8):null,share].filter(Boolean);
          // The end of what was sent, kept only where another address could have to continue from it.
          const recent=[];let recentBytes=0;
          const remember=chunk=>{recent.push(chunk);recentBytes+=chunk.length;while(recentBytes-recent[0].length>=RESUME_TAIL_BYTES)recentBytes-=recent.shift().length;};
          const keepTail=resumeLines.length>1&&plan.total!==null;
          if(!keepTail)resumeLines.length=1;
          const onBytes=(bytes,chunk)=>{if(!firstSent)firstChunk();streamed+=bytes;if(keepTail)remember(chunk);metricDone?.addBytes?.(bytes)};
          const run=async()=>{
            let current=source,isSource=true,retries=0,lastError=null,marker=streamed,totalResumes=0,misses=0,outageAt=0,line=0;
            const resumeTimes=[];
            while(!clientGone&&!res.destroyed&&streamed<plan.length){
              if(current){
                try{await pumpMedia(current,res,onBytes,isSource?sourceStall:MEDIA_STALL_TIMEOUT_MS,limits,waiting);lastError=null;}
                catch(error){lastError=error;}
                current=null;isSource=false;
              }
              if(clientGone||res.destroyed||streamed>=plan.length)break;
              // Refund the no-progress budget only after real progress (>=512 KiB), so an origin
              // dribbling a few bytes per socket cannot keep buying it back; a long movie with scattered
              // real stalls still never runs out and drops the stream.
              if(streamed-marker>=MEDIA_RESUME_PROGRESS_BYTES){retries=0;marker=streamed;}
              const nowMs=Date.now();
              while(resumeTimes.length&&nowMs-resumeTimes[0]>=60_000)resumeTimes.shift();
              // Any hard rail hit means the origin is pathological — break to the terminal branch, which
              // destroys the response so the player sees a real disconnect and reconnects, never a fake
              // completed end.
              if(retries>=MEDIA_RESUME_ATTEMPTS||totalResumes>=MEDIA_RESUME_TOTAL_CAP||resumeTimes.length>=MEDIA_RESUME_PER_MINUTE)break;
              const next=plan.start+streamed,at=resumeLines[line%resumeLines.length];relayCounters.resumeAttempts++;
              try{
                current=await openResume(plan,next,at,at.same?null:Buffer.concat(recent).subarray(-RESUME_TAIL_BYTES));
                misses=0;outageAt=0;retries++;totalResumes++;resumeTimes.push(nowMs);
                if(!at.same){relayCounters.lineSwitches++;markSuccess(route,at.node);}else okMark(route,targetValue);
              }catch(error){
                if(clientGone||res.destroyed)break;
                lastError=error;
                // A clear "no" (link expired, another file) will not change; anything else may recover.
                if(error.code==='ERESUMEREJECTED'){resumeLines.splice(line%resumeLines.length,1);if(!resumeLines.length)break;line=0;continue;}
                outageAt||=nowMs;misses++;line++;
                if(misses%resumeLines.length)continue; // the other addresses first, then a pause
                const wait=MEDIA_OUTAGE_BACKOFF_MS[Math.min(MEDIA_OUTAGE_BACKOFF_MS.length,Math.ceil(misses/resumeLines.length))-1];
                if(Date.now()+wait-outageAt>MEDIA_OUTAGE_MS)break;
                await pause(wait,res);
              }
            }
            if(clientGone||res.destroyed){finishMetric();return;}
            if(streamed===plan.length){res.end();finishMetric();return;}
            relayCounters.resumeExhausted++;
            const error=lastError||Object.assign(new Error('upstream media ended before content-length'),{code:'ECONNRESET'});
            failMark(route,targetValue,safeUpstreamError(error));finishMetric(true);
            if(!res.destroyed)res.destroy(error);
          };
          run().catch(error=>{failMark(route,targetValue,safeUpstreamError(error));finishMetric(true);if(!res.destroyed)res.destroy(error)});
        };
        // The stream-URL rewrite only touches API bodies and explicit HLS/DASH manifests. Every other
        // playback response is passed straight through, including non-Range HTTP 200 bodies with a
        // wrong text/JSON MIME type. The rewrite itself streams and decompresses on the fly.
        const enc=out['content-encoding'];
        const rewriteBody=!!rewriter&&shouldRewriteStreamBody({method:req.method,status,headers:{...out,range:req.headers.range},playback,pathname:target.pathname});
        const gunzip=rewriteBody?decompressor(enc):null;
        if (rewriteBody && gunzip!==undefined) {
          // Length and encoding change as we rewrite/decompress, so drop them and let the response chunk.
          delete out['content-encoding']; delete out['content-length'];
          const rewrite=new StreamRewrite(rewriter);
          // pipeline (inside deliver) tears every stage down together if the decoder hits a mislabeled
          // body, so a bad response fails cleanly instead of stalling.
          deliver(...(gunzip?[upRes,gunzip,rewrite]:[upRes,rewrite]));
        } else {
          const resumePlan=playback?mediaResumePlan(req.method,status,out):null;
          if(resumePlan)deliverResumable(upRes,resumePlan);else deliver(upRes);
          const imageTtl=imageKey?imageCacheLifetime(status,out,req.headers,relaySearch):0;
          if(imageTtl>0){
            // Attached after deliver(): the pipeline must already be subscribed (see deliver above).
            const expected=out['content-length']===undefined?null:Number(out['content-length']);
            collectImage(upRes,body=>{ if(expected===null||body.length===expected)sharedImageCache.set(imageKey,out,body,imageTtl); });
          }
        }
      });
      activeUp=up;
      let connectedAt=0;
      const timeoutError=(message,extra)=>Object.assign(new Error(message),{code:'ETIMEDOUT'},extra);
      const connectTimer=setTimeout(()=>up.destroy(timeoutError('connect timeout')),CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();
      // The header wait is armed once the socket is assigned, because only then is up.reusedSocket
      // known. A reused pooled media socket (client sent a Range) is on probation: no headers within
      // the short leash means a poisoned pooled connection, re-fetched clean once. A fresh socket keeps
      // the full patient window so a slow transcode start is never clipped.
      let headerTimer=null;
      const armHeaderTimer=()=>{
        // A reused pooled socket is on probation for API calls (PlaybackInfo, item lists) and for byte
        // Range playback: silence past the leash means a dead pooled connection, and the request is
        // re-sent once on a clean socket. Playback without Range is left on the full window: that is
        // where Emby transcodes (HLS segments, progressive transcode), a slow first byte is normal
        // there, and re-sending would make the server start a second transcode of the same file.
        const reusedProbation=canRetry&&up.reusedSocket===true&&(!playback||!!req.headers.range);
        const full=playback?PLAYBACK_HEADER_TIMEOUT_MS:(configured.length>1?FAILOVER_HEADER_TIMEOUT_MS:RESPONSE_HEADER_TIMEOUT_MS);
        const ms=reusedProbation?Math.min(full,playback?MEDIA_REUSED_PROBATION_MS:API_REUSED_PROBATION_MS):full;
        headerTimer=setTimeout(()=>up.destroy(timeoutError('response headers timeout',reusedProbation?{reusedProbation:true}:null)),ms);
        headerTimer.unref?.();
      };
      up.on('response',()=>{clearTimeout(connectTimer);clearTimeout(headerTimer)});
      up.on('socket',s=>{
        s.setNoDelay(true);s.setKeepAlive(true,15_000);
        armHeaderTimer();
        if(!s.connecting){connectedAt=performance.now();return clearTimeout(connectTimer);}
        // Capture TLS session tickets from every new connection (API and media) so later unpooled
        // playback sockets to the same origin can resume instead of doing a full handshake.
        if(secure)s.on('session',sess=>rememberTlsSession(tlsKey,sess));
        // TCP connect is not enough for HTTPS: keep the guard running until the TLS handshake has
        // completed, otherwise a stalled secureConnect can hold playback for the full idle timeout.
        s.once(secure?'secureConnect':'connect',()=>{connectedAt=performance.now();clearTimeout(connectTimer)});
      });
      up.setTimeout(3600_000,()=>up.destroy(new Error('upstream idle timeout')));
      up.on('error',err=>{
        clearTimeout(connectTimer);clearTimeout(headerTimer);
        // A client that walked away is not an upstream fault; counting it opened circuits on
        // perfectly healthy nodes and produced sporadic 502s mid-session.
        if (clientGone) { if(!finished){finished=true;metricDone?.(499,0,false);} return; }
        // Precisely the two ways a *reused* pooled socket fails before headers: the origin had already
        // half-closed it (reset/broken pipe on reuse), or it stayed silent past the short probation
        // leash. Either is a poisoned pooled connection — re-fetch once on a clean same-line socket.
        // Everything else (a fresh socket's error, or a plain timeout on a socket that was never
        // reused) is a slow or dead line, not a stale connection: do not burn a second window retrying
        // the exact same thing. `usesPool` alone is not proof of reuse — a pool's first socket is new.
        const resettable=err.code==='ECONNRESET'||err.code==='EPIPE';
        const staleSocket=(( up.reusedSocket===true&&resettable )||err.reusedProbation===true)&&!freshSocket&&!finished&&canRetry&&!res.headersSent;
        if (staleSocket) { relayCounters.staleRetries++; if(err.reusedProbation===true)relayCounters.probationHeaders++; return attempt(targetValue,index,true,sameRetry,follow); }
        // Once headers were handed to the client, the delivery path owns the outcome: a stalled leg that
        // resumes seamlessly is not an upstream failure, and counting it tripped the breaker and moved
        // new requests to a backup line (a different Emby session) for up to two minutes.
        if (finished) return;
        const reason=safeUpstreamError(err);
        if (!finished && SAME_UPSTREAM_RETRY_ERRORS.has(err.code) && retrySame()) return;
        // The followed link failed before any byte: bounce the player to the sealed relay URL exactly
        // as before, so it retries the hop itself. Never worse than not following.
        if (follow) {
          if (!finished && !res.headersSent) { finished=true;metricDone?.(follow.fallback.status,0,false);res.writeHead(follow.fallback.status,follow.fallback.headers);res.end(); }
          return;
        }
        failMark(route,targetValue,reason);
        if (canRetry && index+1<configured.length) return attempt(configured[index+1],index+1);
        if (!finished) { finished=true;metricDone?.(502,0,true);failResponse(res,502,`Bad Gateway\n${reason}`); }
      });
      if (canRetry) up.end(); else pipeline(req,up,()=>{});
    };
    attempt(configured[0],0);
  };
}

export function handleUpgrade(req, socket, head, routeSource, key, metrics=null) {
  const found=routeFor(req,routesFrom(routeSource),key); if(!found)return socket.destroy();
  const relaySearch=new URL(req.url,'http://relay.invalid').search;
  // A rewritten live socket (wss://…/.aegis-vod/<host>/…) tunnels straight to the declared stream
  // host; otherwise use the node's primary upstream. An unknown/blocked stream host is dropped.
  let vod; try { vod=vodTarget(found,relaySearch); } catch { return socket.destroy(); }
  const targets=vod?[vod.target.href]:orderedTargets(found.route); if(!targets.length)return socket.destroy();
  const target=vod?vod.target:joinTarget(targets[0],found.rest,relaySearch), publicContext=publicRequestContext(req), headers=stripAdminCredentials(strip(req.headers));
  delete headers['x-forwarded-for']; delete headers.forwarded; delete headers['x-real-ip']; applyClientProfile(headers,found.route.clientProfile);
  if(publicContext.host)headers['x-forwarded-host']=publicContext.host; headers['x-forwarded-proto']=publicContext.proto;
  headers.host=target.host; headers.connection='Upgrade'; headers.upgrade=req.headers.upgrade;
  const transport=target.protocol==='https:'?https:http;
  // agent:false — an upgraded socket is hijacked for the WebSocket and must never return to a pool.
  const up=transport.request({protocol:target.protocol,hostname:target.hostname,port:target.port,path:target.pathname+target.search,headers,servername:target.hostname,rejectUnauthorized:found.route.tlsVerify!==false,lookup:guardedLookup(found.route.allowPrivate),agent:false});
  // Unhandled socket errors on either leg would surface as an uncaught exception and restart the
  // whole relay, and a client that vanished used to leave the upstream socket open forever.
  let clientGone=false;
  socket.on('error',()=>socket.destroy());
  socket.on('close',()=>{clientGone=true;if(!up.destroyed)up.destroy()});
  up.on('upgrade',(r,s,h)=>{
    markSuccess(found.route,targets[0]);
    s.on('error',()=>s.destroy());
    if(clientGone||socket.destroyed)return s.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k,v])=>`${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    const sent=metrics?.tunnel(found.route);if(sent){if(h.length)sent(h.length);s.on('data',chunk=>sent(chunk.length));}
    if(h.length)socket.write(h);if(head.length)s.write(head);
    s.pipe(socket);socket.pipe(s);
  });
  up.on('error',err=>{if(!clientGone)markFailure(found.route,targets[0],err.message);socket.destroy()});up.end();
}
