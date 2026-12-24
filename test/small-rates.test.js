import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import crypto from 'node:crypto';
import {Metrics} from '../src/metrics.js';import {cleanLive} from '../src/agent-api.js';import {sanitizeTelemetry} from '../src/telemetry.js';import {createRateHistory} from '../src/rate-history.js';import {handleUpgrade} from '../src/proxy.js';
const route={id:'r1',alias:'r1',enabled:true};
const setup=()=>{const t={now:0},m=new Metrics({data:{metrics:{startedAt:'',routes:{},daily:{}}}},{clock:()=>t.now});t.m=m;t.tick=()=>{t.now+=1000;m.sample(1000)};t.rate=()=>m.liveView().totalMbps;t.end=()=>{clearInterval(m.sampler);clearTimeout(m.stopTimer)};return t};

test('a few KB a second reach the panel, the trace and the page as they are',()=>{
  for(const kb of [2,5,36.4]){const mbps=kb*8/1000,seen=cleanLive({totalMbps:mbps,active:1,nodes:[{id:'n',currentMbps:mbps}]});
    assert.ok(Math.abs(seen.totalMbps-mbps)<1e-4);assert.ok(Math.abs(seen.nodes[0].currentMbps-mbps)<1e-4);
    assert.ok(Math.abs(sanitizeTelemetry({nodes:[],daily:{},perf:{currentMbps:mbps}}).perf.currentMbps-mbps)<1e-4);
    const h=createRateHistory();h.record(mbps,1000);assert.ok(Math.abs(h.list(1000)[0][1]-mbps)<1e-4)}
  assert.equal(cleanLive({totalMbps:96.44,nodes:[]}).totalMbps,96.4,'fast rates stay at one decimal');
});

test('a slow stream and API answers without any playback both show their rate',()=>{
  const t=setup();try{
    const slow=t.m.begin(route,{playback:true});for(let i=0;i<8;i++){slow.addBytes(36400);t.tick()}
    assert.ok(Math.abs(t.rate()-0.2912)<0.03,String(t.rate()));
  }finally{t.end()}
  const a=setup();try{for(let i=0;i<4;i++){a.m.begin(route)(200,5000,false);a.tick()}assert.ok(Math.abs(a.rate()-0.04)<0.001,String(a.rate()));a.tick();assert.equal(a.rate(),0);assert.equal(a.m.sampler,null,'nothing moving, nothing sampling')}finally{a.end()}
});

test('after a stop the film is gone at once, and only what is really sent afterwards shows',()=>{
  const t=setup();try{
    const film=t.m.begin(route,{playback:true,viewer:{device:'d'}});for(let i=0;i<8;i++){film.addBytes(10e6);t.tick()}assert.ok(t.rate()>50);
    t.now+=100;film.clientAborted();film(200,0,false);t.now+=1200;t.m.zeroStopped();assert.equal(t.rate(),0);
    for(let i=0;i<6;i++){t.m.begin(route)(200,20000,false);t.tick();assert.ok(t.rate()<0.2,`second ${i}: ${t.rate()}`)}assert.ok(t.rate()>0.1);
  }finally{t.end()}
});

test('progress reports do not break up a film read in bursts',()=>{
  const t=setup();try{
    const film=t.m.begin(route,{playback:true}),seen=[];for(let i=0;i<40;i++){if(i%5===0)film.addBytes(5e6);t.m.begin(route)(204,900,false);t.tick();if(i>20)seen.push(t.rate())}
    assert.ok(Math.min(...seen)>5&&Math.max(...seen)<12,seen.join());
  }finally{t.end()}
});

test('a live socket counts what it sends to the viewer',async()=>{
  let gone;const t=setup(),origin=http.createServer();origin.on('upgrade',(q,s)=>{s.on('error',()=>{});s.resume();gone=new Promise(r=>s.on('end',()=>{s.end();r(true)}));s.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');setTimeout(()=>s.write(Buffer.alloc(3000)),30)});
  const up=await new Promise(r=>origin.listen(0,'127.0.0.1',()=>r(origin.address().port))),live={...route,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true};
  const relay=http.createServer();relay.on('upgrade',(q,s,h)=>handleUpgrade(q,s,h,{getRoutes:()=>[live]},crypto.randomBytes(32),t.m));const port=await new Promise(r=>relay.listen(0,'127.0.0.1',()=>r(relay.address().port)));
  try{await new Promise((ok,no)=>http.get({port,host:'127.0.0.1',path:'/r1/embywebsocket',headers:{connection:'Upgrade',upgrade:'websocket'}}).on('error',no).on('upgrade',(r,s)=>{let n=0;s.on('data',c=>{n+=c.length;if(n>=3000){s.destroy();ok()}})}));
    assert.equal(t.m.route(live).monthBytes,3000);t.tick();assert.ok(t.rate()>0.02);
    assert.equal(await Promise.race([gone,new Promise(r=>setTimeout(r,2000,false).unref())]),true,'the upstream leg closes with the viewer');
  }finally{t.end();for(const s of [relay,origin]){s.closeAllConnections();s.close()}}
});
