import { noteActivity, offeredUpdate } from './agent-rollout.js';
import { roundRate } from './rate-history.js';
import crypto from 'node:crypto';
import { b64u, isPrivateIP, randomToken, RateLimiter, requestIp, timingEqual } from './security.js';
import { ensurePanelSigningIdentity } from './snapshot.js';
import { compileAgentDesiredSnapshot } from './snapshot.js';
import { LOCAL_AGENT_ID, normalizeAgentDomain, replaceAgentDeployments } from './agent-registry.js';
import { sealAgentSnapshot } from './agent-config.js';
import { sanitizeTelemetry } from './telemetry.js';
import { isBuildId } from './build-id.js';

export const AGENT_PROTOCOL_VERSION=1;
export const ENROLLMENT_TTL_MS=10*60_000;
const EMPTY_SHA256=b64u(crypto.createHash('sha256').update(Buffer.alloc(0)).digest());

const sha256=value=>b64u(crypto.createHash('sha256').update(value).digest());
const nowSeconds=()=>Math.floor(Date.now()/1000);
const safeName=value=>{
  const name=String(value||'').trim();
  if(!name||name.length>80||/[\r\n\0]/.test(name))throw new Error('机器名称应为 1–80 个字符');
  return name;
};
export const normalizeCertificateEmail=value=>{const email=String(value||'').trim();if(!email||email.length>254||/[\r\n\0]/.test(email)||!/^[^\s@]+@[^\s@]+$/.test(email))throw new Error('请先配置有效的统一证书邮箱');return email;};
const shellQuote=value=>`'${String(value).replaceAll("'",`'"'"'`)}'`;

function publicHttpsOrigin(value) {
  let url;
  try { url=new URL(String(value||'')); } catch { throw new Error('请先在部署向导配置 HTTPS 公网域名'); }
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('PUBLIC_BASE_URL 必须是纯 HTTPS 域名');
  return url.origin;
}

export function enrollmentDigest(token) {
  return sha256(Buffer.from(String(token),'utf8'));
}

export function issueEnrollment(data,{name,domain='',routeIds=[],now=Date.now()}={}) {
  const agentName=safeName(name),agentDomain=normalizeAgentDomain(domain),knownRoutes=new Set((data.routes||[]).map(route=>route.id));
  const selected=[...new Set((Array.isArray(routeIds)?routeIds:[]).map(String))];
  if(selected.some(id=>!knownRoutes.has(id)))throw new Error('选择了不存在的 Emby 节点');
  const token=randomToken(32),createdAt=new Date(now).toISOString(),expiresAt=new Date(now+ENROLLMENT_TTL_MS).toISOString();
  data.enrollmentTokens=Array.isArray(data.enrollmentTokens)?data.enrollmentTokens:[];
  data.enrollmentTokens=data.enrollmentTokens.filter(item=>!item.usedAt&&!item.revokedAt&&new Date(item.expiresAt).getTime()>now-60_000).slice(-49);
  const record={id:randomToken(16),digest:enrollmentDigest(token),name:agentName,domain:agentDomain,routeIds:selected,createdAt,expiresAt,usedAt:null,revokedAt:null};
  data.enrollmentTokens.push(record);
  return {record,token};
}

export function consumeEnrollment(data,token,agentInput,now=Date.now()) {
  const digest=enrollmentDigest(token),tokens=Array.isArray(data.enrollmentTokens)?data.enrollmentTokens:[];
  const record=tokens.find(item=>timingEqual(item.digest||'',digest));
  if(!record||record.usedAt||record.revokedAt||new Date(record.expiresAt).getTime()<now)throw Object.assign(new Error('注册令牌无效、已使用或已过期'),{status:401});
  const signPublicKey=validatePublicKey(agentInput.signPublicKey,'ed25519'),boxPublicKey=validatePublicKey(agentInput.boxPublicKey,'x25519');
  const at=new Date(now).toISOString(),agentId=randomToken(16);
  const agent={id:agentId,name:record.name,transport:'poll',domain:record.domain,state:'active',signPublicKey,boxPublicKey,
    agentVersion:String(agentInput.agentVersion||'unknown').slice(0,32),agentBuild:isBuildId(agentInput.agentBuild)?agentInput.agentBuild:'',capabilities:cleanCapabilities(agentInput.capabilities),
    machine:cleanMachine(agentInput.machine),applyState:'waiting',proxyHealthy:false,desiredRevision:0,appliedRevision:0,
    enrolledAt:at,createdAt:at,updatedAt:at,lastSeen:null};
  data.agents=Array.isArray(data.agents)?data.agents:[];data.agents.push(agent);
  replaceAgentDeployments(data,agentId,record.routeIds||[],at);
  record.usedAt=at;record.agentId=agentId;delete record.digest;
  return agent;
}

function cleanCapabilities(value) {
  return [...new Set((Array.isArray(value)?value:[]).map(item=>String(item)).filter(item=>/^[a-z0-9-]{1,32}$/.test(item)))].slice(0,16);
}

// 'ip' = serve over the machine's public IP on plain HTTP; 'domain' = HTTPS via Let's Encrypt.
function cleanProxyMode(value) { return value==='ip'?'ip':value==='domain'?'domain':''; }

function cleanMachine(value={}) {
  const out={};
  for(const field of ['hostname','architecture','platform']){
    const item=String(value[field]||'').trim();
    if(item&&!/[\r\n\0]/.test(item))out[field]=item.slice(0,80);
  }
  return out;
}

function validatePublicKey(value,expectedType) {
  try {
    const encoded=String(value||''),der=Buffer.from(encoded,'base64url');
    if(!encoded||der.toString('base64url')!==encoded)throw new Error();
    const key=crypto.createPublicKey({key:der,format:'der',type:'spki'});
    if(key.asymmetricKeyType!==expectedType)throw new Error();
    return b64u(key.export({format:'der',type:'spki'}));
  } catch { throw Object.assign(new Error(`无效的 ${expectedType} 公钥`),{status:400}); }
}

export function enrollmentInstallCommand({publicBaseUrl,token,name,domain,email}) {
  const origin=publicHttpsOrigin(publicBaseUrl);
  const agentDomain=normalizeAgentDomain(domain);
  const base=`curl -fsSL ${origin}/agent-install.sh | sudo sh -s -- --panel ${shellQuote(origin)} --token ${shellQuote(token)} --name ${shellQuote(safeName(name))}`;
  // No domain means IP reverse-proxy mode: the machine serves Emby over its public IP on plain HTTP,
  // so no certificate (and therefore no certificate email) is required.
  if(!agentDomain)return `${base} --mode ip`;
  return `${base} --domain ${shellQuote(agentDomain)} --email ${shellQuote(normalizeCertificateEmail(email))}`;
}

function canonicalQuery(url) {
  const entries=[...url.searchParams.entries()].sort((a,b)=>Buffer.compare(Buffer.from(a[0]),Buffer.from(b[0]))||Buffer.compare(Buffer.from(a[1]),Buffer.from(b[1])));
  const encode=value=>encodeURIComponent(value).replace(/[!'()*]/g,ch=>`%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return entries.length?`${url.pathname}?${entries.map(([key,value])=>`${encode(key)}=${encode(value)}`).join('&')}`:url.pathname;
}

const rate=v=>{const n=Number(v);return Number.isFinite(n)&&n>=0&&n<1e6?roundRate(n):0};
const count=v=>{const n=Number(v);return Number.isSafeInteger(n)&&n>=0&&n<1e6?n:0};
export function cleanLive(v){
  if(!v||typeof v!=='object'||Array.isArray(v))return null;const nodes=Array.isArray(v.nodes)?v.nodes.slice(0,200):[];
  return{totalMbps:rate(v.totalMbps),active:count(v.active),idle:count(v.idle),waiting:count(v.waiting),nodes:nodes.filter(n=>n&&typeof n.id==='string'&&n.id.length<=80).map(n=>({id:n.id,currentMbps:rate(n.currentMbps),active:count(n.active)}))};
}
// A machine on the live channel reports its rate every second; its full check-in can stay slower.
export const liveFresh=(agent,now=Date.now())=>Number(agent?.live?.at)>now-4000;
export function agentRequestInput({method,path,agentId,timestamp,nonce,contentHash}) {
  return ['AegisRelay-Agent-Request-v1',String(method).toUpperCase(),path,agentId,String(timestamp),nonce,contentHash].join('\n');
}

export function panelResponseInput({status,requestNonce,timestamp,contentHash}) {
  return ['AegisRelay-Panel-Response-v1',String(status),requestNonce,String(timestamp),contentHash].join('\n');
}

async function readBody(req,limit=256*1024) {
  let size=0;const chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>limit)throw Object.assign(new Error('request too large'),{status:413});chunks.push(chunk);}
  const raw=Buffer.concat(chunks);let parsed;
  try{parsed=raw.length?JSON.parse(raw.toString('utf8')):{}}catch{throw Object.assign(new Error('invalid JSON'),{status:400});}
  return {raw,parsed};
}

function importPanelPrivate(identity) { return crypto.createPrivateKey({key:Buffer.from(identity.privateKey,'base64url'),format:'der',type:'pkcs8'}); }
function baseHeaders(extra={}) { return {'cache-control':'no-store','content-type':'application/json; charset=utf-8','x-content-type-options':'nosniff','referrer-policy':'no-referrer',...extra}; }

export class AgentApi {
  constructor({store,version='0.0.0',onTelemetry=null,onLive=null,sharedDomain=null}) {
    this.sharedDomain=sharedDomain;
    this.onTelemetry=typeof onTelemetry==='function'?onTelemetry:null;this.onLive=typeof onLive==='function'?onLive:null;
    this.store=store;this.version=version;this.panelIdentity=ensurePanelSigningIdentity(store);this.nonces=new Map();
    // Enrollment is the only unauthenticated agent endpoint. Tokens are 32-byte digests so guessing
    // is hopeless, but without a limiter the endpoint is still free CPU and audit-log spam.
    this.enrollLimiter=new RateLimiter(12,10*60_000);
    // Control-plane work must never stall the media data plane, so desired snapshots are compiled
    // once per configuration epoch instead of on every heartbeat, and pollers park on a long poll.
    this.epoch=1;this.cache=new Map();this.waiters=new Set();
  }

  // Called by the panel whenever routes, deployments or agents change.
  // The desired revision used to be recompiled lazily, on the machine's next heartbeat. Until then
  // agent.desiredRevision still equalled appliedRevision, so a card whose node selection had just
  // been changed reported 「配置已同步」 for up to a full heartbeat while the machine was in fact
  // still serving the old node set — the change looked like it had silently done nothing. Recompile
  // right here instead: it is one signature per machine, the result is what the next poll would have
  // cached anyway, and the panel now says 「等待同步」 until the machine has actually applied it.
  invalidate() {
    this.epoch++;this.cache.clear();
    for(const agent of Array.isArray(this.store.data.agents)?this.store.data.agents:[]){
      if(agent.id===LOCAL_AGENT_ID||agent.state==='revoked')continue;
      // A single unusable machine record must never break the change for every other machine.
      try{ this.desired(agent); }catch{}
    }
    this.wake();
  }
  wake() { for(const waiter of [...this.waiters])waiter.release('changed'); }

  waitForConfig(seconds) {
    const waiter={done:false};
    waiter.promise=new Promise(resolve=>{
      waiter.release=reason=>{if(waiter.done)return;waiter.done=true;this.waiters.delete(waiter);clearTimeout(waiter.timer);resolve(reason)};
      waiter.timer=setTimeout(()=>waiter.release('timeout'),Math.max(1,seconds)*1000);
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
    return waiter;
  }

  send(res,status,payload,requestNonce='enroll') {
    if(res.writableEnded||res.destroyed)return;
    const raw=status===204?Buffer.alloc(0):Buffer.from(JSON.stringify(payload)),timestamp=nowSeconds(),contentHash=sha256(raw);
    const signature=b64u(crypto.sign(null,Buffer.from(panelResponseInput({status,requestNonce,timestamp,contentHash})),importPanelPrivate(this.panelIdentity)));
    const responseHeaders=baseHeaders({'x-aegis-panel-key-id':this.panelIdentity.keyId,'x-aegis-timestamp':String(timestamp),'x-aegis-content-sha256':contentHash,'x-aegis-signature':signature});if(status===204)delete responseHeaders['content-type'];
    res.writeHead(status,responseHeaders);res.end(raw);
  }

  reject(res,error,nonce='error') { this.send(res,error.status||400,{error:String(error.message||'request rejected').slice(0,160)},nonce); }

  verify(req,url,raw) {
    const id=String(req.headers['x-aegis-agent-id']||''),timestamp=Number(req.headers['x-aegis-timestamp']),nonce=String(req.headers['x-aegis-nonce']||''),contentHash=String(req.headers['x-aegis-content-sha256']||''),signature=String(req.headers['x-aegis-signature']||'');
    const agent=this.store.data.agents.find(item=>item.id===id&&item.id!=='local');
    if(!agent||agent.state==='revoked')throw Object.assign(new Error('unknown agent'),{status:401,nonce});
    if(!Number.isSafeInteger(timestamp)||Math.abs(nowSeconds()-timestamp)>300)throw Object.assign(new Error('request timestamp rejected'),{status:401,nonce});
    const expected=sha256(raw);if(!timingEqual(contentHash,expected))throw Object.assign(new Error('request body hash mismatch'),{status:401,nonce});
    let publicKey;try{publicKey=crypto.createPublicKey({key:Buffer.from(agent.signPublicKey,'base64url'),format:'der',type:'spki'});}catch{throw Object.assign(new Error('agent key invalid'),{status:401,nonce});}
    const input=agentRequestInput({method:req.method,path:canonicalQuery(url),agentId:id,timestamp,nonce,contentHash});
    if(!signature||!crypto.verify(null,Buffer.from(input),publicKey,Buffer.from(signature,'base64url')))throw Object.assign(new Error('request signature rejected'),{status:401,nonce});
    const at=Date.now();for(const [key,seen] of this.nonces)if(at-seen>10*60_000)this.nonces.delete(key);
    const nonceKey=`${id}:${nonce}`;if(!/^[A-Za-z0-9_-]{20,64}$/.test(nonce)||this.nonces.has(nonceKey))throw Object.assign(new Error('request nonce rejected'),{status:409,nonce});
    this.nonces.set(nonceKey,at);return {agent,nonce};
  }

  desired(agent) {
    // Recompiling means canonical JSON + SHA-256 + an Ed25519 signature. Doing that on every poll
    // burned CPU shared with proxied playback, so reuse it until the configuration actually changes.
    const cached=this.cache.get(agent.id);
    if(cached&&cached.epoch===this.epoch){agent.desiredRevision=cached.snapshot.revision;agent.desiredHash=cached.snapshot.hash;return cached.snapshot;}
    const compiled=compileAgentDesiredSnapshot({data:this.store.data,agentId:agent.id,previousState:agent.desiredState||null,signingIdentity:this.panelIdentity});
    agent.desiredState=compiled.state;agent.desiredRevision=compiled.snapshot.revision;agent.desiredHash=compiled.snapshot.hash;
    this.cache.set(agent.id,{epoch:this.epoch,snapshot:compiled.snapshot});
    return compiled.snapshot;
  }

  async handle(req,res) {
    const url=new URL(req.url,'http://agent.invalid');let requestNonce='error';
    try{
      if(req.method==='POST'&&url.pathname==='/api/agent/v1/enroll'){
        if(!this.enrollLimiter.take(requestIp(req)))throw Object.assign(new Error('too many enrollment attempts, try again later'),{status:429});
        const {parsed}=await readBody(req),agentInput=parsed.agent||{};requestNonce=String(parsed.requestNonce||'enroll');
        if(parsed.protocolVersion!==AGENT_PROTOCOL_VERSION)throw Object.assign(new Error('unsupported protocol version'),{status:400});
        const agent=consumeEnrollment(this.store.data,parsed.token, {...agentInput,machine:parsed.machine});
        this.store.audit('agent.enrolled',requestIp(req),agent.id);
        return this.send(res,201,{protocolVersion:AGENT_PROTOCOL_VERSION,agentId:agent.id,panelKeyId:this.panelIdentity.keyId,panelSigningPublicKey:this.panelIdentity.publicKey,serverTime:nowSeconds(),poll:{path:'/api/agent/v1/config',maxWaitSeconds:25,heartbeatSeconds:10}},requestNonce);
      }
      if(req.method==='POST'&&url.pathname==='/api/agent/v1/check-in'){
        const {raw,parsed}=await readBody(req),verified=this.verify(req,url,raw);requestNonce=verified.nonce;
        const agent=verified.agent,at=new Date().toISOString(),seenAt=Date.parse(agent.lastSeen||'')||0;agent.lastSeen=at;agent.updatedAt=at;agent.agentVersion=String(parsed.agentVersion||agent.agentVersion||'unknown').slice(0,32);agent.agentBuild=isBuildId(parsed.agentBuild)?parsed.agentBuild:'';agent.applyState=['active','waiting','error'].includes(parsed.applyState)?parsed.applyState:'waiting';agent.proxyHealthy=parsed.proxyHealthy===true;agent.appliedRevision=Number.isSafeInteger(parsed.currentRevision)?Math.max(0,parsed.currentRevision):Number(agent.appliedRevision||0);agent.capabilities=cleanCapabilities(parsed.capabilities);agent.reportedDomain=normalizeAgentDomain(parsed.domain||'');agent.proxyMode=cleanProxyMode(parsed.proxyMode)||agent.proxyMode||(agent.domain?'domain':'ip');if(parsed.domainStatus&&typeof parsed.domainStatus==='object'){const d=parsed.domainStatus,mode=cleanProxyMode(d.mode)||'domain';agent.domainStatus={requestId:String(d.requestId||'').slice(0,80),state:['pending','applying','active','failed'].includes(d.state)?d.state:'failed',mode,desiredDomain:normalizeAgentDomain(d.desiredDomain||''),currentDomain:normalizeAgentDomain(d.currentDomain||''),message:String(d.message||'').slice(0,500),updatedAt:String(d.updatedAt||'').slice(0,40)};if(agent.domainStatus.state==='active'){agent.proxyMode=mode;agent.domain=agent.domainStatus.currentDomain||(mode==='ip'?agent.reportedDomain:agent.domain)||'';if(mode==='ip'){if(agent.desiredMode==='ip')delete agent.desiredMode;}else if(agent.desiredDomain===agent.domain){delete agent.desiredDomain;delete agent.desiredMode;}}}else if(agent.reportedDomain&&!agent.desiredDomain&&!agent.desiredMode)agent.domain=agent.reportedDomain;
        const from=requestIp(req);if(!isPrivateIP(from))agent.publicIp=from;
        if(parsed.sharedStatus&&typeof parsed.sharedStatus==='object'){const s=parsed.sharedStatus;agent.sharedStatus={hash:String(s.hash||'').slice(0,80),state:['pending','applying','active','removed','failed'].includes(s.state)?s.state:'failed',message:String(s.message||'').slice(0,300),updatedAt:String(s.updatedAt||'').slice(0,40)};}else delete agent.sharedStatus;
        // Panel-requested update: the agent relays the host unit's progress. Once the host has finished
        // (or failed) the request the panel stops offering it; a request nobody picks up expires.
        if(parsed.updateStatus&&typeof parsed.updateStatus==='object'){const u=parsed.updateStatus;agent.updateStatus={requestId:String(u.requestId||'').slice(0,80),state:['pending','applying','active','failed'].includes(u.state)?u.state:'failed',message:String(u.message||'').slice(0,500),updatedAt:String(u.updatedAt||'').slice(0,40)};}
        if(agent.updateRequest&&(agent.updateStatus?.requestId===agent.updateRequest.id&&['active','failed'].includes(agent.updateStatus.state)||!agent.updateRequest.whenQuiet&&Date.now()-Date.parse(agent.updateRequest.at)>30*60_000))delete agent.updateRequest;
        if(parsed.telemetry!==undefined){const telemetry=sanitizeTelemetry(parsed.telemetry);if(!telemetry)throw Object.assign(new Error('invalid agent telemetry'),{status:400,nonce:requestNonce});agent.telemetry=telemetry;agent.lastTelemetryAt=at;noteActivity(agent,telemetry.active>0,Date.now(),seenAt);try{this.onTelemetry?.()}catch{}}
        // Heartbeat state is disposable; the panel's periodic flush persists it. Writing the whole
        // encrypted store synchronously on every check-in stalled the event loop serving playback.
        const snapshot=this.desired(agent);delete agent.error;
        // Agents poll for config with wait=0, so a machine only learns about a change on its next
        // heartbeat — and it is already asleep when the change happens. At a flat 30s beat a node
        // de-selected in the panel kept being served for up to half a minute, which reads as
        // "取消勾选没有生效". The beat is the only lever the panel has here, so keep it short enough
        // that the wait is never mistaken for a failure. A check-in is one signature each way, so
        // 10s costs little; a machine that still has un-applied configuration is asked back sooner
        // still. Agents have always honoured this field (clamped to a 5s floor), so no probe update
        // is needed, and one that keeps failing to apply backs off on its own error path.
        const pendingConfig=snapshot.revision>Number(agent.appliedRevision||0);
        // While a machine is moving bytes, ask it back every 2s so the dashboard's live rate trails
        // the real one by seconds, not by a 10-15s heartbeat. Idle machines stay on the slow beat.
        const streaming=t=>Number(t?.active)>0||Number(t?.perf?.currentMbps)>0;
        return this.send(res,200,{protocolVersion:AGENT_PROTOCOL_VERSION,serverTime:nowSeconds(),desiredRevision:snapshot.revision,heartbeatSeconds:pendingConfig?2:streaming(agent.telemetry)?(liveFresh(agent)?5:2):10,liveSeconds:1,agentVersion:this.version,desiredDomain:agent.desiredDomain||'',desiredMode:agent.desiredMode||'',certificateEmail:this.store.data.settings?.certificateEmail||'',updateRequestId:offeredUpdate(agent),...(this.sharedDomain?{sharedDomainHash:this.sharedDomain.bundleFor(agent)?.hash||''}:{})},requestNonce);
      }
      // Probe-style live rate: a few numbers, sent each second while the machine moves bytes, so the
      // dashboard trails the real rate by about a second instead of by a heartbeat plus a coalesce.
      if(req.method==='POST'&&url.pathname==='/api/agent/v1/live'){
        const {raw,parsed}=await readBody(req),verified=this.verify(req,url,raw);requestNonce=verified.nonce;
        const live=cleanLive(parsed);if(!live)throw Object.assign(new Error('invalid live rate'),{status:400,nonce:requestNonce});
        // A live report is proof the machine is up, even while its slower check-in is retrying.
        verified.agent.live={...live,at:Date.now()};if(live.active)noteActivity(verified.agent,true);verified.agent.lastSeen=new Date().toISOString();try{this.onLive?.(verified.agent)}catch{}
        return this.send(res,200,{ok:true},requestNonce);
      }
      if(req.method==='GET'&&url.pathname==='/api/agent/v1/config'){
        const {raw}=await readBody(req),verified=this.verify(req,url,raw);requestNonce=verified.nonce;
        const after=Math.max(0,Number(url.searchParams.get('after')||0));if(!Number.isSafeInteger(after))throw Object.assign(new Error('invalid config revision'),{status:400,nonce:requestNonce});
        const at=new Date().toISOString();verified.agent.lastSeen=at;verified.agent.updatedAt=at;
        let snapshot=this.desired(verified.agent);
        if(after>=snapshot.revision){
          // Long poll: park until the configuration changes instead of making the agent hammer us.
          const wait=Math.min(25,Math.max(0,Number(url.searchParams.get('wait')||0)));
          if(wait>0){
            let gone=false;const waiter=this.waitForConfig(wait);
            const abandon=()=>{gone=true;waiter.release('closed')};
            res.once('close',abandon);
            await waiter.promise;
            res.off('close',abandon);
            if(gone||res.writableEnded||res.destroyed)return;
            snapshot=this.desired(verified.agent);
          }
          if(after>=snapshot.revision)return this.send(res,204,null,requestNonce);
        }
        return this.send(res,200,sealAgentSnapshot({agent:verified.agent,snapshot,panelIdentity:this.panelIdentity}),requestNonce);
      }
      // The shared domain's certificate and key, sealed for this one machine like its configuration.
      if(req.method==='GET'&&url.pathname==='/api/agent/v1/shared-domain'){
        const {raw}=await readBody(req),verified=this.verify(req,url,raw);requestNonce=verified.nonce;
        const bundle=this.sharedDomain?.bundleFor(verified.agent);if(!bundle)throw Object.assign(new Error('not a shared domain member'),{status:404,nonce:requestNonce});
        return this.send(res,200,sealAgentSnapshot({agent:verified.agent,snapshot:bundle,panelIdentity:this.panelIdentity}),requestNonce);
      }
      if(req.method==='POST'&&url.pathname==='/api/agent/v1/ack'){
        const {raw,parsed}=await readBody(req),verified=this.verify(req,url,raw);requestNonce=verified.nonce;const agent=verified.agent,revision=Number(parsed.revision),status=parsed.status;
        if(!Number.isSafeInteger(revision)||revision<1||!['applied','rejected'].includes(status))throw Object.assign(new Error('invalid config acknowledgement'),{status:400,nonce:requestNonce});
        if(revision!==Number(agent.desiredRevision)||!timingEqual(parsed.hash||'',agent.desiredHash||''))throw Object.assign(new Error('config acknowledgement does not match desired revision'),{status:409,nonce:requestNonce});
        const at=new Date().toISOString();agent.lastSeen=at;agent.updatedAt=at;agent.lastAck={revision,hash:parsed.hash,status,at,error:String(parsed.error||'').slice(0,240)};agent.applyState=status==='applied'?'active':'error';agent.proxyHealthy=parsed.proxyHealthy===true;if(status==='applied'){agent.appliedRevision=revision;agent.appliedHash=parsed.hash;delete agent.error;}else agent.error=agent.lastAck.error||'配置被 Agent 拒绝';
        this.store.audit(`agent.config_${status}`,requestIp(req),`${agent.id} revision ${revision}`);return this.send(res,200,{ok:true,revision},requestNonce);
      }
      throw Object.assign(new Error('not found'),{status:404});
    }catch(error){return this.reject(res,error,error.nonce||requestNonce);}
  }
}

export const EMPTY_BODY_SHA256=EMPTY_SHA256;
