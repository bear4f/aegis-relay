// Continuing a broken video without the player noticing: when a response may be resumed, whether the
// next one is the same file, and how the bytes are passed on.
import { relayCounters } from './upstream-pool.js';

// Byte-addressable media can be resumed safely. Do not leave the player frozen for the previous
// 30-second window after an origin has stopped producing bytes — but on-the-fly transcode legitimately
// pauses for several seconds while it renders ahead, so the watchdog must be slower than a transcode
// gap or it churns needless reconnects mid-play.
export const MEDIA_STALL_TIMEOUT_MS=15_000;
// A viewer that stops reading (paused, half-open connection) holds an upstream socket and a pool slot.
// Bound that wait; the player simply reconnects when it resumes.
export const MEDIA_DRAIN_TIMEOUT_MS=300_000;
// Consecutive resume attempts allowed *without meaningful forward progress*. The budget is refunded
// only after the stream advances at least MEDIA_RESUME_PROGRESS_BYTES (see deliverResumable), so a long
// movie tolerates unlimited real hiccups while an origin that trickles a few bytes per socket cannot
// spin the resume loop forever.
export const MEDIA_RESUME_ATTEMPTS=3;
export const MEDIA_RESUME_PROGRESS_BYTES=512*1024;
// Absolute safety rails independent of progress, all scoped to a single client playback request: bound
// the resume frequency and the lifetime total so even an origin advancing >512 KiB each time cannot
// reopen sockets without limit.
export const MEDIA_RESUME_PER_MINUTE=8;
export const MEDIA_RESUME_TOTAL_CAP=48;
// An origin that cannot be reached at all (restarting, a dropped route) is asked again after these
// pauses for up to MEDIA_OUTAGE_MS, which a player's own buffer usually covers. Trying three times
// within a few milliseconds, as before, ended the film for a two-second restart.
export const MEDIA_OUTAGE_BACKOFF_MS=[500,1000,2000,4000];
export const MEDIA_OUTAGE_MS=25_000;
// How much of what was already sent is compared before another address continues the same file.
export const RESUME_TAIL_BYTES=64*1024;
function contentRange(value) {
  const match=/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value||'').trim());
  if(!match)return null;
  const start=Number(match[1]),end=Number(match[2]),total=match[3]==='*'?null:Number(match[3]);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start||total!==null&&(!Number.isSafeInteger(total)||total<=end))return null;
  return {start,end,total};
}

// A response can be resumed invisibly only when its exact remaining byte interval is known. We keep
// the original downstream headers/status and append validated 206 bodies behind them.
export function mediaResumePlan(method,status,headers) {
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

export function compatibleResume(status,headers,plan,next,same=true) {
  const range=contentRange(headers['content-range']),length=Number(headers['content-length']);
  if(status!==206||!range||range.start!==next||range.end>plan.end||!Number.isSafeInteger(length)||length!==range.end-range.start+1)return false;
  // Another address may label the same file differently; there the size and the bytes decide.
  if(!same)return plan.total!==null&&range.total===plan.total;
  if(plan.validator){const current=String(headers.etag||headers['last-modified']||'');if(current&&current!==plan.validator)return false;}
  return true;
}

// Reads the first bytes of another address's answer and compares them with the last ones the viewer got.
export async function continuesWith(source,tail) {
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

export const pause=(ms,res)=>new Promise(resolve=>{const done=()=>{clearTimeout(timer);res.off('close',done);resolve()},timer=setTimeout(done,ms);res.once('close',done)});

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
export async function pumpMedia(source,res,onBytes,stall,limits=[],waiting=()=>{}) {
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
