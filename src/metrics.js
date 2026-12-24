import { Transform } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { roundRate } from './rate-history.js';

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
const TTFB_SAMPLES = 64, STREAM_SAMPLES = 32, STREAM_MIN_BYTES = 1024 * 1024, STREAM_MIN_MS = 1000, SAMPLE_MS = 1000, IDLE_MS = 5_000, STOP_GRACE_MS = 1200;
const mbps = (bytes, ms) => ms > 0 ? roundRate(bytes * 8 / ms / 1000) : 0; // bytes per ms -> Mbps
function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
}
function pushRing(list, value, cap) { list.push(value); if (list.length > cap) list.shift(); }
function newPerf() { return { ttfb: [], streams: [], connect: [], wait: [], first: [], warm: [], currentMbps: 0, peakMbps: 0, peakAt: 0, pending: 0, samples: [], gap: 0, quiet: 0, steady: 0, fresh: 0 }; }
// Many players read in bursts: a few megabytes, then nothing for some seconds until their buffer has
// room, often as a new request each time. Second by second that reads as a spike between zeros while
// the film plays on. So the length of those silences is learned (`gap`), and while they keep to it the
// live rate is the average over them. Steady streams have no gap and stay on the last second.
// A trickle below QUIET_MBPS (progress reports, a live socket) does not break such a silence.
const GAP_MAX = 10, STEADY_TICKS = 4, QUIET_MBPS = 0.05;
const learnGap = (perf, ticks) => { perf.gap = Math.min(GAP_MAX, Math.max(ticks, perf.gap - 1)); };
function liveRate(perf) {
  // Only samples since the last stop count, so a stopped film never lingers in an average.
  const samples = perf.fresh > 0 ? perf.samples.slice(-perf.fresh) : [], last = samples.at(-1) || 0;
  if (last >= QUIET_MBPS) {
    if (perf.quiet && perf.quiet <= GAP_MAX) learnGap(perf, perf.quiet);
    perf.steady = perf.quiet ? 1 : perf.steady + 1; perf.quiet = 0;
    if (perf.steady >= STEADY_TICKS) perf.gap = 0;
  } else { if (perf.gap || samples.some(v => v >= QUIET_MBPS)) perf.quiet++; perf.steady = 0; } // waiting for the first byte is no silence
  if (!perf.gap) return last;
  if (perf.quiet > perf.gap + 1) { perf.gap = 0; return last; }
  const cycle = perf.gap + 1, list = samples.slice(-cycle * 2);
  return list.reduce((a, b) => a + b, 0) / Math.max(cycle, list.length);
}

// The live rate counts bytes the viewer actually receives, not bytes the relay hands to its socket.
// When a response starts, the relay fills every buffer between it and the viewer (its own socket,
// Nginx, the kernel) within milliseconds; that fill is the pipe's stock. It reaches the viewer only
// if the response completes. Players constantly abandon responses (they probe the head and tail,
// seek, and many read in chunks), and an abandoned stock was never watched, yet counted as sent it
// showed several times the viewer's real speed.
//
// So until a response is measured, one pipe-full of what it wrote is held back and the rest is
// credited each second. Once it has run DECIDE_MS, the write rate over its latest stretch is the
// viewer's own pace and stock = written - pace x age; the credit is trued up to written - stock and
// later bytes count as written. The stock is credited if the response completes and dropped if it is
// abandoned. Measured stocks teach the machine's pipe size, used for responses not yet measured.
// Traffic totals always count every byte.
const PEAK_WINDOW = 3, PEAK_LAG = 2, SAMPLES_KEEP = 8, SAMPLES_HOLD = 24, DECIDE_MS = 1200, MARK_AFTER_MS = 300, DEFAULT_PIPE_BYTES = 4 * 1024 * 1024, MAX_PIPE_BYTES = 16 * 1024 * 1024, RESUME_WINDOW_MS = 15_000, REVIVE_TICKS = 5;
// Book `bytes` (negative takes back) over the last `seconds` of a perf. A response's provisional
// credit lands in the seconds it was running, so its true-up re-levels those seconds: their total
// plus the correction is shared evenly between them and the second now accumulating. That keeps a
// late correction from showing as a one-second spike or a drop to zero.
function spread(perf,bytes,seconds){
  const past=Math.min(Math.max(0,Math.round(seconds)-1),perf.samples.length);
  if(!past){perf.pending=Math.max(0,perf.pending+bytes);return;}
  const from=perf.samples.length-past;
  let total=perf.pending+bytes;for(let i=from;i<perf.samples.length;i++)total+=perf.samples[i]*1e6/8;
  const each=Math.max(0,total)/(past+1);
  for(let i=from;i<perf.samples.length;i++)perf.samples[i]=mbps(each,1000);
  perf.pending=each;
}
function perfView(perf) {
  const avg = perf.streams.length ? Math.round(perf.streams.reduce((sum, value) => sum + value, 0) / perf.streams.length * 10) / 10 : 0;
  return { ttfbP50: percentile(perf.ttfb, 0.5), ttfbP90: percentile(perf.ttfb, 0.9), ttfbSamples: perf.ttfb.length, currentMbps: perf.currentMbps, peakMbps: perf.peakMbps, peakAt: perf.peakAt, avgMbps: avg, avgSamples: perf.streams.length,
    connectP50: percentile(perf.connect, 0.5), waitP50: percentile(perf.wait, 0.5), firstP50: percentile(perf.first, 0.5), phaseSamples: perf.connect.length,
    warmRate: perf.warm.length ? Math.round(perf.warm.reduce((n, hit) => n + hit, 0) / perf.warm.length * 100) : 0, warmSamples: perf.warm.length };
}

export class ThrottleTransform extends Transform {
  constructor(bytesPerSecond = 0,onBytes=null,waiting=null) { super(); this.waiting=waiting; this.rate=bytesPerSecond; this.onBytes=typeof onBytes==='function'?onBytes:null;this.next=Date.now(); this.bytes=0; this.timer=null; }
  _transform(chunk, encoding, callback) {
    this.bytes+=chunk.length;this.onBytes?.(chunk.length);
    if(!this.rate){this.push(chunk);return callback();}
    const now=Date.now(), wait=Math.max(0,this.next-now); this.next=Math.max(now,this.next)+(chunk.length/this.rate)*1000;
    // Pushing after the stream was torn down (client aborted a rate-limited stream) throws.
    if(wait)this.waiting?.('cap');
    this.timer=setTimeout(()=>{this.timer=null;if(wait)this.waiting?.('up');if(this.destroyed)return callback();this.push(chunk);callback()},wait);
  }
  _destroy(error, callback) { if(this.timer){clearTimeout(this.timer);this.timer=null;} callback(error); }
}

// What a stream's speed depends on, from what the relay spent the last seconds waiting for: bytes from
// the origin (up), a speed limit (cap), or the viewer's side. The viewer's side is its line, unless the
// stream has shown it can go much faster: then the player has enough buffered and only tops it up.
const WINDOW_KEEP=0.85,LIMIT_AFTER_MS=3000;
const newWait=t=>({who:'up',since:t,up:0,down:0,cap:0,bytes:0,ms:0,best:0});
function bookWait(w,t){w[w.who]+=t-w.since;w.since=t;}
export function streamLimit(w,ageMs){
  if(ageMs<LIMIT_AFTER_MS||!w.ms)return'';
  if(w.up>=w.down&&w.up>=w.cap)return'up';
  if(w.cap>=w.down)return'cap';
  return w.bytes/w.ms*3<=w.best?'full':'line';
}

export class Metrics {
  constructor(store,{clock=()=>performance.now()}={}) {
    this.clock=clock;
    this.store=store; this.active=new Map(); this.listeners=new Set(); this.tickListeners=new Set(); this.currentDay='';
    this.perf=new Map(); this.totalPerf=newPerf(); this.sampler=null; this.holding=new Set(); this.inflight=new Set(); this.streams=new Map(); this.streamTotal=0; this.abandoned=[]; this.closedAt=new Map(); this.lastClose=0; this.zeroed=new Set(); this.stopTimer=null; this.tickNo=0;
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
  // Everything sent to viewers counts, API answers and images included, so the sampler also starts
  // with the first byte outside playback. One tick per second while traffic flows: the bytes credited since the last tick are the live
  // rate, and the peak is the best PEAK_WINDOW-second average. The timer stops once everything is idle.
  ensureSampler(){
    if(this.sampler)return;
    for(const perf of [this.totalPerf,...this.perf.values()]){perf.pending=0;perf.samples=[];perf.fresh=0;}
    // Divide by the time that really passed: a tick delayed by a busy event loop used to credit
    // several seconds of bytes to one second and report a peak far above the line's real speed.
    this.lastSampleAt=Date.now();
    this.sampler=setInterval(()=>{const now=Date.now(),elapsed=Math.max(SAMPLE_MS/2,now-(this.lastSampleAt||now-SAMPLE_MS));this.lastSampleAt=now;this.sample(elapsed)},SAMPLE_MS);this.sampler.unref?.();
  }
  sample(elapsedMs){
    const routes=this.store.data.metrics.routes,now=Date.now();let moving=false;
    // Responses that wrote without pushback for a whole tick are keeping up: credit what they wrote.
    const t=this.clock(),pipe=this.pipeBytes??DEFAULT_PIPE_BYTES;
    for(const st of this.holding){
      const age=t-st.born;
      if(age>=DECIDE_MS&&st.mark){
        const pace=(st.written-st.mark.bytes)/Math.max(1,t-st.mark.at),stock=Math.min(st.written,Math.max(0,st.written-pace*age));
        {const learned=Math.min(stock,MAX_PIPE_BYTES);this.pipeBytes=this.pipeBytes===undefined?learned:this.pipeBytes*0.8+learned*0.2;}st.stock=stock;st.decided=true;st.settle(st.written-stock,age/1000);this.holding.delete(st);
      }else{
        if(age>=MARK_AFTER_MS)st.mark={at:t,bytes:st.written};
        // Until measured, assume one learned pipe-full is stock and credit the rest as it arrives.
        st.settle(Math.max(st.credited,st.written-pipe));
      }
    }
    // A request is idle once a whole IDLE_MS passes without a byte: a paused or stopped player that
    // still holds its socket open, as opposed to one that is actually streaming.
    for(const st of this.inflight){
      if(st.playback)moving=true;
      const w=st.wait,age=t-st.born;bookWait(w,t);for(const k of ['up','down','cap','bytes','ms'])w[k]*=WINDOW_KEEP;w.ms+=elapsedMs;w.bytes+=st.written-st.seen;
      if(age>=1000)w.best=Math.max(w.best,(st.written-pipe)/age);
      const grew=st.written-st.seen;if(grew){st.seen=st.written;st.last=now;}
      // A stream retired by a stop report that keeps pulling, tick after tick and past anything the
      // buffers could still be soaking up, is being watched (another player behind the same address,
      // or a player that reports a stop on seek): count it again.
      if(st.stopped){st.pulls=grew>=65536?(st.pulls||0)+1:0;
        if(st.pulls>=REVIVE_TICKS&&st.written-st.stoppedAt>=Math.max(DEFAULT_PIPE_BYTES,pipe)){st.stopped=false;this.count(st);}}
    }
    this.tickNo=(this.tickNo||0)+1;
    const tick=perf=>{
      const busy=perf.pending>0;perf.samples.push(mbps(perf.pending,elapsedMs));perf.pending=0;perf.fresh++;
      if(perf.samples.length>SAMPLES_HOLD)perf.samples.shift();
      perf.currentMbps=roundRate(liveRate(perf));
      const peakAt=end=>{const list=perf.samples.slice(Math.max(0,end-PEAK_WINDOW),end);return Math.round(list.reduce((a,b)=>a+b,0)/list.length*10)/10;};
      // The peak looks PEAK_LAG seconds back: by then the responses of those seconds have been
      // measured and their provisional credit trued up, so a guess can never become the record.
      const end=perf.samples.length-PEAK_LAG;if(end>=2){const peak=peakAt(end);if(peak>perf.peakMbps){perf.peakMbps=peak;perf.peakAt=now-PEAK_LAG*SAMPLE_MS;}}
      return busy||perf.gap>0;
    };
    for(const [id,perf] of this.perf){if(!routes[id]){this.perf.delete(id);continue;}if(tick(perf))moving=true;}
    if(tick(this.totalPerf))moving=true;
    this.zeroStopped();
    if(this.holding.size)moving=true;
    if(!moving){clearInterval(this.sampler);this.sampler=null;for(const perf of [this.totalPerf,...this.perf.values()]){
      for(let end=Math.max(2,perf.samples.length-PEAK_LAG+1);end<=perf.samples.length;end++){const list=perf.samples.slice(Math.max(0,end-PEAK_WINDOW),end),peak=Math.round(list.reduce((a,b)=>a+b,0)/list.length*10)/10;if(peak>perf.peakMbps){perf.peakMbps=peak;perf.peakAt=now;}}
      perf.currentMbps=0;perf.pending=0;perf.samples=[];perf.quiet=0;perf.steady=0;perf.fresh=0;}}
    // Live-rate listeners hear every tick, including the last one that drops the rate to zero.
    for(const fn of this.tickListeners){try{fn()}catch{}}
  }
  begin(route,{playback=false,bytesIn=0,viewer=null,resource='',offset=0}={}) {
    const s=this.route(route), id=route.id||route.alias; s.requests++; if(playback)s.playbackRequests++; s.bytesIn+=Number(bytesIn)||0; s.lastRequest=new Date().toISOString(); this.active.set(id,(this.active.get(id)||0)+1);
    let started=0,streamBytes=0;
    const perf=this.perfFor(id),total=this.totalPerf;
    // written/credited: bytes this response sent and how many of them the live rate has counted;
    // stock: measured pipe fill, credited only if the response completes.
    const st={born:this.clock(),written:0,credited:0,mark:null,stock:0,decided:false,closed:false,
      // Move this response's credited total to `target`, taking bytes back if it was over-credited.
      settle:(target,seconds=1)=>{const delta=target-st.credited;st.credited=target;if(delta)for(const p of [perf,total])spread(p,delta,seconds);}};
    st.node=route.alias||id;st.routeId=id;st.playback=playback;st.device=viewer?.device||'';st.ip=viewer?.ip||'';st.bornAt=Date.now();st.last=st.bornAt;st.seen=0;
    st.key=resource?`${id} ${st.device||st.ip} ${resource}`:'';st.offset=Number(offset)||0;st.counted=false;st.wait=newWait(st.born);
    this.holding.add(st);this.inflight.add(st);started=performance.now();
    if(playback){this.count(st);this.ensureSampler();if(st.key)this.continued(st);}
    // This callback runs once per network chunk on unlimited media streams. Keep it to plain
    // additions: Date construction, sorting and timer checks here noticeably reduce peak relay
    // throughput. refreshDay() is driven by begin()/snapshot(), so the dashboard still rolls the
    // UTC day while a long stream remains open without putting clock work in the hot loop.
    const addBytes=bytes=>{const amount=Math.max(0,Number(bytes)||0);if(!amount)return;if(!this.sampler)this.ensureSampler();s.bytesOut+=amount;s.monthBytes+=amount;streamBytes+=amount;this.store.data.metrics.daily[this.currentDay]+=amount;
      st.written+=amount;if(st.decided){st.credited+=amount;if(!st.stopped){perf.pending+=amount;total.pending+=amount;}}};
    let done=false,headersAt=0;
    const finish=(status=500,bytesOut=0,error=false)=>{
      if(done)return;done=true;addBytes(bytesOut);this.inflight.delete(st);
      // The last stream closing drops the live rate to zero at once and tells listeners right away,
      // rather than at the next tick.
      if(st.counted)this.uncount(st);
      // Completed: the stock drained to the viewer. (An abandoned response is settled by clientAborted.)
      if(!st.aborted){st.settle(st.written);this.holding.delete(st);}
      s.lastStatus=status;if(error||status>=500)s.errors++;this.active.set(id,Math.max(0,(this.active.get(id)||1)-1));
      // Average rate counts only real streams (>=1 MiB over >=1 s) so API-sized bodies do not skew it.
      if(playback&&headersAt&&streamBytes>=STREAM_MIN_BYTES){const ms=performance.now()-headersAt;if(ms>=STREAM_MIN_MS){const rate=mbps(streamBytes,ms);pushRing(this.perfFor(id).streams,rate,STREAM_SAMPLES);pushRing(this.totalPerf.streams,rate,STREAM_SAMPLES);}}
      this.emit();
    };
    finish.addBytes=addBytes;
    finish.waiting=who=>{const w=st.wait;if(w.who===who)return;bookWait(w,this.clock());w.who=who;};
    // The viewer left before the response finished: the stock never reached it. If the close already
    // ran finish() (stream teardown can report first), take back what that credited.
    finish.clientAborted=()=>{if(st.aborted)return;st.aborted=true;this.holding.delete(st);
      st.settle(Math.max(0,st.written-(st.decided?st.stock:(this.pipeBytes??DEFAULT_PIPE_BYTES))));
      if(playback&&st.key&&!st.stopped&&st.written>st.credited){this.abandoned.push(st);if(this.abandoned.length>64)this.abandoned.shift();}};
    // The response turned out to be media although its path did not say so (a front end with its own
    // URLs): count it like any other playback stream, or its bytes would never reach the live rate.
    finish.media=()=>{if(playback||done)return;playback=st.playback=true;s.playbackRequests++;this.count(st);this.ensureSampler();};
    // Called by the proxy when a successful playback response's headers go out to the player.
    finish.firstByte=()=>{if(!playback||headersAt)return;this.pulse();headersAt=performance.now();const ms=headersAt-started;pushRing(this.perfFor(id).ttfb,ms,TTFB_SAMPLES);pushRing(this.totalPerf.ttfb,ms,TTFB_SAMPLES);};
    // Called once per successful playback start with its three phases (ms) and whether the origin
    // socket came warm out of the pool (the pre-warm hit rate).
    finish.phases=({connect=0,wait=0,first=0,warm=false}={})=>{if(!playback||finish.phased)return;finish.phased=true;
      for(const perf of [this.perfFor(id),this.totalPerf]){pushRing(perf.connect,Math.max(0,connect),TTFB_SAMPLES);pushRing(perf.wait,Math.max(0,wait),TTFB_SAMPLES);pushRing(perf.first,Math.max(0,first),TTFB_SAMPLES);pushRing(perf.warm,warm?1:0,TTFB_SAMPLES);}};
    return finish;
  }
  // Bytes a live socket sends to the viewer: too few to matter as traffic, but not nothing.
  tunnel(route){const s=this.route(route),perf=this.perfFor(route.id||route.alias);
    return bytes=>{if(!this.sampler)this.ensureSampler();s.bytesOut+=bytes;s.monthBytes+=bytes;this.store.data.metrics.daily[this.currentDay]+=bytes;perf.pending+=bytes;this.totalPerf.pending+=bytes;};}
  snapshot(routes) {
    this.refreshDay();
    const {by}=this.connections();
    const items=routes.map(r=>{const s=this.route(r);this.pruneViewers(s);const{viewers,...rest}=s;return{id:r.id,alias:r.alias,name:r.name,enabled:r.enabled,active:by.get(r.id||r.alias)?.active||0,idle:by.get(r.id||r.alias)?.idle||0,waiting:by.get(r.id||r.alias)?.waiting||0,...rest,...summarizeViewers(viewers),...perfView(this.perf.get(r.id||r.alias)||newPerf()),quotaBytes:Number(r.monthlyQuotaGB||0)*1024**3,speedLimitMbps:Number(r.speedLimitMbps||0)}});
    return { startedAt:this.store.data.metrics.startedAt, totalRequests:items.reduce((n,x)=>n+x.requests,0), totalBytes:items.reduce((n,x)=>n+x.bytesOut,0), active:items.reduce((n,x)=>n+x.active,0), running:routes.filter(r=>r.enabled).length, perf:perfView(this.totalPerf), nodes:items, inflight:this.inflightList(), daily:this.store.data.metrics.daily };
  }
  // Counters for a deleted node are dead weight in memory and in every encrypted store write.
  drop(routeId){delete this.store.data.metrics.routes[routeId];this.active.delete(routeId);this.perf.delete(routeId);this.zeroed.delete(routeId)}
  retainOnly(routeIds){const keep=new Set(routeIds);for(const id of Object.keys(this.store.data.metrics.routes))if(!keep.has(id))this.drop(id)}
  subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn)}
  // In-flight requests split the way a viewer thinks of them: playback streams (and how many of those
  // have gone quiet) versus API and image requests still being answered.
  connections(now=Date.now()){const by=new Map(),total={active:0,idle:0,waiting:0};
    for(const st of this.inflight){let c=by.get(st.routeId);if(!c){c={active:0,idle:0,waiting:0};by.set(st.routeId,c);}
      if(st.stopped)continue;const key=st.playback?'active':'waiting';c[key]++;total[key]++;if(st.playback&&now-st.last>=IDLE_MS){c.idle++;total.idle++;}}
    return{by,total};}
  // The longest-open requests, for the per-machine connection list (admin only, no addresses).
  inflightList(limit=20,now=Date.now()){return[...this.inflight].sort((a,b)=>a.bornAt-b.bornAt).slice(0,limit).map(st=>({node:String(st.node),kind:st.stopped?'stopped':st.playback?'stream':'request',ageSec:Math.round((now-st.bornAt)/1000),idleSec:Math.round((now-st.last)/1000),bytes:st.written,mbps:st.wait.ms?mbps(st.wait.bytes,st.wait.ms):0,limit:st.playback&&!st.stopped?streamLimit(st.wait,this.clock()-st.born):''}));}
  // Out-of-band notice: a stream opened or closed, so the live view changed before the next tick.
  // A node, or the whole machine, with no playback stream open for STOP_GRACE_MS is not being watched:
  // its live rate reads zero at once, whatever the last partial second held. Once per stop: what the
  // machine sends after that (someone browsing the library) shows again. True if anything changed.
  zeroStopped(){const t=this.clock();let changed=false;
    const zero=(key,perf)=>{if(this.zeroed.has(key))return;this.zeroed.add(key);perf.fresh=0;if(perf.currentMbps){perf.currentMbps=0;changed=true;}};
    for(const [id,perf] of this.perf)if(!this.streams.get(id)&&this.closedAt.has(id)&&t-this.closedAt.get(id)>=STOP_GRACE_MS-50&&!perf.gap)zero(id,perf);
    if(!this.streamTotal&&this.lastClose&&t-this.lastClose>=STOP_GRACE_MS-50&&!this.totalPerf.gap)zero('',this.totalPerf);
    return changed;}
  count(st){st.counted=true;
    // Reopened a few seconds after the last request closed, with no stop reported in between: the
    // player reads piece by piece, and the silence just past is its rhythm.
    const t=this.clock(),between=(open,closed,perf)=>{const s=(t-closed)/1000;if(!open&&closed&&s>=1&&s<=GAP_MAX)learnGap(perf,Math.ceil(s));};
    between(this.streams.get(st.routeId),this.closedAt.get(st.routeId),this.perfFor(st.routeId));between(this.streamTotal,this.lastClose,this.totalPerf);
    this.streams.set(st.routeId,(this.streams.get(st.routeId)||0)+1);this.streamTotal++;clearTimeout(this.stopTimer);}
  // Many players read a film as a run of requests, dropping each after a few megabytes and asking for
  // the next from where they got to. Where the next one starts says exactly how much of the dropped
  // one arrived, so whatever was held back as "still in the buffers" is credited up to that point.
  // A jump beyond what was sent is a seek and proves nothing.
  continued(next){const t=this.clock();this.abandoned=this.abandoned.filter(st=>t-st.born<=RESUME_WINDOW_MS*4&&next.bornAt-st.last<=RESUME_WINDOW_MS);
    for(let i=this.abandoned.length-1;i>=0;i--){const st=this.abandoned[i],got=next.offset-st.offset;
      if(st.key!==next.key||got<=0||got>st.written)continue;
      this.abandoned.splice(i,1);if(got>st.credited)st.settle(got,Math.min(SAMPLES_KEEP,(t-st.born)/1000));return;}}
  // A playback stream stops counting: its socket closed, or its player reported the stop.
  uncount(st){st.counted=false;const id=st.routeId,left=Math.max(0,(this.streams.get(id)||1)-1);this.streams.set(id,left);this.streamTotal=Math.max(0,this.streamTotal-1);
    if(!left){this.closedAt.set(id,this.clock());this.zeroed.delete(id);}
    // Players that fetch chunk by chunk reopen within a fraction of a second; a real stop does not.
    if(!this.streamTotal){this.lastClose=this.clock();this.zeroed.delete('');clearTimeout(this.stopTimer);this.stopTimer=setTimeout(()=>{if(this.zeroStopped())this.pulse()},STOP_GRACE_MS);this.stopTimer.unref?.();}}
  // The player said it stopped (Emby's Sessions/Playing/Stopped). Its open streams on this node stop
  // counting right away, matched by device id, or by address for streams that carry none. Streams
  // younger than two seconds are left alone: that is the next item already starting.
  playbackStopped(route,viewer){if(!viewer)return 0;const id=route.id||route.alias,born=Date.now()-2000;let n=0;
    for(const st of this.inflight){if(!st.counted||st.routeId!==id||st.bornAt>born)continue;
      const same=viewer.device&&st.device?st.device===viewer.device:(!!viewer.ip&&st.ip===viewer.ip);
      if(!same)continue;st.stopped=true;st.stoppedAt=st.written;st.pulls=0;this.uncount(st);n++;}
    // Between two pieces there is no stream to retire, yet the stop is just as real.
    if(this.zeroStoppedNow(id)||n)this.pulse();return n;}
  // After an explicit stop there is no chunk gap to wait out: zero the rates of what no longer plays.
  zeroStoppedNow(id){let changed=false;const perf=this.perf.get(id);
    if(perf&&!this.streams.get(id)){perf.gap=0;perf.fresh=0;this.closedAt.delete(id);}if(!this.streamTotal){this.totalPerf.gap=0;this.totalPerf.fresh=0;this.lastClose=0;}
    if(perf&&!this.streams.get(id)&&perf.currentMbps){perf.currentMbps=0;perf.pending=0;changed=true;}
    if(!this.streamTotal&&this.totalPerf.currentMbps){this.totalPerf.currentMbps=0;this.totalPerf.pending=0;changed=true;}return changed;}
  pulse(){for(const fn of this.tickListeners){try{fn()}catch{}}}
  onTick(fn){this.tickListeners.add(fn);return()=>this.tickListeners.delete(fn)}
  // The few numbers a probe-style live display needs, cheap enough to send every second.
  liveView(){const {by,total}=this.connections(),nodes=[];for(const [id,perf] of this.perf){const c=by.get(id);nodes.push({id,currentMbps:perf.currentMbps,active:c?.active||0,idle:c?.idle||0,waiting:c?.waiting||0});}
    return{totalMbps:this.totalPerf.currentMbps,...total,nodes};}
  emit(){for(const fn of this.listeners)fn()}
}
