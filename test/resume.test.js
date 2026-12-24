import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import crypto from 'node:crypto';
import {makeProxyHandler} from '../src/proxy.js';import {deriveKey} from '../src/security.js';import {streamLimit} from '../src/metrics.js';import {StreamPacer} from '../src/bandwidth.js';
const listen=(s,port=0)=>new Promise(r=>s.listen(port,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const film=crypto.randomBytes(3*1024*1024);
// An origin serving `data` by byte range; `cut` drops the connection after that many bytes, once.
function origin(data,{etag='"a"',cut=0,redirect=null}={}){
  const seen=[];const s=http.createServer((q,r)=>{
    if(!q.url.includes('/Videos/')&&!q.url.startsWith('/link'))return r.end('{}');
    seen.push(q.url+' '+(q.headers.range||''));const to=redirect?.(q);if(to==='expired'){r.writeHead(403);return r.end()}if(to){r.writeHead(302,{location:to});return r.end()}
    const m=/^bytes=(\d+)-(\d*)$/.exec(q.headers.range||'bytes=0-'),start=Number(m[1]),end=m[2]?Number(m[2]):data.length-1;
    r.writeHead(206,{'content-type':'video/mp4','content-length':end-start+1,'content-range':`bytes ${start}-${end}/${data.length}`,etag});
    if(s.slow){r.write(data.subarray(start,start+9000));return setTimeout(()=>r.end(data.subarray(start+9000,end+1)),200)}
    if(cut){const n=cut;cut=0;s.emit('cut');r.write(data.subarray(start,start+n),()=>setTimeout(()=>r.socket.destroy(),50))}else r.end(data.subarray(start,end+1));
  });s.seen=seen;return s;
}
const play=(port,range='bytes=0-')=>new Promise(resolve=>{const c=[];http.get({hostname:'127.0.0.1',port,path:'/n/Videos/1/stream.mp4',headers:{range}},r=>{r.on('data',d=>c.push(d));const end=()=>resolve(Buffer.concat(c));r.on('end',end);r.on('error',end);r.on('close',end)}).on('error',()=>resolve(Buffer.concat(c)))});
async function relayFor(extra){const key=deriveKey('resume2'.padEnd(32,'x')),s=http.createServer(makeProxyHandler({data:{routes:[{id:'n',alias:'n',enabled:true,accessMode:'alias_only',allowPrivate:true,...extra}]}},key));return[s,await listen(s)]}

test('an origin that restarts mid-film is waited for',{timeout:20000},async()=>{
  const a=origin(film,{cut:1e6}),port=await listen(a);let b;
  a.once('cut',()=>setTimeout(async()=>{await close(a);setTimeout(async()=>{b=origin(film);await listen(b,port)},2500)},20));
  const [relay,rp]=await relayFor({upstreams:[`http://127.0.0.1:${port}`]});
  const got=await play(rp);assert.ok(got.equals(film),`got ${got.length}`);await close(relay);await close(b);
});
test('a node with a speed limit resumes too, and keeps to its limit',{timeout:20000},async()=>{
  const a=origin(film,{cut:1e6}),[relay,rp]=await relayFor({upstreams:[`http://127.0.0.1:${await listen(a)}`],speedLimitMbps:16}),at=Date.now();
  const got=await play(rp),ms=Date.now()-at;assert.ok(got.equals(film));assert.ok(a.seen.length>=2);assert.ok(ms>1200&&ms<4000,`${ms} ms for 3 MB at 2 MB/s`);await close(relay);await close(a);
});
test('another upstream takes over mid-film only if it holds the same file',{timeout:40000},async()=>{
  const run=async(second)=>{const a=origin(film,{cut:1e6});const pa=await listen(a),pb=await listen(second);a.once('cut',()=>setTimeout(()=>close(a),20));
    const [relay,rp]=await relayFor({upstreams:[`http://127.0.0.1:${pa}`,`http://127.0.0.1:${pb}`]}),got=await play(rp);await close(relay);await close(second);return got};
  const same=origin(film,{etag:'"other label"'});same.slow=true;assert.ok((await run(same)).equals(film),'also when its first bytes arrive in pieces');
  const other=crypto.randomBytes(film.length),got=await run(origin(other));assert.ok(got.length<film.length);assert.ok(got.equals(film.subarray(0,got.length)),'not one foreign byte');
});
test('an expired link is fetched anew from the node',{timeout:20000},async()=>{
  let n=0;const cdn=origin(film,{cut:1e6,redirect:q=>q.url==='/link1'&&cdn.seen.length>1?'expired':null}),cp=await listen(cdn);
  const emby=origin(film,{redirect:()=>`http://127.0.0.1:${cp}/link${++n}`}),[relay,rp]=await relayFor({upstreams:[`http://127.0.0.1:${await listen(emby)}`]});
  const got=await play(rp);assert.ok(got.equals(film),`got ${got.length}`);assert.equal(n,2);await close(relay);await close(emby);await close(cdn);
});
test('what a stream depends on is told from what it waited for',()=>{
  const w=(up,down,cap,bytes,best)=>({up,down,cap,bytes,ms:1000,best});
  assert.equal(streamLimit(w(900,50,0,1e6,1e3),5000),'up');assert.equal(streamLimit(w(50,100,800,1e6,1e3),5000),'cap');
  assert.equal(streamLimit(w(50,900,0,1e6,1.2e3),5000),'line');assert.equal(streamLimit(w(50,900,0,5e4,8e3),5000),'full','fast before, a trickle now');assert.equal(streamLimit(w(0,900,0,1,1),1000),'');
  let t=0;const p=new StreamPacer(1000,{now:()=>t});assert.equal(p.take(500),0);assert.equal(p.take(500),100);t=450;assert.equal(p.wait(),50);t=500;assert.equal(p.wait(),0);
});
