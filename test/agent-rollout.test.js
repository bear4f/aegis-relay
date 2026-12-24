import test from 'node:test';import assert from 'node:assert/strict';
import {AgentRollout,isQuiet,noteActivity,offeredUpdate,requestAgentUpdate} from '../src/agent-rollout.js';
const setup=(names=['a','b','c'])=>{
  let now=1e12;const t={status:null,inUse:'',audits:[],build:'new'};
  const store={data:{agents:[{id:'local'},...names.map(id=>({id,name:`M-${id}`,agentVersion:'1.1.0',agentBuild:'old',capabilities:['host-update-v1'],lastSeen:new Date(now).toISOString()}))]},save(){},audit:(...x)=>t.audits.push(x)};
  const make=()=>new AgentRollout({store,build:()=>t.build,panelStatus:()=>t.status,inUse:id=>id===t.inUse,now:()=>now});
  Object.assign(t,{store,make,rollout:make(),get:id=>store.data.agents.find(a=>a.id===id),offline:new Set(),
    pass(sec){for(let i=0;i<sec;i+=3){now+=3000;for(const a of store.data.agents)if(!t.offline.has(a.id))a.lastSeen=new Date(now).toISOString();t.rollout.tick()}},
    asked:()=>store.data.agents.filter(a=>a.updateRequest).map(a=>a.id),
    finish(id,state='active',message=''){const a=t.get(id);a.updateStatus={requestId:a.updateRequest.id,state,message};delete a.updateRequest;if(state==='active')a.agentBuild=t.build}});
  return t;
};

test('machines are updated one at a time, the one viewers are sent to last',()=>{
  const t=setup();t.inUse='a';assert.equal(t.rollout.begin(),3);
  for(const id of ['b','c','a']){t.pass(15);assert.deepEqual(t.asked(),[id]);t.pass(60);assert.deepEqual(t.asked(),[id]);assert.equal(t.rollout.view().current,`M-${id}`);t.finish(id);t.pass(3);assert.deepEqual(t.asked(),[],'a pause before the next one')}
  t.pass(15);assert.deepEqual([t.rollout.view().state,t.rollout.view().done,t.rollout.view().total],['done',3,3]);assert.equal(t.rollout.begin(),0);
});

test('armed with a panel update, it survives the restart and starts only once that has finished',()=>{
  const t=setup();t.rollout.arm('p1');t.status={requestId:'p0',state:'active'};t.pass(9);assert.deepEqual(t.asked(),[],'an earlier update does not count');
  t.status={requestId:'p1',state:'applying'};t.build='newer';t.rollout=t.make();t.pass(9);assert.deepEqual(t.asked(),[]);
  t.status.state='active';t.pass(3);assert.equal(t.asked().length,1);t.rollout=t.make();t.pass(9);assert.equal(t.asked().length,1,'a restart in the middle asks nobody twice');
  // what was on file before the restart is not trusted; a machine that stays away does not hold it up forever
  const w=setup();w.rollout.arm('p1');w.status={requestId:'p1',state:'active'};for(const id of ['a','b','c'])w.offline.add(id);w.rollout=w.make();w.pass(60);assert.equal(w.rollout.view().state,'armed');
  w.offline.clear();w.pass(3);assert.equal(w.rollout.view().state,'running');
  const g=setup();g.rollout.arm('p1');g.status={requestId:'p1',state:'active'};g.offline.add('c');g.pass(78);assert.equal(g.rollout.view().state,'running');
  const f=setup();f.rollout.arm('p1');f.status={requestId:'p1',state:'failed'};f.pass(3);assert.equal(f.rollout.view().state,'failed');assert.deepEqual(f.asked(),[]);
  const late=setup();late.rollout.arm('p1');late.pass(31*60);assert.equal(late.rollout.view().state,'failed');
});

test('a failure or a silent machine stops the rest',()=>{
  const t=setup();t.rollout.begin();t.finish('a','failed','磁盘空间不足');t.pass(60);assert.deepEqual(t.asked(),[]);assert.equal(t.rollout.view().state,'failed');assert.match(t.rollout.view().message,/M-a.*磁盘空间不足/);
  const s=setup();s.rollout.begin();s.pass(11*60);assert.equal(s.rollout.view().state,'failed');assert.equal(s.get('b').updateRequest,undefined);
});

test('machines that are offline, too old or already current are left out and named',()=>{
  const t=setup(['a','b','c','d']);t.get('a').agentBuild='new';t.get('b').capabilities=[];t.offline.add('c');t.get('c').lastSeen='2000-01-01T00:00:00Z';
  assert.equal(t.rollout.begin(),2);assert.deepEqual(t.asked(),['d']);t.finish('d');t.pass(4*60);
  const v=t.rollout.view();assert.deepEqual([v.state,v.done,v.skipped,v.manual],['done',1,['M-c'],['M-b']]);assert.equal(JSON.stringify(v).includes('requestId'),false);
});

test('an update waits until nobody has watched for a minute, unless told not to',()=>{
  const at=1e12,m=60_000,a={telemetry:{active:1}};noteActivity(a,true,at);requestAgentUpdate(a,at,{whenQuiet:true});const id=a.updateRequest.id;
  assert.equal(offeredUpdate(a,at),'');noteActivity(a,false,at+10e3,at);noteActivity(a,false,at+20e3,at+10e3);assert.equal(offeredUpdate(a,at+50e3),'');
  noteActivity(a,true,at+55e3);noteActivity(a,false,at+60e3,at+55e3);assert.equal(offeredUpdate(a,at+m+30e3),'','playing again starts the minute over');
  assert.equal(offeredUpdate(a,at+2*m),id);assert.equal(a.updateRequest.whenQuiet,undefined);assert.equal(offeredUpdate(a,at+2*m+1),id,'once handed out it stays so');
  noteActivity(a,false,at+20*m,at+2*m);assert.equal(isQuiet(a,at+20*m),false,'nothing is known about the time it was away');
  requestAgentUpdate(a,at+20*m);assert.ok(offeredUpdate(a,at+20*m),'at once');
  noteActivity(a,true,at);requestAgentUpdate(a,at,{whenQuiet:true});offeredUpdate(a,at+25*60*m);assert.equal(a.updateRequest,undefined,'given up after a day');
});
test('a rollout takes the idle machines first and can be told to stop waiting',()=>{
  const t=setup();t.get('a').telemetry={active:1};t.get('a').quietSince=0;t.rollout.begin();for(const id of ['b','c']){t.pass(15);assert.deepEqual(t.asked(),[id]);t.finish(id)}
  t.pass(15*60);assert.deepEqual(t.asked(),[]);assert.deepEqual([t.rollout.view().state,t.rollout.view().waiting],['running',['M-a']]);
  t.rollout.hurry();assert.deepEqual(t.asked(),['a']);t.finish('a');t.pass(15);assert.equal(t.rollout.view().state,'done');
  const d=setup(['a']);d.get('a').telemetry={active:1};d.rollout.begin();d.pass(60);assert.deepEqual(d.asked(),[]);d.get('a').quietSince=1;d.pass(3);assert.deepEqual(d.asked(),['a']);
});
