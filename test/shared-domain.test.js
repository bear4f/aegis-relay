import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { BALANCE_HOLD_MS, chooseBalanced, chooseMember, RETURN_AFTER_MS, SharedDomain, SharedDomains, TICK_MS } from '../src/shared-domain.js';
import { Cloudflare } from '../src/cloudflare.js';
import { makeCsr } from '../src/acme.js';
import { openAgentSnapshot, sealAgentSnapshot, sharedActionNeeded } from '../src/agent-config.js';

const T0=Date.parse('2026-01-01T00:00:00Z');
const m=(id,over={})=>({id,healthy:true,full:false,load:.2,steadySince:T0-RETURN_AFTER_MS*2,...over});

test('the primary is used while it is healthy and has room',()=>{
  assert.equal(chooseMember([m('a'),m('b')],'',T0),'a');
  assert.equal(chooseMember([m('a'),m('b')],'a',T0),'a');
  assert.equal(chooseMember([m('a',{healthy:false}),m('b')],'a',T0),'b');
  assert.equal(chooseMember([m('a',{full:true}),m('b')],'a',T0),'b');
});
test('moving back to the primary waits until it has been steady',()=>{
  assert.equal(chooseMember([m('a',{steadySince:T0-1000}),m('b')],'b',T0),'b');
  assert.equal(chooseMember([m('a',{steadySince:T0-RETURN_AFTER_MS}),m('b')],'b',T0),'a');
  // A backup that dies does not make anyone wait for the hold time.
  assert.equal(chooseMember([m('a',{steadySince:T0-1000}),m('b',{healthy:false})],'b',T0),'a');
});
test('all full keeps the machine in use; nobody reachable leaves the record alone',()=>{
  assert.equal(chooseMember([m('a',{full:true}),m('b',{full:true})],'b',T0),'b');
  assert.equal(chooseMember([m('a',{full:true,load:1}),m('b',{full:true,load:.9}),m('c',{healthy:false})],'c',T0),'b');
  assert.equal(chooseMember([m('a',{healthy:false}),m('b',{healthy:false})],'a',T0),'a');
});

function setup(){
  let now=T0,seq=0;const records=[],down=new Set(),load={},calls={issue:0};
  const agent=(id,ip)=>({id,name:id,domain:ip,proxyMode:'ip',state:'active',capabilities:['shared-domain-v1'],bandwidthMbps:100,lastSeen:new Date(T0).toISOString()});
  const data={agents:[{id:'local',name:'panel'},agent('a','203.0.113.1'),agent('b','203.0.113.2')],deployments:[{agentId:'a',routeId:'r1'},{agentId:'b',routeId:'r1'},{agentId:'a',routeId:'r2'}],routes:[{id:'r1'},{id:'r2'}],settings:{},sharedDomains:[]};
  const audits=[],store={data,save(){},audit(action,ip,detail){audits.push(`${action} ${detail}`)}};
  const cf={zoneFor:async()=>({id:'z',name:'example.com'}),records:async(_z,name)=>records.filter(r=>r.name===name),create:async(_z,r)=>{const x={...r,id:`rec${++seq}`};records.push(x);return x},
    update:async(_z,id,r)=>{const x=records.find(i=>i.id===id);if(!x)throw Object.assign(new Error('gone'),{status:404});return Object.assign(x,r)},remove:async(_z,id)=>{const i=records.findIndex(r=>r.id===id);if(i>=0)records.splice(i,1)}};
  const shared=new SharedDomain({id:'one',store,cloudflare:()=>cf,now:()=>now,load:a=>load[a.id]??0,probe:async ip=>down.has(ip)?'timeout':'',panelHost:()=>'panel.example.com',
    issue:async()=>{calls.issue++;return{cert:`CERT${calls.issue}`,key:'KEY',notBefore:new Date(now).toISOString(),notAfter:new Date(now+90*86400_000).toISOString(),kid:'k'}}});
  const run=async n=>{for(let i=0;i<n;i++){now+=TICK_MS;for(const a of data.agents)if(a.lastSeen)a.lastSeen=new Date(now).toISOString();await shared.tick();await shared.issuePromise}};
  const idle=async()=>{while(shared.ticking||shared.issuing)await new Promise(r=>setImmediate(r))};
  const start=async()=>{await shared.configure({domain:'us.example.com',token:'t'.repeat(40),members:['a','b']});await idle();await run(1)};
  return{shared,data,records,down,load,calls,audits,run,start,idle,skip:ms=>{now+=ms},target:()=>records.find(r=>r.type==='A')?.content};
}
test('failover, saturation and return move one DNS-only A record',async()=>{
  const t=setup();await t.start();
  assert.equal(t.target(),'203.0.113.1');
  assert.deepEqual({proxied:t.records[0].proxied,ttl:t.records[0].ttl,name:t.records[0].name},{proxied:false,ttl:60,name:'us.example.com'});
  t.down.add('203.0.113.1');await t.run(1);assert.equal(t.target(),'203.0.113.1','one failed probe is not an outage');
  await t.run(1);assert.equal(t.target(),'203.0.113.2');
  t.down.clear();await t.run(5);assert.equal(t.target(),'203.0.113.2');
  await t.run(20);assert.equal(t.target(),'203.0.113.1');
  t.load.a=95;await t.run(3);assert.equal(t.target(),'203.0.113.1','a short burst is not saturation');
  await t.run(20);assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'full');
  t.load.a=85;await t.run(60);assert.equal(t.target(),'203.0.113.2','just under the threshold is still busy');
  t.load.a=20;await t.run(60);assert.equal(t.target(),'203.0.113.1');
  assert.equal(t.records.length,1);
});
test('a machine without a bandwidth cap is never treated as full',async()=>{
  const t=setup();t.data.agents[1].bandwidthMbps=0;await t.start();t.load.a=5000;await t.run(30);assert.equal(t.target(),'203.0.113.1');
});
test('a panel restart with one glitchy probe does not move the record',async()=>{
  const t=setup();await t.start();t.shared.live.clear();t.down.add('203.0.113.1');await t.run(1);assert.equal(t.target(),'203.0.113.1');
  t.down.clear();await t.run(3);assert.equal(t.target(),'203.0.113.1');
});
test('a record deleted at Cloudflare is put back, and removal cleans up',async()=>{
  const t=setup();await t.start();t.records.length=0;await t.run(70);assert.equal(t.target(),'203.0.113.1');
  await t.shared.remove();assert.equal(t.records.length,0);assert.equal(t.shared.view(),null);
});
test('the view and audit log never contain the token or keys; members alone get the bundle',async()=>{
  const t=setup();await t.start();const text=JSON.stringify([t.shared.view(),t.audits]);
  assert.ok(!text.includes('tttt')&&!text.includes('"KEY"')&&!text.includes('PRIVATE'));
  assert.equal(t.shared.siteFor({id:'x'}),null);assert.equal(t.shared.siteFor({id:'a'}).domain,'us.example.com');
  assert.equal(t.shared.baseUrlFor('r1'),'https://us.example.com');assert.equal(t.shared.baseUrlFor('r2'),'','a node missing on one member keeps its own address');
  assert.deepEqual(t.shared.view().members.map(x=>x.missing),[0,1]);
});
test('the certificate is renewed in its last third and failures back off',async()=>{
  const t=setup();await t.start();const hash=t.shared.siteFor({id:'a'}).hash;t.skip(50*86400_000);await t.run(1);assert.equal(t.calls.issue,1);
  t.skip(11*86400_000);await t.run(1);assert.equal(t.calls.issue,2);assert.notEqual(t.shared.siteFor({id:'a'}).hash,hash);
  let tries=0;t.shared.issue=async()=>{tries++;throw new Error('nope')};t.skip(61*86400_000);await t.run(30);assert.equal(tries,1);assert.match(t.shared.view().cert.error,/nope/);
  assert.ok(t.shared.siteFor({id:'a'}),'the old certificate stays in use');
  t.shared.retry();await t.idle();assert.equal(tries,2);
});
test('settings are refused before anything is changed',async()=>{
  const t=setup(),base={domain:'us.example.com',token:'t'.repeat(40),members:['a','b']},no=(over,re)=>assert.rejects(t.shared.configure({...base,...over}),re);
  await no({members:['a']},/两台/);await no({domain:'panel.example.com'},/面板域名/);await no({token:''},/令牌/);await no({members:['a','local']},/不存在/);
  t.data.agents[2].capabilities=[];await no({},/先更新/);t.data.agents[2].capabilities=['shared-domain-v1'];
  t.records.push({id:'x',type:'CNAME',name:'us.example.com',content:'elsewhere'});await no({},/已有 CNAME/);
  assert.deepEqual(t.data.sharedDomains,[]);assert.equal(t.records.length,1);
});
test('Cloudflare errors are readable and never echo the token',async()=>{
  const cf=new Cloudflare('secret-token',{fetchImpl:async()=>new Response('{"success":false,"errors":[{"message":"bad"}]}',{status:403})});
  await assert.rejects(cf.zoneFor('us.example.com'),e=>/权限/.test(e.message)&&!e.message.includes('secret'));
  const seen=[];const ok=new Cloudflare('t',{fetchImpl:async url=>{seen.push(url);return Response.json({success:true,result:url.endsWith('=example.com')?[{id:'1',name:'example.com'}]:[]})}});
  assert.deepEqual(await ok.zoneFor('us.example.com'),{id:'1',name:'example.com'});assert.equal(seen.length,2);
});
test('the bundle travels sealed to one machine',()=>{
  const sign=crypto.generateKeyPairSync('ed25519'),box=crypto.generateKeyPairSync('x25519'),d=(k,t)=>k.export({format:'der',type:t}).toString('base64url');
  const panel={keyId:'p',privateKey:d(sign.privateKey,'pkcs8')},agent={id:'a',boxPublicKey:d(box.publicKey,'spki')},bundle={kind:'shared-domain',revision:1,hash:'h'.repeat(43),domain:'us.example.com',cert:'C',key:'VERYSECRET'};
  const envelope=sealAgentSnapshot({agent,snapshot:bundle,panelIdentity:panel});assert.ok(!Buffer.from(envelope.signedPayload,'base64url').toString().includes('VERYSECRET'));
  assert.deepEqual(openAgentSnapshot({envelope,identity:{agentId:'a',panelKeyId:'p',panelSigningPublicKey:d(sign.publicKey,'spki'),boxPrivateKey:d(box.privateKey,'pkcs8')}}),bundle);
});
test('the agent acts only when the host is not already there, and retries failures slowly',()=>{
  const s=(state,hash,ago=0)=>({state,hash,updatedAt:new Date(T0-ago).toISOString()});
  assert.equal(sharedActionNeeded('',null,T0),false);assert.equal(sharedActionNeeded('h1',null,T0),true);
  assert.equal(sharedActionNeeded('h1',s('active','h1',1e9),T0),false);assert.equal(sharedActionNeeded('h2',s('active','h1'),T0),true);
  assert.equal(sharedActionNeeded('',s('active','h1'),T0),true);assert.equal(sharedActionNeeded('',s('removed',''),T0),false);
  assert.equal(sharedActionNeeded('h1',s('failed','h1',60_000),T0),false);assert.equal(sharedActionNeeded('h1',s('failed','h1',11*60_000),T0),true);
});
test('the CSR is well-formed DER',()=>{
  const {privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'}),csr=makeCsr('us.example.com',privateKey);
  assert.equal(csr[0],0x30);assert.equal(csr.length,csr[1]===0x82?4+csr.readUInt16BE(2):csr[1]===0x81?3+csr[2]:2+csr[1]);assert.ok(csr.includes(Buffer.from('us.example.com')));
});
test('install, upgrade and uninstall all know the shared domain unit',()=>{
  const read=f=>fs.readFileSync(new URL(`../scripts/${f}`,import.meta.url),'utf8');
  for(const f of ['agent-install.sh','agent-upgrade.sh']){const s=read(f);assert.match(s,/PathExists=\$INSTALL_DIR\/data\/host-shared-request\.json/);assert.match(s,/data\/host-shared-ready/)}
  assert.match(read('aegis-relay-agent'),/rm -f \/etc\/nginx\/sites-enabled\/aegis-relay-agent\.conf \/etc\/nginx\/sites-enabled\/aegis-relay-agent\.shared\.conf/);
});

function many(caps=['shared-domain-v1','shared-domain-v2']){
  const agent=id=>({id,name:id,domain:`203.0.113.${id.charCodeAt(0)-96}`,proxyMode:'ip',state:'active',capabilities:caps,lastSeen:new Date(T0).toISOString()});
  const data={agents:[agent('a'),agent('b'),agent('c')],deployments:[],routes:[],settings:{}},tokens=[];let n=0;
  const cf=token=>({zoneFor:async()=>{tokens.push(token);if(token[0]==='x')throw new Error('no zone');return{id:'z',name:'example.com'}},records:async()=>[],create:async()=>({id:`r${++n}`}),update:async()=>({id:'r'}),remove:async()=>{}});
  const make=()=>new SharedDomains({store:{data,save(){},audit(){}},cloudflare:cf,now:()=>T0,probe:async()=>'',issue:async({domain})=>({cert:`CERT ${domain}`,key:'K',notBefore:new Date(T0).toISOString(),notAfter:new Date(T0+90*86400_000).toISOString(),kid:'k'})});
  return{data,tokens,make,settle:()=>new Promise(r=>setTimeout(r,20))};
}
test('several shared domains can share machines, and each machine gets one bundle',async()=>{
  const t=many(),all=t.make(),us=await all.create({domain:'us.example.com',token:'t'.repeat(40),members:['a','b']});await t.settle();
  const single=all.bundleFor({id:'a',capabilities:['shared-domain-v1','shared-domain-v2']});assert.equal(single.domain,'us.example.com');assert.equal(single.sites,undefined);
  await all.create({domain:'all.example.com',members:['c','a']});await t.settle();
  assert.deepEqual([...new Set(t.tokens)],['t'.repeat(40)],'the saved token is reused');
  const a=t.data.agents[0],both=all.bundleFor(a);assert.deepEqual(both.sites.map(s=>s.domain),['us.example.com','all.example.com']);assert.notEqual(both.hash,single.hash);
  assert.equal(all.bundleFor(t.data.agents[1]).domain,'us.example.com');assert.equal(all.bundleFor(t.data.agents[1]).hash,single.hash,'other machines are not touched');
  assert.equal(all.uses('all.example.com'),true);await assert.rejects(all.create({domain:'us.example.com',members:['a','b']}),/已经存在/);assert.equal(all.view().length,2);
  await all.remove(us.id);assert.equal(all.view().length,1);assert.equal(all.bundleFor(a).domain,'all.example.com');assert.equal(all.bundleFor(t.data.agents[1]),null);
});
test('a machine on the first release can join one shared domain but not two',async()=>{
  const t=many(['shared-domain-v1']),all=t.make();await all.create({domain:'us.example.com',token:'t'.repeat(40),members:['a','b']});
  await assert.rejects(all.create({domain:'all.example.com',members:['a','c']}),/另一个共用域名/);assert.equal(all.view().length,1);
});
test('a wrong token for a new zone leaves nothing behind',async()=>{
  const t=many(),all=t.make();await assert.rejects(all.create({domain:'us.example.com',token:'x'.repeat(40),members:['a','b']}),/no zone/);assert.deepEqual(t.data.sharedDomains,[]);assert.deepEqual(all.view(),[]);
});
test('the single shared domain of the first release is carried over',()=>{
  const t=many();t.data.sharedDomain={domain:'us.example.com',token:'t',members:['a','b'],threshold:90,current:'a',recordId:'r1',cert:{cert:'C',key:'K',notBefore:new Date(T0).toISOString(),notAfter:new Date(T0+1e9).toISOString()}};
  const all=t.make();assert.equal(t.data.sharedDomain,undefined);assert.equal(all.view()[0].domain,'us.example.com');assert.equal(all.view()[0].current,'a');assert.equal(all.bundleFor(t.data.agents[0]).cert,'C');assert.equal(t.make().view().length,1);
});

test('a primary that was merely slower to get its certificate takes over at once; after a real outage it must hold',async()=>{
  const t=setup();t.down.add('203.0.113.1');await t.start();await t.run(2);assert.equal(t.target(),'203.0.113.2');
  t.down.clear();await t.run(1);assert.equal(t.target(),'203.0.113.1','first setup does not wait');
  t.down.add('203.0.113.1');await t.run(2);assert.equal(t.target(),'203.0.113.2');
  t.down.clear();await t.run(2);assert.equal(t.target(),'203.0.113.2');const left=t.shared.view().returnMs;assert.ok(left>0&&left<RETURN_AFTER_MS);
  await t.shared.setPrimary('a');assert.equal(t.target(),'203.0.113.1','the admin does not have to wait');assert.equal(t.shared.view().returnMs,null);
});
test('the admin can make a backup the primary, and it stays',async()=>{
  const t=setup();await t.start();const v=await t.shared.setPrimary('b');
  assert.equal(v.current,'b');assert.deepEqual(v.members.map(x=>x.id),['b','a']);assert.equal(t.target(),'203.0.113.2');
  await t.run(40);assert.equal(t.target(),'203.0.113.2');
  await assert.rejects(t.shared.setPrimary('nope'),/不在这个共用域名里/);
  // One that cannot be reached becomes first in line but takes no viewers until it answers.
  t.down.add('203.0.113.1');await t.run(2);await t.shared.setPrimary('a');assert.equal(t.target(),'203.0.113.2');
  t.down.clear();await t.run(1);assert.equal(t.target(),'203.0.113.1');
  // Reordering in the settings dialog behaves the same.
  await t.shared.configure({domain:'us.example.com',members:['b','a']});await t.idle();await t.run(1);assert.equal(t.target(),'203.0.113.2');
});

test('the machine in use is watched closely: two quick failures switch at once, one glitch does not',async()=>{
  const t=setup();await t.start();const probed=[],probe=t.shared.probe;t.shared.pause=async()=>{};t.shared.probe=async ip=>{probed.push(ip);return probe(ip)};
  await t.shared.watch();assert.deepEqual(probed,['203.0.113.1'],'only the machine in use is asked');
  let once=true;t.shared.probe=async()=>once?(once=false,'timeout'):'';await t.shared.watch();assert.equal(t.target(),'203.0.113.1');
  probed.length=0;t.shared.probe=async ip=>{probed.push(ip);return probe(ip)};t.down.add('203.0.113.1');await t.shared.watch();
  assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'down');assert.deepEqual(probed,['203.0.113.1','203.0.113.1']);
  // With nobody left the record stays where it is.
  t.down.add('203.0.113.2');await t.shared.watch();await t.run(2);assert.equal(t.target(),'203.0.113.2');
});

test('a primary that used up its traffic hands over, and takes back once the plan resets',async()=>{
  const t=setup(),used=new Set();t.shared.over=id=>used.has(id);await t.start();
  used.add('a');await t.run(1);assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'quota');assert.equal(t.shared.view().members[0].over,true);
  await t.run(40);assert.equal(t.target(),'203.0.113.2');
  used.clear();await t.run(20);assert.equal(t.target(),'203.0.113.1');
});

test('sharing: the largest share left wins, small differences and recent moves are ignored',()=>{
  const now=1e9,m=(id,left,more={})=>({id,healthy:true,full:false,busy:false,left,load:.1,steadySince:1,...more});
  assert.equal(chooseBalanced([m('a',.5),m('b',.9)],'',now),'b');
  assert.equal(chooseBalanced([m('a',.5),m('b',.54)],'a',now),'a');assert.equal(chooseBalanced([m('a',.5),m('b',.56)],'a',now),'b');
  assert.equal(chooseBalanced([m('a',.5),m('b',.9)],'a',now,now-BALANCE_HOLD_MS+1),'a');
  assert.equal(chooseBalanced([m('a',.5,{busy:true}),m('b',.1)],'a',now,now),'b','a busy one is left at once');
  assert.equal(chooseBalanced([m('a',.5,{busy:true}),m('b',.1,{busy:true})],'a',now,now),'a','all busy: stay');
  assert.equal(chooseBalanced([m('a',.5,{healthy:false}),m('b',.1)],'a',now,now),'b');
  assert.equal(chooseBalanced([m('a',.5),m('b',.9,{steadySince:now-1000,lapsed:true})],'a',now),'a','a machine just back has to hold first');
  assert.equal(chooseBalanced([m('a',.5),m('b',.9,{steadySince:now-1000})],'a',now),'b','one that was merely ready later does not');
  assert.equal(chooseBalanced([m('a',null),m('b',.9)],'a',now),'a','no reading, no comparison');assert.equal(chooseBalanced([m('a',.5),m('b',null)],'a',now),'a');
  assert.equal(chooseBalanced([m('a',.2,{full:true}),m('b',.1,{healthy:false})],'a',now),'a');
});

test('sharing end to end: follows the traffic left, moves before full, and can be steered by hand',async()=>{
  const t=setup(),left={a:.5,b:.9};t.shared.left=id=>left[id];await t.start();
  await t.shared.configure({domain:'us.example.com',members:['a','b'],mode:'balance'});await t.idle();await t.run(1);
  assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'balance');assert.equal(t.shared.view().returnMs,null);
  left.b=.4;await t.run(20);assert.equal(t.target(),'203.0.113.2','not again so soon');await t.run(50);assert.equal(t.target(),'203.0.113.1');
  t.load.a=70;await t.run(12);assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'busy');assert.equal(t.shared.view().members[0].full,false);
  t.load.a=0;await t.run(25);await t.shared.setPrimary('a');assert.equal(t.target(),'203.0.113.1');assert.equal(t.shared.view().reason,'');assert.deepEqual(t.shared.data.members,['a','b']);
  t.down.add('203.0.113.1');await t.run(2);assert.equal(t.target(),'203.0.113.2');assert.equal(t.shared.view().reason,'down');
});
