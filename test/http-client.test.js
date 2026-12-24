import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import net from 'node:net';
import {httpFetch} from '../src/http-client.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(`http://127.0.0.1:${s.address().port}`)));
const read=q=>new Promise(r=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>r(b))});

test('posts a body, keeps the connection and answers like fetch',async t=>{
  let sockets=0;const s=http.createServer(async(q,r)=>{r.writeHead(201,{'x-one':'1','content-type':'application/json'});r.end(JSON.stringify({m:q.method,b:await read(q),n:q.headers['content-length']}))});s.on('connection',()=>sockets++);
  const base=await listen(s);t.after(()=>{s.closeAllConnections();s.close()});
  for(let i=0;i<3;i++){const r=await httpFetch(base+'/a',{method:'POST',body:'验证'});assert.equal(r.status,201);assert.equal(r.ok,true);assert.equal(r.headers.get('X-One'),'1');assert.equal(r.headers.get('none'),null);assert.deepEqual(r.json(),{m:'POST',b:'验证',n:'6'});assert.ok(Buffer.isBuffer(r.body))}
  assert.equal(sockets,1);
  assert.equal((await httpFetch(base+'/a',{method:'HEAD'})).body.length,0);
});
test('gives up at the time limit even when the answer has started',async t=>{
  const s=http.createServer((q,r)=>{r.writeHead(200);r.write('x')}),base=await listen(s);t.after(()=>{s.closeAllConnections();s.close()});
  const at=Date.now();await assert.rejects(httpFetch(base,{timeoutMs:150}),{code:'ETIMEDOUT'});assert.ok(Date.now()-at<1500);
});
test('a kept connection the server has just closed is replaced once; a fresh one is not retried',async t=>{
  let n=0;const s=net.createServer(c=>{const mine=++n;let asked=0;c.on('error',()=>{});c.on('data',()=>{asked++;if(mine===1&&asked===1)c.write('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\na');else if(mine===1)c.resetAndDestroy();else if(mine===2)c.end('HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\nb');else c.resetAndDestroy()})});
  const base=await listen(s);t.after(()=>s.close());
  assert.equal((await httpFetch(base)).text(),'a');assert.equal((await httpFetch(base)).text(),'b');assert.equal(n,2);
  await assert.rejects(httpFetch(base));assert.equal(n,3);
});
test('redirects keep the method and body where the status asks for it, and drop credentials for another host',async t=>{
  const seen=[];const b=http.createServer(async(q,r)=>{seen.push([q.method,await read(q),q.headers.authorization]);r.end('ok')}),far=await listen(b);
  const a=http.createServer((q,r)=>{q.resume();r.writeHead(q.url==='/307'?307:302,{location:far+'/x'});r.end()}),near=await listen(a);t.after(()=>{for(const s of[a,b]){s.closeAllConnections();s.close()}});
  assert.equal((await httpFetch(near+'/307',{method:'POST',body:'p',headers:{authorization:'secret'}})).text(),'ok');
  assert.deepEqual(seen,[['POST','p',undefined]]);
  assert.equal((await httpFetch(near+'/302',{method:'POST',body:'p'})).status,302,'a POST is never turned into something else');
});
