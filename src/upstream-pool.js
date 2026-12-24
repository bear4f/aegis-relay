// Connections to upstreams: the two socket pools, TLS session reuse, and the warm spares that let
// playback and seeks start without a handshake.
import http from 'node:http';
import https from 'node:https';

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
export const httpAgent = new http.Agent(API_AGENT_OPTIONS);
export const httpsAgent = new https.Agent(API_AGENT_OPTIONS);
export const httpMediaAgent = new http.Agent(MEDIA_AGENT_OPTIONS);
export const httpsMediaAgent = new https.Agent(MEDIA_AGENT_OPTIONS);
// Plain integer counters, read with every heartbeat so a slow start or a stall can be traced to its
// cause (stale pooled sockets, resumes, breaker trips, stuck clients) instead of guessed at.
export const relayCounters={probationHeaders:0,staleRetries:0,sameRetries:0,resumeAttempts:0,lineSwitches:0,resumeExhausted:0,pipelineStalls:0,drainTimeouts:0,circuitOpens:0};
// Clean media sockets still resume the cached TLS session, avoiding a full handshake without
// reintroducing unsafe HTTP connection reuse. API traffic and every completed HTTPS media request
// feed this cache.
const TLS_SESSION_MAX=1024;
export const tlsSessions=new Map();
export function tlsSessionKey(target){ return `${target.hostname}\0${target.port||'443'}`; }
export function rememberTlsSession(key,session){ if(!key||!session)return; tlsSessions.delete(key); tlsSessions.set(key,session); if(tlsSessions.size>TLS_SESSION_MAX)tlsSessions.delete(tlsSessions.keys().next().value); }
export function clearTlsSessions(){ tlsSessions.clear(); }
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
export const warmState=new Map();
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
export function warmMediaSocket(options,basePath,userAgent,want=1,refresh=false){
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
export function trackActiveStream(options,basePath,userAgent){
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
