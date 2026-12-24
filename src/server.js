import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanAlias, deriveKey, hashPassword, newTotpSecret, randomToken, RateLimiter, requestIp, tokenDigest, verifyPassword, verifyTotp, timingEqual } from './security.js';
import { Store } from './store.js';
import { dropRouteRuntime, getRuntimeStatus, handleUpgrade, makeProxyHandler, RELAY_SERVER_OPTIONS, validateUpstreamList } from './proxy.js';
import { Metrics } from './metrics.js';
import { createRateHistory, liveRate, roundRate } from './rate-history.js';
import { runtimeStats } from './runtime-stats.js';
import { diagnoseRoute } from './diagnostics.js';
import { Notifier } from './notifier.js';
import { clientCredentials, savedCredentials } from './credentials.js';
import { adminRelative, isRootAdminRequest, normalizeAdminPath } from './admin-path.js';
import { customConnectionKey } from './connection-key.js';
import { isRouteAuthKey, newRouteAuthKey, ROUTE_AUTH_VERSION, routeChannels, routeTokenDigest } from './route-auth.js';
import { LocalAgent } from './local-agent.js';
import { agentEntryUrl, deploymentId, ensureLocalDeployment, LOCAL_AGENT_ID, normalizeAgentDomain, publicAgent, remoteAgentStatus, removeRouteDeployments, replaceAgentDeployments, routeEntryBaseUrl } from './agent-registry.js';
import { AgentRollout, requestAgentUpdate } from './agent-rollout.js';
import { AgentApi, liveFresh, enrollmentInstallCommand, issueEnrollment, normalizeCertificateEmail } from './agent-api.js';
import { buildId } from './build-id.js';
import { aggregateTelemetry, dashboardNodes, mergePerf, sanitizeTelemetry, telemetryFromMetrics } from './telemetry.js';
import { activeLocalDomain, baseHostname, domainRequestRole, readDomainStatus, requestDomainSwitch } from './domain-control.js';
import { qrRows } from './qr.js';
import { fetchPanelIcon, MAX_ICON_BYTES, normalizePanelIcon } from './panel-icon.js';
import { SharedDomains } from './shared-domain.js';
import { ProbeTraffic } from './probe-traffic.js';
import { NodeIcons, iconType, isIconName, normalizeLibraryUrl, MAX_CUSTOM_LIBRARIES, MAX_NODE_ICON_BYTES, fetchBounded } from './node-icons.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP_VERSION=JSON.parse(fs.readFileSync(path.join(ROOT,'package.json'),'utf8')).version;
const cfg = {
  adminHost: process.env.ADMIN_HOST || '127.0.0.1', adminPort: +(process.env.ADMIN_PORT || 9080),
  proxyHost: process.env.PROXY_HOST || '0.0.0.0', proxyPort: +(process.env.PROXY_PORT || 8080),
  adminPath: normalizeAdminPath(process.env.ADMIN_PATH ?? '_aegis'),
  dataFile: process.env.DATA_FILE || path.join(ROOT, 'data', 'aegis.enc.json'),
  setupToken: process.env.SETUP_TOKEN || '', secureCookies: process.env.SECURE_COOKIES !== 'false', publicBaseUrl:process.env.PUBLIC_BASE_URL||'', localProxyBaseUrl:process.env.LOCAL_PROXY_BASE_URL||'', certificateEmail:process.env.CERTIFICATE_EMAIL||''
};
const key = deriveKey(process.env.APP_MASTER_KEY); const store = new Store(cfg.dataFile, key);
const nodeIcons = new NodeIcons({ dir: path.join(path.dirname(cfg.dataFile), 'node-icons') });
// Panel self-update. The installer records the commit it installed (data/panel-commit) and a host unit
// (data/host-panel-update-ready) runs the official update when the panel drops an id-only request.
// The newest commit on GitHub main is looked up at most every 30 minutes.
const DATA_DIR=path.dirname(cfg.dataFile),PANEL_UPDATE={request:path.join(DATA_DIR,'host-panel-update-request.json'),status:path.join(DATA_DIR,'host-panel-update-status.json'),ready:path.join(DATA_DIR,'host-panel-update-ready'),commit:path.join(DATA_DIR,'panel-commit')};
let latestCommit={sha:'',at:0,error:''};
const readText=file=>{try{return fs.readFileSync(file,'utf8').trim()}catch{return''}};
async function newestCommit(maxAge=30*60_000){
  if(Date.now()-latestCommit.at<maxAge)return latestCommit;
  try{const sha=(await fetchBounded('https://api.github.com/repos/bear4f/aegis-relay/commits/main',{maxBytes:256,accept:'application/vnd.github.sha',timeout:8000})).toString('utf8').trim();latestCommit={sha:/^[0-9a-f]{40}$/.test(sha)?sha:'',at:Date.now(),error:''};}
  catch(error){latestCommit={sha:latestCommit.sha,at:Date.now()-25*60_000,error:String(error.message||'检查失败')};}
  return latestCommit;
}
function panelUpdateState(){
  const current=readText(PANEL_UPDATE.commit);let status=null;try{const v=JSON.parse(readText(PANEL_UPDATE.status)||'null');if(v&&typeof v==='object')status={requestId:String(v.requestId||'').slice(0,80),state:['pending','applying','active','failed'].includes(v.state)?v.state:'failed',message:String(v.message||'').slice(0,500),updatedAt:String(v.updatedAt||'').slice(0,40)}}catch{}
  return{current:/^[0-9a-f]{40}$/.test(current)?current:'',latest:latestCommit.sha,checkError:latestCommit.error,available:!!latestCommit.sha&&!!current&&latestCommit.sha!==current,rollout:rollout.view(),behind:rollout.behind().length,ready:fs.existsSync(PANEL_UPDATE.ready),pending:fs.existsSync(PANEL_UPDATE.request),status,build:buildId()};
}
const iconLibraries = () => nodeIcons.list(Array.isArray(store.data.settings.iconLibraries)?store.data.settings.iconLibraries:[]);
const pruneNodeIcons = () => nodeIcons.prune(new Set(store.data.routes.map(r=>r.icon).filter(Boolean)));
// A route keeps only the file name of an icon the panel already stored; anything else clears it.
function routeIcon(value){const name=String(value||'');if(!name)return '';if(!nodeIcons.has(name))throw new Error('图标不存在，请重新选择');return name;}
if(!store.data.settings.certificateEmail&&cfg.certificateEmail){store.data.settings.certificateEmail=normalizeCertificateEmail(cfg.certificateEmail);store.save();}
const configuredLocalDomain=activeLocalDomain(cfg);
const localRecord=store.data.agents.find(agent=>agent.id===LOCAL_AGENT_ID);
if(localRecord&&configuredLocalDomain&&localRecord.domain!==configuredLocalDomain){localRecord.domain=configuredLocalDomain;localRecord.updatedAt=new Date().toISOString();store.save();}
const localAgent = new LocalAgent({store}); localAgent.start();
// A remote machine's heartbeat carries its live rate; pushing on it (through the same 1s coalescing
// as local traffic) keeps open dashboards current instead of waiting for the 15s fallback tick.
const telemetryListeners=new Set();
const rateListeners=new Set();
const probeTraffic = new ProbeTraffic({store});
// The network card also carries whatever else runs on the machine, so the larger figure decides when it is full.
const sharedDomains = new SharedDomains({store,over:id=>probeTraffic.over(id),left:id=>probeTraffic.left(id),panelHost:()=>baseHostname(cfg.publicBaseUrl),directory:process.env.ACME_DIRECTORY||undefined,load:agent=>{const v=newerLive(agent)?.totalMbps??agent.telemetry?.perf?.currentMbps;const own=Number.isFinite(Number(v))?Number(v):null,card=probeTraffic.mbps(agent.id);return card===null?own:Math.max(own??0,card)}});
const rollout = new AgentRollout({store,build:buildId,panelStatus:()=>panelUpdateState().status,inUse:id=>sharedDomains.items.some(item=>item.data?.current===id)});
const agentApi = new AgentApi({store,version:APP_VERSION,sharedDomain:sharedDomains,onTelemetry:()=>{for(const fn of telemetryListeners)fn()},onLive:()=>{for(const fn of rateListeners)fn()}});
const metrics = new Metrics(store);
metrics.onTick(()=>{for(const fn of rateListeners)fn()});
// Stats for nodes deleted by earlier versions were never removed; sweep them once at boot.
metrics.retainOnly(store.data.routes.map(route=>route.id||route.alias));
const notifier = new Notifier(store,metrics);
const sessions = store.data.sessions && typeof store.data.sessions === 'object' && !Array.isArray(store.data.sessions) ? store.data.sessions : {};
store.data.sessions = sessions;
function pruneSessions(){const now=Date.now();for(const [sid,session] of Object.entries(sessions))if(!session||Number(session.expires)<now)delete sessions[sid];for(const [sid] of Object.entries(sessions).sort((a,b)=>Number(b[1].expires)-Number(a[1].expires)).slice(16))delete sessions[sid]}
pruneSessions();
const loginLimiter = new RateLimiter(6, 5 * 60_000);
// Panel assets are read once at start, fingerprinted by content and precompressed. Pages link to
// `file?v=<hash>`, so a matching request may be cached for a year and a web-only change (same version)
// still reaches browsers at once; any other `v` is answered with no-cache. JS/CSS/HTML shrink ~4x
// with brotli/gzip, which on a slow cross-border link is most of the panel's load time.
const assetHash = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0,12);
function panelAsset(body,type){const buf=Buffer.isBuffer(body)?body:Buffer.from(body);return {body:buf,type,hash:assetHash(buf),gzip:zlib.gzipSync(buf,{level:9}),br:zlib.brotliCompressSync(buf,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11,[zlib.constants.BROTLI_PARAM_SIZE_HINT]:buf.length}})}}
// Only exact bundled names can ever be served; woff2 is already compressed.
const fontFiles = new Map(fs.readdirSync(path.join(ROOT,'web','fonts')).filter(name=>/^[a-z0-9-]+\.woff2$/.test(name)).map(name=>{const body=fs.readFileSync(path.join(ROOT,'web','fonts',name));return [name,{body,hash:assetHash(body)}]}));
const fontStylesheet = panelAsset(fs.readFileSync(path.join(ROOT,'web','fonts.css'),'utf8').replace(/url\(fonts\/([a-z0-9-]+\.woff2)\)/g,(m,name)=>fontFiles.has(name)?`url(fonts/${name}?v=${fontFiles.get(name).hash})`:m),'text/css; charset=utf-8');
const staticAssets = new Map([['/app.js',panelAsset(fs.readFileSync(path.join(ROOT,'web','app.js')),'text/javascript; charset=utf-8')],['/style.css',panelAsset(fs.readFileSync(path.join(ROOT,'web','style.css')),'text/css; charset=utf-8')],['/help.css',panelAsset(fs.readFileSync(path.join(ROOT,'web','help.css')),'text/css; charset=utf-8')],['/fonts.css',fontStylesheet]]);
const ui = panelAsset(fs.readFileSync(path.join(ROOT, 'web', 'index.html'),'utf8').replace('APP_JS',`app.js?v=${staticAssets.get('/app.js').hash}`).replace('STYLE_CSS',`style.css?v=${staticAssets.get('/style.css').hash}`).replace('HELP_CSS',`help.css?v=${staticAssets.get('/help.css').hash}`).replace('href="fonts.css"',`href="fonts.css?v=${fontStylesheet.hash}"`).replace(/href="fonts\/([a-z0-9-]+\.woff2)"/g,(m,name)=>fontFiles.has(name)?`href="fonts/${name}?v=${fontFiles.get(name).hash}"`:m).replaceAll('APP_VERSION',(()=>{const c=readText(PANEL_UPDATE.commit),tag=/^[0-9a-f]{40}$/.test(c)?c.slice(0,7):buildId().slice(0,7);return tag?`${APP_VERSION} · ${tag}`:APP_VERSION})()),'text/html; charset=utf-8');
function acceptedEncoding(req){const accept=String(req?.headers?.['accept-encoding']||'');return /\bbr\b/.test(accept)?'br':/\bgzip\b/.test(accept)?'gzip':''}
function sendAsset(req,res,asset,cacheControl){const enc=acceptedEncoding(req),body=enc?asset[enc]:asset.body;res.writeHead(200,headers({'content-type':asset.type,'cache-control':cacheControl,vary:'accept-encoding','content-length':body.length,...(enc?{'content-encoding':enc}:{})}));res.end(body)}
const CACHE_FOREVER='public, max-age=31536000, immutable';
const agentInstaller = fs.readFileSync(path.join(ROOT,'scripts','agent-install.sh'));
const agentUpgrader = fs.readFileSync(path.join(ROOT,'scripts','agent-upgrade.sh'));

function headers(extra = {}) { return { 'cache-control':'no-store', 'content-security-policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'permissions-policy':'camera=(), microphone=(), geolocation=()', 'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff', 'x-frame-options':'DENY', ...extra }; }
// API answers over ~1 KB (dashboard, routes, access) are gzipped when the browser accepts it.
function json(res, status, body, extra = {}) { let payload=Buffer.from(JSON.stringify(body));const gzip=payload.length>1024&&/\bgzip\b/.test(String(res.req?.headers?.['accept-encoding']||''));if(gzip)payload=zlib.gzipSync(payload,{level:6});res.writeHead(status, headers({ 'content-type':'application/json; charset=utf-8', ...(gzip?{'content-encoding':'gzip',vary:'accept-encoding'}:{}), ...extra }));res.end(payload); }
const ip = requestIp;
async function body(req, limit = 32 * 1024) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw Object.assign(new Error('application/json required'), { status: 415 });
  let size = 0, chunks = []; for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('request too large'), { status: 413 }); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(v=>v.trim().split('=').map(decodeURIComponent)).filter(v=>v.length===2)); }
function auth(req) { const sid = cookies(req).aegis_session, s = Object.prototype.hasOwnProperty.call(sessions,sid)?sessions[sid]:null; if (!s || s.expires < Date.now()) { if(sid&&s){delete sessions[sid];store.save()} return null; } s.expires = Date.now() + 30 * 60_000; return { sid, ...s }; }
function requireAuth(req) { const s = auth(req); if (!s) throw Object.assign(new Error('登录已失效，请重新登录'), { status: 401 }); if (!timingEqual(req.headers['x-csrf-token'] || '', s.csrf)) throw Object.assign(new Error('安全校验已失效，请重新登录'), { status: 403 }); return s; }
function routeUpstreams(r) { return r.upstreams?.length?r.upstreams:(r.upstream?[r.upstream]:[]); }
function cleanProfile(value = {}) {
  const out={enabled:value.enabled===true};
  for(const field of ['userAgent','client','deviceName','deviceId']){
    const v=String(value[field]||'').trim(); if(/[\r\n]/.test(v)||v.length>160)throw new Error(`invalid client profile field: ${field}`); if(v)out[field]=v;
  }
  return out;
}
function cleanStreamRewrite(value={}){
  if(!value||typeof value!=='object')return {enabled:false,domains:[]};
  const raw=Array.isArray(value.domains)?value.domains:String(value.domains||'').split(/[\s,;\n]+/);
  const domains=[];
  for(const item of raw){
    let s=String(item||'').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//,'').replace(/^\/+/,'').split('/')[0].split('?')[0];
    if(!s)continue;
    if(!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(s))throw new Error(`invalid stream domain: ${item}`);
    if(!domains.includes(s))domains.push(s);
    if(domains.length>16)throw new Error('a node supports at most 16 stream domains');
  }
  return {enabled:value.enabled===true&&domains.length>0,domains};
}
function cleanTags(value){return[...new Set((Array.isArray(value)?value:String(value||'').split(',')).map(x=>String(x).trim()).filter(Boolean).slice(0,8).map(x=>x.slice(0,24)))]}
function numeric(value,min,max){const n=Number(value||0);return Number.isFinite(n)?Math.min(max,Math.max(min,n)):0}
function connectionKey(value){return customConnectionKey(value)||randomToken(24)}
function routeAuthFields(accessKey) {
  if (!accessKey) return { keyDigest:null, accessKey:null };
  const routeAuthKey=newRouteAuthKey();
  return { authVersion:ROUTE_AUTH_VERSION, routeAuthKey, keyDigest:routeTokenDigest(accessKey,routeAuthKey), accessKey };
}
// One extra distribution channel (a labeled per-user connection key) beyond the node's default key.
function newChannel(label,accessKey){const key=connectionKey(accessKey),routeAuthKey=newRouteAuthKey();return{id:randomToken(8),label:String(label||'').slice(0,40),accessKey:key,routeAuthKey,keyDigest:routeTokenDigest(key,routeAuthKey),authVersion:ROUTE_AUTH_VERSION,createdAt:new Date().toISOString()};}
// Channel list without secrets (for publicRoute / access mapping).
function channelList(r){return routeChannels(r).map(ch=>({id:ch.id,label:ch.label||(ch.id==='default'?'默认':''),createdAt:ch.createdAt||r.createdAt||null,isDefault:ch.id==='default'}));}
// Channel list WITH each channel's client URL (for the operator to copy and hand out).
function channelCredentials(r){return routeChannels(r).map(ch=>({id:ch.id,label:ch.label||(ch.id==='default'?'默认':''),isDefault:ch.id==='default',clientPath:ch.accessKey?`/${r.alias}/${ch.accessKey}/`:`/${r.alias}/`}));}
function publicRoute(r) { return { id:r.id, alias:r.alias, name:r.name, enabled:r.enabled, upstreams:routeUpstreams(r), allowPrivate:r.allowPrivate, tlsVerify:r.tlsVerify, accessMode:r.accessMode||'key', authMigrationRequired:r.authMigrationRequired===true, showOnHome:r.showOnHome===true, clientProfile:r.clientProfile||{enabled:false},streamRewrite:r.streamRewrite||{enabled:false,domains:[]},tags:r.tags||[],notes:r.notes||'',favorite:r.favorite===true,sortOrder:Number(r.sortOrder||0),speedLimitMbps:Number(r.speedLimitMbps||0),mediaDirect:r.mediaDirect===true,priority:r.priority===true,icon:r.icon||'',monthlyQuotaGB:Number(r.monthlyQuotaGB||0),reminderDays:Number(r.reminderDays||0),accessAlertThreshold:Number(r.accessAlertThreshold||0),channels:channelList(r),addressCount:routeEntries(r).length,reminderLastAt:r.reminderLastAt||null,createdAt:r.createdAt,updatedAt:r.updatedAt }; }
function localDomainStatus(){const status=readDomainStatus(cfg.dataFile);if(!status)return null;if(status.state==='active'&&status.currentDomain&&status.currentDomain!==configuredLocalDomain)return{...status,state:'applying',message:'Nginx 已切换，面板服务正在重新载入配置'};return status}
// A switch that finished and already matches the live endpoint is not news: the "当前生效域名"
// field and the sync pill already show it, so surfacing a permanent green "已生效" banner is just
// noise. Keep only in-progress (pending/applying) and failed states.
function ongoingDomainChange(change,liveEndpoint){
  if(!change)return null;
  if(change.state==='active'&&(!change.currentDomain||change.currentDomain===liveEndpoint))return null;
  return change;
}
function agentView(agent){const view=publicAgent(agent,store.data,agent.id===LOCAL_AGENT_ID?localAgent.status():null);return agent.id===LOCAL_AGENT_ID?{...view,telemetry:view.telemetry?{...view.telemetry,relay:localRelay(),inflight:metrics.inflightList()}:{relay:localRelay(),inflight:metrics.inflightList()},domain:configuredLocalDomain||view.domain||'',domainChange:ongoingDomainChange(localDomainStatus(),configuredLocalDomain||view.domain||''),automaticDomainSwitch:true}:{...view,domainChange:ongoingDomainChange(agent.domainStatus||null,agent.domain||''),automaticDomainSwitch:true}}
function clientBaseUrl(){return cfg.localProxyBaseUrl||cfg.publicBaseUrl}
// A node deployed to a remote agent is distributed on that agent's own domain/IP, not the panel's, so
// its shown client address must reflect that entry (falling back to the panel when served locally).
function routeBaseUrl(route){return sharedDomains.baseUrls(route.id)[0]||routeEntryBaseUrl(store.data,route.id,clientBaseUrl())}
// Every address this node answers on, the default one first: shared domains, then each machine's own.
function routeEntries(route){
  const list=sharedDomains.baseUrls(route.id).map(url=>({name:'共用域名',url}));
  for(const item of store.data.deployments){if(item.routeId!==route.id||item.enabled===false)continue;const agent=store.data.agents.find(a=>a.id===item.agentId),url=item.agentId===LOCAL_AGENT_ID?clientBaseUrl():agentEntryUrl(agent);if(agent&&url)list.push({name:agent.name,url});}
  const first=routeBaseUrl(route);return list.sort((a,b)=>(b.url===first)-(a.url===first));
}
function credentialsFor(route,accessKey){return{...clientCredentials(route,accessKey),publicBaseUrl:routeBaseUrl(route)}}
function checkedAlias(value){const alias=cleanAlias(value);if(['r','api','gateway','app','index','index.html','favicon.ico'].includes(alias))throw new Error('alias is reserved');return alias;}
// The panel host's own relay health, refreshed at most every 10s (each read resets the loop histogram).
let relayCache={at:0,value:null};
function localRelay(){if(Date.now()-relayCache.at>=10_000)relayCache={at:Date.now(),value:runtimeStats()};return relayCache.value;}
function machineTelemetryList(){
  const localSnapshot=metrics.snapshot(localAgent.routeSource.getRoutes()),localTelemetry=telemetryFromMetrics(localSnapshot,localRelay()),localRecord=store.data.agents.find(agent=>agent.id===LOCAL_AGENT_ID)||{id:LOCAL_AGENT_ID,name:'主代理机器'},localView=agentView(localRecord);
  const machines=[{...localView,name:localRecord.name||'主代理机器',domain:localView.domain||configuredLocalDomain,telemetry:localTelemetry,lastTelemetryAt:new Date().toISOString()}];
  for(const agent of store.data.agents.filter(item=>item.id!==LOCAL_AGENT_ID)){const view=publicAgent(agent,store.data);machines.push({...view,telemetry:sanitizeTelemetry(agent.telemetry),lastTelemetryAt:agent.lastTelemetryAt||null})}
  return {localSnapshot,machines};
}
// Distinct-viewer badge counts per node, merged across machines (max of each machine's own count — a
// cheap upper bound good enough for the "被分发" flag; the full viewer union is built in /access).
function nodeChannels(machines, route, includeViewers){
  const threshold=Number(route?.accessAlertThreshold||0), byChannel=new Map();
  for(const m of machines)for(const n of (m.telemetry?.nodes||[])){ if(n.id!==route.id)continue;
    for(const v of (n.viewers||[])){ const cid=v.channelId||'default'; let cv=byChannel.get(cid); if(!cv){cv=new Map();byChannel.set(cid,cv);}
      const k=`${v.ip} ${v.deviceId||v.deviceName||v.ua||''}`, cur=cv.get(k);
      if(!cur)cv.set(k,{ip:v.ip,deviceName:v.deviceName||'',client:v.client||'',deviceId:v.deviceId||'',ua:v.ua||'',firstSeen:Number(v.firstSeen||0),lastSeen:Number(v.lastSeen||0),hits:Number(v.hits||0),machine:m.name});
      else{cur.hits+=Number(v.hits||0);cur.firstSeen=Math.min(cur.firstSeen||Number(v.firstSeen||0),Number(v.firstSeen||0)||cur.firstSeen);if(Number(v.lastSeen||0)>cur.lastSeen)Object.assign(cur,{lastSeen:Number(v.lastSeen||0),deviceName:v.deviceName||cur.deviceName,client:v.client||cur.client,deviceId:v.deviceId||cur.deviceId,ua:v.ua||cur.ua,machine:m.name});}
    }
  }
  const labels=new Map(channelList(route).map(c=>[c.id,c.label])), ids=new Set([...labels.keys(),...byChannel.keys()]);
  const channels=[...ids].map(cid=>{
    const vs=[...(byChannel.get(cid)||new Map()).values()].sort((a,b)=>b.lastSeen-a.lastSeen);
    const distinctIps=new Set(vs.map(v=>v.ip)).size, distinctDevices=new Set(vs.map(v=>v.deviceId||v.deviceName||v.ua).filter(Boolean)).size;
    const ch={id:cid,label:labels.get(cid)||(cid==='default'?'默认':'(已删除通道)'),isDefault:cid==='default',distinctIps,distinctDevices,suspicious:threshold>0&&distinctDevices>threshold};
    if(includeViewers)ch.viewers=vs.slice(0,200);
    return ch;
  }).sort((a,b)=>(Number(b.suspicious)-Number(a.suspicious))||(b.distinctDevices-a.distinctDevices)||(a.isDefault?-1:1));
  return {threshold,distinctIps:channels.reduce((s,c)=>s+c.distinctIps,0),distinctDevices:channels.reduce((s,c)=>s+c.distinctDevices,0),suspicious:channels.some(c=>c.suspicious),channels};
}
// Alert on distinct DEVICES, not IPs: mainland dynamic IPs (WiFi/5G/CGNAT) churn one legitimate
// viewer across many IPs, but an Emby device id is stable per player, and a household has a bounded
// device count — a redistributed relay is what shows a spike of distinct devices.
const rateHistory=createRateHistory();
// Viewer rosters are only read by the access page, which fetches /access itself. Carrying them in
// every dashboard push made each update megabytes of JSON to build, send and re-render.
const withoutViewers=list=>Array.isArray(list)?list.map(({viewers,...rest})=>rest):list;
const slimTelemetry=t=>t&&Array.isArray(t.nodes)?{...t,nodes:withoutViewers(t.nodes)}:t;
function dashboardSnapshot(){
  const {localSnapshot,machines:full}=machineTelemetryList();
  const combined=aggregateTelemetry(full.map(machine=>machine.telemetry));
  const agents=new Map(store.data.agents.map(a=>[a.id,a]));
  const machines=full.map(m=>withLive({...m,traffic:probeTraffic.reading(m.id),telemetry:slimTelemetry(m.telemetry)},m.id===LOCAL_AGENT_ID?null:agents.get(m.id)));
  const nodes=withoutViewers(dashboardNodes(store.data.routes,localSnapshot.nodes,machines,r=>nodeChannels(full,r,false)));
  rateHistory.record(liveRate(machines,combined.perf?.currentMbps));
  return {...localSnapshot,rateHistory:rateHistory.list(),nodes,totalRequests:combined.totalRequests,totalBytes:combined.totalBytes,monthBytes:combined.monthBytes,playbackRequests:combined.playbackRequests,errors:combined.errors,active:combined.active,daily:combined.daily,perf:combined.perf,machines,onlineMachines:machines.filter(machine=>machine.status==='online'&&machine.proxyHealthy).length};
}
// Probe-style live rate: per machine and per node, from the one-second reports (the panel's own
// sampler, and each agent's /live push), falling back to the last check-in for older agents.
// Only healthy machines count, the same rule as the dashboard counter.
// Newest report wins: the one-second live push, or the check-in when that came later. Once a machine
// stops streaming its last live report (zero) stays newer than the check-in it sent mid-play, so a
// stopped stream never reappears from an older heartbeat.
function newerLive(agent){const live=agent?.live;if(!live)return null;const checked=Date.parse(agent.lastTelemetryAt||'')||0;return live.at>=checked||liveFresh(agent)?live:null;}
function withLive(machine,agent){const live=newerLive(agent);if(!live||!machine.telemetry)return machine;const rates=new Map(live.nodes.map(n=>[n.id,n]));
  return{...machine,telemetry:{...machine.telemetry,active:live.active,idle:live.idle||0,waiting:live.waiting||0,perf:{...(machine.telemetry.perf||{}),currentMbps:live.totalMbps},
    nodes:(machine.telemetry.nodes||[]).map(n=>rates.has(n.id)?{...n,currentMbps:rates.get(n.id).currentMbps,active:rates.get(n.id).active}:{...n,currentMbps:0})}};}
function liveRates(){
  const machinesOut={},nodesOut={};let total=0,active=0,idle=0,waiting=0;
  const add=(id,mbps,nodes,src)=>{const own={},links={},conns=Number(src?.active)||0,quiet=Number(src?.idle)||0,busy=Number(src?.waiting)||0;mbps=Number(mbps)||0;total+=mbps;active+=conns;idle+=quiet;waiting+=busy;
    for(const n of nodes||[]){const v=Number(n.currentMbps)||0;own[n.id]=v;links[n.id]=Number(n.active)||0;nodesOut[n.id]=roundRate((nodesOut[n.id]||0)+v);}
    machinesOut[id]={mbps,active:conns,idle:quiet,waiting:busy,nodes:own,links};};
  const localRecord=store.data.agents.find(agent=>agent.id===LOCAL_AGENT_ID)||{id:LOCAL_AGENT_ID},local=agentView(localRecord);
  if(local.status==='online'&&local.proxyHealthy){const v=metrics.liveView();add(LOCAL_AGENT_ID,v.totalMbps,v.nodes,v);}
  for(const agent of store.data.agents){if(agent.id===LOCAL_AGENT_ID||remoteAgentStatus(agent)!=='online'||agent.proxyHealthy!==true)continue;
    const live=newerLive(agent);if(live)add(agent.id,live.totalMbps,live.nodes,live);
    else add(agent.id,Number(agent.telemetry?.perf?.currentMbps)||0,agent.telemetry?.nodes,agent.telemetry);}
  total=roundRate(total);rateHistory.record(total);
  return{at:Date.now(),total,active,idle,waiting,machines:machinesOut,nodes:nodesOut};
}
// Every open dashboard shares one build of each update instead of rebuilding it per connection.
const dashboardClients=new Set();
let dashboardTimer=null,dashboardSentAt=0,liveTimer=null,rateSentAt=0;
function broadcast(event,data){if(!dashboardClients.size)return;const frame=`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;for(const res of dashboardClients)res.write(frame);}
function pushDashboard(){clearTimeout(dashboardTimer);dashboardTimer=null;dashboardSentAt=Date.now();broadcast('dashboard',dashboardSnapshot());}
function pushRate(){clearTimeout(liveTimer);liveTimer=null;rateSentAt=Date.now();broadcast('rate',liveRates());}
// The rate goes out within a quarter second of each report; the full dashboard (counters, health,
// startup times) at most every 3 seconds, since nothing on it needs to move faster than that.
const DASHBOARD_GAP_MS=3000,RATE_GAP_MS=250;
function scheduleDashboard(){if(dashboardTimer||!dashboardClients.size)return;dashboardTimer=setTimeout(pushDashboard,Math.max(0,DASHBOARD_GAP_MS-(Date.now()-dashboardSentAt)));dashboardTimer.unref?.();}
function scheduleRate(){if(liveTimer||!dashboardClients.size)return;liveTimer=setTimeout(pushRate,Math.max(0,RATE_GAP_MS-(Date.now()-rateSentAt)));liveTimer.unref?.();}
metrics.subscribe(scheduleDashboard);telemetryListeners.add(scheduleDashboard);rateListeners.add(scheduleRate);probeTraffic.onRead=scheduleDashboard;
setInterval(()=>{if(dashboardClients.size)pushDashboard()},15000).unref?.();
// Full per-node viewer roster (IP + device), merged and de-duplicated across every machine serving it.
function accessSnapshot(){
  const {machines}=machineTelemetryList();
  return store.data.routes.map(r=>{const b=nodeChannels(machines,r,true);return {id:r.id,alias:r.alias,name:r.name,threshold:b.threshold,distinctIps:b.distinctIps,distinctDevices:b.distinctDevices,suspicious:b.suspicious,status:b.suspicious?'疑似多人共享':'安全',channels:b.channels};});
}

async function api(req, res, rel, cookiePath = cfg.adminPath) {
  if (req.method === 'GET' && rel === '/status') return json(res, 200, { initialized:!!store.data.admin, adminPath:cfg.adminPath, version:APP_VERSION, build:buildId() });
  // The panel icon shows on the login screen and as the favicon, both of which render before any session
  // exists. Served no-store (via the default headers): caching it made a freshly saved icon revert to the
  // stale cached value on the next refresh.
  if (req.method === 'GET' && rel === '/branding') return json(res, 200, { icon:store.data.settings.panelIcon||'' });
  if (req.method === 'POST' && rel === '/setup') {
    if (store.data.admin) return json(res, 409, { error:'already initialized' });
    const b = await body(req); if (!cfg.setupToken || !timingEqual(b.setupToken || '', cfg.setupToken)) { store.audit('setup.denied', ip(req)); return json(res, 403, { error:'invalid setup token' }); }
    // A fresh install is password-only; two-factor is opt-in from 个人设置 afterwards.
    store.data.admin = { username:String(b.username || 'admin').slice(0,64), passwordHash:hashPassword(b.password), totpSecret:null, recoveryDigests:[], createdAt:new Date().toISOString() };
    store.audit('admin.initialized', ip(req));
    return json(res, 201, { totpEnabled:false });
  }
  if (req.method === 'POST' && rel === '/login') {
    if (!store.data.admin || !loginLimiter.take(ip(req))) { store.audit('login.denied', ip(req)); return json(res, 429, { error:'try again later' }); }
    const b = await body(req), a = store.data.admin, totpOn = !!a.totpSecret;
    // A recovery code is single use, so it is only spent once the password has been verified.
    const passwordOk = verifyPassword(b.password || '', a.passwordHash);
    let second = !totpOn || verifyTotp(a.totpSecret, b.code);
    if (passwordOk && totpOn && !second && b.recovery) { const d=tokenDigest(String(b.recovery).trim(),key), idx=(a.recoveryDigests||[]).findIndex(x=>timingEqual(x,d)); if(idx>=0){a.recoveryDigests.splice(idx,1);store.save();second=true;store.audit('login.recovery_used',ip(req));} }
    if (!passwordOk || !second) { store.audit('login.failed', ip(req)); return json(res, 401, { error:'invalid credentials' }); }
    const sid=randomToken(), csrf=randomToken(24); sessions[sid]={csrf,expires:Date.now()+30*60_000};pruneSessions();store.audit('login.success',ip(req));
    const cookie=`aegis_session=${encodeURIComponent(sid)}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=604800${cfg.secureCookies?'; Secure':''}`; return json(res,200,{csrf},{'set-cookie':cookie});
  }
  if (req.method === 'POST' && rel === '/logout') { const s=requireAuth(req);delete sessions[s.sid];store.audit('logout',ip(req));return json(res,200,{ok:true},{'set-cookie':`aegis_session=; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=0`}); }
  // Resume an existing session after a page refresh: hands the CSRF token back to a browser that still
  // holds the HttpOnly, SameSite=Strict session cookie. No CSRF token is required to read it, and the
  // strict cookie plus same-origin policy keep it unreadable to other sites.
  if (req.method === 'GET' && rel === '/session') { const s=auth(req); if(!s) return json(res,401,{error:'登录已失效，请重新登录'}); return json(res,200,{csrf:s.csrf,username:store.data.admin?.username||''}); }
  // Images load through <img>, which cannot send the CSRF header: these read-only GETs need only the
  // strict session cookie. Stored icons are content-addressed, so they can be cached for good.
  if (req.method === 'GET' && rel.startsWith('/node-icons/')) { if(!auth(req)) return json(res,401,{error:'登录已失效，请重新登录'}); const name=rel.slice(12),body=nodeIcons.read(name); if(!body) return json(res,404,{error:'not found'}); res.writeHead(200,headers({'content-type':iconType(name),'cache-control':'private, max-age=31536000, immutable','content-length':body.length})); return res.end(body); }
  const thumb=req.method==='GET'&&rel.match(/^\/icon-libraries\/([a-z0-9]{1,12})\/(\d{1,5})$/);
  if (thumb) { if(!auth(req)) return json(res,401,{error:'登录已失效，请重新登录'}); const lib=iconLibraries().find(l=>l.id===thumb[1]); if(!lib) return json(res,404,{error:'not found'}); const img=await nodeIcons.image(lib,Number(thumb[2])); res.writeHead(200,headers({'content-type':img.type,'cache-control':'private, max-age=86400','content-length':img.body.length})); return res.end(img.body); }
  requireAuth(req);
  const admin=()=>store.data.admin;
  const otpUri=secret=>`otpauth://totp/${encodeURIComponent(`AegisRelay:${admin().username}`)}?secret=${secret}&issuer=AegisRelay&digits=6&period=30`;
  if (req.method === 'GET' && rel === '/account') return json(res,200,{username:admin().username,totpEnabled:!!admin().totpSecret,recoveryRemaining:(admin().recoveryDigests||[]).length});
  if (req.method === 'PUT' && rel === '/account/icon') {
    const b=await body(req,MAX_ICON_BYTES*2);
    const icon=typeof b.url==='string'&&b.url.trim()?normalizePanelIcon(await fetchPanelIcon(b.url.trim())):normalizePanelIcon(b.icon);
    store.data.settings.panelIcon=icon;
    store.audit(icon?'account.icon_updated':'account.icon_reset',ip(req));store.save();
    return json(res,200,{ok:true,icon});
  }
  if (req.method === 'POST' && rel === '/account/password') {
    const b=await body(req);
    if(!verifyPassword(b.currentPassword||'',admin().passwordHash)){store.audit('account.password_denied',ip(req));return json(res,401,{error:'当前密码不正确'});}
    admin().passwordHash=hashPassword(b.newPassword||'');
    store.audit('account.password_changed',ip(req));store.save();
    return json(res,200,{ok:true});
  }
  // Enrolment is two-step: the secret stays pending until a generated code proves the app has it.
  if (req.method === 'POST' && rel === '/account/totp/begin') {
    const b=await body(req);
    if(!verifyPassword(b.password||'',admin().passwordHash))return json(res,401,{error:'当前密码不正确'});
    const secret=newTotpSecret();
    admin().pendingTotp={secret,startedAt:new Date().toISOString()};store.save();
    const uri=otpUri(secret);
    return json(res,200,{secret,uri,qr:qrRows(uri)});
  }
  if (req.method === 'POST' && rel === '/account/totp/enable') {
    const b=await body(req),pending=admin().pendingTotp;
    if(!pending?.secret)return json(res,409,{error:'请先重新生成二维码'});
    if(!verifyTotp(pending.secret,b.code||'')){store.audit('account.totp_failed',ip(req));return json(res,401,{error:'验证码不正确，请确认手机时间已同步'});}
    const recovery=Array.from({length:8},()=>randomToken(9));
    admin().totpSecret=pending.secret;admin().recoveryDigests=recovery.map(v=>tokenDigest(v,key));
    delete admin().pendingTotp;
    store.audit('account.totp_enabled',ip(req));store.save();
    return json(res,200,{ok:true,recovery});
  }
  if (req.method === 'POST' && rel === '/account/totp/disable') {
    const b=await body(req);
    if(!admin().totpSecret)return json(res,409,{error:'两步验证尚未开启'});
    if(!verifyPassword(b.password||'',admin().passwordHash))return json(res,401,{error:'当前密码不正确'});
    if(!verifyTotp(admin().totpSecret,b.code||''))return json(res,401,{error:'验证码不正确'});
    admin().totpSecret=null;admin().recoveryDigests=[];delete admin().pendingTotp;
    store.audit('account.totp_disabled',ip(req));store.save();
    return json(res,200,{ok:true});
  }
  if (req.method === 'GET' && rel === '/panel-update') { await newestCommit(/[?&]fresh=1\b/.test(req.url)?15_000:undefined); return json(res,200,panelUpdateState()); }
  if (req.method === 'POST' && rel === '/panel-update') {
    const b=await body(req);if(!verifyPassword(String(b.password||''),admin().passwordHash)){store.audit('panel.update.denied',ip(req));return json(res,403,{error:'密码不正确'});}
    if(rollout.active)return json(res,409,{error:'代理机器正在更新，请等它完成'});
    // Already on the newest code: no need to restart the panel only to reach the machines.
    if(b.machines===true){await newestCommit(15_000);const s=panelUpdateState();if(s.current&&s.latest===s.current&&!s.pending){
      if(!s.behind)return json(res,409,{error:'面板和代理机器都已是最新'});
      rollout.begin();store.audit('agents.rollout_started',ip(req));return json(res,202,panelUpdateState());}}
    if(!fs.existsSync(PANEL_UPDATE.ready))return json(res,409,{error:'主机还没有安装面板更新单元，请先在面板机器执行一次 sudo aegis-relay update'});
    if(fs.existsSync(PANEL_UPDATE.request))return json(res,409,{error:'更新已在进行中'});
    const requestId=randomToken(18),at=new Date().toISOString(),write=(file,value)=>{const tmp=`${file}.${process.pid}.tmp`;fs.writeFileSync(tmp,JSON.stringify(value)+'\n',{mode:0o644});fs.renameSync(tmp,file)};
    write(PANEL_UPDATE.status,{requestId,state:'pending',message:'等待主机开始更新',updatedAt:at});if(b.machines===true)rollout.arm(requestId);write(PANEL_UPDATE.request,{version:1,requestId,requestedAt:at});
    store.audit('panel.update.requested',ip(req));store.save();return json(res,202,panelUpdateState());
  }
  if (req.method === 'GET' && rel === '/icon-libraries') return json(res,200,{libraries:iconLibraries()});
  if (req.method === 'PUT' && rel === '/icon-libraries') {const b=await body(req),urls=[...new Set((Array.isArray(b.urls)?b.urls:[]).map(normalizeLibraryUrl))].filter(u=>!iconLibraries().some(l=>!l.custom&&l.url===u));if(urls.length>MAX_CUSTOM_LIBRARIES)return json(res,400,{error:`最多添加 ${MAX_CUSTOM_LIBRARIES} 个图标库`});store.data.settings.iconLibraries=urls;store.save();return json(res,200,{libraries:iconLibraries()});}
  const libMatch=req.method==='GET'&&rel.match(/^\/icon-libraries\/([a-z0-9]{1,12})$/);
  if (libMatch) {const lib=iconLibraries().find(l=>l.id===libMatch[1]);if(!lib)return json(res,404,{error:'not found'});const v=await nodeIcons.library(lib);nodeIcons.warm(lib);return json(res,200,{id:lib.id,name:v.name||lib.name,icons:v.icons.map(i=>i.name)});}
  if (req.method === 'POST' && rel === '/node-icons') {const b=await body(req,Math.ceil(MAX_NODE_ICON_BYTES*1.4)+1024);let icon;if(typeof b.data==='string'&&b.data){const m=b.data.match(/^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/);if(!m)return json(res,400,{error:'仅支持 PNG、JPG、GIF 或 WebP 图片'});icon=nodeIcons.store(Buffer.from(m[1],'base64'));}else if(typeof b.url==='string'&&b.url.trim())icon=await nodeIcons.saveUrl(b.url.trim());else{const lib=iconLibraries().find(l=>l.id===String(b.library||''));if(!lib)return json(res,404,{error:'图标库不存在'});icon=await nodeIcons.save(lib,Number(b.index));}return json(res,201,{icon});}
  if (req.method === 'GET' && rel === '/routes') return json(res,200,{routes:store.data.routes.map(publicRoute).sort((a,b)=>a.sortOrder-b.sortOrder||Number(b.favorite)-Number(a.favorite)||a.name.localeCompare(b.name))});
  // Sort is stable, so machines that never got an explicit order keep their registration order.
  if (req.method === 'GET' && rel === '/agents') return json(res,200,{panelVersion:APP_VERSION,panelBuild:buildId(),rollout:rollout.view(),agents:store.data.agents.map(a=>{const v=agentView(a);return{...v,traffic:probeTraffic.reading(a.id),telemetry:slimTelemetry(v.telemetry)}}).sort((a,b)=>a.sortOrder-b.sortOrder)});
  if (req.method === 'POST' && rel === '/agents/enrollment') {const b=await body(req);if(b.domain&&sharedDomains.uses(normalizeAgentDomain(b.domain)))return json(res,409,{error:'这个域名正作为共用域名使用'});const issued=issueEnrollment(store.data,{name:b.name,domain:b.domain,routeIds:b.routeIds});let command;try{command=enrollmentInstallCommand({publicBaseUrl:cfg.publicBaseUrl,token:issued.token,name:issued.record.name,domain:issued.record.domain,email:store.data.settings.certificateEmail});}catch(error){store.data.enrollmentTokens=store.data.enrollmentTokens.filter(item=>item!==issued.record);throw error;}store.audit('agent.enrollment_created',ip(req),issued.record.id);return json(res,201,{expiresAt:issued.record.expiresAt,command,uninstallCommand:'sudo aegis-relay-agent uninstall'});}
  if (req.method === 'GET' && rel === '/dashboard') return json(res,200,dashboardSnapshot());
  if (req.method === 'GET' && rel === '/access') return json(res,200,{nodes:accessSnapshot()});
  if (req.method === 'GET' && rel === '/deployment') return json(res,200,{adminPath:cookiePath,secureCookies:cfg.secureCookies,publicBaseUrl:cfg.publicBaseUrl,localProxyBaseUrl:clientBaseUrl(),splitDomains:!!cfg.localProxyBaseUrl&&baseHostname(cfg.localProxyBaseUrl)!==baseHostname(cfg.publicBaseUrl),httpsReady:cfg.secureCookies&&cfg.publicBaseUrl.startsWith('https://'),certificateEmail:store.data.settings.certificateEmail||'',domainChange:localDomainStatus()});
  if (req.method === 'PUT' && rel === '/deployment') {const b=await body(req);store.data.settings.certificateEmail=normalizeCertificateEmail(b.certificateEmail);store.audit('deployment.certificate_email_updated',ip(req));return json(res,200,{ok:true,certificateEmail:store.data.settings.certificateEmail});}
  if (req.method === 'GET' && rel === '/notifications') return json(res,200,notifier.view());
  if (req.method === 'PUT' && rel === '/notifications') {const b=await body(req),result=notifier.configure(b);store.audit('notifications.updated',ip(req));return json(res,200,result);}
  if (req.method === 'POST' && rel === '/notifications/test') {await notifier.test();store.audit('notifications.tested',ip(req));return json(res,200,{ok:true});}
  if (req.method === 'GET' && rel === '/events') {res.writeHead(200,headers({'content-type':'text/event-stream','connection':'keep-alive'}));
    res.write(`event: dashboard\ndata: ${JSON.stringify(dashboardSnapshot())}\n\n`);res.write(`event: rate\ndata: ${JSON.stringify(liveRates())}\n\n`);
    dashboardClients.add(res);req.on('close',()=>dashboardClients.delete(res));return;}
  if (req.method === 'GET' && rel === '/export') return json(res,200,{version:1,exportedAt:new Date().toISOString(),routes:store.data.routes.map(r=>{const x=publicRoute(r);delete x.id;delete x.createdAt;delete x.updatedAt;return x})});
  if (req.method === 'POST' && rel === '/import') {const b=await body(req),items=Array.isArray(b.routes)?b.routes.slice(0,50):[];const credentials=[],errors=[];for(const item of items){try{const alias=checkedAlias(item.alias);if(store.data.routes.some(r=>r.alias===alias))throw new Error('alias already exists');const allowPrivate=item.allowPrivate===true,upstreams=await validateUpstreamList(item.upstreams||item.upstream,allowPrivate),accessMode=item.accessMode==='alias_only'?'alias_only':'key',accessKey=accessMode==='key'?randomToken(24):'',now=new Date().toISOString();const r={id:randomToken(12),alias,name:String(item.name||alias).slice(0,80),upstreams,allowPrivate,tlsVerify:item.tlsVerify!==false,enabled:item.enabled!==false,accessMode,showOnHome:item.showOnHome===true,clientProfile:cleanProfile(item.clientProfile),streamRewrite:cleanStreamRewrite(item.streamRewrite),tags:cleanTags(item.tags),notes:String(item.notes||'').slice(0,500),favorite:item.favorite===true,sortOrder:numeric(item.sortOrder,-10000,10000),speedLimitMbps:numeric(item.speedLimitMbps,0,100000),mediaDirect:item.mediaDirect===true,priority:item.priority===true,monthlyQuotaGB:numeric(item.monthlyQuotaGB,0,1000000),reminderDays:numeric(item.reminderDays,0,365),accessAlertThreshold:numeric(item.accessAlertThreshold,0,100000),...routeAuthFields(accessKey),createdAt:now,updatedAt:now};store.data.routes.push(r);ensureLocalDeployment(store.data,r.id,now);credentials.push({alias,...credentialsFor(r,accessKey)})}catch(e){errors.push({alias:String(item?.alias||''),error:e.message})}}store.audit('routes.imported',ip(req),`${credentials.length} imported`);(localAgent.reconcile(),agentApi.invalidate());return json(res,200,{imported:credentials.length,credentials,errors});}
  if (req.method === 'GET' && rel === '/diagnostics') return json(res,200,{nodes:getRuntimeStatus(localAgent.routeSource.getRoutes())});
  if (req.method === 'GET' && rel === '/audit') return json(res,200,{audit:store.data.audit.slice(0,100)});
  if (req.method === 'POST' && rel === '/routes') {
    const b=await body(req), alias=checkedAlias(b.alias); if(store.data.routes.some(r=>r.alias===alias)) return json(res,409,{error:'alias already exists'});
    const allowPrivate=b.allowPrivate===true, upstreams=await validateUpstreamList(b.upstreams||b.upstream,allowPrivate);
    const accessMode=b.accessMode==='alias_only'?'alias_only':'key', accessKey=accessMode==='key'?connectionKey(b.accessKey):'', now=new Date().toISOString();
    const r={id:randomToken(12),alias,name:String(b.name||alias).slice(0,80),upstreams,allowPrivate,tlsVerify:b.tlsVerify!==false,enabled:true,accessMode,showOnHome:b.showOnHome===true,clientProfile:cleanProfile(b.clientProfile),streamRewrite:cleanStreamRewrite(b.streamRewrite),tags:cleanTags(b.tags),notes:String(b.notes||'').slice(0,500),favorite:b.favorite===true,sortOrder:numeric(b.sortOrder,-10000,10000),speedLimitMbps:numeric(b.speedLimitMbps,0,100000),mediaDirect:b.mediaDirect===true,priority:b.priority===true,icon:routeIcon(b.icon),monthlyQuotaGB:numeric(b.monthlyQuotaGB,0,1000000),reminderDays:numeric(b.reminderDays,0,365),accessAlertThreshold:numeric(b.accessAlertThreshold,0,100000),...routeAuthFields(accessKey),createdAt:now,updatedAt:now};
    store.data.routes.push(r);
    // Deploy the new node onto exactly the machine picked in the drawer, so its shown client address
    // uses that machine's domain (routeBaseUrl prefers the remote deployment). A panel machine used
    // only for management must not silently pick up every new node as well — that deployment would
    // have to be turned off by hand after every single create. The panel keeps serving the node when
    // no agent is picked, when the picked one is unknown, or when it has no usable entry host yet
    // (freshly enrolled, no domain/IP): without that fallback the address handed out would be dead.
    const deployAgentId=String(b.agentId||''),deployAgent=deployAgentId&&deployAgentId!==LOCAL_AGENT_ID?store.data.agents?.find(a=>a.id===deployAgentId):null;
    if(deployAgent)store.data.deployments.push({id:deploymentId(deployAgentId,r.id),agentId:deployAgentId,routeId:r.id,enabled:true,createdAt:now,updatedAt:now});
    if(!deployAgent||!agentEntryUrl(deployAgent))ensureLocalDeployment(store.data,r.id,now);
    store.audit('route.created',ip(req),alias);(localAgent.reconcile(),agentApi.invalidate());return json(res,201,{route:publicRoute(r),...credentialsFor(r,accessKey)});
  }
  // One-click agent update: queue an id the machine picks up on its next check-in; its host unit then
  // runs the same official update as `sudo aegis-relay-agent update`. Nothing else is sent.
  // One address over several machines (primary/backup through Cloudflare DNS). The token is write-only.
  if(rel==='/shared-domains'){
    if(req.method==='GET')return json(res,200,{domains:sharedDomains.view()});
    if(req.method==='POST'){const view=await sharedDomains.create(await body(req));store.audit('shared_domain.created',ip(req),view.domain);return json(res,201,view);}
  }
  // The admin's own status page, read for each machine's monthly usage.
  if(rel==='/probe'){
    if(req.method==='GET')return json(res,200,probeTraffic.view());
    if(req.method==='PUT'){const view=await probeTraffic.configure(await body(req));store.audit('probe.updated',ip(req),view.url);return json(res,200,view);}
    if(req.method==='DELETE'){probeTraffic.remove();store.audit('probe.removed',ip(req));return json(res,200,{ok:true});}
  }
  if(rel==='/probe/read'&&req.method==='POST')return json(res,200,await probeTraffic.preview(await body(req)));
  const sharedMatch=rel.match(/^\/shared-domains\/([A-Za-z0-9_-]{1,40})(\/retry|\/primary)?$/);
  if(sharedMatch){
    const item=sharedDomains.get(sharedMatch[1]);if(!item)return json(res,404,{error:'这个共用域名不存在'});
    if(sharedMatch[2]==='/primary'&&req.method==='POST')return json(res,200,await item.setPrimary(String((await body(req)).member||'')));
    if(sharedMatch[2]==='/retry'&&req.method==='POST'){item.retry();return json(res,200,item.view());}
    if(!sharedMatch[2]&&req.method==='PUT'){const view=await item.configure(await body(req));store.audit('shared_domain.updated',ip(req),view.domain);return json(res,200,view);}
    if(!sharedMatch[2]&&req.method==='DELETE'){const b=await body(req),domain=item.data?.domain||'';await sharedDomains.remove(item.id,{force:b.force===true});store.audit('shared_domain.removed',ip(req),domain);return json(res,200,{ok:true});}
  }
  if(req.method==='POST'&&rel==='/agents/update-all'){const b=await body(req);
    if(b.now===true&&rollout.active){rollout.hurry();return json(res,202,{rollout:rollout.view()});}
    if(rollout.active)return json(res,409,{error:'代理机器正在更新，请等它完成'});
    const count=rollout.begin();if(!count)return json(res,409,{error:'没有需要更新的代理机器'});
    store.audit('agents.rollout_started',ip(req),`${count} 台`);return json(res,202,{count,rollout:rollout.view()});}
  const updateMatch=req.method==='POST'&&rel.match(/^\/agents\/([^/]+)\/update$/);
  if(updateMatch){const agent=store.data.agents.find(item=>item.id===updateMatch[1]);if(!agent)return json(res,404,{error:'agent not found'});
    if(agent.id===LOCAL_AGENT_ID)return json(res,409,{error:'面板本机随面板一起更新：sudo aegis-relay update'});
    if(!(agent.capabilities||[]).includes('host-update-v1'))return json(res,409,{error:'这台机器还不支持面板更新，请先在该机器执行一次 sudo aegis-relay-agent update'});
    if(remoteAgentStatus(agent)==='offline')return json(res,409,{error:'这台机器当前失联，无法下发更新'});
    const b=await body(req);requestAgentUpdate(agent,Date.now(),{whenQuiet:b.now!==true});
    store.audit('agent.update.requested',ip(req),agent.name||agent.id);store.save();
    return json(res,202,{agent:agentView(agent)});}
  const agentMatch=rel.match(/^\/agents\/([^/]+)$/);if(agentMatch){const agent=store.data.agents.find(item=>item.id===agentMatch[1]);if(!agent)return json(res,404,{error:'agent not found'});
    if(req.method==='PATCH'){const b=await body(req),now=new Date().toISOString(),localDomainRequested=agent.id===LOCAL_AGENT_ID&&b.domain!==undefined;if(b.name!==undefined){const name=String(b.name||'').trim();if(!name||name.length>80)return json(res,400,{error:'invalid agent name'});agent.name=name;}if(b.domain!==undefined){const domain=normalizeAgentDomain(b.domain);if(sharedDomains.uses(domain))return json(res,409,{error:'这个域名正作为共用域名使用'});if(agent.id===LOCAL_AGENT_ID){if(!domain)return json(res,400,{error:'本机代理域名不能为空，请填写与面板不同的子域名'});if(!cfg.publicBaseUrl.startsWith('https://'))return json(res,409,{error:'请先在部署向导完成面板 HTTPS 配置'});if(domain===baseHostname(cfg.publicBaseUrl))return json(res,409,{error:'代理域名不能与面板域名相同'});const existing=localDomainStatus();if(existing&&['pending','applying'].includes(existing.state)&&existing.desiredDomain!==domain)return json(res,409,{error:`正在切换到 ${existing.desiredDomain}，完成后再提交新域名`});if(domain!==configuredLocalDomain&&!(existing&&['pending','applying'].includes(existing.state)))requestDomainSwitch({dataFile:cfg.dataFile,domain,email:store.data.settings.certificateEmail,currentDomain:configuredLocalDomain});else if(domain===configuredLocalDomain)agent.domain=domain;}else{const currentMode=agent.proxyMode||(agent.domain?'domain':'ip');if(domain){if(!store.data.settings.certificateEmail)return json(res,409,{error:'请先在部署向导保存统一证书邮箱'});if(currentMode!=='domain'||domain!==agent.domain){agent.desiredMode='domain';agent.desiredDomain=domain;agent.domainStatus={requestId:'',state:'pending',mode:'domain',desiredDomain:domain,currentDomain:agent.domain||'',message:'等待机器申请证书并切换 Nginx',updatedAt:new Date().toISOString()};}}else{if(currentMode!=='ip'){agent.desiredMode='ip';delete agent.desiredDomain;agent.domainStatus={requestId:'',state:'pending',mode:'ip',desiredDomain:'',currentDomain:agent.domain||'',message:'等待机器切换为 IP 反代（HTTP）',updatedAt:new Date().toISOString()};}}}}if(b.routeIds!==undefined){if(!Array.isArray(b.routeIds))return json(res,400,{error:'routeIds must be an array'});const routeIds=[...new Set(b.routeIds.map(String))];if(routeIds.some(id=>!store.data.routes.some(route=>route.id===id)))return json(res,400,{error:'unknown route id'});replaceAgentDeployments(store.data,agent.id,routeIds,now);}if(b.sortOrder!==undefined)agent.sortOrder=numeric(b.sortOrder,-10000,10000);if(b.bandwidthMbps!==undefined)agent.bandwidthMbps=numeric(b.bandwidthMbps,0,100000);agent.updatedAt=now;if(agent.id===LOCAL_AGENT_ID)localAgent.reconcile();agentApi.invalidate();store.audit(localDomainRequested?'agent.local_domain_requested':'agent.updated',ip(req),agent.id);return json(res,200,{agent:agentView(agent)});}
    if(req.method==='DELETE'){if(agent.id===LOCAL_AGENT_ID)return json(res,409,{error:'the local agent cannot be deleted'});store.data.agents=store.data.agents.filter(item=>item!==agent);store.data.deployments=store.data.deployments.filter(item=>item.agentId!==agent.id);store.audit('agent.deleted',ip(req),agent.id);agentApi.invalidate();return json(res,200,{ok:true});}
  }
  const m=rel.match(/^\/routes\/([^/]+)$/); if(m){const r=store.data.routes.find(x=>x.id===m[1]);if(!r)return json(res,404,{error:'not found'});
    if(req.method==='PATCH'){const b=await body(req);
      // Everything that can reject the request is checked before the node is touched, so a 4xx never
      // leaves a half-applied edit behind for the next save or the periodic flush to persist.
      const nextAlias=b.alias!==undefined?checkedAlias(b.alias):undefined;if(nextAlias!==undefined&&store.data.routes.some(x=>x!==r&&x.alias===nextAlias))return json(res,409,{error:'alias already exists'});
      const upstreamChange=b.upstreams!==undefined||b.upstream!==undefined||b.allowPrivate!==undefined,nextPrivate=b.allowPrivate===undefined?r.allowPrivate:b.allowPrivate===true,nextUpstreams=upstreamChange?await validateUpstreamList(b.upstreams||b.upstream||routeUpstreams(r),nextPrivate):undefined;
      const iconChange=b.icon!==undefined&&b.icon!==(r.icon||''),nextIcon=iconChange?routeIcon(b.icon):undefined;
      if(nextAlias!==undefined&&store.data.routes.some(x=>x!==r&&x.alias===nextAlias))return json(res,409,{error:'alias already exists'});
      let switchedKey=null;if(b.accessMode!==undefined){const mode=b.accessMode==='alias_only'?'alias_only':'key';if(mode!==r.accessMode){if(mode==='alias_only'){r.accessMode='alias_only';r.keyDigest=null;r.accessKey=null;delete r.routeAuthKey;delete r.authVersion;delete r.authMigrationRequired;switchedKey='';}else{const accessKey=connectionKey(b.accessKey);r.accessMode='key';Object.assign(r,routeAuthFields(accessKey));delete r.authMigrationRequired;switchedKey=accessKey;}}}if(b.name!==undefined)r.name=String(b.name).slice(0,80);if(b.enabled!==undefined)r.enabled=b.enabled===true;if(b.tlsVerify!==undefined)r.tlsVerify=b.tlsVerify===true;if(b.showOnHome!==undefined)r.showOnHome=b.showOnHome===true;if(b.clientProfile!==undefined)r.clientProfile=cleanProfile(b.clientProfile);if(b.streamRewrite!==undefined)r.streamRewrite=cleanStreamRewrite(b.streamRewrite);if(b.tags!==undefined)r.tags=cleanTags(b.tags);if(b.notes!==undefined)r.notes=String(b.notes).slice(0,500);if(b.favorite!==undefined)r.favorite=b.favorite===true;if(b.sortOrder!==undefined)r.sortOrder=numeric(b.sortOrder,-10000,10000);if(b.speedLimitMbps!==undefined)r.speedLimitMbps=numeric(b.speedLimitMbps,0,100000);if(b.mediaDirect!==undefined)r.mediaDirect=b.mediaDirect===true;if(b.priority!==undefined)r.priority=b.priority===true;if(iconChange){r.icon=nextIcon;pruneNodeIcons();}if(b.monthlyQuotaGB!==undefined)r.monthlyQuotaGB=numeric(b.monthlyQuotaGB,0,1000000);if(b.reminderDays!==undefined)r.reminderDays=numeric(b.reminderDays,0,365);if(b.accessAlertThreshold!==undefined)r.accessAlertThreshold=numeric(b.accessAlertThreshold,0,100000);
      if(nextAlias!==undefined)r.alias=nextAlias;
      if(upstreamChange){r.allowPrivate=nextPrivate;r.upstreams=nextUpstreams;delete r.upstream;}r.updatedAt=new Date().toISOString();store.audit(switchedKey===null?'route.updated':'route.access_mode_changed',ip(req),r.alias);(localAgent.reconcile(),agentApi.invalidate());return json(res,200,{route:publicRoute(r),...(switchedKey===null?{}:clientCredentials(r,switchedKey))});}
    if(req.method==='DELETE'){store.data.routes=store.data.routes.filter(x=>x!==r);if(r.icon)pruneNodeIcons();removeRouteDeployments(store.data,r.id);metrics.drop(r.id);dropRouteRuntime(r.id);store.audit('route.deleted',ip(req),r.alias);(localAgent.reconcile(),agentApi.invalidate());return json(res,200,{ok:true});}
  }
  const credentials=rel.match(/^\/routes\/([^/]+)\/credentials$/);if(credentials&&req.method==='GET'){const r=store.data.routes.find(x=>x.id===credentials[1]);if(!r)return json(res,404,{error:'not found'});store.audit('route.credentials_viewed',ip(req),r.alias);return json(res,200,{...savedCredentials(r),publicBaseUrl:routeBaseUrl(r),entries:routeEntries(r)});}
  const rot=rel.match(/^\/routes\/([^/]+)\/rotate-key$/);if(rot&&req.method==='POST'){const r=store.data.routes.find(x=>x.id===rot[1]);if(!r)return json(res,404,{error:'not found'});if(r.accessMode==='alias_only')return json(res,409,{error:'this node does not use an access key'});const b=await body(req),accessKey=connectionKey(b.accessKey),routeAuthKey=r.authVersion===ROUTE_AUTH_VERSION&&isRouteAuthKey(r.routeAuthKey)?r.routeAuthKey:newRouteAuthKey();r.authVersion=ROUTE_AUTH_VERSION;r.routeAuthKey=routeAuthKey;r.keyDigest=routeTokenDigest(accessKey,routeAuthKey);r.accessKey=accessKey;delete r.authMigrationRequired;r.updatedAt=new Date().toISOString();store.audit('route.key_rotated',ip(req),r.alias);(localAgent.reconcile(),agentApi.invalidate());return json(res,200,credentialsFor(r,accessKey));}
  const chans=rel.match(/^\/routes\/([^/]+)\/channels$/);if(chans){const r=store.data.routes.find(x=>x.id===chans[1]);if(!r)return json(res,404,{error:'not found'});
    if(req.method==='GET')return json(res,200,{channels:channelCredentials(r),publicBaseUrl:routeBaseUrl(r),entries:routeEntries(r)});
    if(req.method==='POST'){if(r.accessMode!=='key')return json(res,409,{error:'该节点未启用连接密码，无法添加分发通道；请先在编辑里开启连接密码'});const b=await body(req);r.channels=Array.isArray(r.channels)?r.channels:[];if(r.channels.length>=32)return json(res,409,{error:'一个节点最多 32 个分发通道'});const channel=newChannel(b.label,b.accessKey);r.channels.push(channel);r.updatedAt=new Date().toISOString();store.audit('route.channel_added',ip(req),`${r.alias}:${channel.label}`);(localAgent.reconcile(),agentApi.invalidate());return json(res,201,{channel:{id:channel.id,label:channel.label,clientPath:`/${r.alias}/${channel.accessKey}/`},publicBaseUrl:routeBaseUrl(r)});}}
  const chOne=rel.match(/^\/routes\/([^/]+)\/channels\/([^/]+)$/);if(chOne){const r=store.data.routes.find(x=>x.id===chOne[1]);if(!r)return json(res,404,{error:'not found'});const cid=chOne[2];if(cid==='default')return json(res,409,{error:'默认通道不能在此删除/改名，请用列表中的“密码”按钮'});r.channels=Array.isArray(r.channels)?r.channels:[];const channel=r.channels.find(c=>c.id===cid);if(!channel)return json(res,404,{error:'通道不存在'});
    if(req.method==='DELETE'){r.channels=r.channels.filter(c=>c.id!==cid);r.updatedAt=new Date().toISOString();store.audit('route.channel_removed',ip(req),`${r.alias}:${channel.label}`);(localAgent.reconcile(),agentApi.invalidate());return json(res,200,{ok:true});}
    if(req.method==='PATCH'){const b=await body(req);channel.label=String(b.label||'').slice(0,40);r.updatedAt=new Date().toISOString();(localAgent.reconcile(),agentApi.invalidate());return json(res,200,{ok:true,label:channel.label});}}
  const reminder=rel.match(/^\/routes\/([^/]+)\/reminder-complete$/);if(reminder&&req.method==='POST'){const r=store.data.routes.find(x=>x.id===reminder[1]);if(!r)return json(res,404,{error:'not found'});r.reminderLastAt=new Date().toISOString();r.reminderNotifiedAt=null;store.audit('route.reminder_completed',ip(req),r.alias);return json(res,200,{ok:true,at:r.reminderLastAt});}
  const diag=rel.match(/^\/diagnostics\/([^/]+)$/);if(diag&&(req.method==='GET'||req.method==='POST')){const r=store.data.routes.find(x=>x.id===diag[1]);if(!r)return json(res,404,{error:'not found'});const result=await diagnoseRoute(r);store.audit('route.diagnosed',ip(req),r.alias);return json(res,200,result);}
  return json(res,404,{error:'not found'});
}

async function serveAdmin(req,res,prefix){try{const u=new URL(req.url,'http://admin.invalid');if(prefix!=='/'&&u.pathname===prefix&&req.method==='GET'){res.writeHead(308,headers({location:`${prefix}/`}));return res.end()}const rel=adminRelative(u.pathname,prefix);if(rel===null)return json(res,404,{error:'not found'});if(rel.startsWith('/api/'))return await api(req,res,rel.slice(4),prefix);if(req.method!=='GET')return json(res,405,{error:'method not allowed'});const asset=staticAssets.get(rel);if(asset)return sendAsset(req,res,asset,u.searchParams.get('v')===asset.hash?CACHE_FOREVER:'no-cache');if(rel.startsWith('/fonts/')){const font=fontFiles.get(rel.slice(7));if(!font)return json(res,404,{error:'not found'});res.writeHead(200,headers({'content-type':'font/woff2','cache-control':u.searchParams.get('v')===font.hash?CACHE_FOREVER:'public, max-age=86400','content-length':font.body.length}));return res.end(font.body)}if(rel!=='/'&&rel!=='/index.html')return json(res,404,{error:'not found'});sendAsset(req,res,ui,'no-store');}catch(e){json(res,e.status||400,{error:String(e.message||'request rejected').slice(0,160)});}}
const admin=http.createServer((req,res)=>serveAdmin(req,res,cfg.adminPath));
admin.requestTimeout=35_000;admin.headersTimeout=10_000;admin.listen(cfg.adminPort,cfg.adminHost,()=>console.log(`AegisRelay admin listening on http://${cfg.adminHost}:${cfg.adminPort}${cfg.adminPath}`));
const relay=makeProxyHandler(localAgent.routeSource,key,metrics);
const panelHostname=baseHostname(cfg.publicBaseUrl),proxyHostname=baseHostname(cfg.localProxyBaseUrl)||panelHostname,splitDomains=!!panelHostname&&!!proxyHostname&&panelHostname!==proxyHostname;
function requestHostname(req){try{return new URL(`http://${String(req.headers.host||'')}`).hostname.toLowerCase()}catch{return''}}
// A single bad request must never take the relay down mid-playback; nginx keeps serving, so do we.
function relayFailed(res,err){console.error('[aegis] relay error',err&&err.stack||err);if(res.headersSent||res.destroyed||res.writableEnded)return;try{res.writeHead(502,{'cache-control':'no-store'});res.end('bad gateway')}catch{}}
const proxy=http.createServer(RELAY_SERVER_OPTIONS,(req,res)=>{
  res.on('error',()=>{});
  let pathname; try{pathname=new URL(req.url,'http://relay.invalid').pathname}catch{return relayFailed(res,new Error('invalid request target'))}
  try{const role=domainRequestRole({panelHostname,proxyHostname,requestHostname:requestHostname(req)});if(role==='reject')return json(res,421,{error:'misdirected request'});if(role==='proxy'){const out=relay(req,res);if(out&&typeof out.catch==='function')out.catch(err=>relayFailed(res,err));return}if(pathname==='/agent-install.sh'&&req.method==='GET'){res.writeHead(200,headers({'content-type':'text/x-shellscript; charset=utf-8'}));return res.end(agentInstaller)}if(pathname==='/agent-upgrade.sh'&&req.method==='GET'){res.writeHead(200,headers({'content-type':'text/x-shellscript; charset=utf-8'}));return res.end(agentUpgrader)}const out=pathname.startsWith('/api/agent/v1/')?agentApi.handle(req,res):(isRootAdminRequest(pathname)?serveAdmin(req,res,'/'):(role==='control'?json(res,404,{error:'not found'}):relay(req,res)));if(out&&typeof out.catch==='function')out.catch(err=>relayFailed(res,err))}
  catch(err){relayFailed(res,err)}
});
proxy.requestTimeout=0;proxy.keepAliveTimeout=75_000;proxy.keepAliveTimeoutBuffer=5_000;proxy.headersTimeout=80_000;
proxy.on('connection',socket=>{socket.setNoDelay(true);socket.setKeepAlive(true,15_000)});
proxy.on('clientError',(err,socket)=>{if(!socket.destroyed)socket.destroy()});
proxy.on('upgrade',(req,socket,head)=>{socket.on('error',()=>socket.destroy());try{if(splitDomains&&requestHostname(req)!==proxyHostname)return socket.destroy();handleUpgrade(req,socket,head,localAgent.routeSource,key,metrics)}catch(err){console.error('[aegis] upgrade error',err&&err.stack||err);socket.destroy()}});
proxy.listen(cfg.proxyPort,cfg.proxyHost,()=>console.log(`AegisRelay proxy listening on ${cfg.proxyHost}:${cfg.proxyPort}`));
process.on('uncaughtException',err=>console.error('[aegis] uncaught exception',err&&err.stack||err));
process.on('unhandledRejection',err=>console.error('[aegis] unhandled rejection',err&&err.stack||err));
const flushTimer=setInterval(()=>store.save(),60_000);flushTimer.unref();
// Keep the rate trace filling while nobody has the dashboard open; an open dashboard already samples it.
const rateTimer=setInterval(()=>{if(Date.now()-rateHistory.lastAt()<4500)return;try{const {machines}=machineTelemetryList();rateHistory.record(liveRate(machines))}catch{}},5000);rateTimer.unref();
probeTraffic.start();sharedDomains.start();rollout.start();
const reminderTimer=setInterval(()=>notifier.tick(store.data.routes),60*60_000);reminderTimer.unref();
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{clearInterval(flushTimer);clearInterval(reminderTimer);store.save();admin.close();proxy.close(()=>process.exit(0));setTimeout(()=>process.exit(1),10_000).unref();});
