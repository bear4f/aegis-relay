import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import zlib from 'node:zlib';import {fileURLToPath} from 'node:url';
import {PanelAssets} from '../src/panel-assets.js';

test('serves exactly the bundled files, compressed, cached for long only under their own fingerprint',async t=>{
  const assets=new PanelAssets({dir:fileURLToPath(new URL('../web',import.meta.url)),versionLabel:'9.9.9 · abc',headers:x=>({'x-safe':'1',...x})});
  const s=http.createServer(async(q,r)=>{const u=new URL(q.url,'http://x');if(!await assets.serve(q,r,u.pathname,u.searchParams.get('v'))){r.statusCode=404;r.end()}});await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>{s.closeAllConnections();s.close()});
  const get=(path,enc='')=>new Promise(d=>http.get({port:s.address().port,host:'127.0.0.1',path,headers:{'accept-encoding':enc}},r=>{const c=[];r.on('data',x=>c.push(x));r.on('end',()=>d({status:r.statusCode,headers:r.headers,body:Buffer.concat(c)}))}));
  const page=await get('/'),html=page.body.toString();assert.equal(page.headers['cache-control'],'no-store');assert.equal(page.headers['x-safe'],'1');assert.ok(html.includes('9.9.9 · abc'));assert.doesNotMatch(html,/APP_JS|STYLE_CSS|HELP_CSS|APP_VERSION/);
  const js=/app\.js\?v=[0-9a-f]{12}/.exec(html)[0],plain=await get('/'+js);assert.match(plain.headers['cache-control'],/immutable/);
  for(const [enc,open] of [['gzip','gunzipSync'],['gzip, br','brotliDecompressSync']]){const r=await get('/'+js,enc);assert.ok(zlib[open](r.body).equals(plain.body));assert.ok(r.body.length<plain.body.length/2)}
  assert.equal((await get('/app.js?v=000000000000')).headers['cache-control'],'no-cache');
  const css=(await get('/'+/fonts\.css\?v=[0-9a-f]{12}/.exec(html)[0])).body.toString(),font=/fonts\/[a-z0-9-]+\.woff2\?v=[0-9a-f]{12}/.exec(css)[0],f=await get('/'+font);
  assert.equal(f.headers['content-type'],'font/woff2');assert.match(f.headers['cache-control'],/immutable/);assert.equal(f.body.subarray(0,4).toString(),'wOF2');
  for(const bad of ['/nope','/index.htm','/fonts/OFL.txt','/fonts/..%2fapp.js','/fonts/none.woff2','/fonts/','/__proto__'])assert.equal((await get(bad)).status,404,bad);
});
