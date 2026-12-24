import { cleanNet } from './host-net.js';
import { roundRate } from './rate-history.js';
const MAX_COUNTER=Number.MAX_SAFE_INTEGER;

const counter=value=>{
  const number=Number(value);
  return Number.isFinite(number)&&number>=0?Math.min(MAX_COUNTER,Math.floor(number)):0;
};

// Rates are Mbps; anything non-finite or absurd (>100 Gbps) reads as 0.
const rate=value=>{const number=Number(value);return Number.isFinite(number)&&number>=0&&number<=100_000?roundRate(number):0;};
const PERF_MS_CAP=600_000;
function cleanPerf(item){
  return {
    ttfbP50:Math.min(PERF_MS_CAP,counter(item?.ttfbP50)),ttfbP90:Math.min(PERF_MS_CAP,counter(item?.ttfbP90)),ttfbSamples:Math.min(1000,counter(item?.ttfbSamples)),
    currentMbps:rate(item?.currentMbps),peakMbps:rate(item?.peakMbps),peakAt:counter(item?.peakAt),avgMbps:rate(item?.avgMbps),avgSamples:Math.min(1000,counter(item?.avgSamples)),
    connectP50:Math.min(PERF_MS_CAP,counter(item?.connectP50)),waitP50:Math.min(PERF_MS_CAP,counter(item?.waitP50)),firstP50:Math.min(PERF_MS_CAP,counter(item?.firstP50)),phaseSamples:Math.min(1000,counter(item?.phaseSamples)),
    warmRate:Math.min(100,counter(item?.warmRate)),warmSamples:Math.min(1000,counter(item?.warmSamples))
  };
}
// Merge several perf summaries (one per machine) into one. TTFB and average rate are sample-weighted;
// instantaneous rates add up (machines serve in parallel), and the peak is the best single machine
// (their peaks rarely coincide, so summing them would overstate it).
export function mergePerf(list){
  const items=(Array.isArray(list)?list:[]).filter(Boolean).map(cleanPerf);
  const weighted=(field,weight)=>{const total=items.reduce((n,x)=>n+x[weight],0);return total?items.reduce((n,x)=>n+x[field]*x[weight],0)/total:0;};
  const top=items.reduce((best,x)=>x.peakMbps>(best?.peakMbps||0)?x:best,null);
  return {
    ttfbP50:Math.round(weighted('ttfbP50','ttfbSamples')),ttfbP90:Math.round(weighted('ttfbP90','ttfbSamples')),ttfbSamples:items.reduce((n,x)=>n+x.ttfbSamples,0),
    currentMbps:rate(items.reduce((n,x)=>n+x.currentMbps,0)),peakMbps:top?.peakMbps||0,peakAt:top?.peakAt||0,
    avgMbps:rate(weighted('avgMbps','avgSamples')),avgSamples:items.reduce((n,x)=>n+x.avgSamples,0),
    connectP50:Math.round(weighted('connectP50','phaseSamples')),waitP50:Math.round(weighted('waitP50','phaseSamples')),firstP50:Math.round(weighted('firstP50','phaseSamples')),phaseSamples:items.reduce((n,x)=>n+x.phaseSamples,0),
    warmRate:Math.round(weighted('warmRate','warmSamples')),warmSamples:items.reduce((n,x)=>n+x.warmSamples,0)
  };
}

const cleanText=(value,max=80)=>String(value||'').replace(/[\r\n\0]/g,'').slice(0,max);
// Cap on how many detailed viewer rows an agent ships per node each check-in. The distinct counts are
// computed from the agent's full rolling set, so the badge stays accurate even past this cap.
const VIEWER_REPORT_CAP=50;
function cleanViewers(list){
  const out=[];
  for(const v of Array.isArray(list)?list.slice(0,VIEWER_REPORT_CAP):[]){
    const ip=cleanText(v?.ip,45);if(!ip)continue;
    out.push({ip,deviceName:cleanText(v.deviceName,80),client:cleanText(v.client,80),deviceId:cleanText(v.deviceId,80),ua:cleanText(v.ua,160),channelId:cleanText(v.channelId,40)||'default',firstSeen:counter(v.firstSeen),lastSeen:counter(v.lastSeen),hits:counter(v.hits)});
  }
  return out;
}

// A heartbeat over the panel's 256 KiB body limit is refused (413) and the machine drifts to 失联.
// Keep the most recent viewer rows across all nodes within a fixed budget; distinct counts are unaffected.
const VIEWER_TOTAL_CAP=400;
// Rows count, not bytes: long device names can still push 400 rows past the limit, so the newest rows
// are also kept within a byte budget that leaves room for the rest of the heartbeat.
const VIEWER_BYTES_CAP=160*1024;
function capViewers(nodes){
  let all=nodes.flatMap(n=>n.viewers).sort((a,b)=>b.lastSeen-a.lastSeen),limit=Math.min(all.length,VIEWER_TOTAL_CAP);
  const size=rows=>Buffer.byteLength(JSON.stringify(rows));
  while(limit>0&&size(all.slice(0,limit))>VIEWER_BYTES_CAP)limit=Math.floor(limit*.75);
  if(limit>=all.length)return;
  const keep=new Set(all.slice(0,limit));
  for(const n of nodes)n.viewers=n.viewers.filter(v=>keep.has(v));
}
const POOL_KEYS=['active','free','queued'];
const RELAY_KEYS=['loopP99Ms','loopMaxMs','rssMB','heapUsedMB','heapLimitMB','externalMB','imageCacheMB','probationHeaders','staleRetries','sameRetries','resumeAttempts','lineSwitches','resumeExhausted','pipelineStalls','drainTimeouts','circuitOpens','runtimeKeys','warmOrigins','warmActive'];
const num=value=>{const n=Number(value);return Number.isFinite(n)&&n>=0?Math.min(MAX_COUNTER,Math.round(n*10)/10):0;};
export function sanitizeRelay(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const out={};for(const k of RELAY_KEYS)out[k]=num(value[k]);
  for(const pool of ['api','media']){out[pool]={};for(const k of POOL_KEYS)out[pool][k]=num(value[pool]?.[k]);}
  return out;
}

// The machine's longest-open requests: node alias, kind and timings only, never an address.
function cleanInflight(list){return (Array.isArray(list)?list.slice(0,20):[]).filter(x=>x&&typeof x==='object').map(x=>({node:cleanText(x.node,32),kind:['stream','stopped'].includes(x.kind)?x.kind:'request',ageSec:counter(x.ageSec),idleSec:counter(x.idleSec),bytes:counter(x.bytes),mbps:rate(x.mbps),limit:['up','cap','line','full'].includes(x.limit)?x.limit:''}));}
export function sanitizeTelemetry(value) {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const nodes=[];
  for(const item of Array.isArray(value.nodes)?value.nodes.slice(0,100):[]){
    const id=cleanText(item?.id,80);if(!id)continue;
    nodes.push({
      id,alias:cleanText(item.alias,32),name:cleanText(item.name,80),
      requests:counter(item.requests),playbackRequests:counter(item.playbackRequests),errors:counter(item.errors),
      bytesIn:counter(item.bytesIn),bytesOut:counter(item.bytesOut),monthBytes:counter(item.monthBytes),
      active:counter(item.active),idle:counter(item.idle),waiting:counter(item.waiting),month:/^\d{4}-\d{2}$/.test(String(item.month||''))?String(item.month):'',
      distinctIps:counter(item.distinctIps),distinctDevices:counter(item.distinctDevices),viewers:cleanViewers(item.viewers),
      ...cleanPerf(item)
    });
  }
  capViewers(nodes);
  const daily={};
  for(const [day,bytes] of Object.entries(value.daily&&typeof value.daily==='object'&&!Array.isArray(value.daily)?value.daily:{}).sort().slice(-31)){
    if(/^\d{4}-\d{2}-\d{2}$/.test(day))daily[day]=counter(bytes);
  }
  return {
    version:1,startedAt:cleanText(value.startedAt,40)||null,reportedAt:new Date().toISOString(),nodes,daily,relay:sanitizeRelay(value.relay),net:cleanNet(value.net),inflight:cleanInflight(value.inflight),
    // Older agents send no perf block; their machine then shows zeros rather than a guess.
    perf:value.perf?cleanPerf(value.perf):mergePerf(nodes),
    totalRequests:nodes.reduce((sum,node)=>sum+node.requests,0),
    playbackRequests:nodes.reduce((sum,node)=>sum+node.playbackRequests,0),
    errors:nodes.reduce((sum,node)=>sum+node.errors,0),
    bytesIn:nodes.reduce((sum,node)=>sum+node.bytesIn,0),
    totalBytes:nodes.reduce((sum,node)=>sum+node.bytesOut,0),
    monthBytes:nodes.reduce((sum,node)=>sum+node.monthBytes,0),
    active:nodes.reduce((sum,node)=>sum+node.active,0),
    idle:nodes.reduce((sum,node)=>sum+node.idle,0),
    waiting:nodes.reduce((sum,node)=>sum+node.waiting,0)
  };
}

export function telemetryFromMetrics(snapshot, relay=null, net=null) {
  return sanitizeTelemetry({version:1,startedAt:snapshot?.startedAt,nodes:snapshot?.nodes,daily:snapshot?.daily,perf:snapshot?.perf,inflight:snapshot?.inflight,relay,net})||sanitizeTelemetry({nodes:[],daily:{}});
}

export function aggregateTelemetry(items) {
  const valid=(Array.isArray(items)?items:[]).filter(Boolean),daily={};
  for(const item of valid)for(const [day,bytes] of Object.entries(item.daily||{}))daily[day]=counter((daily[day]||0)+counter(bytes));
  for(const old of Object.keys(daily).sort().slice(0,-31))delete daily[old];
  return {
    totalRequests:valid.reduce((sum,item)=>sum+counter(item.totalRequests),0),
    playbackRequests:valid.reduce((sum,item)=>sum+counter(item.playbackRequests),0),
    errors:valid.reduce((sum,item)=>sum+counter(item.errors),0),
    bytesIn:valid.reduce((sum,item)=>sum+counter(item.bytesIn),0),
    totalBytes:valid.reduce((sum,item)=>sum+counter(item.totalBytes),0),
    monthBytes:valid.reduce((sum,item)=>sum+counter(item.monthBytes),0),
    active:valid.reduce((sum,item)=>sum+counter(item.active),0),daily,
    perf:mergePerf(valid.map(item=>item.perf))
  };
}

// Per-node counters for the traffic page, summed over every machine's report (the panel's own proxy is
// one of those machines). Using only the panel's local counters left nodes served by remote agents at
// zero. A machine's monthly bytes count only while its report is for the current UTC month.
export function nodeCounters(nodeId, machines, month=new Date().toISOString().slice(0,7)){
  const reports=(Array.isArray(machines)?machines:[]).flatMap(m=>(m?.telemetry?.nodes||[]).filter(x=>x?.id===nodeId));
  const sum=field=>counter(reports.reduce((n,x)=>n+counter(x[field]),0));
  return {
    requests:sum('requests'),playbackRequests:sum('playbackRequests'),errors:sum('errors'),
    bytesIn:sum('bytesIn'),bytesOut:sum('bytesOut'),
    monthBytes:counter(reports.reduce((n,x)=>n+(!x.month||x.month===month?counter(x.monthBytes):0),0))
  };
}

// One row per configured node for the dashboard and traffic page. It starts from every route, not from
// the panel host's own proxy: a panel that only manages remote machines serves no node itself, and
// building the list from its local counters left every node missing, so the whole page read zero.
// Counters and quality come from all machines' reports; live connections only from healthy machines.
export function dashboardNodes(routes, localNodes, machines, channels=()=>({distinctIps:0,distinctDevices:0,suspicious:false})){
  const local=new Map((Array.isArray(localNodes)?localNodes:[]).map(n=>[n.id,n])),list=Array.isArray(machines)?machines:[];
  const healthy=list.filter(m=>m?.status==='online'&&m?.proxyHealthy===true);
  const reportsFor=(ms,id)=>ms.flatMap(m=>(m?.telemetry?.nodes||[]).filter(x=>x?.id===id));
  return (Array.isArray(routes)?routes:[]).map(r=>{
    const base=local.get(r.id)||{id:r.id,alias:r.alias,name:r.name,enabled:r.enabled!==false,lastRequest:null,lastStatus:null,quotaBytes:Number(r.monthlyQuotaGB||0)*1024**3,speedLimitMbps:Number(r.speedLimitMbps||0)};
    const b=channels(r)||{};
    return {...base,...nodeCounters(r.id,list),...mergePerf(reportsFor(list,r.id)),
      active:reportsFor(healthy,r.id).reduce((n,x)=>n+counter(x.active),0),
      distinctIps:counter(b.distinctIps),distinctDevices:counter(b.distinctDevices),accessAlertThreshold:Number(r.accessAlertThreshold||0),suspicious:!!b.suspicious};
  });
}
