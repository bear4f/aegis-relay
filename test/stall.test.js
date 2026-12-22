import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {dataPlaneStats,getRuntimeStatus,makeProxyHandler} from '../src/proxy.js';import {deriveKey} from '../src/security.js';
import {Metrics} from '../src/metrics.js';import {ImageCache} from '../src/image-cache.js';
import {sanitizeRelay,sanitizeTelemetry} from '../src/telemetry.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const until=async(fn,ms=3000)=>{const end=Date.now()+ms;while(Date.now()<end){if(fn())return true;await new Promise(r=>setTimeout(r,25))}return fn()};
// Resolves with whatever arrived, however the response ended (clean end, reset or abort).
const fetchLoose=(port,path,headers={})=>new Promise(resolve=>{const req=http.get({hostname:'127.0.0.1',port,path,headers},res=>{let n=0;res.on('data',c=>n+=c.length);const done=()=>resolve({status:res.statusCode,bytes:n});res.on('end',done);res.on('error',done);res.on('aborted',done);res.on('close',done)});req.on('error',()=>resolve({status:0,bytes:0}))});

test('a viewer that disconnects mid-stream releases its active slot and media socket',async()=>{
  const upstream=http.createServer((q,s)=>{if(!q.url.includes('/Videos/'))return s.end('{}');s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-range':'bytes 0-9999999/10000000','content-length':10000000});const tick=setInterval(()=>s.write(Buffer.alloc(16*1024)),20);s.on('close',()=>clearInterval(tick))});
  const up=await listen(upstream),key=deriveKey('abort'.padEnd(32,'x'));
  const store={data:{routes:[{id:'abort',alias:'abort',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const metrics=new Metrics({data:{},save(){}}),relay=http.createServer(makeProxyHandler(store,key,metrics)),port=await listen(relay);
  try{
    await new Promise(resolve=>{const req=http.get({hostname:'127.0.0.1',port,path:'/abort/Videos/1/stream.mp4',headers:{range:'bytes=0-'}},res=>{res.once('data',()=>{req.destroy();resolve()})})});
    assert.ok(await until(()=>metrics.snapshot(store.data.routes).active===0),'active playback count returns to zero');
    assert.ok(await until(()=>dataPlaneStats().media.active===0),'no media socket stays checked out');
    assert.equal(getRuntimeStatus(store.data.routes)[0].upstreams[0].circuitOpen,false);
  }finally{await close(relay);await close(upstream)}
});

test('an origin that drops after the headers were sent never opens the circuit breaker',{timeout:20000},async()=>{
  // Not byte-addressable, so the relay cannot resume: the viewer gets a short body, but a mid-stream
  // drop is a stream problem, not proof the origin is down, so the next request must still go through.
  const upstream=http.createServer((q,s)=>{if(!q.url.includes('/Videos/'))return s.end('{}');s.writeHead(200,{'content-type':'video/mp4','content-length':100000});s.write(Buffer.alloc(1000));setTimeout(()=>s.socket.destroy(),20)});
  const up=await listen(upstream),key=deriveKey('drop'.padEnd(32,'x'));
  const route={id:'drop',alias:'drop',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true},store={data:{routes:[route]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  try{
    for(let i=0;i<6;i++){const r=await fetchLoose(port,`/drop/Videos/${i}/stream.mp4`);assert.equal(r.status,200)}
    const s=getRuntimeStatus([route])[0].upstreams[0];
    assert.equal(s.circuitOpen,false);assert.ok(s.failures<3,`failures ${s.failures}`);
  }finally{await close(relay);await close(upstream)}
});

test('data-plane stats expose pool sizes and counters as plain numbers',()=>{
  const s=dataPlaneStats();
  for(const pool of [s.api,s.media])for(const k of ['active','free','queued'])assert.equal(typeof pool[k],'number');
  for(const k of ['staleRetries','resumeAttempts','circuitOpens','runtimeKeys'])assert.equal(typeof s[k],'number');
});

test('relay health from an agent is reduced to known numeric fields',()=>{
  const r=sanitizeRelay({loopP99Ms:12.5,heapUsedMB:'90',rssMB:-3,evil:'<script>',media:{active:2,free:5,queued:'x'},api:{active:1}});
  assert.equal(r.loopP99Ms,12.5);assert.equal(r.heapUsedMB,90);assert.equal(r.rssMB,0);assert.equal('evil' in r,false);
  assert.deepEqual(r.media,{active:2,free:5,queued:0});
  assert.equal(sanitizeRelay('nope'),null);
});

test('telemetry keeps at most 400 viewers across all nodes, newest first',()=>{
  const now=Date.now(),viewer=i=>({ip:`198.51.100.${i%250}`,deviceId:`d${i}`,deviceName:'TV',client:'Emby',hits:1,firstSeen:now-i*1000,lastSeen:now-i*1000});
  const nodes=Array.from({length:6},(_,n)=>({id:`n${n}`,alias:`n${n}`,viewers:Array.from({length:100},(_,i)=>viewer(n*100+i))}));
  const t=sanitizeTelemetry({nodes});
  const kept=t.nodes.flatMap(n=>n.viewers);
  assert.ok(kept.length<=400,`kept ${kept.length}`);
  assert.ok(kept.some(v=>v.deviceId==='d0'),'the most recent viewer survives');
});

test('the image cache sweeps expired entries without waiting for a lookup',()=>{
  let t=1000;const cache=new ImageCache({now:()=>t});
  cache.set('a',{},Buffer.alloc(10),500);cache.set('b',{},Buffer.alloc(10),5000);
  t=2000;cache.pruneExpired();
  assert.equal(cache.entries.has('a'),false);assert.equal(cache.entries.has('b'),true);assert.equal(cache.bytes,10);
});

test('the live rate sees media on an unknown path, and leaves ordinary downloads-by-API alone',async()=>{
  const upstream=http.createServer((q,s)=>{if(q.url.includes('/movie.mkv')){s.writeHead(206,{'content-type':'video/x-matroska','content-range':'bytes 0-99999999/100000000','content-length':100000000});const t=setInterval(()=>s.write(Buffer.alloc(64*1024)),20);return s.on('close',()=>clearInterval(t))}s.writeHead(200,{'content-type':'application/json'});s.write('{');});
  const up=await listen(upstream),key=deriveKey('unknown'.padEnd(32,'x')),routes=[{id:'u',alias:'u',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}];
  const metrics=new Metrics({data:{},save(){}}),relay=http.createServer(makeProxyHandler({data:{routes}},key,metrics)),port=await listen(relay),open=path=>http.get({hostname:'127.0.0.1',port,path,agent:false},r=>{r.resume();r.on('error',()=>{})}).on('error',()=>{});
  try{
    const a=open('/u/files/movie.mkv'),b=open('/u/emby/Items');
    assert.ok(await until(()=>metrics.liveView().active===1&&metrics.liveView().waiting===1),JSON.stringify(metrics.liveView()));
    assert.ok(await until(()=>metrics.liveView().totalMbps>5,5000),'rate is reported');
    a.destroy();b.destroy();assert.ok(await until(()=>metrics.liveView().active===0));
  }finally{clearInterval(metrics.sampler);await close(relay);await close(upstream)}
});
