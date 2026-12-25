import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream';
import { MachineThrottle, StreamPacer, machineLimiter } from './bandwidth.js';
import { collectImage, imageCacheKey, imageCacheLifetime, serveCachedImage, sharedImageCache } from './image-cache.js';
import { guardedLookup } from './lookup.js';
import { MEDIA_STALL_TIMEOUT_MS, MEDIA_DRAIN_TIMEOUT_MS, MEDIA_RESUME_ATTEMPTS, MEDIA_RESUME_PROGRESS_BYTES, MEDIA_RESUME_PER_MINUTE, MEDIA_RESUME_TOTAL_CAP, MEDIA_OUTAGE_BACKOFF_MS, MEDIA_OUTAGE_MS, RESUME_TAIL_BYTES, mediaResumePlan, compatibleResume, continuesWith, pause, pumpMedia } from './media-resume.js';
import { ThrottleTransform } from './metrics.js';
import { externalRedirectPath, continuationTarget, publicRelayLocation, publicRequestContext } from './redirect-relay.js';
import { matchRouteChannel } from './route-auth.js';
import { isPrivateIP } from './security.js';
import { streamRewriteDomains, vodTarget, buildStreamRewriter, shouldRewriteStreamBody, shouldRewriteM3u8RootPaths, StreamRewrite, M3u8RootPathRewrite, decompressor } from './stream-rewrite.js';
import { RELAY_HIGH_WATER_MARK, httpAgent, httpsAgent, httpMediaAgent, httpsMediaAgent, relayCounters, tlsSessions, tlsSessionKey, rememberTlsSession, warmState, warmMediaSocket, trackActiveStream } from './upstream-pool.js';
import { firstForwarded, hasViewerIdentity, accessInfoFrom } from './viewer-info.js';
export { RELAY_HIGH_WATER_MARK, RELAY_SERVER_OPTIONS, clearTlsSessions, relayCounters } from './upstream-pool.js';
export { shouldRewriteStreamBody, shouldRewriteM3u8RootPaths } from './stream-rewrite.js';

const HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
const RETRY_STATUS = new Set([502, 503, 504]);
// A playback redirect (Emby -> CDN / cloud-drive link) is followed inside the relay instead of being
// bounced back to the player: the player would only come straight back to this relay with the sealed
// URL, so following here saves one full client<->relay round trip on every start and seek. Bounded,
// and any failure falls back to the old bounce so the outcome is never worse than before.
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_MEDIA_FOLLOW_HOPS = 5;
const runtime = new Map();
const poolCount=table=>Object.values(table||{}).reduce((n,list)=>n+(list?.length||0),0);
const poolStats=(...agents)=>({active:agents.reduce((n,a)=>n+poolCount(a.sockets),0),free:agents.reduce((n,a)=>n+poolCount(a.freeSockets),0),queued:agents.reduce((n,a)=>n+poolCount(a.requests),0)});
export function dataPlaneStats(){
  let warmActive=0;for(const state of warmState.values())warmActive+=state.active;
  return {api:poolStats(httpAgent,httpsAgent),media:poolStats(httpMediaAgent,httpsMediaAgent),...relayCounters,runtimeKeys:runtime.size,warmOrigins:warmState.size,warmActive};
}
export function clearImageCache(){ sharedImageCache.clear(); }
const CONNECT_TIMEOUT_MS=10_000;
const RESPONSE_HEADER_TIMEOUT_MS=60_000;
const FAILOVER_HEADER_TIMEOUT_MS=15_000;
const PLAYBACK_HEADER_TIMEOUT_MS=45_000;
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
// Responses that cannot be byte-resumed (chunked transcode, throttled nodes) had only the one-hour idle
// timeout: an origin that went silent froze the player for that long.
const MEDIA_PIPELINE_STALL_MS=90_000;
// The first slice of a body is the ramp-up window where "only a few dozen KiB then it won't speed up"
// shows itself; past it a reused socket has proven healthy and reverts to the normal stall timeout.
const MEDIA_STARTUP_BYTES=512*1024;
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
  return /\/(?:emby\/)?(?:Videos|Audio|LiveTV)\//i.test(pathname) || /\/Items\/[^/]+\/Download/i.test(pathname) || /\/online-media\/stream\.(?:ts|m4s|mp4|mkv|webm)(?:$|[?#])/i.test(pathname);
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
        const rewriteStreamUrls=!!rewriter&&shouldRewriteStreamBody({method:req.method,status,headers:{...out,range:req.headers.range},playback,pathname:target.pathname});
        const rewriteManifestPaths=!!found.prefix&&!vod&&(!continuation||routeOrigins.has(continuation.target.origin))&&shouldRewriteM3u8RootPaths({method:req.method,status,headers:{...out,range:req.headers.range},pathname:target.pathname});
        const rewriteBody=rewriteStreamUrls||rewriteManifestPaths;
        const gunzip=rewriteBody?decompressor(enc):null;
        if (rewriteBody && gunzip!==undefined) {
          // Length and encoding change as we rewrite/decompress, so drop them and let the response chunk.
          delete out['content-encoding']; delete out['content-length'];
          const stages=[upRes];
          if(gunzip)stages.push(gunzip);
          if(rewriteStreamUrls)stages.push(new StreamRewrite(rewriter));
          if(rewriteManifestPaths)stages.push(new M3u8RootPathRewrite(found.prefix,base.pathname));
          // pipeline (inside deliver) tears every stage down together if the decoder hits a mislabeled
          // body, so a bad response fails cleanly instead of stalling.
          deliver(...stages);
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
