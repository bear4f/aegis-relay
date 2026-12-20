import test from 'node:test';import assert from 'node:assert/strict';
import {Metrics,ThrottleTransform,summarizeViewers} from '../src/metrics.js';

test('recordAccess folds repeat requests per viewer and counts distinct IPs/devices',()=>{
  const store={data:{},save(){}},metrics=new Metrics(store),route={id:'v1',alias:'v1'};
  // same IP + device three times -> one entry, hits=3
  for(let i=0;i<3;i++)metrics.recordAccess(route,{ip:'1.1.1.1',deviceId:'dev-a',deviceName:'iPhone',client:'Emby'});
  // same IP, different device -> distinct device; different IP -> distinct IP
  metrics.recordAccess(route,{ip:'1.1.1.1',deviceId:'dev-b',client:'Web'});
  metrics.recordAccess(route,{ip:'2.2.2.2',deviceId:'dev-a'});
  const node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.distinctIps,2);
  assert.equal(node.distinctDevices,2);
  const a=node.viewers.find(v=>v.ip==='1.1.1.1'&&v.deviceId==='dev-a');
  assert.equal(a.hits,3);assert.equal(a.deviceName,'iPhone');
  assert.equal(summarizeViewers({}).distinctIps,0);
});

test('a single device on many dynamic IPs stays one device (no false shared-relay signal)',()=>{
  const store={data:{},save(){}},metrics=new Metrics(store),route={id:'dyn',alias:'dyn'};
  for(let i=0;i<12;i++)metrics.recordAccess(route,{ip:`100.64.0.${i}`,deviceId:'phone-1',deviceName:'My Phone',client:'Emby'});
  const node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.distinctDevices,1); // one physical device despite 12 IPs — the alert metric
  assert.equal(node.distinctIps,12);    // dynamic IPs are informational only
});

test('metrics account for requests, playback and quota',()=>{const store={data:{},save(){}};const metrics=new Metrics(store),route={id:'n1',alias:'home',monthlyQuotaGB:0.0000001};const done=metrics.begin(route,{playback:true,bytesIn:12});done(200,120,false);const view=metrics.snapshot([route]),node=view.nodes[0];assert.equal(node.requests,1);assert.equal(node.playbackRequests,1);assert.equal(node.bytesIn,12);assert.equal(node.bytesOut,120);assert.equal(metrics.canServe(route),false)});
test('zero-rate transform counts bytes without delaying',async()=>{const t=new ThrottleTransform(0),chunks=[];t.on('data',c=>chunks.push(c));t.end(Buffer.from('hello'));await new Promise(r=>t.on('end',r));assert.equal(t.bytes,5);assert.equal(Buffer.concat(chunks).toString(),'hello')});
test('streaming traffic is visible before a long response finishes',async()=>{const store={data:{},save(){}},metrics=new Metrics(store),route={id:'stream',alias:'stream'},done=metrics.begin(route,{playback:true}),transform=new ThrottleTransform(0,bytes=>done.addBytes(bytes));transform.resume();transform.write(Buffer.alloc(4096));assert.equal(metrics.snapshot([route]).totalBytes,4096);assert.equal(metrics.snapshot([route]).active,1);transform.end();await new Promise(resolve=>transform.on('end',resolve));done(200,0,false);assert.equal(metrics.snapshot([route]).active,0);assert.equal(metrics.snapshot([route]).totalBytes,4096)});
test('hot-path byte accounting performs no clock or daily-map churn per chunk',()=>{const store={data:{},save(){}},metrics=new Metrics(store),route={id:'fast',alias:'fast'},done=metrics.begin(route,{playback:true}),daily=store.data.metrics.daily,key=Object.keys(daily)[0];for(let i=0;i<10_000;i++)done.addBytes(64*1024);done(206,0,false);assert.equal(metrics.snapshot([route]).totalBytes,10_000*64*1024);assert.equal(daily[key],10_000*64*1024);assert.equal(Object.keys(daily).length,1)});
test('deleting a node drops its counters from the store and active table',()=>{
  const store={data:{},save(){}},metrics=new Metrics(store);
  const keep={id:'keep',alias:'keep'},gone={id:'gone',alias:'gone'};
  metrics.begin(keep)(200,10,false);metrics.begin(gone)(200,10,false);
  metrics.drop('gone');
  assert.deepEqual(Object.keys(store.data.metrics.routes),['keep']);
  metrics.begin(keep);
  metrics.retainOnly(['keep']);
  assert.equal(metrics.snapshot([keep]).active,1);
  metrics.retainOnly([]);
  assert.deepEqual(Object.keys(store.data.metrics.routes),[]);
  assert.equal(metrics.active.size,0);
});
test('playback quality: TTFB percentiles, settled live rate, sustained peak and per-stream average',async()=>{
  const store={data:{},save(){}},metrics=new Metrics(store),route={id:'q1',alias:'q1'};
  // API requests never feed TTFB.
  const api=metrics.begin(route);api.firstByte();api(200,100);
  const done=metrics.begin(route,{playback:true});
  await new Promise(r=>setTimeout(r,20));
  done.firstByte();done.firstByte(); // idempotent
  done.addBytes(2*1024*1024);
  metrics.sample(1000); // 2 MiB in the last second, not settled yet
  let node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.ttfbSamples,1);assert.ok(node.ttfbP50>=15&&node.ttfbP50<1000,`ttfb ${node.ttfbP50}`);
  assert.equal(node.currentMbps,0,'a second is shown only once it has settled');
  done.addBytes(2*1024*1024);
  metrics.sample(1000); // first second settles
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.currentMbps,16.8);
  metrics.sample(1000); // second second settles: two 16.8 seconds make the first sustained peak
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.peakMbps,16.8);assert.ok(node.peakAt>0);
  metrics.sample(1000); // idle second settles: current drops, peak stays
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.currentMbps,0);assert.equal(node.peakMbps,16.8);assert.equal(metrics.sampler!==null,true,'still active stream keeps sampling');
  await new Promise(r=>setTimeout(r,1010));
  done(206,0);
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.avgSamples,1);assert.ok(node.avgMbps>0&&node.avgMbps<34,`avg ${node.avgMbps}`);
  metrics.sample(1000);assert.equal(metrics.sampler,null,'sampler stops once nothing moves');
  const snap=metrics.snapshot([route]);assert.equal(snap.perf.ttfbSamples,1);assert.equal(snap.perf.peakMbps,16.8);
});
test('short playback bodies do not skew the average rate',()=>{
  const store={data:{},save(){}},metrics=new Metrics(store),route={id:'q2',alias:'q2'};
  const done=metrics.begin(route,{playback:true});done.firstByte();done(206,4096);
  assert.equal(metrics.snapshot([route]).nodes[0].avgSamples,0);
  clearInterval(metrics.sampler);
});

test('bytes of a request the player abandons within seconds are taken back out of the live rate',async()=>{
  const {Metrics}=await import('../src/metrics.js');
  const m=new Metrics({data:{},save(){}}),route={id:'r',alias:'r',enabled:true};
  try{
    const kept=m.begin(route,{playback:true});
    const probe=m.begin(route,{playback:true});
    probe.addBytes(40*1024*1024);probe.clientAborted();probe(206,0,false);   // buffered, never watched
    kept.addBytes(1.25*1024*1024);m.sample(1000);                              // 10 Mbps really delivered
    kept.addBytes(1.25*1024*1024);m.sample(1000);
    const perf=m.snapshot([route]).nodes[0];
    assert.ok(perf.currentMbps>9&&perf.currentMbps<11,`current ${perf.currentMbps}`);
    assert.ok(perf.peakMbps<11,`peak ${perf.peakMbps}`);
    assert.equal(m.snapshot([route]).nodes[0].bytesOut,40*1024*1024+2.5*1024*1024,'traffic totals still count every byte');
    kept(206,0,false);
  }finally{clearInterval(m.sampler)}
});

test('a probe aborted after it was already sampled is still removed before the sample settles',async()=>{
  const {Metrics}=await import('../src/metrics.js');
  const m=new Metrics({data:{},save(){}}),route={id:'r',alias:'r',enabled:true};
  try{
    const probe=m.begin(route,{playback:true});
    probe.addBytes(30*1024*1024);m.sample(1000);        // counted into the unsettled second
    probe.clientAborted();probe(206,0,false);
    m.sample(1000);
    assert.equal(m.snapshot([route]).perf.peakMbps,0);
  }finally{clearInterval(m.sampler)}
});
