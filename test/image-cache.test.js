import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {ImageCache,imageCacheKey,imageCacheLifetime,IMAGE_CACHE_MAX_ENTRY_BYTES} from '../src/image-cache.js';
import {clearImageCache,makeProxyHandler} from '../src/proxy.js';import {deriveKey} from '../src/security.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const get=(port,path,headers={})=>new Promise((resolve,reject)=>{http.get({hostname:'127.0.0.1',port,path,headers},res=>{const c=[];res.on('data',d=>c.push(d));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(c)}))}).on('error',reject)});
const img={'content-type':'image/jpeg','content-length':'4'};

test('only tagged GET artwork without Range is a cache candidate',()=>{
  assert.ok(imageCacheKey('GET','r','/Items/1/Images/Primary','?tag=abc&maxWidth=300',{}));
  assert.equal(imageCacheKey('GET','r','/Items/1/Images/Primary','?maxWidth=300',{}),null,'untagged artwork can change in place');
  assert.equal(imageCacheKey('POST','r','/Items/1/Images/Primary','?tag=abc',{}),null);
  assert.equal(imageCacheKey('GET','r','/Items/1/Images/Primary','?tag=abc',{range:'bytes=0-'}),null);
  assert.equal(imageCacheKey('GET','r','/Videos/1/stream','?tag=abc',{}),null);
  assert.notEqual(imageCacheKey('GET','a','/Items/1/Images/Primary','?tag=x',{}),imageCacheKey('GET','b','/Items/1/Images/Primary','?tag=x',{}),'routes never share entries');
});
test('response rules follow shared-cache semantics',()=>{
  assert.ok(imageCacheLifetime(200,img,{},'?tag=a')>0);
  assert.equal(imageCacheLifetime(206,img,{},'?tag=a'),0);
  assert.equal(imageCacheLifetime(200,{...img,'content-type':'application/json'},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,'set-cookie':['s=1']},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,'cache-control':'private, max-age=600'},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,'cache-control':'no-store'},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,'cache-control':'max-age=0'},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,vary:'Authorization'},{},''),0);
  assert.equal(imageCacheLifetime(200,{...img,'cache-control':'max-age=60'},{},''),60_000);
  assert.equal(imageCacheLifetime(200,{...img,'content-length':String(IMAGE_CACHE_MAX_ENTRY_BYTES+1)},{},''),0);
  // An authorised request may only fill the cache when the origin explicitly says `public`.
  assert.equal(imageCacheLifetime(200,img,{'x-emby-token':'t'},''),0);
  assert.equal(imageCacheLifetime(200,img,{},'?tag=a&api_key=t'),0);
  assert.ok(imageCacheLifetime(200,{...img,'cache-control':'public, max-age=31536000'},{'x-emby-token':'t'},'')>0);
});
test('the cache is LRU-bounded by bytes and expires entries',()=>{
  let now=0;const c=new ImageCache({maxBytes:10,now:()=>now});
  c.set('a',img,Buffer.alloc(4),1000);c.set('b',img,Buffer.alloc(4),1000);c.get('a');c.set('c',img,Buffer.alloc(4),1000);
  assert.ok(c.get('a'));assert.equal(c.get('b'),null,'least recently used entry is evicted');assert.ok(c.get('c'));
  assert.ok(c.bytes<=10);now=2000;assert.equal(c.get('a'),null,'expired');
});
test('repeat artwork is served from memory, revalidates with 304, and never caches private art',async()=>{
  clearImageCache();const hits=[];
  const upstream=http.createServer((q,s)=>{hits.push(q.url);
    if(q.url.includes('/Images/Private'))s.writeHead(200,{'content-type':'image/png','cache-control':'private'});
    else{const h={'content-type':'image/jpeg',etag:'"p1"','cache-control':'public, max-age=86400'};if(q.url.includes('cookie'))h['set-cookie']='x=1';s.writeHead(200,h);}
    s.end('JPEG');
  }),up=await listen(upstream),key=deriveKey('image'.padEnd(32,'x'));
  const store={data:{routes:[{id:'img',alias:'img',enabled:true,accessMode:'alias_only',upstreams:[`http://127.0.0.1:${up}`],allowPrivate:true}]}};
  const relay=http.createServer(makeProxyHandler(store,key)),port=await listen(relay);
  try{
    const path='/img/Items/9/Images/Primary?tag=abc&maxWidth=400';
    const first=await get(port,path);assert.equal(first.status,200);assert.equal(first.body.toString(),'JPEG');assert.equal(first.headers['x-aegis-cache'],undefined);
    const second=await get(port,path);assert.equal(second.status,200);assert.equal(second.body.toString(),'JPEG');assert.equal(second.headers['x-aegis-cache'],'HIT');
    const revalidate=await get(port,path,{'if-none-match':'"p1"'});assert.equal(revalidate.status,304);assert.equal(revalidate.body.length,0);
    assert.equal(hits.filter(u=>u.includes('/Images/Primary')).length,1,'one upstream fetch for three client requests');
    await get(port,'/img/Items/9/Images/Private?tag=abc');await get(port,'/img/Items/9/Images/Private?tag=abc');
    assert.equal(hits.filter(u=>u.includes('/Images/Private')).length,2,'private artwork is always fetched');
    await get(port,'/img/Items/9/Images/Logo?tag=cookie');await get(port,'/img/Items/9/Images/Logo?tag=cookie');
    assert.equal(hits.filter(u=>u.includes('/Images/Logo')).length,2,'responses that set cookies are never cached');
  }finally{await close(relay);await close(upstream);clearImageCache()}
});
