import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { b64u, randomToken, timingEqual } from './security.js';
import { agentRequestInput, panelResponseInput } from './agent-api.js';
import { openAgentSnapshot, sharedActionNeeded, SHARED_MULTI_CAPABILITY } from './agent-config.js';
import { AtomicRouteSource, runtimeRoutes } from './local-agent.js';
import { verifySnapshot } from './snapshot.js';
import { writeAtomic } from './store.js';
import { handleUpgrade, makeProxyHandler, RELAY_SERVER_OPTIONS } from './proxy.js';
import { Metrics } from './metrics.js';
import { telemetryFromMetrics } from './telemetry.js';
import { HostNet } from './host-net.js';
import { runtimeStats } from './runtime-stats.js';
import { buildId } from './build-id.js';

const DATA_DIR=process.env.AGENT_DATA_DIR||'/app/agent-data',IDENTITY_FILE=path.join(DATA_DIR,'identity.json'),CURRENT_FILE=path.join(DATA_DIR,'current.snapshot'),PREVIOUS_FILE=path.join(DATA_DIR,'previous.snapshot'),METRICS_FILE=path.join(DATA_DIR,'metrics.enc');
const DOMAIN_REQUEST_FILE=path.join(DATA_DIR,'host-domain-request.json'),DOMAIN_STATUS_FILE=path.join(DATA_DIR,'host-domain-status.json');
const UPDATE_REQUEST_FILE=path.join(DATA_DIR,'host-update-request.json'),UPDATE_STATUS_FILE=path.join(DATA_DIR,'host-update-status.json'),UPDATE_READY_FILE=path.join(DATA_DIR,'host-update-ready');
const SHARED_REQUEST_FILE=path.join(DATA_DIR,'host-shared-request.json'),SHARED_STATUS_FILE=path.join(DATA_DIR,'host-shared-status.json'),SHARED_READY_FILE=path.join(DATA_DIR,'host-shared-ready');
// Read the version from the package.json baked into this image, so the version the agent reports
// always matches the code it is actually running — an upgrade rebuilds the image, so a bumped version
// on the panel is proof the new build is live. Fall back to the env/hardcoded value if unreadable.
function codeVersion(){try{return JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;}catch{return process.env.AGENT_VERSION||'0.0.0';}}
const PANEL_URL=cleanPanel(process.env.PANEL_URL),AGENT_DOMAIN=String(process.env.AGENT_DOMAIN||'').trim(),VERSION=codeVersion(),PROXY_PORT=Number(process.env.AGENT_PROXY_PORT||8080);
const AGENT_PROXY_MODE=String(process.env.AGENT_PROXY_MODE||'').trim().toLowerCase(),AGENT_PROXY_IP=String(process.env.AGENT_PROXY_IP||'').trim();
const sha256=value=>b64u(crypto.createHash('sha256').update(value).digest());
const hostNet=new HostNet(path.join(DATA_DIR,'host-net.json'));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function cleanPanel(value){const url=new URL(String(value||''));if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('PANEL_URL must be an HTTPS origin');return url.origin;}
function publicDer(key){return b64u(key.export({format:'der',type:'spki'}));}
function privateDer(key){return b64u(key.export({format:'der',type:'pkcs8'}));}
function signPrivateKey(identity){return crypto.createPrivateKey({key:Buffer.from(identity.signPrivateKey,'base64url'),format:'der',type:'pkcs8'});}
function panelPublicKey(identity){return crypto.createPublicKey({key:Buffer.from(identity.panelSigningPublicKey,'base64url'),format:'der',type:'spki'});}
function panelIdentity(identity){return{algorithm:'Ed25519',keyId:identity.panelKeyId,publicKey:identity.panelSigningPublicKey};}
function storageKey(identity){const key=Buffer.from(identity.agentStorageKey||'','base64url');if(key.length!==32)throw new Error('invalid agent storage key');return key;}

function newIdentity(){const sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519');return{signPublicKey:publicDer(sign.publicKey),signPrivateKey:privateDer(sign.privateKey),boxPublicKey:publicDer(box.publicKey),boxPrivateKey:privateDer(box.privateKey),agentStorageKey:randomToken(32)}}
function loadIdentity(){const identity=JSON.parse(fs.readFileSync(IDENTITY_FILE,'utf8'));if(!identity.agentStorageKey){identity.agentStorageKey=randomToken(32);writeAtomic(IDENTITY_FILE,JSON.stringify(identity));}storageKey(identity);return identity;}

function verifyResponse(response,raw,identity,nonce){const timestamp=Number(response.headers.get('x-aegis-timestamp')),contentHash=response.headers.get('x-aegis-content-sha256')||'',signature=response.headers.get('x-aegis-signature')||'',keyId=response.headers.get('x-aegis-panel-key-id')||'';if(!Number.isSafeInteger(timestamp)||Math.abs(Math.floor(Date.now()/1000)-timestamp)>300||!timingEqual(contentHash,sha256(raw))||!timingEqual(keyId,identity.panelKeyId))throw new Error('panel response identity rejected');const input=panelResponseInput({status:response.status,requestNonce:nonce,timestamp,contentHash});if(!crypto.verify(null,Buffer.from(input),panelPublicKey(identity),Buffer.from(signature,'base64url')))throw new Error('panel response signature rejected');}

async function enroll(){
  fs.mkdirSync(DATA_DIR,{recursive:true,mode:0o700});
  const token=String(process.env.ENROLLMENT_TOKEN||''),alreadyEnrolled=fs.existsSync(IDENTITY_FILE);
  // Enrollment is driven by the token, not merely by whether an identity file exists. A fresh valid
  // token is explicit intent to (re-)register THIS machine, so it must go through even when a stale
  // identity is left over from an earlier install — otherwise a reinstall silently keeps the old,
  // panel-unknown identity and the agent never appears / can't sync (502s). Without a token there is
  // nothing to do but keep what is already there.
  if(!token){
    if(alreadyEnrolled){console.log('AegisRelay Agent 已注册，且未提供注册令牌，保留现有身份。');return;}
    throw new Error('ENROLLMENT_TOKEN is required');
  }
  const identity=newIdentity(),requestNonce=randomToken(16),payload={protocolVersion:1,requestNonce,token,agent:{name:String(process.env.AGENT_NAME||os.hostname()).slice(0,80),signPublicKey:identity.signPublicKey,boxPublicKey:identity.boxPublicKey,agentVersion:VERSION,agentBuild:buildId(),capabilities:['registry-v1','config-v1','proxy-v1','telemetry-v1']},machine:{hostname:os.hostname().slice(0,80),architecture:process.arch,platform:process.platform}};
  const response=await fetch(`${PANEL_URL}/api/agent/v1/enroll`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)}),raw=Buffer.from(await response.arrayBuffer()),result=JSON.parse(raw.toString('utf8'));
  if(!response.ok){
    // A spent/expired token on an already-enrolled machine is just an accidental re-run of the same
    // install command — keep the working identity instead of aborting the installer with a stack
    // trace. A failed first-time enrollment is a real error.
    if(alreadyEnrolled){console.log(`注册令牌无效或已使用（${String(result.error||response.status)}）；本机已注册，保留现有身份。如需重新注册，请在面板重新生成安装命令。`);return;}
    throw new Error(result.error||`enrollment failed (${response.status})`);
  }
  const pinned={...identity,agentId:result.agentId,panelKeyId:result.panelKeyId,panelSigningPublicKey:result.panelSigningPublicKey,panelUrl:PANEL_URL,enrolledAt:new Date().toISOString()};verifyResponse(response,raw,pinned,requestNonce);
  // A re-enrollment replaces the machine's identity; the cached config/metrics were sealed with the
  // old storage key and are unreadable now, and a leftover host-domain status would make the agent keep
  // reporting the previous life's domain — drop them all so the agent re-syncs and reports the freshly
  // configured domain.
  if(alreadyEnrolled)for(const file of [CURRENT_FILE,PREVIOUS_FILE,METRICS_FILE,DOMAIN_STATUS_FILE,DOMAIN_REQUEST_FILE,SHARED_REQUEST_FILE]){try{fs.rmSync(file,{force:true});}catch{}}
  writeAtomic(IDENTITY_FILE,JSON.stringify(pinned));console.log(`AegisRelay Agent registered: ${result.agentId}`);
}

// Every call is bounded: without a limit one lost connection held the live rate (one report at a time)
// and the check-in loop for minutes while playback carried on.
async function signedRequest(identity,method,pathAndQuery,payload=null,timeoutMs=20_000){
  const body=payload===null?Buffer.alloc(0):Buffer.from(JSON.stringify(payload)),timestamp=Math.floor(Date.now()/1000),nonce=randomToken(16),contentHash=sha256(body);
  const signature=b64u(crypto.sign(null,Buffer.from(agentRequestInput({method,path:pathAndQuery,agentId:identity.agentId,timestamp,nonce,contentHash})),signPrivateKey(identity))),headers={'x-aegis-agent-id':identity.agentId,'x-aegis-timestamp':String(timestamp),'x-aegis-nonce':nonce,'x-aegis-content-sha256':contentHash,'x-aegis-signature':signature};
  if(payload!==null)headers['content-type']='application/json';const options={method,headers,signal:AbortSignal.timeout(timeoutMs)};if(method!=='GET'&&payload!==null)options.body=body;
  const response=await fetch(`${PANEL_URL}${pathAndQuery}`,options),raw=Buffer.from(await response.arrayBuffer());verifyResponse(response,raw,identity,nonce);return{response,raw,data:raw.length?JSON.parse(raw.toString('utf8')):null};
}

function sealLocal(snapshot,identity){const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',storageKey(identity),iv),data=Buffer.concat([cipher.update(JSON.stringify(snapshot)),cipher.final()]);return JSON.stringify({v:1,iv:b64u(iv),tag:b64u(cipher.getAuthTag()),data:b64u(data)})}
function openLocal(payload,identity){const env=JSON.parse(payload),decipher=crypto.createDecipheriv('aes-256-gcm',storageKey(identity),Buffer.from(env.iv,'base64url'));decipher.setAuthTag(Buffer.from(env.tag,'base64url'));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(env.data,'base64url')),decipher.final()]).toString('utf8'))}
function loadMetricStore(identity){let data={};if(fs.existsSync(METRICS_FILE)){try{const loaded=openLocal(fs.readFileSync(METRICS_FILE,'utf8'),identity);if(loaded&&typeof loaded==='object'&&!Array.isArray(loaded))data=loaded}catch(error){console.error(`[aegis-agent] cached metrics rejected: ${error.message}`)}}return{data,save(){writeAtomic(METRICS_FILE,sealLocal(data,identity))}}}

function validateRoutes(routes){if(!Array.isArray(routes)||routes.length>100)throw new Error('invalid route count');const aliases=new Set();for(const route of routes){if(!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(route.alias)||aliases.has(route.alias))throw new Error('invalid or duplicate route alias');aliases.add(route.alias);for(const target of [...(route.upstreams||[])]){const url=new URL(target);if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('invalid route upstream');}}return routes;}

class RemoteConfig {
  constructor(identity){this.identity=identity;this.routeSource=new AtomicRouteSource([]);this.revision=0;this.hash=null;this.applyState='waiting';this.error='';}
  load(){if(!fs.existsSync(CURRENT_FILE))return false;const snapshot=openLocal(fs.readFileSync(CURRENT_FILE,'utf8'),this.identity);verifySnapshot(snapshot,panelIdentity(this.identity));this.routeSource.apply(validateRoutes(runtimeRoutes(snapshot.nodes)));this.revision=snapshot.revision;this.hash=snapshot.hash;this.applyState='active';return true;}
  apply(snapshot){const decision=verifySnapshot(snapshot,panelIdentity(this.identity),{currentRevision:this.revision,currentHash:this.hash});if(decision.status==='noop')return decision;const routes=validateRoutes(runtimeRoutes(snapshot.nodes));if(fs.existsSync(CURRENT_FILE))writeAtomic(PREVIOUS_FILE,fs.readFileSync(CURRENT_FILE));writeAtomic(CURRENT_FILE,sealLocal(snapshot,this.identity));this.routeSource.apply(routes);this.revision=snapshot.revision;this.hash=snapshot.hash;this.applyState='active';this.error='';return decision;}
}

function readDomainStatus(){
  try{
    const value=JSON.parse(fs.readFileSync(DOMAIN_STATUS_FILE,'utf8'));
    if(!value||typeof value!=='object')return null;
    return {requestId:String(value.requestId||'').slice(0,80),state:['pending','applying','active','failed'].includes(value.state)?value.state:'failed',
      mode:value.mode==='ip'?'ip':'domain',
      desiredDomain:String(value.desiredDomain||'').slice(0,253),currentDomain:String(value.currentDomain||'').slice(0,253),
      message:String(value.message||'').slice(0,500),updatedAt:String(value.updatedAt||'').slice(0,40)};
  }catch{return null}
}
// The agent runs unprivileged in a container, so it cannot touch host Nginx or certbot. It drops a
// validated request file into the mounted data dir; a narrowly scoped host unit performs the switch.
function requestDomainSwitch(domain,email){
  const desiredDomain=String(domain||'').trim().toLowerCase(),certificateEmail=String(email||'').trim().toLowerCase();
  if(!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(desiredDomain))return null;
  if(!/^[^\s@]+@[^\s@]+$/.test(certificateEmail)||certificateEmail.length>254)return null;
  const requestId=randomToken(18),requestedAt=new Date().toISOString();
  writeAtomic(DOMAIN_STATUS_FILE,`${JSON.stringify({requestId,state:'pending',mode:'domain',desiredDomain,currentDomain:effectiveDomain(),message:'等待主机申请证书并切换 Nginx',updatedAt:requestedAt})}\n`);
  writeAtomic(DOMAIN_REQUEST_FILE,`${JSON.stringify({version:1,requestId,mode:'domain',desiredDomain,certificateEmail,requestedAt})}\n`);
  return desiredDomain;
}
// IP reverse-proxy mode carries no domain or email: the host unit detects the public IP and serves
// plain HTTP. Same constrained request/status file plumbing as a domain switch.
function requestIpSwitch(){
  const requestId=randomToken(18),requestedAt=new Date().toISOString();
  writeAtomic(DOMAIN_STATUS_FILE,`${JSON.stringify({requestId,state:'pending',mode:'ip',desiredDomain:'',currentDomain:effectiveDomain(),message:'等待主机切换为 IP 反代（HTTP）',updatedAt:requestedAt})}\n`);
  writeAtomic(DOMAIN_REQUEST_FILE,`${JSON.stringify({version:1,requestId,mode:'ip',requestedAt})}\n`);
  return true;
}
// Panel-requested update: the request names nothing but an id. The host unit (installed by the
// installer/upgrader, which also drops host-update-ready) runs the official update for it.
function readUpdateStatus(){
  try{const v=JSON.parse(fs.readFileSync(UPDATE_STATUS_FILE,'utf8'));if(!v||typeof v!=='object')return null;
    return{requestId:String(v.requestId||'').slice(0,80),state:['pending','applying','active','failed'].includes(v.state)?v.state:'failed',message:String(v.message||'').slice(0,500),updatedAt:String(v.updatedAt||'').slice(0,40)}}catch{return null}
}
function requestHostUpdate(requestId){
  if(!/^[A-Za-z0-9_-]{8,80}$/.test(String(requestId||''))||!fs.existsSync(UPDATE_READY_FILE))return;
  if(fs.existsSync(UPDATE_REQUEST_FILE)||readUpdateStatus()?.requestId===requestId)return;
  const requestedAt=new Date().toISOString();
  writeAtomic(UPDATE_STATUS_FILE,`${JSON.stringify({requestId,state:'pending',message:'等待主机开始更新',updatedAt:requestedAt})}\n`);
  writeAtomic(UPDATE_REQUEST_FILE,`${JSON.stringify({version:1,requestId,requestedAt})}\n`);
}
// Shared domain: the panel names the certificate bundle this machine should serve ('' for none). The
// agent fetches the sealed bundle and hands it to a constrained host unit that owns Nginx; the
// request file, which holds the key, is removed by that unit as soon as it has been read.
function readSharedStatus(){
  try{const v=JSON.parse(fs.readFileSync(SHARED_STATUS_FILE,'utf8'));if(!v||typeof v!=='object')return null;
    return{hash:String(v.hash||'').slice(0,80),state:['pending','applying','active','removed','failed'].includes(v.state)?v.state:'failed',message:String(v.message||'').slice(0,300),updatedAt:String(v.updatedAt||'').slice(0,40)}}catch{return null}
}
// The installer writes the version of the host unit into the marker file.
function sharedCapabilities(){try{const unit=Number(fs.readFileSync(SHARED_READY_FILE,'utf8'));return['shared-domain-v1',...(unit>=2?[SHARED_MULTI_CAPABILITY]:[])]}catch{return[]}}
async function syncSharedDomain(identity,wanted){
  if(typeof wanted!=='string'||!fs.existsSync(SHARED_READY_FILE)||fs.existsSync(SHARED_REQUEST_FILE)||!sharedActionNeeded(wanted,readSharedStatus()))return;
  let request={version:1,action:'remove',hash:''};
  if(wanted){
    const result=await signedRequest(identity,'GET','/api/agent/v1/shared-domain');if(!result.response.ok)return;
    const bundle=openAgentSnapshot({envelope:result.data,identity});if(bundle.kind!=='shared-domain')throw new Error('unexpected shared domain bundle');
    request={version:1,action:'apply',hash:bundle.hash,...(bundle.sites?{sites:bundle.sites}:{domain:bundle.domain,cert:bundle.cert,key:bundle.key})};
  }
  writeAtomic(SHARED_STATUS_FILE,`${JSON.stringify({hash:request.hash,state:'pending',message:'等待主机配置共用域名',updatedAt:new Date().toISOString()})}\n`);
  writeAtomic(SHARED_REQUEST_FILE,`${JSON.stringify(request)}\n`);
}
function domainSwitchNeeded(desired){
  if(!desired||(effectiveMode()==='domain'&&desired===effectiveDomain()))return false;
  if(fs.existsSync(DOMAIN_REQUEST_FILE))return false;
  const status=readDomainStatus();
  if(!status||status.mode!=='domain'||status.desiredDomain!==desired)return true;
  if(['pending','applying'].includes(status.state))return false;
  if(status.state==='active')return false;
  const age=Date.now()-Date.parse(status.updatedAt||'');
  return Number.isFinite(age)&&age>10*60_000;
}
function ipSwitchNeeded(){
  if(effectiveMode()==='ip')return false;
  if(fs.existsSync(DOMAIN_REQUEST_FILE))return false;
  const status=readDomainStatus();
  if(!status||status.mode!=='ip')return true;
  if(['pending','applying','active'].includes(status.state))return false;
  const age=Date.now()-Date.parse(status.updatedAt||'');
  return Number.isFinite(age)&&age>10*60_000;
}
function effectiveMode(){const status=readDomainStatus();if(status&&status.state==='active')return status.mode||'domain';if(AGENT_PROXY_MODE==='ip')return'ip';return AGENT_DOMAIN?'domain':(AGENT_PROXY_IP?'ip':'domain')}
function effectiveDomain(){const status=readDomainStatus();if(status&&status.state==='active'&&status.currentDomain)return status.currentDomain;return effectiveMode()==='ip'?AGENT_PROXY_IP:AGENT_DOMAIN}

async function acknowledge(identity,config,status,error='',proxyHealthy=true){const payload={protocolVersion:1,revision:config.revision,hash:config.hash,status,error:String(error||'').slice(0,240),proxyHealthy};const result=await signedRequest(identity,'POST','/api/agent/v1/ack',payload);if(!result.response.ok)throw new Error(result.data?.error||`ack failed (${result.response.status})`);}

async function pollConfig(identity,config,proxyHealthy){const pathAndQuery=`/api/agent/v1/config?after=${config.revision}&wait=0`,result=await signedRequest(identity,'GET',pathAndQuery);if(result.response.status===204)return false;if(!result.response.ok)throw new Error(result.data?.error||`config poll failed (${result.response.status})`);let snapshot;try{snapshot=openAgentSnapshot({envelope:result.data,identity});config.apply(snapshot);await acknowledge(identity,config,'applied','',proxyHealthy);return true;}catch(error){if(snapshot)try{await acknowledge(identity,{revision:snapshot.revision,hash:snapshot.hash},'rejected',error.message,proxyHealthy)}catch{}throw error;}}

function startProxy(config,identity,metricStore,health){const metrics=new Metrics(metricStore),key=storageKey(identity),relay=makeProxyHandler(config.routeSource,key,metrics),server=http.createServer(RELAY_SERVER_OPTIONS,(req,res)=>{res.on('error',()=>{});try{const out=relay(req,res);if(out&&typeof out.catch==='function')out.catch(error=>{console.error('[aegis-agent] relay error',error?.message||error);if(!res.headersSent&&!res.writableEnded){res.writeHead(502,{'cache-control':'no-store'});res.end('bad gateway')}})}catch(error){if(!res.headersSent&&!res.writableEnded){res.writeHead(502,{'cache-control':'no-store'});res.end('bad gateway')}}});server.requestTimeout=0;server.keepAliveTimeout=75_000;server.keepAliveTimeoutBuffer=5_000;server.headersTimeout=80_000;server.on('connection',socket=>{socket.setNoDelay(true);socket.setKeepAlive(true,15_000)});server.on('clientError',(_error,socket)=>{if(!socket.destroyed)socket.destroy()});server.on('upgrade',(req,socket,head)=>{socket.on('error',()=>socket.destroy());try{handleUpgrade(req,socket,head,config.routeSource,key,metrics)}catch{socket.destroy()}});return new Promise((resolve,reject)=>{let started=false;server.on('error',error=>{if(!started)return reject(error);health.proxyHealthy=server.listening;console.error(`[aegis-agent] proxy server error: ${error?.message||error}`)});server.on('close',()=>{health.proxyHealthy=false});server.listen(PROXY_PORT,'0.0.0.0',()=>{started=true;resolve({server,metrics})})})}

async function checkIn(identity,config,startedAt,bootId,proxyHealthy,telemetry){const payload={protocolVersion:1,agentVersion:VERSION,agentBuild:buildId(),bootId,uptimeSeconds:Math.floor((Date.now()-startedAt)/1000),currentRevision:config.revision,currentConfigId:config.hash,applyState:config.applyState,proxyHealthy,domain:effectiveDomain(),proxyMode:effectiveMode(),domainStatus:readDomainStatus(),certificateNotAfter:null,capabilities:['registry-v1','config-v1','proxy-v1','telemetry-v1',...(fs.existsSync(UPDATE_READY_FILE)?['host-update-v1']:[]),...sharedCapabilities()],updateStatus:readUpdateStatus(),sharedStatus:readSharedStatus(),telemetry},result=await signedRequest(identity,'POST','/api/agent/v1/check-in',payload);if(!result.response.ok)throw new Error(result.data?.error||`check-in failed (${result.response.status})`);return result.data;}

async function run(){const identity=loadIdentity();if(identity.panelUrl!==PANEL_URL)throw new Error('pinned panel URL mismatch');const config=new RemoteConfig(identity);try{config.load()}catch(error){config.error=`cached config rejected: ${error.message}`;config.applyState='error';}const health={proxyHealthy:true};const metricStore=loadMetricStore(identity),runtime=await startProxy(config,identity,metricStore,health),server=runtime.server,metrics=runtime.metrics,startedAt=Date.now(),bootId=randomToken(16),healthy=()=>health.proxyHealthy&&server.listening;let delay=2_000,failures=0,lastMetricSave=0;
  // Probe-style live rate: right after each one-second sample, while the panel advertises the
  // channel (older panels do not, and a 404 turns it off until the next check-in re-offers it).
  // A report that comes in while one is in flight is sent as soon as that one returns, with the
  // numbers of that moment, so a stream starting or stopping is never held back a whole second.
  const live={enabled:false,busy:false,again:false};
  const pushLive=()=>{if(!live.enabled)return;if(live.busy){live.again=true;return;}live.busy=true;live.again=false;
    signedRequest(identity,'POST','/api/agent/v1/live',metrics.liveView(),3_000).then(r=>{if(r.response.status===404)live.enabled=false}).catch(()=>{}).finally(()=>{live.busy=false;if(live.again)pushLive()})};
  metrics.onTick?.(pushLive);for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{try{metricStore.save()}catch{}server.close(()=>process.exit(0));server.closeIdleConnections?.();setTimeout(()=>process.exit(0),5_000).unref()});for(;;){try{const telemetry=telemetryFromMetrics(metrics.snapshot(config.routeSource.getRoutes()),runtimeStats(),hostNet.read());if(Date.now()-lastMetricSave>=60_000){lastMetricSave=Date.now();try{metricStore.save()}catch(error){console.error('[aegis-agent] metrics save failed',error?.message||error)}}const status=await checkIn(identity,config,startedAt,bootId,healthy(),telemetry);live.enabled=Number(status.liveSeconds)>0;if(status.updateRequestId)requestHostUpdate(status.updateRequestId);const desiredMode=String(status.desiredMode||'');if(desiredMode==='ip'){if(ipSwitchNeeded())requestIpSwitch()}else if(status.desiredDomain){if(domainSwitchNeeded(status.desiredDomain))requestDomainSwitch(status.desiredDomain,status.certificateEmail)}try{await syncSharedDomain(identity,status.sharedDomainHash)}catch(error){console.error(`[aegis-agent] shared domain: ${error?.message||error}`)}if(Number(status.desiredRevision||0)>config.revision)await pollConfig(identity,config,healthy());failures=0;delay=Math.max(2_000,Number(status.heartbeatSeconds||15)*1000)}catch(error){config.error=String(error.message||error).slice(0,160);console.error(`[aegis-agent] ${config.error}`);delay=Math.min(60_000,2_000*2**Math.min(failures++,5))}await sleep(delay)}}

if(process.argv.includes('--enroll'))await enroll();else await run();
