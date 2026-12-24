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
  metrics.begin(keep);metrics.begin(keep,{playback:true});
  metrics.retainOnly(['keep']);
  // 活动连接 counts playback streams; an API request still being answered is counted apart
  assert.equal(metrics.snapshot([keep]).active,1);assert.equal(metrics.snapshot([keep]).nodes[0].waiting,1);clearInterval(metrics.sampler);
  metrics.retainOnly([]);
  assert.deepEqual(Object.keys(store.data.metrics.routes),[]);
  assert.equal(metrics.active.size,0);
});
test('playback quality: TTFB percentiles, live rate, sustained peak and per-stream average',async()=>{
  let now=0;const store={data:{},save(){}},metrics=new Metrics(store,{clock:()=>now}),route={id:'q1',alias:'q1'};
  const MiB=1024*1024;
  // API requests never feed TTFB.
  const api=metrics.begin(route);api.firstByte();api(200,100);
  const done=metrics.begin(route,{playback:true});
  await new Promise(r=>setTimeout(r,20));
  done.firstByte();done.firstByte(); // idempotent
  // a viewer that keeps up: no stock builds, so once measured every byte counts
  for(let second=0;second<4;second++){done.addBytes(2*MiB);now+=1000;metrics.sample(1000);}
  let node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.ttfbSamples,1);assert.ok(node.ttfbP50>=15&&node.ttfbP50<1000,`ttfb ${node.ttfbP50}`);
  assert.equal(node.currentMbps,16.8);assert.equal(node.peakMbps,16.8);assert.ok(node.peakAt>0);
  now+=1000;metrics.sample(1000); // idle second: the live rate is that second, peak stays
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.currentMbps,0);assert.equal(node.peakMbps,16.8);assert.equal(metrics.sampler!==null,true,'still active stream keeps sampling');
  await new Promise(r=>setTimeout(r,1010));
  done(206,0);
  node=metrics.snapshot([route]).nodes[0];
  assert.equal(node.avgSamples,1);assert.ok(node.avgMbps>0&&node.avgMbps<70,`avg ${node.avgMbps}`);
  now+=1000;metrics.sample(1000);assert.equal(metrics.sampler,null,'sampler stops once nothing moves');
  const snap=metrics.snapshot([route]);assert.equal(snap.perf.ttfbSamples,1);assert.equal(snap.perf.peakMbps,16.8);
});
test('short playback bodies do not skew the average rate',()=>{
  const store={data:{},save(){}},metrics=new Metrics(store),route={id:'q2',alias:'q2'};
  const done=metrics.begin(route,{playback:true});done.firstByte();done(206,4096);
  assert.equal(metrics.snapshot([route]).nodes[0].avgSamples,0);
  clearInterval(metrics.sampler);
});

test('a stream that fills the pipe and is abandoned counts only what the viewer received',()=>{
  let now=0;const MiB=1024*1024,m=new Metrics({data:{},save(){}},{clock:()=>now}),route={id:'r',alias:'r',enabled:true};
  try{
    const s=m.begin(route,{playback:true});
    s.addBytes(8*MiB);                                   // the pipe fills at once
    for(let i=0;i<5;i++){now+=1000;s.addBytes(1.25*MiB);m.sample(1000);}   // then the viewer's 10 Mbps
    s.clientAborted();s(206,0,false);
    now+=1000;m.sample(1000);
    const perf=m.snapshot([route]).nodes[0];
    assert.equal(perf.bytesOut,8*MiB+5*1.25*MiB,'traffic totals still count every byte');
    assert.ok(perf.peakMbps<12,`peak ${perf.peakMbps}`);
  }finally{clearInterval(m.sampler)}
});

test('a player reading in short abandoned chunks is counted at its real pace, not zero and not the buffer',()=>{
  let now=0;const MiB=1024*1024,m=new Metrics({data:{},save(){}},{clock:()=>now}),route={id:'r',alias:'r',enabled:true};
  try{
    // teach the pipe size with one measured stream: 4 MiB stock, then 10 Mbps
    const first=m.begin(route,{playback:true});first.addBytes(4*MiB);
    for(let i=0;i<3;i++){now+=1000;first.addBytes(1.25*MiB);m.sample(1000);}
    first.clientAborted();first(206,0,false);
    // now chunks of 0.8 s: each fills the 4 MiB pipe, delivers 1 MiB, and is dropped
    const rates=[];
    for(let i=0;i<10;i++){const c=m.begin(route,{playback:true});c.addBytes(5*MiB);now+=800;c.clientAborted();c(206,0,false);if(i%5===4){now+=1000;m.sample(1000);rates.push(m.snapshot([route]).nodes[0].currentMbps);}}
    for(const r of rates)assert.ok(r>5&&r<60,`rate ${r}`);
  }finally{clearInterval(m.sampler)}
});

test('every sample tick is announced with a small live view, including the last one that reads zero',()=>{
  let now=0;const store={data:{},save(){}},metrics=new Metrics(store,{clock:()=>now}),route={id:'lv',alias:'lv'},seen=[];
  const off=metrics.onTick(()=>seen.push(metrics.liveView()));
  const done=metrics.begin(route,{playback:true});
  for(let i=0;i<3;i++){done.addBytes(1024*1024);now+=1000;metrics.sample(1000);}
  assert.equal(seen.length,3);assert.equal(seen.at(-1).active,1);assert.equal(seen.at(-1).nodes[0].id,'lv');assert.ok(seen.at(-1).totalMbps>0);
  done(206,0);metrics.sample(1000);metrics.sample(1000);
  assert.equal(seen.at(-1).totalMbps,0);assert.equal(seen.at(-1).active,0);
  off();metrics.sample(1000);assert.equal(seen.length,5,'3 ticks + the stream-closed tick and the final one');
  clearInterval(metrics.sampler);
});

test('open requests are split into streaming, idle streams and other requests, with a bounded list',()=>{
  let now=0;const store={data:{},save(){}},metrics=new Metrics(store,{clock:()=>now}),route={id:'c1',alias:'magpie'};
  const realNow=Date.now;let wall=realNow();Date.now=()=>wall;
  try{
    const moving=metrics.begin(route,{playback:true}),parked=metrics.begin(route,{playback:true}),api=metrics.begin(route);
    for(let i=0;i<12;i++){moving.addBytes(65536);wall+=1000;now+=1000;metrics.sample(1000);}
    const node=metrics.snapshot([route]).nodes[0];
    assert.deepEqual([node.active,node.idle,node.waiting],[2,1,1]);
    const live=metrics.liveView();assert.deepEqual([live.active,live.idle,live.waiting],[2,1,1]);
    const list=metrics.snapshot([route]).inflight;assert.equal(list.length,3);
    assert.deepEqual(list.map(x=>x.kind).sort(),['request','stream','stream']);assert.ok(list.every(x=>x.node==='magpie'&&x.ageSec===12));
    assert.ok(list.find(x=>x.bytes>0).idleSec<=1);
    parked(499,0);api(200,10);moving(206,0);
    assert.equal(metrics.snapshot([route]).inflight.length,0);
  }finally{Date.now=realNow;clearInterval(metrics.sampler);}
});

test('stopping playback zeroes the live rate within about a second, while chunk-by-chunk players keep theirs',async()=>{
  let now=0;const MiB=1024*1024,metrics=new Metrics({data:{},save(){}},{clock:()=>now}),route={id:'s',alias:'s'};let pulses=0;
  metrics.onTick(()=>pulses++);
  try{
    const a=metrics.begin(route,{playback:true});
    for(let i=0;i<3;i++){a.addBytes(2*MiB);now+=1000;metrics.sample(1000);}
    assert.ok(metrics.liveView().totalMbps>10);
    // a chunked player: the stream closes and the next one opens 300 ms later — no drop to zero
    a(206,0);now+=300;const b=metrics.begin(route,{playback:true});b.addBytes(2*MiB);now+=700;metrics.sample(1000);
    assert.ok(metrics.liveView().totalMbps>10,'chunk gap must not read as a stop');
    // the viewer stops: the rate reads zero once the grace passes, without waiting for a tick
    b(206,0);const before=pulses;now+=1250;await new Promise(r=>setTimeout(r,1300));
    assert.equal(metrics.liveView().totalMbps,0);assert.equal(metrics.liveView().nodes[0].currentMbps,0);assert.ok(pulses>before,'listeners hear the stop at once');
  }finally{clearInterval(metrics.sampler);clearTimeout(metrics.stopTimer);}
});

test("a player's stop report retires its lingering streams at once, by device, never the next item's",()=>{
  let now=0;const MiB=1024*1024,metrics=new Metrics({data:{},save(){}},{clock:()=>now}),route={id:'p',alias:'p'};let pulses=0;metrics.onTick(()=>pulses++);
  const realNow=Date.now;let wall=realNow();Date.now=()=>wall;
  try{
    const mine=metrics.begin(route,{playback:true,viewer:{device:'tv-1',ip:'10.0.0.2'}}),other=metrics.begin(route,{playback:true,viewer:{device:'phone-9',ip:'10.0.0.2'}});
    for(let i=0;i<3;i++){mine.addBytes(2*MiB);other.addBytes(MiB);wall+=1000;now+=1000;metrics.sample(1000);}
    const next=metrics.begin(route,{playback:true,viewer:{device:'tv-1',ip:'10.0.0.2'}}); // next episode already opening
    assert.equal(metrics.playbackStopped(route,{device:'tv-1',ip:'10.0.0.2'}),1);assert.ok(pulses>3,'stop is reported at once');
    let v=metrics.liveView();assert.equal(v.active,2,'the other device and the fresh stream still count');
    // the stopped socket keeps draining, but its bytes no longer count as watching
    mine.addBytes(4*MiB);wall+=1000;now+=1000;metrics.sample(1000);
    assert.ok(metrics.liveView().totalMbps<10,`rate ${metrics.liveView().totalMbps}`);
    assert.equal(metrics.snapshot([route]).inflight.find(x=>x.kind==='stopped').node,'p');
    // closing the stopped socket later does not count it out twice
    mine(206,0);assert.equal(metrics.liveView().active,2);
    // a stop without a device id matches streams that carry none, by address
    const anon=metrics.begin(route,{playback:true,viewer:{device:'',ip:'10.0.0.7'}});wall+=3000;
    assert.equal(metrics.playbackStopped(route,{device:'',ip:'10.0.0.7'}),1);
    other(206,0);next(206,0);anon(206,0);
  }finally{Date.now=realNow;clearInterval(metrics.sampler);clearTimeout(metrics.stopTimer);}
});

// The four ways a viewer kept downloading while the panel read zero.
const liveRig=()=>{let now=0;const real=Date.now,base=real();Date.now=()=>base+now;const m=new Metrics({data:{},save(){}},{clock:()=>now});
  return{m,adv:ms=>now+=ms,end(){Date.now=real;clearInterval(m.sampler);clearTimeout(m.stopTimer)}}};
const route1={id:'n',alias:'n'},MB=1024*1024;

test('a player that drops each request and continues from where it got to reads at its real rate',()=>{
  const {m,adv,end}=liveRig();try{
    const big=m.begin(route1,{playback:true});big.addBytes(30*MB);for(let i=0;i<3;i++){adv(1000);big.addBytes(MB/2);m.sample(1000)}big.clientAborted();big(499);
    const rates=[];let at=0;
    // 6 MB sent each second, of which the player took 3 MB before asking for the next part
    for(let i=0;i<10;i++){const d=m.begin(route1,{playback:true,viewer:{device:'tv'},resource:'/Videos/1/stream',offset:at});d.addBytes(6*MB);adv(900);d.clientAborted();d(499);at+=3*MB;adv(100);m.sample(1000);rates.push(m.liveView().totalMbps)}
    for(const r of rates.slice(2))assert.ok(r>20&&r<30,`rates ${rates}`);
  }finally{end()}
});
test('a seek beyond what was sent, or another device, credits nothing',()=>{
  const {m,adv,end}=liveRig();try{
    const probe=(device,offset)=>{const d=m.begin(route1,{playback:true,viewer:{device},resource:'/Videos/1/stream',offset});d.addBytes(3*MB);adv(200);d.clientAborted();d(499)};
    probe('tv',0);probe('tv',900*MB);probe('phone',MB);adv(600);m.sample(1000);
    assert.equal(m.liveView().totalMbps,0);
  }finally{end()}
});
test('a stream that keeps pulling after a stop report counts again; one only draining buffers does not',()=>{
  const {m,adv,end}=liveRig();try{
    const v={device:'',ip:'10.0.0.9'},a=m.begin(route1,{playback:true,viewer:v}),b=m.begin(route1,{playback:true,viewer:v});
    const tick=(x,y)=>{a.addBytes(x*MB);b.addBytes(y*MB);adv(1000);m.sample(1000)};
    for(let i=0;i<4;i++)tick(2,2);
    m.playbackStopped(route1,v);assert.equal(m.liveView().active,0);
    tick(2,2);tick(2,1);assert.equal(m.liveView().totalMbps,0);
    for(let i=0;i<6;i++)tick(2,0);
    assert.equal(m.liveView().active,1);assert.ok(m.liveView().totalMbps>12&&m.liveView().totalMbps<20,String(m.liveView().totalMbps));
    a(200);b(200);assert.equal(m.liveView().active,0);
  }finally{end()}
});
test('media on an unknown path starts the sampler and counts as a stream',()=>{
  const {m,adv,end}=liveRig();try{
    const d=m.begin(route1,{playback:false});assert.equal(m.sampler,null);d.media();d.media();assert.ok(m.sampler);
    for(let i=0;i<4;i++){d.addBytes(2*MB);adv(1000);m.sample(1000)}
    assert.equal(m.liveView().active,1);assert.ok(m.liveView().totalMbps>12);d(200);assert.equal(m.liveView().active,0);
  }finally{end()}
});

test('a player that reads in bursts shows its average speed while it plays, and zero soon after it stops',()=>{
  const MiB=1024*1024,fresh=()=>{let now=0;const metrics=new Metrics({data:{},save(){}},{clock:()=>now});return{metrics,route:{id:'b',alias:'b'},step:()=>{now+=1000;if(metrics.sampler)metrics.sample(1000);return metrics.liveView().totalMbps}}};
  for(const pieces of [false,true]){
    // 4 MiB every four seconds is 8.4 Mbps, on one open request or as a request each time
    const {metrics,route,step}=fresh(),seen=[];let done=null,viewer={device:'tv',ip:'10.0.0.2'};
    try{
      for(let i=0;i<32;i++){
        if(i%4===0){done||=metrics.begin(route,{playback:true,viewer});done.addBytes(4*MiB);if(pieces){done(206,0);done=null}}
        seen.push(step());
      }
      assert.ok(seen.slice(9).every(v=>v>4&&v<14),`${pieces?'pieces':'one request'}: ${seen.join(' ')}`);
      if(pieces){metrics.playbackStopped(route,viewer);assert.equal(metrics.liveView().totalMbps,0,'a reported stop counts at once')}
      else{for(let i=0;i<4;i++)step();assert.equal(metrics.liveView().totalMbps,0,'silence longer than usual is a pause')}
    }finally{clearInterval(metrics.sampler);clearTimeout(metrics.stopTimer);}
  }
});
