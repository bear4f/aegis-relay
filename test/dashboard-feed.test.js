import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {EventEmitter} from 'node:events';
import {delta} from '../src/json-delta.js';import {DashboardFeed} from '../src/dashboard-feed.js';
// The page's own half, taken from the script it is served in.
const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),source=/function applyDelta[\s\S]*?\n}\n/.exec(js)[0],applyDelta=new Function(`${source};return applyDelta`)();
const roundTrip=(a,b)=>{const p=delta(a,b),copy=structuredClone(a);if(p===undefined){assert.deepEqual(a,b);return null}assert.deepEqual(applyDelta(a,JSON.parse(JSON.stringify(p))),b);assert.deepEqual(a,copy,'the old picture is left alone');return p};

test('a patch turns the old picture into the new one',()=>{
  assert.equal(roundTrip({a:1,b:[1,2]},{a:1,b:[1,2]}),null);
  assert.deepEqual(roundTrip({a:1,b:{c:2,d:3}},{a:1,b:{c:4,d:3}}),{b:{c:[4]}});
  for(const [a,b] of [[{a:1},{}],[{a:null},{a:{}}],[{a:{x:1}},{a:null}],[{a:[]},{a:[1]}],[{a:[1,2]},{a:[1]}],[{a:0},{a:false}],[{a:'1'},{a:1}],[{a:{}},{a:[]}],[{},{a:0}],[{a:[[1,2]]},{a:[[1,3]]}],[1,2]])roundTrip(a,b);
  const list=[{id:'x',v:1,deep:{n:1}},{id:'y',v:2}];
  assert.deepEqual(roundTrip({l:list},{l:[list[0],{id:'y',v:3}]}),{l:{1:{v:[3]}}});
  roundTrip({l:list},{l:[list[1],list[0]]});roundTrip({l:list},{l:[list[1]]});roundTrip({l:list},{l:[...list,{id:'z'}]});
});
test('random pictures survive the trip',()=>{
  let seed=7;const rnd=n=>(seed=(seed*1103515245+12345)%2147483648)%n;
  const make=d=>{const k=rnd(d>3?4:7);if(k===0)return null;if(k===1)return rnd(5);if(k===2)return 's'+rnd(3);if(k===3)return !!rnd(2);if(k===4)return Array.from({length:rnd(4)},()=>make(d+1));if(k===5)return Array.from({length:rnd(4)},(_,i)=>({id:'i'+i,v:make(d+1)}));return Object.fromEntries(Array.from({length:rnd(5)},()=>['k'+rnd(5),make(d+1)]))};
  for(let i=0;i<3000;i++)roundTrip({r:make(0)},{r:make(0)});
});

const page=()=>Object.assign(new EventEmitter(),{writableLength:0,frames:[],write(f){this.frames.push([/^event: (\S+)/.exec(f)[1],JSON.parse(f.split('data: ')[1])])},destroy(){this.gone=true;this.emit('close')}});
test('a page gets the whole picture once, then only changes; an older page keeps getting it whole',()=>{
  let n=0;const feed=new DashboardFeed({dashboard:()=>({rateHistory:[[1,n]],n:++n,same:'x'}),rate:()=>({total:n})}),a=page(),old=page();
  feed.add(a,true);assert.deepEqual(a.frames.map(f=>f[0]),['dashboard','rate']);assert.ok(a.frames[0][1].rateHistory);
  feed.add(old,false);feed.push(feed.dashboard);
  assert.deepEqual(a.frames.at(-1),['dashboard-delta',{n:[3]}]);assert.equal(old.frames.at(-1)[0],'dashboard');assert.equal(old.frames.at(-1)[1].same,'x');
  const b=page();feed.add(b,true);assert.deepEqual(b.frames.map(f=>f[0]),['dashboard','rate'],'a page that joins later starts whole too');
  b.writableLength=2**21;feed.push(feed.rate);assert.ok(b.gone);assert.equal(feed.size,2);
  a.destroy();old.destroy();assert.equal(feed.size,0);assert.equal(feed.dashboard.last,null);
});
