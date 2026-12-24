import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { AgentApi, agentRequestInput, cleanLive, liveFresh, consumeEnrollment, enrollmentDigest, enrollmentInstallCommand, issueEnrollment, panelResponseInput } from '../src/agent-api.js';
import { openAgentSnapshot } from '../src/agent-config.js';

const publicDer=key=>key.export({format:'der',type:'spki'}).toString('base64url');

test('enrollment tokens are short-lived digests, single use, and create selected deployments',()=>{
  const data={routes:[{id:'route-a'},{id:'route-b'}],agents:[],deployments:[],enrollmentTokens:[]},now=Date.parse('2026-07-21T08:00:00Z');
  const issued=issueEnrollment(data,{name:'Hong Kong 01',domain:'HK.Example.com',routeIds:['route-b'],now});
  assert.equal(data.enrollmentTokens[0].digest,enrollmentDigest(issued.token));
  assert.equal(JSON.stringify(data).includes(issued.token),false);
  assert.equal(issued.record.domain,'hk.example.com');
  assert.equal(new Date(issued.record.expiresAt).getTime()-now,10*60_000);
  const sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519');
  const agent=consumeEnrollment(data,issued.token,{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'0.5.0',capabilities:['registry-v1'],machine:{hostname:'relay-hk'}},now+1);
  assert.equal(agent.name,'Hong Kong 01');
  assert.equal(agent.domain,'hk.example.com');
  assert.deepEqual(data.deployments.map(item=>item.routeId),['route-b']);
  assert.equal(issued.record.digest,undefined);
  assert.throws(()=>consumeEnrollment(data,issued.token,{signPublicKey:'x',boxPublicKey:'x'},now+2),/无效、已使用或已过期/);
});

test('install command uses the HTTPS panel origin, global certificate email and safely quotes names',()=>{
  const command=enrollmentInstallCommand({publicBaseUrl:'https://panel.example.com',token:'secret-token',name:"HK relay's 01",domain:'hk.example.com',email:'ops@example.com'});
  assert.match(command,/https:\/\/panel\.example\.com\/agent-install\.sh/);
  assert.match(command,/--token 'secret-token'/);
  assert.match(command,/HK relay'"'"'s 01/);
  assert.match(command,/--email 'ops@example\.com'/);
  assert.throws(()=>enrollmentInstallCommand({publicBaseUrl:'http://panel.example.com',token:'x',name:'HK'}),/HTTPS/);
  assert.throws(()=>enrollmentInstallCommand({publicBaseUrl:'https://panel.example.com',token:'x',name:'HK',domain:'hk.example.com'}),/统一证书邮箱/);
});

test('an enrollment without a domain produces an IP reverse-proxy install command',()=>{
  const command=enrollmentInstallCommand({publicBaseUrl:'https://panel.example.com',token:'tok',name:'HK 01'});
  assert.match(command,/--mode ip/);
  assert.doesNotMatch(command,/--domain/);
  assert.doesNotMatch(command,/--email/);
  // No certificate email is required for IP mode.
  assert.equal(typeof enrollmentInstallCommand({publicBaseUrl:'https://panel.example.com',token:'tok',name:'HK 01',domain:''}),'string');
});

test('agent and panel signature inputs are fixed LF-delimited protocol strings',()=>{
  assert.equal(agentRequestInput({method:'post',path:'/api/agent/v1/check-in',agentId:'a',timestamp:1,nonce:'n',contentHash:'h'}),'AegisRelay-Agent-Request-v1\nPOST\n/api/agent/v1/check-in\na\n1\nn\nh');
  assert.equal(panelResponseInput({status:200,requestNonce:'n',timestamp:2,contentHash:'h'}),'AegisRelay-Panel-Response-v1\n200\nn\n2\nh');
});

function request(url,body,headers={},method='POST'){const req=Readable.from([Buffer.from(body)]);req.url=url;req.method=method;req.headers=headers;req.socket={remoteAddress:'127.0.0.1'};return req;}
function response(){return{status:0,headers:{},raw:Buffer.alloc(0),writeHead(status,headers){this.status=status;this.headers=headers},end(raw){this.raw=Buffer.from(raw||'')}}}
function signedHeaders({method,path,agentId,privateKey,body,nonce}){const timestamp=Math.floor(Date.now()/1000),contentHash=crypto.createHash('sha256').update(body).digest('base64url'),signature=crypto.sign(null,Buffer.from(agentRequestInput({method,path,agentId,timestamp,nonce,contentHash})),privateKey).toString('base64url');return{'x-aegis-agent-id':agentId,'x-aegis-timestamp':String(timestamp),'x-aegis-nonce':nonce,'x-aegis-content-sha256':contentHash,'x-aegis-signature':signature}}

test('signed check-in updates an enrolled agent and rejects a replayed nonce',async()=>{
  const data={routes:[],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{}},store={data,save(){},audit(){}};
  const api=new AgentApi({store,version:'0.5.0'}),issued=issueEnrollment(data,{name:'JP 01'}),sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519'),requestNonce='enrollment-request-nonce';
  const enrollBody=JSON.stringify({protocolVersion:1,requestNonce,token:issued.token,agent:{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'0.5.0',capabilities:['registry-v1']},machine:{hostname:'jp'}}),enrollResponse=response();
  await api.handle(request('/api/agent/v1/enroll',enrollBody,{'content-type':'application/json'}),enrollResponse);
  assert.equal(enrollResponse.status,201);const enrolled=JSON.parse(enrollResponse.raw),body=Buffer.from(JSON.stringify({agentVersion:'0.5.0',currentRevision:0,applyState:'waiting',proxyHealthy:false,domain:'jp.example.com',capabilities:['registry-v1']})),timestamp=Math.floor(Date.now()/1000),nonce='0123456789abcdefghijkl',contentHash=crypto.createHash('sha256').update(body).digest('base64url'),signature=crypto.sign(null,Buffer.from(agentRequestInput({method:'POST',path:'/api/agent/v1/check-in',agentId:enrolled.agentId,timestamp,nonce,contentHash})),sign.privateKey).toString('base64url'),headers={'content-type':'application/json','x-aegis-agent-id':enrolled.agentId,'x-aegis-timestamp':String(timestamp),'x-aegis-nonce':nonce,'x-aegis-content-sha256':contentHash,'x-aegis-signature':signature};
  const first=response();await api.handle(request('/api/agent/v1/check-in',body,headers),first);assert.equal(first.status,200);assert.equal(data.agents[0].reportedDomain,'jp.example.com');assert.ok(data.agents[0].lastSeen);
  const replay=response();await api.handle(request('/api/agent/v1/check-in',body,headers),replay);assert.equal(replay.status,409);assert.match(replay.raw.toString(),/nonce/);
});

test('selected routes flow through encrypted config pull and applied ACK',async()=>{
  const route={id:'route-a',alias:'alpha',name:'Alpha',enabled:true,upstreams:['https://origin.example.com'],playbackUpstreams:[],allowPrivate:false,tlsVerify:true,showOnHome:false,clientProfile:{enabled:false},speedLimitMbps:0,monthlyQuotaGB:0,accessMode:'alias_only'},data={routes:[route],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{}},store={data,save(){},audit(){}};
  const api=new AgentApi({store,version:'0.6.0'}),issued=issueEnrollment(data,{name:'HK proxy',routeIds:['route-a']}),sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519'),enrollBody=JSON.stringify({protocolVersion:1,requestNonce:'enrollment-config-nonce',token:issued.token,agent:{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'0.6.0',capabilities:['config-v1','proxy-v1']},machine:{hostname:'hk'}}),enrollResponse=response();
  await api.handle(request('/api/agent/v1/enroll',enrollBody),enrollResponse);const enrolled=JSON.parse(enrollResponse.raw),checkBody=Buffer.from(JSON.stringify({agentVersion:'0.7.0',currentRevision:0,applyState:'waiting',proxyHealthy:true,domain:'hk.example.com',capabilities:['config-v1','proxy-v1','telemetry-v1'],telemetry:{nodes:[{id:'route-a',requests:5,playbackRequests:3,bytesOut:4096,monthBytes:4096,active:1}],daily:{'2026-07-21':4096}}})),checkPath='/api/agent/v1/check-in',checkResponse=response();
  await api.handle(request(checkPath,checkBody,signedHeaders({method:'POST',path:checkPath,agentId:enrolled.agentId,privateKey:sign.privateKey,body:checkBody,nonce:'checkin-config-nonce-01'})),checkResponse);assert.equal(checkResponse.status,200);assert.equal(JSON.parse(checkResponse.raw).desiredRevision,1);assert.equal(data.agents[0].telemetry.totalBytes,4096);assert.equal(data.agents[0].telemetry.playbackRequests,3);
  const configPath='/api/agent/v1/config?after=0&wait=0',empty=Buffer.alloc(0),configResponse=response();await api.handle(request(configPath,empty,signedHeaders({method:'GET',path:configPath,agentId:enrolled.agentId,privateKey:sign.privateKey,body:empty,nonce:'config-request-nonce-01'}),'GET'),configResponse);assert.equal(configResponse.status,200);
  const snapshot=openAgentSnapshot({envelope:JSON.parse(configResponse.raw),identity:{agentId:enrolled.agentId,boxPrivateKey:box.privateKey.export({format:'der',type:'pkcs8'}).toString('base64url'),panelKeyId:enrolled.panelKeyId,panelSigningPublicKey:enrolled.panelSigningPublicKey}});assert.equal(snapshot.revision,1);assert.deepEqual(snapshot.nodes.map(node=>node.alias),['alpha']);
  const ackPath='/api/agent/v1/ack',ackBody=Buffer.from(JSON.stringify({revision:snapshot.revision,hash:snapshot.hash,status:'applied',proxyHealthy:true})),ackResponse=response();await api.handle(request(ackPath,ackBody,signedHeaders({method:'POST',path:ackPath,agentId:enrolled.agentId,privateKey:sign.privateKey,body:ackBody,nonce:'config-acknowledge-01'})),ackResponse);assert.equal(ackResponse.status,200);assert.equal(data.agents[0].appliedRevision,1);assert.equal(data.agents[0].applyState,'active');
});

test('enrollment endpoint rate-limits repeated attempts from one address',async()=>{
  const data={routes:[],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{}},store={data,save(){},audit(){}};
  const api=new AgentApi({store,version:'0.8.0'});
  const bad=JSON.stringify({protocolVersion:1,requestNonce:'limit-check',token:'guess'});
  let limited=null;
  for(let i=0;i<20;i++){
    const res=response();
    await api.handle(request('/api/agent/v1/enroll',bad,{'content-type':'application/json'}),res);
    if(res.status===429){limited=res;break}
    assert.equal(res.status,401);
  }
  assert.ok(limited,'expected a 429 before 20 attempts');
  assert.match(limited.raw.toString(),/too many enrollment attempts/);
  const another=response();
  await api.handle(request('/api/agent/v1/enroll',bad,{'content-type':'application/json'}),another);
  assert.equal(another.status,429);
});

test('panel drives an agent from domain to IP mode and clears the desire when the agent reports it',async()=>{
  const data={routes:[],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{},settings:{}},store={data,save(){},audit(){}};
  const api=new AgentApi({store,version:'0.8.0'}),sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519');
  const issued=issueEnrollment(data,{name:'HK 01',domain:'hk.example.com'});
  const enrollBody=JSON.stringify({protocolVersion:1,requestNonce:'enroll-ipmode-nonce-000',token:issued.token,agent:{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'0.8.0',capabilities:['proxy-v1']},machine:{hostname:'hk'}}),enrollResponse=response();
  await api.handle(request('/api/agent/v1/enroll',enrollBody,{'content-type':'application/json'}),enrollResponse);
  const enrolled=JSON.parse(enrollResponse.raw),agent=data.agents[0];
  // Panel operator switches this machine to IP reverse-proxy mode.
  agent.desiredMode='ip';agent.domain='hk.example.com';agent.proxyMode='domain';
  // 1) A plain check-in (agent has not switched yet) must carry the desiredMode so the agent acts.
  const b1=Buffer.from(JSON.stringify({agentVersion:'0.8.0',currentRevision:0,applyState:'active',proxyHealthy:true,domain:'hk.example.com',proxyMode:'domain'})),p1='/api/agent/v1/check-in',r1=response();
  await api.handle(request(p1,b1,signedHeaders({method:'POST',path:p1,agentId:enrolled.agentId,privateKey:sign.privateKey,body:b1,nonce:'ip-checkin-nonce-0000001'})),r1);
  assert.equal(r1.status,200);assert.equal(JSON.parse(r1.raw).desiredMode,'ip');
  // 2) The agent's host unit switched and reports an active IP-mode domainStatus.
  const b2=Buffer.from(JSON.stringify({agentVersion:'0.8.0',currentRevision:0,applyState:'active',proxyHealthy:true,domain:'203.0.113.9',proxyMode:'ip',domainStatus:{requestId:'r',state:'active',mode:'ip',currentDomain:'203.0.113.9',message:'已切换为 IP 反代（HTTP）',updatedAt:new Date().toISOString()}})),r2=response();
  await api.handle(request(p1,b2,signedHeaders({method:'POST',path:p1,agentId:enrolled.agentId,privateKey:sign.privateKey,body:b2,nonce:'ip-checkin-nonce-0000002'})),r2);
  assert.equal(r2.status,200);
  assert.equal(agent.domain,'203.0.113.9');
  assert.equal(agent.proxyMode,'ip');
  assert.equal(agent.desiredMode,undefined,'panel stops re-pushing once the agent confirms IP mode');
  assert.equal(JSON.parse(r2.raw).desiredMode,'');
});

test('the code fingerprint is stable, short hex, and changes with the code',async()=>{
  const {buildId,isBuildId}=await import('../src/build-id.js');
  const id=buildId();
  assert.ok(isBuildId(id),id);assert.equal(buildId(),id);
  assert.equal(isBuildId('nothex<script'),false);assert.equal(isBuildId('abc'),false);
});

test('the agent card flags a machine whose code differs from the panel even when the version is equal',()=>{
  const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(js,/probeBuild===state\.panelBuild/);
  assert.match(js,/面板已更新，这台机器的代理程序还是旧代码/);
  const api=fs.readFileSync(new URL('../src/agent-api.js',import.meta.url),'utf8');
  assert.match(api,/agent\.agentBuild=isBuildId\(parsed\.agentBuild\)\?parsed\.agentBuild:''/);
});

test('the one-second live rate is signed, sanitized and reported to the panel at once',async()=>{
  const data={routes:[],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{}},store={data,save(){},audit(){}};let heard=0;
  const api=new AgentApi({store,version:'1.0.0',onLive:()=>heard++}),issued=issueEnrollment(data,{name:'SJC'}),sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519');
  const enrollResponse=response();await api.handle(request('/api/agent/v1/enroll',JSON.stringify({protocolVersion:1,requestNonce:'enrollment-request-nonce',token:issued.token,agent:{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'1.0.0',capabilities:[]},machine:{hostname:'sjc'}}),{'content-type':'application/json'}),enrollResponse);
  const agentId=JSON.parse(enrollResponse.raw).agentId,body=JSON.stringify({totalMbps:96.44,active:2,nodes:[{id:'n1',currentMbps:96.44,active:2},{id:'n2',currentMbps:-5,active:'x'},{bad:true}]});
  data.agents[0].lastSeen='2020-01-01T00:00:00.000Z';
  const res=response();await api.handle(request('/api/agent/v1/live',body,{'content-type':'application/json',...signedHeaders({method:'POST',path:'/api/agent/v1/live',agentId,privateKey:sign.privateKey,body:Buffer.from(body),nonce:'live-nonce-0123456789ab'})}),res);
  assert.equal(res.status,200);assert.equal(heard,1);
  assert.ok(Date.now()-Date.parse(data.agents[0].lastSeen)<5000,'a live report proves the machine is up');
  const live=data.agents[0].live;assert.equal(live.totalMbps,96.4);assert.deepEqual(live.nodes,[{id:'n1',currentMbps:96.4,active:2},{id:'n2',currentMbps:0,active:0}]);assert.ok(liveFresh(data.agents[0]));
  assert.equal(liveFresh({live:{at:Date.now()-5000}}),false);
  // unsigned pushes are refused
  const forged=response();await api.handle(request('/api/agent/v1/live',body,{'content-type':'application/json','x-aegis-agent-id':agentId}),forged);assert.equal(forged.status,401);
  assert.equal(cleanLive([]),null);assert.equal(cleanLive(null),null);
});

test('a panel-requested update is offered on check-in until the host reports it finished',async()=>{
  const data={routes:[],agents:[],deployments:[],enrollmentTokens:[],controlPlane:{}},store={data,save(){},audit(){}};
  const api=new AgentApi({store,version:'1.1.0'}),issued=issueEnrollment(data,{name:'SJC'}),sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519');
  const enrolled=response();await api.handle(request('/api/agent/v1/enroll',JSON.stringify({protocolVersion:1,requestNonce:'enrollment-request-nonce',token:issued.token,agent:{signPublicKey:publicDer(sign.publicKey),boxPublicKey:publicDer(box.publicKey),agentVersion:'1.0.0',capabilities:[]},machine:{hostname:'sjc'}}),{'content-type':'application/json'}),enrolled);
  const agentId=JSON.parse(enrolled.raw).agentId;let n=0;
  const checkIn=async extra=>{const body=JSON.stringify({agentVersion:'1.0.0',currentRevision:0,applyState:'active',proxyHealthy:true,capabilities:['registry-v1','host-update-v1'],...extra}),res=response();
    await api.handle(request('/api/agent/v1/check-in',body,{'content-type':'application/json',...signedHeaders({method:'POST',path:'/api/agent/v1/check-in',agentId,privateKey:sign.privateKey,body:Buffer.from(body),nonce:`update-nonce-${String(n++).padStart(12,'0')}`})}),res);assert.equal(res.status,200);return JSON.parse(res.raw)};
  assert.equal((await checkIn()).updateRequestId,'');
  assert.deepEqual(data.agents[0].capabilities,['registry-v1','host-update-v1']);
  data.agents[0].updateRequest={id:'req_0123456789abcdef',at:new Date().toISOString()};
  assert.equal((await checkIn()).updateRequestId,'req_0123456789abcdef');
  assert.equal((await checkIn({updateStatus:{requestId:'req_0123456789abcdef',state:'applying',message:'正在下载'}})).updateRequestId,'req_0123456789abcdef');
  assert.equal(data.agents[0].updateStatus.state,'applying');
  assert.equal((await checkIn({updateStatus:{requestId:'req_0123456789abcdef',state:'active',message:'done'}})).updateRequestId,'');
  assert.equal(data.agents[0].updateRequest,undefined);
  const main=fs.readFileSync(new URL('../src/agent-main.js',import.meta.url),'utf8'),host=fs.readFileSync(new URL('../scripts/agent-host-update.sh',import.meta.url),'utf8'),upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8');
  assert.match(main,/fs\.existsSync\(UPDATE_READY_FILE\)\?\['host-update-v1'\]/);
  assert.match(host,/rm -f "\$REQUEST"\nprintf/);assert.match(host,/\/usr\/local\/bin\/aegis-relay-agent update/);
  assert.match(upgrade,/aegis-relay-agent-update\.path/);assert.match(upgrade,/host-update-ready/);
});

test('agent calls to the panel are bounded and a failed check-in is retried within seconds',()=>{
  const main=fs.readFileSync(new URL('../src/agent-main.js',import.meta.url),'utf8');
  assert.match(main,/await httpFetch\(`\$\{PANEL_URL\}\$\{pathAndQuery\}`,options\)/);assert.match(main,/options=\{method,headers,timeoutMs\}/);assert.match(main,/metrics\.liveView\(\),3_000\)/);assert.match(main,/Math\.min\(60_000,2_000\*2\*\*/);
});
