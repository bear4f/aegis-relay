import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import crypto from 'node:crypto';
import {compileAgentDesiredSnapshot,generatePanelSigningIdentity,verifySnapshot} from '../src/snapshot.js';
import {runtimeRoutes} from '../src/local-agent.js';import {makeProxyHandler} from '../src/proxy.js';import {newRouteAuthKey,routeTokenDigest,ROUTE_AUTH_VERSION} from '../src/route-auth.js';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port))),close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});

test('a video link handed out by one machine of a shared domain works on the others, and nowhere else',async()=>{
  const video=http.createServer((q,s)=>s.end(`video ${q.url}`)),videoPort=await listen(video);
  const origin=http.createServer((q,s)=>{s.writeHead(302,{location:`http://127.0.0.1:${videoPort}/film.mkv?sign=1`});s.end()}),originPort=await listen(origin);
  const routeAuthKey=newRouteAuthKey(),accessKey='k'.repeat(24),base={enabled:true,upstreams:[`http://127.0.0.1:${originPort}`],allowPrivate:true};
  const data={routes:[{...base,id:'o',alias:'open',accessMode:'alias_only'},{...base,id:'p',alias:'other',accessMode:'alias_only'},{...base,id:'k',alias:'keyed',accessMode:'key',authVersion:ROUTE_AUTH_VERSION,routeAuthKey,keyDigest:routeTokenDigest(accessKey,routeAuthKey)}],
    agents:[{id:'a'},{id:'b'}],deployments:['a','b'].flatMap(agentId=>['o','p','k'].map(routeId=>({agentId,routeId})))};
  const identity=generatePanelSigningIdentity(),servers=[];
  const machine=async(id,{key=crypto.randomBytes(32),old=false}={})=>{const {snapshot}=compileAgentDesiredSnapshot({data,agentId:id,signingIdentity:identity});verifySnapshot(snapshot,identity);
    const routes=runtimeRoutes(snapshot.nodes);if(old)for(const r of routes)delete r.linkKey;
    const s=http.createServer(makeProxyHandler({getRoutes:()=>routes},key));servers.push(s);return{port:await listen(s),key}};
  // An ordinary request whose redirect goes back to the player as a sealed link.
  const link=async(m,path)=>{const r=await fetch(`http://127.0.0.1:${m.port}${path}/web/file`,{redirect:'manual'});assert.equal(r.status,302);return new URL(r.headers.get('location')).pathname};
  const open=async(m,path)=>{const r=await fetch(`http://127.0.0.1:${m.port}${path}`),t=await r.text();return r.status===200?t:r.status};
  try{
    const a=await machine('a'),b=await machine('b');
    for(const path of ['/open',`/keyed/${accessKey}`]){const l=await link(a,path);assert.match(l,/\.aegis-relay/);assert.equal(await open(a,l),'video /film.mkv?sign=1');assert.equal(await open(b,l),'video /film.mkv?sign=1',`${path} on the other machine`)}
    const l=await link(a,'/open');
    assert.equal(await open(b,l.replace('/open/','/other/')),404,'a link belongs to its node');
    assert.equal(await open(b,l.slice(0,-4)+(l.endsWith('AAAA')?'BBBB':'AAAA')),404,'and cannot be altered');
    // Around an update: links from before keep working on the machine that made them.
    const before=await machine('a',{old:true}),after=await machine('a',{key:before.key}),earlier=await link(before,'/open');
    assert.equal(await open(after,earlier),'video /film.mkv?sign=1');assert.equal(await open(b,earlier),404);
  }finally{await Promise.all([...servers,video,origin].map(close))}
});

test('the shared link key is stable, differs per node and panel, and only goes to nodes without a key',()=>{
  const identity=generatePanelSigningIdentity(),data={routes:['x','y'].map(id=>({id,alias:id,accessMode:'alias_only',upstreams:['https://emby.example.com']})),agents:[],deployments:['x','y'].map(routeId=>({agentId:'a',routeId}))};
  const keys=who=>compileAgentDesiredSnapshot({data,agentId:'a',signingIdentity:who}).snapshot.nodes.map(n=>n.access.linkKey),first=keys(identity);
  assert.deepEqual(keys(identity),first);assert.notEqual(first[0],first[1]);assert.notEqual(keys(generatePanelSigningIdentity())[0],first[0]);
  assert.equal('linkKey' in data.routes[0],false,'the stored node is not modified');
});
