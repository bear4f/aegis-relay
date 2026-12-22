import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cutBytes, fetchProbe, matchNode, normalizeProbeUrl, parseKomari, parseMonitor, parseNezha, ProbeTraffic, RETRY_MS } from '../src/probe-traffic.js';
import { chooseMember } from '../src/shared-domain.js';

const GB=1024**3,node=(id,name,used,limit,more={})=>({id,name,online:true,month_used:used*GB,traffic_limit:limit*GB,traffic_base:1024,metrics:{net_rx:1e6,net_tx:2e6},...more});
function setup(raw){
  let now=1e12;const audits=[],state={raw,error:null},store={data:{agents:[{id:'a',name:'BWG DC6'},{id:'b',name:'Saltyfish SJC'}]},save(){},audit:(...x)=>audits.push(x)};
  const make=()=>new ProbeTraffic({store,now:()=>now,fetch:async(url,options)=>{state.asked={url,...options};if(state.error)throw state.error;return{kind:'monitor',nodes:parseMonitor(state.raw)}}});
  return{store,state,audits,make,probe:make(),skip:ms=>now+=ms};
}

test('reads the published fields and falls back to the plan rule on older probes',()=>{
  const old={month_used:undefined,month_rx:3,month_tx:5},used=mode=>parseMonitor([{...node(1,'x',0,0),...old,traffic_mode:mode}])[0].used;
  assert.deepEqual(['sum','up','down','max'].map(used),[8,5,3,5]);
  const [n]=parseMonitor([node(7,'x',1,2)]);assert.equal(n.id,'7');assert.equal(n.mbps,16);
  assert.equal(parseMonitor([node(7,'x',1,2,{online:false})])[0].mbps,null);
  assert.equal(cutBytes({value:900,unit:'GB'},{base:1000,limit:0}),900e9);assert.equal(cutBytes({value:90,unit:'%'},{base:1024,limit:1000}),900);
});

test('machines are matched by the words of their names, never by guessing between two',()=>{
  const nodes=[{id:'1',name:'BWG US DC6'},{id:'2',name:'Saltyfish SJC'},{id:'3',name:'Saltyfish DE CN2'},{id:'4',name:'Vmiss US.LA.TRI.Basic'}];
  assert.equal(matchNode('BWG DC6',nodes),'1');assert.equal(matchNode('saltyfish sjc',nodes),'2');assert.equal(matchNode('Vmiss US',nodes),'4');
  assert.equal(matchNode('Saltyfish',nodes),'');assert.equal(matchNode('面板机',nodes),'');
});

test('the address is reduced to its origin and private addresses are refused',async()=>{
  assert.equal(normalizeProbeUrl('status.example.com/node/3'),'https://status.example.com');
  for(const bad of ['','ftp://x.com','https://u:p@x.com'])assert.throws(()=>normalizeProbeUrl(bad));
  await assert.rejects(fetchProbe('http://127.0.0.1:1'),/内网/);await assert.rejects(fetchProbe('http://localhost:1'),/内网/);
});

// Shapes follow each project's own handlers: monitor src/api.rs, komari web/rpc/jsonrpc, nezha showService.
const KOMARI=[{uuid:'u1',name:'BWG US DC6',traffic_limit:500*GB,traffic_limit_type:'sum'},{uuid:'u2',name:'Bage',traffic_limit:0,traffic_limit_type:'max'},{uuid:'u3',name:'new',traffic_limit:GB,traffic_limit_type:'up'}];
const REPORT={u1:{net_total_up:3*GB,net_total_down:4*GB,net_in:1e6,net_out:2e6,online:true,traffic_cycle_start:'2026-12-01T00:00:00Z'},u2:{net_total_up:9,net_total_down:5,net_in:1,net_out:1,online:false}};
const CYCLE={1:{name:'月流量',max:500*GB,min:0,server_name:{7:'BWG US DC6',8:'SJC'},transfer:{7:400*GB,8:GB}},2:{name:'出站',max:100*GB,server_name:{7:'BWG US DC6'},transfer:{7:90*GB}}};

test('Komari and Nezha readings follow the plan of each machine',()=>{
  const [a,b,c]=parseKomari(KOMARI,REPORT);assert.equal(a.used,7*GB);assert.equal(a.cycle,true);assert.equal(a.mbps,16);
  assert.equal(b.used,9);assert.equal(b.cycle,false);assert.equal(b.mbps,null);assert.equal(c.used,null);
  const list=parseNezha(CYCLE);assert.deepEqual(list.map(n=>n.id),['7','8']);assert.equal(list[0].used,90*GB,'the rule closest to its limit counts');assert.equal(list[0].limit,100*GB);
});

test('the kind of probe is recognised from its answers, and refusals are explained',async()=>{
  let routes={},seen=[];const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{seen.push([req.method,req.url,req.headers.authorization||'',body]);const [code,out]=routes[req.url]||[200,'<!doctype html>'];res.writeHead(code,{location:'/x'});res.end(typeof out==='string'?out:JSON.stringify(out))})});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`,go=(o={})=>{seen=[];return fetchProbe(url,{allowPrivate:true,...o})};
  try{
    routes={'/api/nodes':[200,{admin:false,nodes:[node(1,'x',1,2)]}],'/api/v1/service':[404,'']};assert.equal((await go()).kind,'monitor');
    routes={'/api/nodes':[200,{status:'success',message:'',data:KOMARI}],'/api/rpc2':[200,{jsonrpc:'2.0',id:1,result:REPORT}]};
    const komari=await go({token:'secret-key'});assert.equal(komari.kind,'komari');assert.equal(komari.nodes[0].used,7*GB);
    assert.equal(JSON.parse(seen.at(-1)[3]).method,'common:getNodesLatestStatus');assert.ok(seen.every(x=>x[2]==='Bearer secret-key'));
    routes={'/api/v1/service':[200,{success:true,data:{cycle_transfer_stats:CYCLE}}]};assert.equal((await go()).kind,'nezha');
    await go({kind:'nezha'});assert.deepEqual(seen.map(x=>x[1]),['/api/v1/service'],'a known kind is not guessed again');
    for(const [set,message] of [
      [{'/api/v1/service':[200,{success:true,data:{}}]},/周期流量/],[{'/api/v1/service':[200,{error:'ApiErrorUnauthorized'}]},/API 密钥/],
      [{'/api/nodes':[401,{status:'error',message:'Private site is enabled'}]},/API 密钥/],[{'/api/nodes':[401,'需要登录后查看'],'/api/v1/service':[404,'']},/API 密钥/],
      [{'/api/nodes':[403,''],'/api/v1/service':[403,'']},/HTTP 403/],[{'/api/nodes':[302,''],'/api/v1/service':[302,'']},/跳转/],[{},/没认出/]]){routes=set;await assert.rejects(go(),message)}
  }finally{server.close()}
});

test('a saved key is never shown, sent in the clear, or sent to another address',async()=>{
  const t=setup([node(1,'BWG US DC6',1,500)]),machines=[{id:'a',node:'1',cut:null}];
  await assert.rejects(t.probe.configure({url:'http://s.example.com',token:'secret-key',machines}),/https/);
  const view=await t.probe.configure({url:'s.example.com',token:'secret-key',machines});assert.equal(view.tokenSet,true);assert.doesNotMatch(JSON.stringify(view),/secret-key/);
  await t.probe.poll();assert.deepEqual(t.state.asked,{url:'https://s.example.com',kind:'monitor',token:'secret-key'});
  await t.probe.configure({url:'s.example.com',machines});assert.equal(t.state.asked.token,'secret-key');
  await t.probe.preview({url:'other.example.com'});assert.equal(t.state.asked.token,'');
});

test('a machine that reaches its amount is out until a new reading clears it, also across restarts and outages',async()=>{
  const t=setup([node(1,'BWG US DC6',400,500),node(2,'Saltyfish SJC',186,1024)]);
  const seen=await t.probe.preview({url:'status.example.com'});assert.deepEqual(seen.machines.map(m=>m.node),['1','2']);assert.equal(t.store.data.probe,undefined);
  await t.probe.configure({url:'status.example.com',machines:[{id:'a',node:'1',cut:{value:'90',unit:'%'}},{id:'b',node:'2',cut:{value:'900',unit:'GB'}}]});
  assert.equal(t.probe.over('a'),false);assert.equal(t.probe.mbps('a'),16);
  t.state.raw[0]=node(1,'BWG US DC6',450,500);await t.probe.poll();assert.equal(t.probe.over('a'),true);assert.equal(t.probe.over('b'),false);
  t.state.error=new Error('连不上探针');const again=t.make();await again.poll();assert.equal(again.over('a'),true);assert.equal(again.mbps('a'),null);assert.match(again.reading('a').error,/连不上/);
  t.state.error=null;t.state.raw[0]=node(1,'BWG US DC6',1,500);await again.poll();assert.equal(again.over('a'),true,'waits before asking again');
  t.skip(RETRY_MS);await again.poll();assert.equal(again.over('a'),false);
  assert.deepEqual(t.audits.map(x=>x[0]),['probe.quota_reached','probe.quota_cleared']);
  again.remove();assert.equal(again.over('a'),false);assert.equal(again.reading('a'),null);
});

test('a percentage needs a limit on the probe',async()=>{
  const t=setup([node(1,'BWG US DC6',400,0)]),save=cut=>t.probe.configure({url:'s.example.com',machines:[{id:'a',node:'1',cut}]});
  await assert.rejects(save({value:90,unit:'%'}),/GB/);await assert.rejects(save({value:-1,unit:'GB'}),/大于 0/);
  await save({value:300,unit:'GB'});assert.equal(t.probe.over('a'),true);await save(null);assert.equal(t.probe.over('a'),false);
  await assert.rejects(t.probe.configure({url:'s.example.com',machines:[]}),/至少/);
});

test('a used-up machine gives way even to a busy one, and stays only when all are used up',()=>{
  const m=(id,over,busy)=>({id,healthy:true,full:over||busy,over,load:.5,steadySince:0});
  assert.equal(chooseMember([m('a',true,false),m('b',false,true)],'a'),'b');
  assert.equal(chooseMember([m('a',true,false),m('b',false,true)],'b'),'b');
  assert.equal(chooseMember([m('a',true,false),m('b',true,false)],'a'),'a');
});

test('the share left counts towards the amount set, and is unknown without a reading',async()=>{
  const t=setup([node(1,'BWG US DC6',200,500),node(2,'Saltyfish SJC',186,0)]);assert.equal(t.probe.left('a'),1);
  await t.probe.configure({url:'s.example.com',machines:[{id:'a',node:'1',cut:{value:80,unit:'%'}},{id:'b',node:'2',cut:null}]});
  assert.equal(t.probe.left('a'),.5);assert.equal(t.probe.left('b'),1);assert.equal(t.make().left('a'),null);
});
