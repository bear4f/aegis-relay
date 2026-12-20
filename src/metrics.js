import { Transform } from 'node:stream';
import { performance } from 'node:perf_hooks';

const monthKey = () => new Date().toISOString().slice(0, 7);
const dayKey = () => new Date().toISOString().slice(0, 10);
// How long a distinct viewer (IP + device) is remembered, and the per-node cap. Bounded so the
// encrypted store and the telemetry payload stay small even for a heavily shared node.
const VIEWER_TTL_MS = 30 * 24 * 3600 * 1000;
const VIEWER_CAP = 200;
const clip = (value, max = 80) => String(value || '').replace(/[\r\n\0]/g, '').trim().slice(0, max);
// One entry per distinct viewer: repeated requests from the same IP+device fold into it (updating
// lastSeen/hits) instead of piling up, so the list stays a roster of who is using the node.
function viewerKey(info) { return `${info.ip}\0${info.deviceId || info.deviceName || info.ua || ''} ${info.channelId || 'default'}`.slice(0, 220); }
export function summarizeViewers(viewers, limit = 200) {
  const entries = Object.values(viewers || {});
  const ips = new Set(), devices = new Set();
  // Device identity for the alert is deviceId → deviceName → UA. Deliberately NOT the IP: falling back
  // to IP would let one viewer's dynamic IP inflate the device count and cause false "被分发" alarms.
  for (const v of entries) { if (v.ip) ips.add(v.ip); const d = v.deviceId || v.deviceName || v.ua; if (d) devices.add(d); }
  const recent = entries.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)).slice(0, limit)
    .map(v => ({ ip: v.ip, deviceName: v.deviceName || '', client: v.client || '', deviceId: v.deviceId || '', ua: v.ua || '', channelId: v.channelId || 'default', firstSeen: v.firstSeen || v.lastSeen || 0, lastSeen: v.lastSeen || 0, hits: v.hits || 0 }));
  return { distinctIps: ips.size, distinctDevices: devices.size, viewers: recent };
}

// Playback quality, kept in memory only (never persisted): how fast playback starts (TTFB, from the
// request arriving to the response headers leaving the relay), the 1-second instantaneous rate, the
// day's peak 1-second rate and the average delivered rate of recent streams. Sampling runs on a 1 s
// timer that only exists while bytes are moving, so the per-chunk streaming path gains nothing but a
// plain addition.
const TTFB_SAMPLES = 64, STREAM_SAMPLES = 32, STREAM_MIN_BYTES = 1024 * 1024, STREAM_MIN_MS = 1000, SAMPLE_MS = 1000;
const mbps = (bytes, ms) => ms > 0 ? Math.round(bytes * 8 / ms / 100) / 10 : 0; // bytes per ms -> Mbps, 0.1 precision
function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
}
function pushRing(list, value, cap) { list.push(value); if (list.length > cap) list.shift(); }
function newPerf() { return { ttfb: [], streams: [], connect: [], wait: [], first: [], warm: [], currentMbps: 0, peakMbps: 0, peakAt: 0, pending: 0, unsettled: null, settled: [] }; }
// Rate samples are settled one tick late so a request the player abandons within its first seconds
// (players probe the file head and tail and seek before playing) can take its bytes back out first:
// those bytes only filled socket buffers between the relay and the viewer and were never watched,
// yet counted as sent they showed several times the viewer's real line speed.
const ABORT_RETRACT_MS = 3000, CURRENT_WINDOW = 1, PEAK_WINDOW = 3, SETTLED_KEEP = 6;
function perfView(perf) {
  const avg = perf.streams.length ? Math.round(perf.streams.reduce((sum, value) => sum + value, 0) / perf.streams.length * 10) / 10 : 0;
  return { ttfbP50: percentile(perf.ttfb, 0.5), ttfbP90: percentile(perf.ttfb, 0.9), ttfbSamples: perf.ttfb.length, currentMbps: perf.currentMbps, peakMbps: perf.peakMbps, peakAt: perf.peakAt, avgMbps: avg, avgSamples: perf.streams.length,
    connectP50: percentile(perf.connect, 0.5), waitP50: percentile(perf.wait, 0.5), firstP50: percentile(perf.first, 0.5), phaseSamples: perf.connect.length,
    warmRate: perf.warm.length ? Math.round(perf.warm.reduce((n, hit) => n + hit, 0) / perf.warm.length * 100) : 0, warmSamples: perf.warm.length };
}

export class ThrottleTransform extends Transform {
  constructor(bytesPerSecond = 0,onBytes=null) { super(); this.rate=bytesPerSecond; this.onBytes=typeof onBytes==='function'?onBytes:null;this.next=Date.now(); this.bytes=0; this.timer=null; }
  _transform(chunk, encoding, callback) {
    this.bytes+=chunk.length;this.onBytes?.(chunk.length);
    if(!this.rate){this.push(chunk);return callback();}
    const now=Date.now(), wait=Math.max(0,this.next-now); this.next=Math.max(now,this.next)+(chunk.length/this.rate)*1000;
    // Pushing after the stream was torn down (client aborted a rate-limited stream) throws.
    this.timer=setTimeout(()=>{this.timer=null;if(this.destroyed)return callback();this.push(chunk);callback()},wait);
  }
  _destroy(error, callback) { if(this.timer){clearTimeout(this.timer);this.timer=null;} callback(error); }
}

export class Metrics {
  constructor(store) {
    this.store=store; this.active=new Map(); this.listeners=new Set(); this.currentDay='';
    this.perf=new Map(); this.totalPerf=newPerf(); this.sampler=null;
    store.data.metrics ||= { startedAt:new Date().toISOString(), routes:{}, daily:{} };
    this.refreshDay();
  }
  refreshDay() {
    const key=dayKey();
    if(key===this.currentDay)return key;
    this.currentDay=key;
    const daily=this.store.data.metrics.daily;
    daily[key]??=0;
    // The peak is "today's peak": start a fresh one with the UTC day.
    for(const perf of [this.totalPerf,...this.perf.values()]){perf.peakMbps=0;perf.peakAt=0;}
    for(const old of Object.keys(daily).sort().slice(0,-31))delete daily[old];
    return key;
  }
  route(route) {
    this.refreshDay();
    const all=this.store.data.metrics.routes, id=route.id||route.alias;
    all[id] ||= { requests:0, playbackRequests:0, errors:0, bytesIn:0, bytesOut:0, month:monthKey(), monthBytes:0, lastRequest:null, lastStatus:null };
    const s=all[id]; if(s.month!==monthKey()){s.month=monthKey();s.monthBytes=0;} return s;
  }
  canServe(route) { const quota=Number(route.monthlyQuotaGB||0)*1024**3; return !quota || this.route(route).monthBytes<quota; }
  // Record who is using a node: fold repeated requests from the same IP+device into one entry. Called
  // once per identifiable request (not per media chunk), so a plain map upsert with an occasional
  // bounded prune keeps it off the hot streaming loop.
  recordAccess(route, info) {
    if (!info || !info.ip) return;
    const s = this.route(route); s.viewers ||= {};
    const key = viewerKey(info), now = Date.now(), existing = s.viewers[key];
    if (existing) { existing.lastSeen = now; existing.hits = (existing.hits || 0) + 1; if (info.deviceName && !existing.deviceName) existing.deviceName = info.deviceName; if (info.client && !existing.client) existing.client = info.client; if (info.deviceId && !existing.deviceId) existing.deviceId = info.deviceId; }
    else s.viewers[key] = { ip: info.ip, deviceName: info.deviceName || '', client: info.client || '', deviceId: info.deviceId || '', ua: info.ua || '', channelId: info.channelId || 'default', firstSeen: now, lastSeen: now, hits: 1 };
    const keys = Object.keys(s.viewers);
    if (keys.length > VIEWER_CAP + 32) { // amortized prune: drop expired, then trim oldest to the cap
      const cutoff = now - VIEWER_TTL_MS;
      for (const k of keys) if ((s.viewers[k].lastSeen || 0) < cutoff) delete s.viewers[k];
      const left = Object.keys(s.viewers);
      if (left.length > VIEWER_CAP) for (const k of left.sort((a, b) => (s.viewers[b].lastSeen || 0) - (s.viewers[a].lastSeen || 0)).slice(VIEWER_CAP)) delete s.viewers[k];
    }
  }
  pruneViewers(s) { if (!s.viewers) return; const cutoff = Date.now() - VIEWER_TTL_MS; for (const k of Object.keys(s.viewers)) if ((s.viewers[k].lastSeen || 0) < cutoff) delete s.viewers[k]; }
  perfFor(id){let perf=this.perf.get(id);if(!perf){perf=newPerf();this.perf.set(id,perf);}return perf;}
  // One tick per second while traffic flows. Each tick closes the bytes counted since the previous
  // one into an unsettled sample and settles the sample before it; the shown rate averages the last
  // CURRENT_WINDOW settled seconds and the peak is the best PEAK_WINDOW-second average, so a burst
  // that only filled buffers cannot pose as line speed. The timer stops once everything is idle.
  ensureSampler(){
    if(this.sampler)return;
    // Bytes counted while no sampler ran (API traffic between plays) belong to no second; drop them.
    for(const perf of [this.totalPerf,...this.perf.values()]){perf.pending=0;perf.unsettled=null;perf.settled=[];}
    // Divide by the time that really passed: a tick delayed by a busy event loop used to credit
    // several seconds of bytes to one second and report a peak far above the line's real speed.
    this.lastSampleAt=Date.now();
    this.sampler=setInterval(()=>{const now=Date.now(),elapsed=Math.max(SAMPLE_MS/2,now-(this.lastSampleAt||now-SAMPLE_MS));this.lastSampleAt=now;this.sample(elapsed)},SAMPLE_MS);this.sampler.unref?.();
  }
  sample(elapsedMs){
    const routes=this.store.data.metrics.routes,now=Date.now();let moving=false;this.tickNo=(this.tickNo||0)+1;
    const tick=perf=>{
      if(perf.unsettled){perf.settled.push(mbps(Math.max(0,perf.unsettled.bytes),perf.unsettled.ms));if(perf.settled.length>SETTLED_KEEP)perf.settled.shift();}
      const busy=perf.pending>0||(perf.unsettled?.bytes||0)>0;
      perf.unsettled={bytes:perf.pending,ms:elapsedMs};perf.pending=0;
      const mean=n=>{const list=perf.settled.slice(-n);return list.length?Math.round(list.reduce((a,b)=>a+b,0)/list.length*10)/10:0;};
      perf.currentMbps=mean(CURRENT_WINDOW);
      if(perf.settled.length>=Math.min(PEAK_WINDOW,2)){const peak=mean(PEAK_WINDOW);if(peak>perf.peakMbps){perf.peakMbps=peak;perf.peakAt=now;}}
      return busy;
    };
    for(const [id,perf] of this.perf){if(!routes[id]){this.perf.delete(id);continue;}if(tick(perf)||this.active.get(id))moving=true;}
    if(tick(this.totalPerf))moving=true;
    if(!moving){clearInterval(this.sampler);this.sampler=null;for(const perf of [this.totalPerf,...this.perf.values()]){perf.currentMbps=0;perf.pending=0;perf.unsettled=null;perf.settled=[];}}
  }
  begin(route,{playback=false,bytesIn=0}={}) {
    const s=this.route(route), id=route.id||route.alias; s.requests++; if(playback)s.playbackRequests++; s.bytesIn+=Number(bytesIn)||0; s.lastRequest=new Date().toISOString(); this.active.set(id,(this.active.get(id)||0)+1);
    let started=0,streamBytes=0;
    const perf=this.perfFor(id),total=this.totalPerf,born=performance.now();
    // Bytes this request added in the current tick (cur) and the previous one (prev): what an early
    // abort can still take back out of the not-yet-settled rate samples.
    let tickSeen=this.tickNo||0,cur=0,prev=0;
    if(playback){started=born;this.ensureSampler();}
    // This callback runs once per network chunk on unlimited media streams. Keep it to plain
    // additions: Date construction, sorting and timer checks here noticeably reduce peak relay
    // throughput. refreshDay() is driven by begin()/snapshot(), so the dashboard still rolls the
    // UTC day while a long stream remains open without putting clock work in the hot loop.
    const roll=()=>{const t=this.tickNo||0;if(t!==tickSeen){prev=t===tickSeen+1?cur:0;cur=0;tickSeen=t;}};
    const addBytes=bytes=>{const amount=Math.max(0,Number(bytes)||0);if(!amount)return;s.bytesOut+=amount;s.monthBytes+=amount;streamBytes+=amount;this.store.data.metrics.daily[this.currentDay]+=amount;perf.pending+=amount;total.pending+=amount;if(tickSeen!==this.tickNo)roll();cur+=amount;};
    let done=false,headersAt=0;
    const finish=(status=500,bytesOut=0,error=false)=>{
      if(done)return;done=true;addBytes(bytesOut);s.lastStatus=status;if(error||status>=500)s.errors++;this.active.set(id,Math.max(0,(this.active.get(id)||1)-1));
      // Average rate counts only real streams (>=1 MiB over >=1 s) so API-sized bodies do not skew it.
      if(playback&&headersAt&&streamBytes>=STREAM_MIN_BYTES){const ms=performance.now()-headersAt;if(ms>=STREAM_MIN_MS){const rate=mbps(streamBytes,ms);pushRing(this.perfFor(id).streams,rate,STREAM_SAMPLES);pushRing(this.totalPerf.streams,rate,STREAM_SAMPLES);}}
      this.emit();
    };
    finish.addBytes=addBytes;
    // The viewer left before the response finished. Early on, what was "sent" is mostly sitting in
    // socket buffers: take it back out of the rate (traffic totals keep it; it did leave the origin).
    finish.clientAborted=()=>{if(performance.now()-born>ABORT_RETRACT_MS)return;roll();
      for(const p of [perf,total]){const fromPending=Math.min(p.pending,cur);p.pending-=fromPending;if(p.unsettled)p.unsettled.bytes=Math.max(0,p.unsettled.bytes-(prev+cur-fromPending));}
      cur=0;prev=0;};
    // Called by the proxy when a successful playback response's headers go out to the player.
    finish.firstByte=()=>{if(!playback||headersAt)return;headersAt=performance.now();const ms=headersAt-started;pushRing(this.perfFor(id).ttfb,ms,TTFB_SAMPLES);pushRing(this.totalPerf.ttfb,ms,TTFB_SAMPLES);};
    // Called once per successful playback start with its three phases (ms) and whether the origin
    // socket came warm out of the pool (the pre-warm hit rate).
    finish.phases=({connect=0,wait=0,first=0,warm=false}={})=>{if(!playback||finish.phased)return;finish.phased=true;
      for(const perf of [this.perfFor(id),this.totalPerf]){pushRing(perf.connect,Math.max(0,connect),TTFB_SAMPLES);pushRing(perf.wait,Math.max(0,wait),TTFB_SAMPLES);pushRing(perf.first,Math.max(0,first),TTFB_SAMPLES);pushRing(perf.warm,warm?1:0,TTFB_SAMPLES);}};
    return finish;
  }
  snapshot(routes) {
    this.refreshDay();
    const items=routes.map(r=>{const s=this.route(r);this.pruneViewers(s);const{viewers,...rest}=s;return{id:r.id,alias:r.alias,name:r.name,enabled:r.enabled,active:this.active.get(r.id||r.alias)||0,...rest,...summarizeViewers(viewers),...perfView(this.perf.get(r.id||r.alias)||newPerf()),quotaBytes:Number(r.monthlyQuotaGB||0)*1024**3,speedLimitMbps:Number(r.speedLimitMbps||0)}});
    return { startedAt:this.store.data.metrics.startedAt, totalRequests:items.reduce((n,x)=>n+x.requests,0), totalBytes:items.reduce((n,x)=>n+x.bytesOut,0), active:items.reduce((n,x)=>n+x.active,0), running:routes.filter(r=>r.enabled).length, perf:perfView(this.totalPerf), nodes:items, daily:this.store.data.metrics.daily };
  }
  // Counters for a deleted node are dead weight in memory and in every encrypted store write.
  drop(routeId){delete this.store.data.metrics.routes[routeId];this.active.delete(routeId);this.perf.delete(routeId)}
  retainOnly(routeIds){const keep=new Set(routeIds);for(const id of Object.keys(this.store.data.metrics.routes))if(!keep.has(id))this.drop(id)}
  subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn)}
  emit(){for(const fn of this.listeners)fn()}
}
