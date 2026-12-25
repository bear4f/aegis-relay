import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import https from 'node:https';
import {clearTlsSessions,getRuntimeStatus,makeProxyHandler,RELAY_HIGH_WATER_MARK,RELAY_SERVER_OPTIONS,shouldRewriteM3u8RootPaths,shouldRewriteStreamBody,stripAdminCredentials,stripAdminSetCookies,validateUpstream,validateUpstreamList} from '../src/proxy.js';import {deriveKey,tokenDigest} from '../src/security.js';
const TEST_TLS_CERT=`-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUIbeDFssFh3d60STn8JZVJvohWqwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDcyNDA1NTI1MFoXDTM2MDcy
MTA1NTI1MFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA9iy6USej/1gfA6i3VMIW50jPmKVZ5eoPoq/7Qhg9rMrv
Mp4o9ooOPql8fcN1JvapdzKmpwNN3vRJ1uDTLzZIyEBoxzlDqMi9VNxvx5jGItCb
zZeICOTX8cQeVYLAKuHEPfas8glDcdb/lprAlmFibCvJjwzmuOUQN/9BnvRAq6Zl
KLDNifU4yioQ3Qz6C54TxJ6n+MJJ82nuDYaTU1TrHG/JmZHPi5EwgLbtrQJD2zan
weaQ0xNXDTn1qiEFNcZneJlrfIl/vRolek+oLBVSRJZVBy9YndqNcWJBvMN7SAKi
azjhopT3IE+gLZDgWBX9MXc0Z4nW+OqitSxSJOsvOwIDAQABo2QwYjAdBgNVHQ4E
FgQUenmbQNQSe/COwsnTsxltYWHxsy0wHwYDVR0jBBgwFoAUenmbQNQSe/COwsnT
sxltYWHxsy0wDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQCqlmOe4Yp4K58Gla3pxvTHltAE9qfg2eEuVkh2PxsuXNSU
ZKnl67BQISYqXP7DjiTq1egRxJMvVwXDO3q4MI2Ix3jXkZWj7GQTXBKqKkRVE9O/
yQ21UmxxHp9VK0tDLhNHtR+D+LjPsy1NypMvxN+nIAcFnAkI8fJKevBtRqqUrHhJ
1BKdXpbXp91HKLO+o01bcQ6NyERbpUTTGy2qAArJazG7d85F3VOIEchTHQtzL+2Y
5432ED4S56qXF7qfMVCmiUYvTzexdzwt4v7n+E7uqxRJi3r4LTOvFhC7yGV2JTww
UW6shJSvafPlYbn9c1fC5ZPZZEa6lh5bAxiPEVD1
-----END CERTIFICATE-----`;
const TEST_TLS_KEY=`-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQD2LLpRJ6P/WB8D
qLdUwhbnSM+YpVnl6g+ir/tCGD2syu8ynij2ig4+qXx9w3Um9ql3MqanA03e9EnW
4NMvNkjIQGjHOUOoyL1U3G/HmMYi0JvNl4gI5NfxxB5VgsAq4cQ99qzyCUNx1v+W
msCWYWJsK8mPDOa45RA3/0Ge9ECrpmUosM2J9TjKKhDdDPoLnhPEnqf4wknzae4N
hpNTVOscb8mZkc+LkTCAtu2tAkPbNqfB5pDTE1cNOfWqIQU1xmd4mWt8iX+9GiV6
T6gsFVJEllUHL1id2o1xYkG8w3tIAqJrOOGilPcgT6AtkOBYFf0xdzRnidb46qK1
LFIk6y87AgMBAAECggEAUQTdeRIjzkjxRCIF3FZYdVwoPqPE139WEAP9HH6f5buQ
R8d30dQT5hmfyEBI0T8C/SDlajgTK9qYZqjtuC8Uext/oHm/Q9B1R3WZMEaehxzC
+kHx2oN+cqpKFXiHyFUvYflKaAoWcWQCEE30Lkn0u4cZugPT92wkD1np/eeDVToz
+Hj1M7V4651giolXGFSaAcjejpsoUUL0rGa3t+y0FH5ued1Qs6zBkgUCBrdswCZu
NBLfSAsyxEJL4Cks3rSVYqydXjMRKgmNv6XDJ0/zcZIYckTOhnpdz3FS+90RnY3C
jfyzICd46pKkwWlN8HPz6ce5us+kNiyQg4zhep1I6QKBgQD7865DfH49t6PYzAMW
Q9qS1nwE361kfX2LoM2+4MrgNPdnkC5y7kgY3CugcSEz+rcn2+ejkyp6bxhMmjXU
lLA8tUvunzPxsRgsRqXmLXK66sjFLQKMAnRidOAEw6SsBl/mxHSyVjmRZqf5A2OY
uQ/EcWkdH3iN0obKk3VQCluGnQKBgQD6IUjgzmW6UI82ufVBD9LDVQEgju5h+N6a
/9seHzDfIR+LcZZqPXBXAGP9zHjxTsgV5DPktH3y+Sc5rdt8r71BkmQY9FrL7hbv
umF6h/4UWQNjGitFRkzrXAow8p2WXIavgC1131WOmeMZr94G7UDflRsX21IEtEwN
BKGk1Qk5twKBgQDGuNXLHudHcI/IEGmi5xP/2zJoea/+YchjGAsPsafynXRB+APa
3Lx69zVlz7UblXVe9+DFMO9BMFzfFoa8zCYRTAG/DUzgJgll6rcxTMmASmzesHig
y9LWUU7cEx/QGxsLHgrZGo8/ctOr4ZNtwxF/pN/+e3MPkWyFXTcbUYANNQKBgDXS
b7If93fN2eM2xHVJiFqLsgBlgRoHyS6lG2sx3vxETltdB7a4nbG63clA9E1IXHmJ
bzkpNWjRAAXDSVVdI2Y2r99GxTrYcosHGe6Z0KxkMvxiJyly5R5H4dGCgzJVmo2t
ERsqAWj76Agg9a+b4be6h+fsQ4vLmAm9E2M6jA+lAoGBAOebSYeSMYuMzgODkGRO
kfL9Um4iVQAbDUGrvQbRJ0SjhQloUBXlAZNp28Q5lezjNaENnVeved1N9F8/10Q2
g5w9ie66oBzW1c1Ve0GaViRTvxESzmJLqd+bEFrYb3v7pSe9j6XQ3E+PcjDn4ExD
ls0YYpE+ePrxn7w5QCBLTtjZ
-----END PRIVATE KEY-----`;
import { newRouteAuthKey, ROUTE_AUTH_VERSION, routeTokenDigest } from '../src/route-auth.js';
import { AtomicRouteSource } from '../src/local-agent.js';
import { Metrics } from '../src/metrics.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const listenAny=s=>new Promise(r=>s.listen(0,()=>r(s.address().port)));
const request=(port,path,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{const req=http.request({hostname:'127.0.0.1',port,path,method,headers},res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}))});req.on('error',reject);if(body)req.write(body);req.end()});
test('relay servers use the shared bounded high-throughput socket window',()=>{assert.equal(RELAY_HIGH_WATER_MARK,256*1024);assert.equal(RELAY_SERVER_OPTIONS.highWaterMark,RELAY_HIGH_WATER_MARK);assert.equal(RELAY_SERVER_OPTIONS.noDelay,true);assert.equal(RELAY_SERVER_OPTIONS.keepAlive,true)});
test('media rides its own warm pool, separate from the API pool, so a seek reuses a hot socket',async()=>{
  const sockets=[];const upstream=http.createServer((q,s)=>{sockets.push({url:q.url,port:q.socket.remotePort,connection:q.headers.connection});s.end(q.url.includes('/Videos/')?'media':q.url.includes('PlaybackInfo')?'control':'api')}),up=await listen(upstream),key=deriveKey('q'.repeat(32));
  const store={data:{routes:[{id:'clean-media',alias:'clean-media',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  assert.equal(await(await fetch(`http://127.0.0.1:${port}/clean-media/System/Info`)).text(),'api');
  assert.equal(await(await fetch(`http://127.0.0.1:${port}/clean-media/Items/1/PlaybackInfo`)).text(),'control');
  assert.equal(await(await fetch(`http://127.0.0.1:${port}/clean-media/Videos/1/stream.mp4`,{headers:{range:'bytes=0-'}})).text(),'media');
  assert.equal(await(await fetch(`http://127.0.0.1:${port}/clean-media/Videos/1/stream.mp4`,{headers:{range:'bytes=1048576-'}})).text(),'media');
  // PlaybackInfo pre-opens credential-free spare media sockets (/System/Info/Public) so the first
  // stream request and the seek skip the TCP/TLS handshake.
  const warm=sockets.filter(x=>x.url.endsWith('/System/Info/Public')),real=sockets.filter(x=>!warm.includes(x));
  assert.equal(real.length,4);assert.ok(warm.length>=1&&warm.length<=3,`expected bounded warm spares, saw ${warm.length}`);
  assert.equal(real[0].port,real[1].port);                 // API + PlaybackInfo share the API pool
  assert.notEqual(real[1].port,real[2].port);              // media never inherits an API socket
  const mediaPool=new Set(warm.map(x=>x.port));
  assert.ok(mediaPool.has(real[2].port),'the first stream request rides a pre-warmed media socket');
  assert.ok(mediaPool.has(real[3].port),'the seek reuses a warm media socket (no handshake/slow-start replay)');
  assert.ok(!warm.some(x=>x.port===real[0].port),'warm spares never land in the API pool');
  assert.equal(real[2].connection,'keep-alive');assert.equal(real[3].connection,'keep-alive');
  await close(relay);await close(upstream);
});
test('an unlimited media response forwards its first small chunk before the origin finishes',async()=>{
  const first=Buffer.alloc(4096,0x11),rest=Buffer.alloc(256*1024,0x22);let release;
  const upstream=http.createServer((_q,s)=>{s.writeHead(206,{'content-type':'video/mp4','content-range':`bytes 0-${first.length+rest.length-1}/${first.length+rest.length}`});s.write(first);release=()=>s.end(rest)}),up=await listen(upstream),key=deriveKey('w'.repeat(32));
  const store={data:{routes:[{id:'first-byte',alias:'first-byte',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const result=await new Promise((resolve,reject)=>{const chunks=[];let sawFirst=false;const q=http.get({hostname:'127.0.0.1',port,path:'/first-byte/Videos/1/stream.mp4',headers:{range:'bytes=0-'}},r=>{r.on('data',chunk=>{chunks.push(chunk);if(!sawFirst){sawFirst=true;assert.equal(chunk.subarray(0,first.length).equals(first),true);setTimeout(release,10)}});r.on('end',()=>resolve(Buffer.concat(chunks)))});q.on('error',reject)});
  assert.equal(result.length,first.length+rest.length);assert.equal(result.subarray(0,first.length).equals(first),true);assert.equal(result.subarray(first.length).equals(rest),true);
  await close(relay);await close(upstream);
});
test('a byte-addressable media response resumes after the origin drops mid-stream',async()=>{
  const media=Buffer.alloc(384*1024);for(let i=0;i<media.length;i++)media[i]=i%251;
  const ranges=[];let first=true;
  const upstream=http.createServer((q,s)=>{
    if(q.url.endsWith('/System/Info/Public'))return s.end('{}'); // warm spare probe
    ranges.push(q.headers.range||'');
    const match=/^bytes=(\d+)-(\d*)$/.exec(String(q.headers.range||'')),start=match?Number(match[1]):0,end=match&&match[2]?Number(match[2]):media.length-1;
    s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-length':end-start+1,'content-range':`bytes ${start}-${end}/${media.length}`,etag:'"stable-media"'});
    if(first){first=false;const cut=96*1024;s.write(media.subarray(start,start+cut),()=>setTimeout(()=>s.socket.destroy(),5));}
    else s.end(media.subarray(start,end+1));
  }),up=await listen(upstream),key=deriveKey('resume'.padEnd(32,'x'));
  const store={data:{routes:[{id:'resume',alias:'resume',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const response=await request(port,'/resume/Videos/1/stream.mp4',{headers:{range:`bytes=0-${media.length-1}`}});
  assert.equal(response.status,206);assert.equal(response.body.equals(media),true);assert.equal(ranges.length,2);assert.match(ranges[1],/^bytes=98304-/);
  await close(relay);await close(upstream);
});
test('a stream that stalls more times than the resume budget still completes while it keeps advancing',async()=>{
  const media=Buffer.alloc(4*1024*1024);for(let i=0;i<media.length;i++)media[i]=i%251;
  const cut=640*1024,ranges=[]; // each drop advances >512 KiB, so the budget refunds and >3 drops still finish
  const upstream=http.createServer((q,s)=>{
    ranges.push(q.headers.range||'');
    const match=/^bytes=(\d+)-(\d*)$/.exec(String(q.headers.range||'')),start=match?Number(match[1]):0,end=match&&match[2]?Number(match[2]):media.length-1;
    s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-length':end-start+1,'content-range':`bytes ${start}-${end}/${media.length}`,etag:'"stable-media"'});
    // Drop the socket after a >512 KiB chunk on every request but the last. Real forward progress
    // refunds the retry budget, so many more drops than MEDIA_RESUME_ATTEMPTS still finish the movie
    // ("正常播放着就会卡断断流" must not kill a long film that keeps advancing).
    if(start+cut<=end){s.write(media.subarray(start,start+cut),()=>setTimeout(()=>s.socket.destroy(),5));}
    else s.end(media.subarray(start,end+1));
  }),up=await listen(upstream),key=deriveKey('stall'.padEnd(32,'x'));
  const store={data:{routes:[{id:'stall',alias:'stall',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const response=await request(port,'/stall/Videos/1/stream.mp4',{headers:{range:`bytes=0-${media.length-1}`}});
  assert.equal(response.status,206);assert.equal(response.body.equals(media),true);
  assert.ok(ranges.length>4,`expected more resumes than the budget, saw ${ranges.length}`);
  await close(relay);await close(upstream);
});
test('an origin that only trickles a few bytes per socket is bounded, not resumed forever',{timeout:15000},async()=>{
  const media=Buffer.alloc(4*1024*1024);let conns=0;
  const upstream=http.createServer((q,s)=>{
    if(q.url.endsWith('/System/Info/Public'))return s.end('{}'); // warm spare probe
    conns++;
    const match=/^bytes=(\d+)-(\d*)$/.exec(String(q.headers.range||'')),start=match?Number(match[1]):0,end=match&&match[2]?Number(match[2]):media.length-1;
    s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-length':end-start+1,'content-range':`bytes ${start}-${end}/${media.length}`,etag:'"stable-media"'});
    // 4 KiB (far below the 512 KiB refund floor) then drop, forever. The budget must NOT refund, so the
    // resume loop stops after the source + MEDIA_RESUME_ATTEMPTS rather than reopening sockets endlessly.
    s.write(media.subarray(start,start+4096),()=>setTimeout(()=>s.socket.destroy(),5));
  }),up=await listen(upstream),key=deriveKey('trickle'.padEnd(32,'x'));
  const store={data:{routes:[{id:'trickle',alias:'trickle',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const settled=await new Promise(resolve=>{
    const chunks=[];const done=extra=>resolve({len:Buffer.concat(chunks).length,...extra});
    const q=http.get({hostname:'127.0.0.1',port,path:'/trickle/Videos/1/stream.mp4',headers:{range:`bytes=0-${media.length-1}`}},r=>{
      r.on('data',c=>chunks.push(c));r.on('end',()=>done());r.on('aborted',()=>done({aborted:true}));r.on('close',()=>done({closed:true}));
    });
    q.on('error',()=>done({error:true}));
  });
  assert.ok(conns<=1+3,`resume loop must be bounded, saw ${conns} upstream connections`);
  assert.ok(settled.len<media.length,'a pathological trickle must never be reported as a complete stream');
  await close(relay);await close(upstream);
});
test('a reused pooled socket that stalls during startup is evicted on the short leash and resumes clean',{timeout:20000},async()=>{
  const media=Buffer.alloc(1024*1024);for(let i=0;i<media.length;i++)media[i]=i%251;let n=0;
  const upstream=http.createServer((q,s)=>{
    n++;const which=n;
    const match=/^bytes=(\d+)-(\d*)$/.exec(String(q.headers.range||'')),start=match?Number(match[1]):0,end=match&&match[2]?Number(match[2]):media.length-1;
    const head={'content-type':'video/mp4','accept-ranges':'bytes','content-length':end-start+1,'content-range':`bytes ${start}-${end}/${media.length}`,etag:'"m"'};
    if(which===2){s.writeHead(206,head);s.write(media.subarray(start,start+8192));/* dribble then hang: no end, no close */}
    else{s.writeHead(206,head);s.end(media.subarray(start,end+1));}
  }),up=await listen(upstream),key=deriveKey('reuse'.padEnd(32,'x'));
  const store={data:{routes:[{id:'reuse',alias:'reuse',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  // 1) warm-up completes and returns its upstream socket to the media pool
  const warm=await request(port,'/reuse/Videos/1/stream.mp4',{headers:{range:'bytes=0-131071'}});
  assert.equal(warm.body.length,131072);
  // 2) the next media request reuses that warm socket; it stalls after 8 KiB inside the startup window
  const started=Date.now();
  const response=await request(port,'/reuse/Videos/2/stream.mp4',{headers:{range:`bytes=0-${media.length-1}`}});
  const elapsed=Date.now()-started;
  assert.equal(response.status,206);assert.equal(response.body.equals(media),true);
  assert.ok(n>=3,'the stalled reused socket must be re-fetched on a fresh clean socket');
  // evicted on the ~8s probation leash, not the 15s normal stall — this is the startup fast path
  assert.ok(elapsed<13000,`reused startup stall should evict on the short leash, took ${elapsed}ms`);
  await close(relay);await close(upstream);
});
test('playback requests record the viewer IP and device for the operator',async()=>{
  const upstream=http.createServer((q,s)=>s.end('ok')),up=await listen(upstream),key=deriveKey('acc'.padEnd(32,'x'));
  const store={data:{routes:[{id:'acc',alias:'acc',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const metrics=new Metrics({data:{},save(){}});
  const relay=http.createServer(makeProxyHandler(store,key,metrics)),port=await listen(relay);
  // two requests from the same viewer fold into one entry; the client IP comes from X-Real-IP
  for(let i=0;i<2;i++)await request(port,'/acc/Videos/1/stream.mp4',{headers:{'x-real-ip':'203.0.113.9','x-emby-device-name':'Living Room TV','x-emby-client':'Emby for Android','x-emby-device-id':'dev-xyz','user-agent':'Emby/3'}});
  const node=metrics.snapshot(store.data.routes).nodes[0];
  assert.equal(node.distinctIps,1);
  const v=node.viewers[0];
  assert.equal(v.ip,'203.0.113.9');assert.equal(v.deviceName,'Living Room TV');assert.equal(v.client,'Emby for Android');assert.equal(v.deviceId,'dev-xyz');assert.equal(v.hits,2);
  await close(relay);await close(upstream);
});
test('a per-user distribution-channel key routes to the node and attributes the viewer to that channel',async()=>{
  const upstream=http.createServer((q,s)=>s.end('ok')),up=await listen(upstream),key=deriveKey('m'.repeat(32));
  const primary=newRouteAuthKey(),userKey=newRouteAuthKey();
  const route={id:'multi',alias:'multi',enabled:true,accessMode:'key',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,tlsVerify:true,authVersion:ROUTE_AUTH_VERSION,routeAuthKey:primary,keyDigest:routeTokenDigest('owner',primary),channels:[{id:'ch-a',label:'A',authVersion:ROUTE_AUTH_VERSION,routeAuthKey:userKey,keyDigest:routeTokenDigest('userA',userKey)}]};
  const store={data:{routes:[route]}},metrics=new Metrics({data:{},save(){}});
  const relay=http.createServer(makeProxyHandler(store,key,metrics)),port=await listen(relay);
  assert.equal((await request(port,'/multi/userA/Videos/1/stream.mp4',{headers:{'x-real-ip':'9.9.9.9','x-emby-device-id':'dev-A'}})).status,200);
  assert.equal((await request(port,'/multi/owner/Videos/1/stream.mp4',{headers:{'x-real-ip':'8.8.8.8','x-emby-device-id':'dev-O'}})).status,200);
  assert.equal((await request(port,'/multi/wrong-key/Videos/1/stream.mp4')).status,404);
  const node=metrics.snapshot(store.data.routes).nodes[0],chans=new Set(node.viewers.map(v=>v.channelId));
  assert.ok(chans.has('ch-a'));assert.ok(chans.has('default'));
  await close(relay);await close(upstream);
});
test('a media origin that closes keep-alive still resumes TLS on the next clean socket',async()=>{
  const reused=[];
  const upstream=https.createServer({cert:TEST_TLS_CERT,key:TEST_TLS_KEY},(q,s)=>{reused.push(q.socket.isSessionReused());s.writeHead(206,{'content-type':'video/mp4','content-length':'2','content-range':'bytes 0-1/2','connection':'close'});s.end('ab')}),up=await listen(upstream),key=deriveKey('tls'.padEnd(32,'x'));
  clearTlsSessions();
  const store={data:{routes:[{id:'tls',alias:'tls',enabled:true,accessMode:'alias_only',upstreams:[`https://127.0.0.1:${up}`],allowPrivate:true,tlsVerify:false}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  assert.equal((await request(port,'/tls/Videos/1/stream.mp4',{headers:{range:'bytes=0-1'}})).body.toString(),'ab');
  await new Promise(r=>setTimeout(r,80)); // let the post-handshake session ticket be cached
  assert.equal((await request(port,'/tls/Videos/2/stream.mp4',{headers:{range:'bytes=0-1'}})).body.toString(),'ab');
  await new Promise(r=>setTimeout(r,30));
  assert.equal(reused[0],false); // first connection is a full handshake
  assert.equal(reused[1],true);  // second fresh socket resumes the session
  await close(relay);await close(upstream);
});
test('proxy accepts short root alias and legacy /r capability paths',async()=>{const seen=[];const upstream=http.createServer((req,res)=>{seen.push(req.url);res.end('ok')});const upPort=await listen(upstream),key=deriveKey('p'.repeat(32));const store={data:{routes:[{id:'a',alias:'home',enabled:true,upstreams:[`http://127.0.0.1:${upPort}`],accessMode:'key',allowPrivate:true,tlsVerify:true,keyDigest:tokenDigest('capability',key)}]}};const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);for(const path of ['/home/capability/emby/Items?x=1','/r/home/capability/System/Info']){const good=await fetch(`http://127.0.0.1:${port}${path}`);assert.equal(good.status,200);assert.equal(await good.text(),'ok')}assert.deepEqual(seen,['/emby/Items?x=1','/System/Info']);assert.equal((await fetch(`http://127.0.0.1:${port}/home/wrong/`)).status,404);await close(relay);await close(upstream)});
test('proxy validates migrated nodes without the application master key',async()=>{
  const upstream=http.createServer((req,res)=>res.end('decoupled'));
  let relay;
  try{
    const upPort=await listen(upstream),routeAuthKey=newRouteAuthKey();
    const route={id:'decoupled',alias:'charity',enabled:true,upstreams:[`http://127.0.0.1:${upPort}`],accessMode:'key',allowPrivate:true,tlsVerify:true,authVersion:ROUTE_AUTH_VERSION,routeAuthKey,keyDigest:routeTokenDigest('existing-client-key',routeAuthKey)};
    const store={data:{routes:[route]}},unrelatedMaster=deriveKey('unrelated'.padEnd(32,'x'));
    relay=http.createServer(makeProxyHandler(store,unrelatedMaster));
    const port=await listen(relay),response=await fetch(`http://127.0.0.1:${port}/charity/existing-client-key/System/Info`);
    assert.equal(response.status,200);
    assert.equal(await response.text(),'decoupled');
  }finally{
    if(relay)await close(relay);
    await close(upstream);
  }
});
test('atomic local-agent apply keeps in-flight playback on the old revision',async()=>{
  let releaseOld,oldStartedResolve,relay;
  const oldStarted=new Promise(r=>oldStartedResolve=r);
  const old=http.createServer((q,s)=>{oldStartedResolve();new Promise(r=>releaseOld=r).then(()=>s.end('old-revision'))});
  const next=http.createServer((q,s)=>s.end('new-revision'));
  try{
    const oldPort=await listen(old),nextPort=await listen(next),key=deriveKey('atomic'.padEnd(32,'x')),base={id:'atomic',alias:'atomic',enabled:true,accessMode:'alias_only',allowPrivate:true};
    const source=new AtomicRouteSource([{...base,upstreams:[`http://127.0.0.1:${oldPort}`]}]);
    relay=http.createServer(makeProxyHandler(source,key));
    const port=await listen(relay),inFlight=fetch(`http://127.0.0.1:${port}/atomic/Videos/1/stream`);
    await Promise.race([oldStarted,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('old revision stream did not start')),5000);timer.unref()})]);
    source.apply([{...base,upstreams:[`http://127.0.0.1:${nextPort}`]}]);
    assert.equal(await(await fetch(`http://127.0.0.1:${port}/atomic/Videos/2/stream`)).text(),'new-revision');
    releaseOld();
    assert.equal(await(await inFlight).text(),'old-revision');
  }finally{
    releaseOld?.();
    if(relay)await close(relay);
    await close(old);
    await close(next);
  }
});
test('private upstreams are denied unless explicitly allowed',async()=>{await assert.rejects(()=>validateUpstream('http://127.0.0.1:8096',false));assert.equal(await validateUpstream('http://127.0.0.1:8096',true),'http://127.0.0.1:8096')});
test('upstream lists support newline and semicolon separators',async()=>{const list=await validateUpstreamList('http://127.0.0.1:1;\nhttp://127.0.0.1:2',true);assert.deepEqual(list,['http://127.0.0.1:1','http://127.0.0.1:2'])});
test('playback redirects are followed inside the relay with sanitized headers and ranges',async()=>{
  let relay,cdnRequest,originHits=0;
  const cdn=http.createServer((q,s)=>{cdnRequest={url:q.url,headers:q.headers};s.writeHead(206,{'content-type':'video/mp4','content-range':'bytes 0-3/10'});s.end('data')});
  const origin=http.createServer((q,s)=>{originHits++;s.writeHead(302,{location:`http://127.0.0.1:${cdn.address().port}/file.mp4?sig=private`});s.end()});
  try{
    const cp=await listen(cdn),op=await listen(origin),key=deriveKey('z'.repeat(32));
    const route={id:'redirect',alias:'media',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${op}`],allowPrivate:true},store={data:{routes:[route]}};
    relay=http.createServer(makeProxyHandler(store,key));
    const port=await listen(relay);
    const streamed=await request(port,'/media/Videos/1/stream',{headers:{host:'relay.example','x-forwarded-proto':'https',range:'bytes=0-3',authorization:'secret',cookie:'session=secret','x-emby-token':'secret'}});
    // One client round trip: the player never sees the CDN hop or its address.
    assert.equal(streamed.status,206);assert.equal(streamed.body.toString(),'data');assert.equal(streamed.headers.location,undefined);
    assert.equal(JSON.stringify(streamed.headers).includes(String(cp)),false);
    assert.equal(originHits,1);
    assert.equal(cdnRequest.url,'/file.mp4?sig=private');assert.equal(cdnRequest.headers.range,'bytes=0-3');
    assert.equal(cdnRequest.headers.authorization,undefined);assert.equal(cdnRequest.headers.cookie,undefined);assert.equal(cdnRequest.headers['x-emby-token'],undefined);
    // A CDN hop is not one of the node's lines and must not affect its health.
    assert.equal(getRuntimeStatus([route])[0].upstreams[0].lastError,'');
  }finally{
    if(relay)await close(relay);
    await close(origin);await close(cdn);
  }
});
test('a failing followed hop falls back to the sealed relay redirect, which still streams later',async()=>{
  let relay,down=true,cdnHits=0;
  const cdn=http.createServer((q,s)=>{cdnHits++;if(down)return q.socket.destroy();s.writeHead(206,{'content-type':'video/mp4','content-range':'bytes 0-3/10'});s.end('data')});
  const origin=http.createServer((q,s)=>{s.writeHead(302,{location:`http://127.0.0.1:${cdn.address().port}/file.mp4?sig=private`});s.end()});
  try{
    const cp=await listen(cdn),op=await listen(origin),key=deriveKey('y'.repeat(32));
    const route={id:'fallback',alias:'media',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${op}`],allowPrivate:true},store={data:{routes:[route]}};
    relay=http.createServer(makeProxyHandler(store,key));
    const port=await listen(relay),first=await request(port,'/media/Videos/1/stream',{headers:{host:'relay.example','x-forwarded-proto':'https',range:'bytes=0-3'}});
    assert.equal(first.status,302);
    assert.match(first.headers.location,/^https:\/\/relay\.example\/media\/\.aegis-relay\/[A-Za-z0-9_-]+$/);
    assert.equal(first.headers.location.includes(String(cp)),false);
    assert.ok(cdnHits>=1);
    assert.equal(getRuntimeStatus([route])[0].upstreams[0].lastError,'');
    down=false;
    const continuation=new URL(first.headers.location).pathname;
    const streamed=await request(port,continuation,{headers:{host:'relay.example',range:'bytes=0-3'}});
    assert.equal(streamed.status,206);assert.equal(streamed.body.toString(),'data');
    const tampered=`${continuation.slice(0,-1)}${continuation.endsWith('A')?'B':'A'}`;
    assert.equal((await request(port,tampered)).status,404);
  }finally{
    if(relay)await close(relay);
    await close(origin);await close(cdn);
  }
});
test('media direct mode hands playback redirects to the player and keeps API redirects relayed',async()=>{
  let relay;
  const origin=http.createServer((q,s)=>{s.writeHead(302,{location:'https://cdn.example/file.mp4?sig=abc'});s.end()});
  try{
    const op=await listen(origin),key=deriveKey('x'.repeat(32));
    const route={id:'direct',alias:'media',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${op}`],allowPrivate:true,mediaDirect:true},store={data:{routes:[route]}};
    relay=http.createServer(makeProxyHandler(store,key));
    const port=await listen(relay);
    const video=await request(port,'/media/Videos/1/stream',{headers:{host:'relay.example','x-forwarded-proto':'https'}});
    assert.equal(video.status,302);assert.equal(video.headers.location,'https://cdn.example/file.mp4?sig=abc');
    const api=await request(port,'/media/Users/1/Views',{headers:{host:'relay.example','x-forwarded-proto':'https'}});
    assert.equal(api.status,302);assert.match(api.headers.location,/^https:\/\/relay\.example\/media\/\.aegis-relay\//);
  }finally{
    if(relay)await close(relay);
    await close(origin);
  }
});
test('authorized compatibility profile rewrites only declared client headers',async()=>{let got;const upstream=http.createServer((q,s)=>{got=q.headers;s.end('ok')}),up=await listen(upstream),key=deriveKey('h'.repeat(32));const store={data:{routes:[{id:'headers',alias:'headers',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,clientProfile:{enabled:true,userAgent:'Authorized UA',client:'Authorized Client',deviceName:'Relay Device'}}]}};const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);await fetch(`http://127.0.0.1:${port}/headers/System/Info`);assert.equal(got['user-agent'],'Authorized UA');assert.equal(got['x-emby-client'],'Authorized Client');assert.equal(got['x-emby-device-name'],'Relay Device');await close(relay);await close(upstream)});
test('safe requests fail over from repeated 503 responses and open the circuit',async()=>{let failures=0;const bad=http.createServer((q,s)=>{failures++;s.writeHead(503);s.end('down')}),good=http.createServer((q,s)=>s.end('healthy')),bp=await listen(bad),gp=await listen(good),key=deriveKey('f'.repeat(32));const store={data:{routes:[{id:'failover',alias:'failover',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${bp}`,`http://127.0.0.1:${gp}`],allowPrivate:true}]}};const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);for(let i=0;i<6;i++)assert.equal(await(await fetch(`http://127.0.0.1:${port}/failover/System/Info`)).text(),'healthy');assert.ok(failures>=1);await close(relay);await close(bad);await close(good)});
test('toolbox-style base paths are not duplicated after login redirects',async()=>{
  let upPort,relay;
  const seen=[],gateway=http.createServer((q,s)=>{seen.push(q.url);const base='/tool-key/http/origin.example:8096';if(q.method==='POST'){s.writeHead(302,{location:`http://127.0.0.1:${upPort}${base}/web/index.html`});return s.end()}s.end('ready')});
  try{
    const gp=await listen(gateway);upPort=gp;
    const key=deriveKey('g'.repeat(32)),route={id:'toolbox',alias:'magpie',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${gp}/tool-key/http/origin.example:8096`],allowPrivate:true},store={data:{routes:[route]}};
    relay=http.createServer(makeProxyHandler(store,key));
    const port=await listen(relay),login=await fetch(`http://127.0.0.1:${port}/magpie/Users/AuthenticateByName`,{method:'POST',body:'{}',headers:{'content-type':'application/json'},redirect:'manual'});
    assert.equal(login.status,302);
    assert.equal(login.headers.get('location'),`http://127.0.0.1:${port}/magpie/web/index.html`);
    assert.equal(await(await fetch(`http://127.0.0.1:${port}/magpie/web/index.html`)).text(),'ready');
    assert.deepEqual(seen,['/tool-key/http/origin.example:8096/Users/AuthenticateByName','/tool-key/http/origin.example:8096/web/index.html']);
  }finally{
    if(relay)await close(relay);
    await close(gateway);
  }
});
test('playback keeps public HTTPS metadata and byte ranges through toolbox base paths',async()=>{let got;const gateway=http.createServer((q,s)=>{if(q.url.includes('/Items/1/PlaybackInfo')){s.setHeader('content-type','application/json');return s.end('{"MediaSources":[{"SupportsDirectPlay":true}]}')}got={url:q.url,headers:q.headers};s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-range':'bytes 0-3/10','etag':'"media-v1"'});s.end('data')}),gp=await listen(gateway),key=deriveKey('v'.repeat(32)),route={id:'play',alias:'cinema',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${gp}/tool-key/https/origin.example`],allowPrivate:true},store={data:{routes:[route]}},relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);const info=await request(port,'/cinema/Items/1/PlaybackInfo',{method:'POST',headers:{host:'emby.example.com','x-forwarded-proto':'https','content-type':'application/json'},body:'{}'});assert.equal(info.status,200);const stream=await request(port,'/cinema/Videos/1/stream.mp4',{headers:{host:'emby.example.com','x-forwarded-proto':'https',range:'bytes=0-3','if-range':'"media-v1"'}});assert.equal(stream.status,206);assert.equal(stream.headers['content-range'],'bytes 0-3/10');assert.equal(stream.body.toString(),'data');assert.equal(got.url,'/tool-key/https/origin.example/Videos/1/stream.mp4');assert.equal(got.headers.range,'bytes=0-3');assert.equal(got.headers['if-range'],'"media-v1"');assert.equal(got.headers['x-forwarded-host'],'emby.example.com');assert.equal(got.headers['x-forwarded-proto'],'https');await close(relay);await close(gateway)});
test('toolbox target changes are wrapped and requested through AegisRelay',async()=>{
  let gatewayPort,relay;const base='/tool-key/http/origin.example:8096',cdn='/tool-key/https/cdn.example/file.mp4',seen=[];
  const gateway=http.createServer((q,s)=>{seen.push(q.url);if(q.url===cdn){s.writeHead(206,{'content-type':'video/mp4'});return s.end('proxied-media')}s.writeHead(302,{location:`http://127.0.0.1:${gatewayPort}${cdn}`});s.end()});
  try{
    const gp=await listen(gateway);gatewayPort=gp;
    const key=deriveKey('j'.repeat(32)),route={id:'nested-redirect',alias:'movie',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${gp}${base}`],allowPrivate:true},store={data:{routes:[route]}};
    relay=http.createServer(makeProxyHandler(store,key));const port=await listen(relay);
    const first=await request(port,'/movie/Videos/1/stream',{headers:{host:'movie.example','x-forwarded-proto':'https',range:'bytes=0-'}});
    assert.equal(first.status,206);assert.equal(first.body.toString(),'proxied-media');assert.equal(first.headers.location,undefined);
    assert.deepEqual(seen,[`${base}/Videos/1/stream`,cdn]);
  }finally{if(relay)await close(relay);await close(gateway)}
});
test('a final upstream 502 remains visible in runtime diagnostics',async()=>{const bad=http.createServer((q,s)=>{s.writeHead(502);s.end('bad')}),bp=await listen(bad),key=deriveKey('b'.repeat(32)),route={id:'bad',alias:'bad',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${bp}`],allowPrivate:true},store={data:{routes:[route]}},relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);assert.equal((await fetch(`http://127.0.0.1:${port}/bad/System/Info`)).status,502);assert.equal(getRuntimeStatus([route])[0].upstreams[0].lastError,'HTTP 502');await close(relay);await close(bad)});
test('domain upstreams work with Node all-address connection attempts',async()=>{const upstream=http.createServer((q,s)=>s.end('domain-ok')),up=await listenAny(upstream),key=deriveKey('d'.repeat(32)),route={id:'domain',alias:'domain',enabled:true,accessMode:'alias_only',upstreams:[`http://localhost:${up}`],allowPrivate:true},store={data:{routes:[route]}},relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);assert.equal(await(await fetch(`http://127.0.0.1:${port}/domain/System/Info`)).text(),'domain-ok');await close(relay);await close(upstream)});
test('admin cookie and CSRF token are stripped before proxying',()=>{const headers={cookie:'emby_session=media; aegis_session=admin-secret; theme=dark','x-csrf-token':'csrf-secret'};assert.deepEqual(stripAdminCredentials(headers),{cookie:'emby_session=media; theme=dark'})});
test('upstreams cannot overwrite the root-scoped admin cookie',()=>{const headers={'set-cookie':['emby_session=media; Path=/','aegis_session=attacker; Path=/']};assert.deepEqual(stripAdminSetCookies(headers),{'set-cookie':['emby_session=media; Path=/']})});

test('compatibility profile sets hint headers but never rewrites the authenticated identity or query',async()=>{
  // The compat profile is only a hint for upstreams you own/are authorized to proxy. It must leave
  // the MediaBrowser auth header, tokens, and query identity byte-for-byte intact — rewriting them
  // desyncs the request from Emby's token/session binding and breaks playback on anti-proxy servers.
  const seen=[];const upstream=http.createServer((q,s)=>{seen.push({url:q.url,headers:q.headers});s.end('ok')}),up=await listen(upstream),key=deriveKey('e'.repeat(32));
  const store={data:{routes:[{id:'emu',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,clientProfile:{enabled:true,userAgent:'Compat UA',client:'Compat Client',deviceName:'Compat Device'}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  await request(port,'/emu/Videos/1/stream?X-Emby-Client=Popcorn&DeviceId=real-abc&api_key=keepme',{headers:{'x-emby-authorization':'MediaBrowser Client="Popcorn", Device="iPhone14", DeviceId="real-abc", Version="9.9", Token="secret-token"'}});
  const a=seen[0];
  // declared compat hint headers are applied
  assert.equal(a.headers['user-agent'],'Compat UA');
  assert.equal(a.headers['x-emby-client'],'Compat Client');
  assert.equal(a.headers['x-emby-device-name'],'Compat Device');
  // authenticated identity, token, and query are passed through unchanged
  assert.equal(a.headers['x-emby-authorization'],'MediaBrowser Client="Popcorn", Device="iPhone14", DeviceId="real-abc", Version="9.9", Token="secret-token"');
  assert.match(a.url,/X-Emby-Client=Popcorn/);
  assert.match(a.url,/DeviceId=real-abc/);
  assert.match(a.url,/api_key=keepme/);
  await close(relay);await close(upstream);
});

test('front/back split: stream URLs in text bodies are rewritten and proxied back, unknown hosts blocked',async()=>{
  let streamUrl=null,host='';
  // One origin plays both roles: /Items returns an API body pointing at the (split) stream domain,
  // everything else is the stream itself. The declared stream domain is this same host:port.
  const upstream=http.createServer((q,s)=>{
    if(q.url.startsWith('/Items')){s.setHeader('content-type','application/json');return s.end(JSON.stringify({MediaSources:[{DirectStreamUrl:`http://${host}/videos/9/stream.mp4?api_key=abc`}]}))}
    streamUrl=q.url;s.setHeader('content-type','video/mp4');s.end('stream-bytes');
  });
  const up=await listen(upstream);host=`127.0.0.1:${up}`;const key=deriveKey('s'.repeat(32));
  const store={data:{routes:[{id:'split',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://${host}`],allowPrivate:true,streamRewrite:{enabled:true,domains:[host]}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  // 1. the stream URL in the JSON body is rewritten to a path on this relay's own domain
  const info=await request(port,'/emu/Items/1/PlaybackInfo',{headers:{host:'relay.test','x-forwarded-proto':'https'}});
  const streamPath=`/emu/.aegis-vod/http/${host}/videos/9/stream.mp4?api_key=abc`;
  assert.ok(info.body.toString().includes(`https://relay.test${streamPath}`),info.body.toString());
  // 2. requesting the rewritten path proxies back to the real stream domain, query intact
  const media=await request(port,streamPath,{headers:{host:'relay.test'}});
  assert.equal(media.status,200);
  assert.equal(media.body.toString(),'stream-bytes');
  assert.equal(streamUrl,'/videos/9/stream.mp4?api_key=abc');
  // 3. a host the operator never declared cannot be reached through the path (SSRF guard)
  assert.equal((await request(port,'/emu/.aegis-vod/http/169.254.169.254/latest/meta-data',{headers:{host:'relay.test'}})).status,404);
  // 4. only http/https transports are accepted
  assert.equal((await request(port,`/emu/.aegis-vod/ftp/${host}/x`,{headers:{host:'relay.test'}})).status,404);
  await close(relay);await close(upstream);
});

test('stream-domain rewrite is scheme-qualified and boundary-guarded against lookalike hosts',async()=>{
  const upstream=http.createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({a:'https://vod.example.net/x',b:'https://vod.example.net.evil.com/y',c:'wss://vod.example.net/live'}))}),up=await listen(upstream),key=deriveKey('t'.repeat(32));
  const store={data:{routes:[{id:'b',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,streamRewrite:{enabled:true,domains:['vod.example.net']}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const t=(await request(port,'/emu/System/Info',{headers:{host:'relay.test','x-forwarded-proto':'https'}})).body.toString();
  assert.ok(t.includes('https://relay.test/emu/.aegis-vod/https/vod.example.net/x'),t);
  assert.ok(t.includes('wss://relay.test/emu/.aegis-vod/https/vod.example.net/live'),t);
  assert.ok(t.includes('https://vod.example.net.evil.com/y'),t); // lookalike suffix is left untouched
  await close(relay);await close(upstream);
});

test('rewrite never touches the media path: Range/206 responses stream through unbuffered and unaltered',async()=>{
  // A Range request is media — even on a rewrite-enabled node it must pass through byte-for-byte with
  // its 206 status and headers, never buffered, so seeking/throughput are unaffected.
  const upstream=http.createServer((q,s)=>{s.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-range':'bytes 0-4/1000','content-length':'5'});s.end('ABCDE')}),up=await listen(upstream),key=deriveKey('r'.repeat(32));
  const store={data:{routes:[{id:'m',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,streamRewrite:{enabled:true,domains:[`127.0.0.1:${up}`]}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const r=await request(port,'/emu/Videos/1/stream.mp4',{headers:{host:'relay.test',range:'bytes=0-4'}});
  assert.equal(r.status,206);
  assert.equal(r.headers['content-range'],'bytes 0-4/1000');
  assert.equal(r.headers['content-length'],'5');
  assert.equal(r.body.toString(),'ABCDE');
  await close(relay);await close(upstream);
});

test('streaming rewrite reassembles a stream URL split across chunk boundaries',async()=>{
  // The rewrite streams (never buffers); a URL straddling two data chunks must still be rewritten
  // whole, and nothing before it should be withheld longer than the short carry.
  const upstream=http.createServer((q,s)=>{s.writeHead(200,{'content-type':'application/json'});s.write('{"a":"https://vod.exa');setImmediate(()=>s.end('mple.net/movie.mp4","b":"keep"}'))}),up=await listen(upstream),key=deriveKey('c'.repeat(32));
  const store={data:{routes:[{id:'c',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,streamRewrite:{enabled:true,domains:['vod.example.net']}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const t=(await request(port,'/emu/Items/1',{headers:{host:'relay.test','x-forwarded-proto':'https'}})).body.toString();
  assert.equal(t,'{"a":"https://relay.test/emu/.aegis-vod/https/vod.example.net/movie.mp4","b":"keep"}');
  await close(relay);await close(upstream);
});

test('rewrite classification keeps 200 playback bytes zero-copy even when the origin labels them as text or JSON',()=>{
  for(const contentType of ['text/plain','application/json'])assert.equal(shouldRewriteStreamBody({method:'GET',status:200,headers:{'content-type':contentType},playback:true,pathname:'/Videos/1/stream.mp4'}),false);
  assert.equal(shouldRewriteStreamBody({method:'GET',status:200,headers:{'content-type':'application/json'},playback:false,pathname:'/Items/1/PlaybackInfo'}),true);
  assert.equal(shouldRewriteStreamBody({method:'GET',status:200,headers:{'content-type':'application/vnd.apple.mpegurl'},playback:true,pathname:'/master.m3u8'}),true);
  assert.equal(shouldRewriteStreamBody({method:'GET',status:206,headers:{'content-type':'application/vnd.apple.mpegurl','content-range':'bytes 0-99/200'},playback:true,pathname:'/master.m3u8'}),false);
});

test('a non-Range 200 media response with a wrong JSON MIME type remains byte-for-byte intact',async()=>{
  const bytes=Buffer.concat([Buffer.from([0,255,254,253]),Buffer.alloc(256*1024,0xa5)]);
  const upstream=http.createServer((_q,s)=>{s.writeHead(200,{'content-type':'application/json','content-length':String(bytes.length)});s.end(bytes)}),up=await listen(upstream),key=deriveKey('y'.repeat(32));
  const store={data:{routes:[{id:'wrong-mime',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,streamRewrite:{enabled:true,domains:[`127.0.0.1:${up}`]}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const response=await request(port,'/emu/Videos/1/stream.mp4',{headers:{host:'relay.test'}});
  assert.equal(response.status,200);assert.equal(response.headers['content-length'],String(bytes.length));assert.deepEqual(response.body,bytes);
  await close(relay);await close(upstream);
});

test('rewrite decodes a gzip-compressed API body before rewriting stream URLs',async()=>{
  const zlib=await import('node:zlib');
  const upstream=http.createServer((q,s)=>{const body=zlib.gzipSync(JSON.stringify({url:'https://vod.example.net/a.mp4'}));s.writeHead(200,{'content-type':'application/json','content-encoding':'gzip','content-length':String(body.length)});s.end(body)}),up=await listen(upstream),key=deriveKey('z'.repeat(32));
  const store={data:{routes:[{id:'g',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true,streamRewrite:{enabled:true,domains:['vod.example.net']}}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const r=await request(port,'/emu/Items/1',{headers:{host:'relay.test','x-forwarded-proto':'https'}});
  assert.equal(r.headers['content-encoding'],undefined); // re-served decoded
  assert.ok(r.body.toString().includes('https://relay.test/emu/.aegis-vod/https/vod.example.net/a.mp4'),r.body.toString());
  await close(relay);await close(upstream);
});
test('a single-upstream node retries a transient 503 on the same origin before any byte reaches the player',async()=>{
  const seen=[];const upstream=http.createServer((q,s)=>{seen.push(`${q.method} ${q.url}`);if(seen.filter(x=>x.includes('/Videos/')).length===1&&q.url.includes('/Videos/')){s.writeHead(503);return s.end('busy')}s.writeHead(206,{'content-type':'video/mp4','content-range':'bytes 0-4/5','content-length':5});s.end('video')}),up=await listen(upstream),key=deriveKey('retry'.padEnd(32,'x'));
  const store={data:{routes:[{id:'retry',alias:'retry',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  try{
    const res=await request(port,'/retry/Videos/1/stream.mp4',{headers:{range:'bytes=0-'}});
    assert.equal(res.status,206);assert.equal(res.body.toString(),'video');
    assert.equal(seen.filter(x=>x.includes('/Videos/')).length,2);
  }finally{await close(relay);await close(upstream)}
});
test('same-origin retry is bounded and never replays a non-idempotent request',async()=>{
  let gets=0,posts=0;const upstream=http.createServer((q,s)=>{if(q.method==='POST')posts++;else gets++;q.resume();s.writeHead(503);s.end('down')}),up=await listen(upstream),key=deriveKey('bound'.padEnd(32,'x'));
  const store={data:{routes:[{id:'bound',alias:'bound',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  try{
    assert.equal((await request(port,'/bound/System/Info')).status,503);
    assert.equal(gets,3,'one try plus two same-origin retries, then the 503 is surfaced');
    assert.equal((await request(port,'/bound/Sessions/Playing',{method:'POST',body:'{}',headers:{'content-type':'application/json'}})).status,503);
    assert.equal(posts,1);
  }finally{await close(relay);await close(upstream)}
});
test('warm spare probes are credential-free and bounded',async()=>{
  const probes=[];const upstream=http.createServer((q,s)=>{if(q.url.endsWith('/System/Info/Public'))probes.push(q.headers);s.end(q.url.includes('PlaybackInfo')?'{}':'ok')}),up=await listen(upstream),key=deriveKey('probe'.padEnd(32,'x'));
  const store={data:{routes:[{id:'probe',alias:'probe',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}/emby`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  try{
    for(let i=0;i<3;i++)await request(port,'/probe/Items/1/PlaybackInfo?api_key=secret',{headers:{'x-emby-token':'secret',authorization:'MediaBrowser Token="secret"',cookie:'a=b','x-forwarded-for':'203.0.113.9'}});
    await new Promise(r=>setTimeout(r,100));
    assert.ok(probes.length>=1&&probes.length<=2,`spares are capped, saw ${probes.length}`);
    for(const h of probes){
      for(const name of ['x-emby-token','x-emby-authorization','authorization','cookie','x-forwarded-for','x-real-ip'])assert.equal(h[name],undefined,`${name} must never ride a warm probe`);
    }
  }finally{await close(relay);await close(upstream)}
});

test('shouldRewriteM3u8RootPaths gates strictly to non-partial 2xx HLS manifests',()=>{
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:200,headers:{'content-type':'application/vnd.apple.mpegurl'},pathname:'/emby/master.m3u8'}),true);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:200,headers:{'content-type':'application/octet-stream'},pathname:'/stream/index.m3u8'}),true);
  assert.equal(shouldRewriteM3u8RootPaths({method:'HEAD',status:200,headers:{'content-type':'application/vnd.apple.mpegurl'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:206,headers:{'content-type':'application/vnd.apple.mpegurl','content-range':'bytes 0-10/20'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:204,headers:{'content-type':'application/vnd.apple.mpegurl'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:304,headers:{'content-type':'application/vnd.apple.mpegurl'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:404,headers:{'content-type':'application/vnd.apple.mpegurl'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:200,headers:{'content-type':'application/vnd.apple.mpegurl',range:'bytes=0-10'},pathname:'/master.m3u8'}),false);
  assert.equal(shouldRewriteM3u8RootPaths({method:'GET',status:200,headers:{'content-type':'application/json'},pathname:'/Items/1/PlaybackInfo'}),false);
});

test('HLS m3u8 root-relative paths are prefixed across chunk boundaries and CRLF while preserving external and already-prefixed paths',async()=>{
  const key=deriveKey('h'.repeat(32)),secret='secret-hls-key';
  const manifestPart1='#EXTM3U\r\n#EXT-X-KEY:METHOD=AES-128,URI="/emby/api/online-';
  const manifestPart2=`media/stream.key?play_token=1"\r\n#EXT-X-MAP:URI="/emby/init.mp4"\r\n#EXT-X-MAP:URI="/fyms/${secret}/already.mp4"\r\n#EXT-X-MAP:URI="//cdn.example/proto.mp4"\r\n#EXT-X-MAP:URI="https://cdn.example/ext.mp4"\r\n/emby/api/online-media/stream.ts?play_token=1\r\n//cdn.example/a.ts\r\nhttps://cdn.example/b.ts\r\n/fyms/${secret}/existing.ts`;
  const upstream=http.createServer((q,s)=>{
    if(q.url.startsWith('/master.m3u8')){
      s.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'});
      s.write(manifestPart1);
      return setImmediate(()=>s.end(manifestPart2));
    }
    if(q.url.startsWith('/emby/api/online-media/stream.key')){
      s.writeHead(200,{'content-type':'application/octet-stream'});
      return s.end('KEYDATA');
    }
    if(q.url.startsWith('/emby/api/online-media/stream.ts')){
      s.writeHead(200,{'content-type':'video/mp2t'});
      return s.end('TSDATA');
    }
    s.writeHead(404);s.end('not found');
  }),up=await listen(upstream);
  const store={data:{routes:[{id:'fyms',alias:'fyms',enabled:true,accessMode:'key',keyDigest:tokenDigest(secret,key),upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);

  const r=await request(port,`/fyms/${secret}/master.m3u8`,{headers:{host:'relay.test'}});
  assert.equal(r.status,200);
  const body=r.body.toString('utf8');
  const expected=[
    '#EXTM3U',
    `#EXT-X-KEY:METHOD=AES-128,URI="/fyms/${secret}/emby/api/online-media/stream.key?play_token=1"`,
    `#EXT-X-MAP:URI="/fyms/${secret}/emby/init.mp4"`,
    `#EXT-X-MAP:URI="/fyms/${secret}/already.mp4"`,
    '#EXT-X-MAP:URI="//cdn.example/proto.mp4"',
    '#EXT-X-MAP:URI="https://cdn.example/ext.mp4"',
    `/fyms/${secret}/emby/api/online-media/stream.ts?play_token=1`,
    '//cdn.example/a.ts',
    'https://cdn.example/b.ts',
    `/fyms/${secret}/existing.ts`
  ].join('\r\n');
  assert.equal(body,expected);

  const keyRes=await request(port,`/fyms/${secret}/emby/api/online-media/stream.key?play_token=1`,{headers:{host:'relay.test'}});
  assert.equal(keyRes.status,200);assert.equal(keyRes.body.toString(),'KEYDATA');
  const tsRes=await request(port,`/fyms/${secret}/emby/api/online-media/stream.ts?play_token=1`,{headers:{host:'relay.test'}});
  assert.equal(tsRes.status,200);assert.equal(tsRes.body.toString(),'TSDATA');

  await close(relay);await close(upstream);
});

test('HLS m3u8 root-relative path rewrite decodes gzip manifests and dedupes upstream basePath',async()=>{
  const zlib=await import('node:zlib');
  const manifest='#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/emby/key.bin"\n/emby/seg.ts\n';
  const upstream=http.createServer((_q,s)=>{
    const body=zlib.gzipSync(manifest);
    s.writeHead(200,{'content-type':'application/vnd.apple.mpegurl','content-encoding':'gzip','content-length':String(body.length)});
    s.end(body);
  }),up=await listen(upstream),key=deriveKey('g'.repeat(32));
  const store={data:{routes:[{id:'gm3u8',alias:'emu',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}/emby`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  const r=await request(port,'/emu/master.m3u8',{headers:{host:'relay.test'}});
  assert.equal(r.status,200);
  assert.equal(r.headers['content-encoding'],undefined);
  assert.equal(r.body.toString('utf8'),'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/emu/key.bin"\n/emu/seg.ts\n');
  await close(relay);await close(upstream);
});
