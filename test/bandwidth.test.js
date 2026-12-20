import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {MachineLimiter,PRIORITY_WEIGHT} from '../src/bandwidth.js';
import {makeProxyHandler} from '../src/proxy.js';import {deriveKey} from '../src/security.js';import {Metrics} from '../src/metrics.js';
import {routesForAgent} from '../src/agent-registry.js';import {normalizeSnapshotNodes} from '../src/snapshot.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const MiB=1024*1024;

test('the machine cap is off by default and costs nothing',()=>{
  const limiter=new MachineLimiter();
  assert.equal(limiter.open(),null);
});

test('a full line is shared four to one in favour of a priority node',()=>{
  const limiter=new MachineLimiter();limiter.setCapMbps(80);
  const fast=limiter.open({priority:true}),slow=limiter.open();
  const cap=80*MiB/8;
  assert.ok(Math.abs(fast.rate+slow.rate-cap)<1);
  assert.ok(Math.abs(fast.rate/slow.rate-PRIORITY_WEIGHT)<1e-9);
  fast.close();slow.close();limiter.stopTimer();
});

test('bandwidth a stream cannot use is handed to the streams that can',()=>{
  const limiter=new MachineLimiter();limiter.setCapMbps(80);
  const idle=limiter.open({priority:true}),busy=limiter.open();
  // the priority viewer paused: it moved almost nothing during the last window
  idle.moved=10*1024;busy.moved=busy.rate/2;limiter.reallocate(true);
  assert.ok(busy.rate>idle.rate*5,`busy ${busy.rate} idle ${idle.rate}`);
  assert.ok(idle.rate+busy.rate<=80*MiB/8+1);
  idle.close();busy.close();limiter.stopTimer();
});

test('a capped machine holds total playback near the cap and favours priority nodes',{timeout:20000},async()=>{
  const chunk=Buffer.alloc(64*1024,1);
  const upstream=http.createServer((q,s)=>{if(!q.url.includes('/Videos/'))return s.end('{}');s.writeHead(200,{'content-type':'video/mp4'});const pump=()=>{while(s.write(chunk));};s.on('drain',pump);pump();});
  const up=await listen(upstream),key=deriveKey('cap'.padEnd(32,'x'));
  const base={enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,machineCapMbps:48};
  const store={data:{routes:[{...base,id:'vip',alias:'vip',priority:true},{...base,id:'std',alias:'std'}]}};
  const relay=http.createServer(makeProxyHandler(store,key,new Metrics({data:{},save(){}}))),port=await listen(relay);
  const pull=path=>new Promise(resolve=>{let n=0;const req=http.get({hostname:'127.0.0.1',port,path},res=>{res.on('data',c=>n+=c.length)});setTimeout(()=>{req.destroy();resolve(n)},3000)});
  try{
    const [vip,std]=await Promise.all([pull('/vip/Videos/1/stream.mp4'),pull('/std/Videos/2/stream.mp4')]);
    const total=(vip+std)/3/MiB,cap=48/8;
    assert.ok(total<cap*1.35,`total ${total.toFixed(2)} MiB/s over cap ${cap}`);
    assert.ok(total>cap*0.6,`total ${total.toFixed(2)} MiB/s far under cap ${cap}`);
    assert.ok(vip>std*2,`vip ${vip} std ${std}`);
  }finally{await close(relay);await close(upstream)}
});

test('playback records where startup time went and whether the origin socket was warm',async()=>{
  const upstream=http.createServer((q,s)=>{if(!q.url.includes('/Videos/'))return s.end('{}');setTimeout(()=>{s.writeHead(200,{'content-type':'video/mp4','content-length':4});s.end('data')},60)});
  const up=await listen(upstream),key=deriveKey('ph'.padEnd(32,'x'));
  const store={data:{routes:[{id:'ph',alias:'ph',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const metrics=new Metrics({data:{},save(){}}),relay=http.createServer(makeProxyHandler(store,key,metrics)),port=await listen(relay);
  try{
    await (await fetch(`http://127.0.0.1:${port}/ph/Videos/1/stream.mp4`)).text();
    const perf=metrics.snapshot(store.data.routes).nodes[0];
    assert.equal(perf.phaseSamples,1);
    assert.ok(perf.waitP50>=50,`origin wait ${perf.waitP50}`);
    assert.equal(typeof perf.connectP50,'number');assert.equal(typeof perf.firstP50,'number');
    assert.ok(perf.warmRate===0||perf.warmRate===100);
  }finally{await close(relay);await close(upstream)}
});

test('the machine cap and node priority travel in the signed node list only when set',()=>{
  const route={id:'a',alias:'a',name:'A',enabled:true,upstreams:['https://emby.example.com'],accessMode:'alias_only'};
  const data={routes:[route],deployments:[{agentId:'m1',routeId:'a'}],agents:[{id:'m1'}]};
  const plain=normalizeSnapshotNodes(routesForAgent(data,'m1'))[0];
  assert.equal('machineCapMbps' in plain,false);assert.equal('priority' in plain,false);
  data.agents[0].bandwidthMbps=500;route.priority=true;
  const capped=normalizeSnapshotNodes(routesForAgent(data,'m1'))[0];
  assert.equal(capped.machineCapMbps,500);assert.equal(capped.priority,true);
  assert.equal(route.machineCapMbps,undefined,'the stored route is not modified');
});
