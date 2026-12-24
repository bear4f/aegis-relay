// Whole-machine traffic from the admin's own status page (极简探针, Komari or 哪吒), which already
// counts each machine's usage for its billing period. The panel only reads: nothing about viewers,
// nodes or machines is sent, and an API key is only needed when the page is not public.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { guardedLookup } from './lookup.js';
import { isPrivateIP } from './security.js';

export const POLL_MS=10_000,RETRY_MS=30_000,FRESH_MS=45_000;
const MAX_BYTES=4*1024*1024,MAX_NODES=1000;
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const amount=value=>Number.isFinite(Number(value))?Math.max(0,Number(value)):0;

export function normalizeProbeUrl(value){
  const raw=String(value||'').trim();let url;
  try{url=new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)?raw:`https://${raw}`)}catch{throw fail('探针地址无效')}
  if(!raw||!['http:','https:'].includes(url.protocol)||url.username||url.password)throw fail('探针地址无效');
  return url.origin;
}

// One JSON answer from the status page. A page that is not an API answers with HTML: json is then null.
function ask(origin,path,{token='',body=null,timeout=8000,allowPrivate=false}={}){
  return new Promise((resolve,reject)=>{
    const url=new URL(path,origin),literal=url.hostname.replace(/^\[|\]$/g,'');
    // A literal address never reaches the guarded resolver, so it is checked here.
    if(!allowPrivate&&net.isIP(literal)&&isPrivateIP(literal))return reject(fail('探针地址指向内网，请填写公网域名'));
    let timer;const end=(settle,value)=>{clearTimeout(timer);settle(value);req.destroy()},payload=body?JSON.stringify(body):'';
    const headers={accept:'application/json','user-agent':'AegisRelay-Probe/1',...(token?{authorization:`Bearer ${token}`}:{}),...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{})};
    const req=(url.protocol==='https:'?https:http).request(url,{method:payload?'POST':'GET',headers,agent:false,lookup:guardedLookup(allowPrivate)},res=>{
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>MAX_BYTES)end(reject,fail('探针返回的数据过大'));else chunks.push(chunk)});
      res.on('end',()=>{let json=null;try{json=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{}end(resolve,{status:res.statusCode,json})});
      res.on('error',()=>end(reject,fail('探针连接中断')));
    });
    timer=setTimeout(()=>end(reject,fail('探针连接超时')),timeout);
    req.on('error',error=>end(reject,fail(/blocked address/.test(error.message)?'探针地址指向内网，请填写公网域名':'连不上探针，请检查地址')));
    req.end(payload);
  });
}
function refuse({status,json}){
  if(status===401||json?.error&&json.success!==true)return fail('探针需要登录才能查看。极简探针请打开公开页；Komari 和哪吒可以填写 API 密钥');
  if(status>=300&&status<400)return fail('探针地址会跳转，请填写跳转后的地址');
  if(status!==200)return fail(`探针返回 HTTP ${status}`);
  return null;
}

// Three status pages, told apart by what they answer. `kind` skips the guessing once it is known.
//   monitor  极简探针: public node list with the period's usage already counted by the plan's rule.
//   komari   public node list, plus the live report for the counters.
//   nezha    v1 and later: only machines covered by a 周期流量 alert rule have a usage and a limit.
export const PROBE_KINDS={monitor:'极简探针',komari:'Komari',nezha:'哪吒'};
export async function fetchProbe(origin,{kind='',...options}={}){
  const [nodes,service]=await Promise.all([kind==='nezha'?null:ask(origin,'/api/nodes',options),kind&&kind!=='nezha'?null:ask(origin,'/api/v1/service',options)]);
  if(Array.isArray(nodes?.json?.nodes))return{kind:'monitor',nodes:parseMonitor(nodes.json.nodes)};
  if(nodes?.json?.status==='success'&&Array.isArray(nodes.json.data)){
    const live=await ask(origin,'/api/rpc2',{...options,body:{jsonrpc:'2.0',id:1,method:'common:getNodesLatestStatus'}}),report=live.json?.result;
    if(!report||typeof report!=='object')throw refuse(live)||fail('这个 Komari 版本过旧，请先更新');
    return{kind:'komari',nodes:parseKomari(nodes.json.data,report)};
  }
  if(service?.json?.success===true){
    const list=parseNezha(service.json.data?.cycle_transfer_stats);
    if(!list.length)throw fail('哪吒里没有可读取的周期流量。请在哪吒「告警规则」里添加周期流量规则（transfer_all_cycle 等）并填写上限');
    return{kind:'nezha',nodes:list};
  }
  const answers=[nodes,service].filter(Boolean);
  // The path the other kinds use may simply be missing here, so a request to sign in is the better clue.
  const locked=answers.find(a=>a.status===401||a.json?.error),other=answers.find(a=>a.status!==404&&refuse(a));
  throw (locked||other)&&refuse(locked||other)||fail('没认出这个探针，目前支持极简探针、Komari 和哪吒（v1 及以上）');
}

const count={up:(rx,tx)=>tx,down:(rx,tx)=>rx,max:Math.max,min:Math.min,sum:(rx,tx)=>rx+tx};
const speed=(on,rx,tx)=>on&&Number.isFinite(rx)&&Number.isFinite(tx)?Math.max(0,rx,tx)*8/1e6:null;
const listed=(id,name)=>({id:String(id).slice(0,64),name:String(name||id).slice(0,80)});
const identified=(list,key)=>list.slice(0,MAX_NODES).filter(n=>n&&['number','string'].includes(typeof n[key]));

export function parseMonitor(list){
  return identified(list,'id').map(n=>({...listed(n.id,n.name),
    // Releases before `month_used` leave the plan's counting rule to the reader.
    used:n.month_used!==undefined?amount(n.month_used):(count[n.traffic_mode]||count.sum)(amount(n.month_rx),amount(n.month_tx)),
    limit:amount(n.traffic_limit),base:n.traffic_base===1000?1000:1024,cycle:true,mbps:speed(n.online,n.metrics?.net_rx,n.metrics?.net_tx)}));
}
// Without a cycle set in Komari its counters are whatever the agent adds up, so they are shown as a
// running total rather than as this month's.
export function parseKomari(list,report){
  return identified(list,'uuid').map(n=>{const r=report[n.uuid];return{...listed(n.uuid,n.name),
    used:r?(count[String(n.traffic_limit_type||'').toLowerCase()]||count.max)(amount(r.net_total_down),amount(r.net_total_up)):null,
    limit:amount(n.traffic_limit),base:1024,cycle:!!r?.traffic_cycle_start,mbps:r?speed(r.online,r.net_in,r.net_out):null}});
}
// A machine may be covered by several rules; the one closest to its limit is the one that matters.
export function parseNezha(stats){
  const found=new Map();
  for(const rule of Object.values(stats||{}))for(const [id,name] of Object.entries(rule?.server_name||{})){
    const node={...listed(id,name),used:amount(rule.transfer?.[id]),limit:amount(rule.max),base:1024,cycle:true,mbps:null},old=found.get(id),share=n=>n.limit?n.used/n.limit:0;
    if(found.size<MAX_NODES&&(!old||share(node)>share(old)))found.set(id,node);
  }
  return[...found.values()];
}

// "BWG DC6" and "BWG US DC6" are the same machine: every word of one name appears in the other.
// Two candidates are nobody's match, the admin picks.
export function matchNode(name,nodes){
  const words=value=>String(value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean),mine=words(name);
  if(!mine.length)return'';
  const same=nodes.filter(n=>words(n.name).join(' ')===mine.join(' '));if(same.length)return same.length===1?same[0].id:'';
  const near=nodes.filter(n=>{const theirs=words(n.name);return theirs.length&&(mine.every(w=>theirs.includes(w))||theirs.every(w=>mine.includes(w)))});
  return near.length===1?near[0].id:'';
}

export const cutBytes=(cut,node)=>!cut?0:cut.unit==='GB'?cut.value*node.base**3:node.limit*cut.value/100;

export class ProbeTraffic{
  constructor({store,fetch=fetchProbe,now=()=>Date.now()}){Object.assign(this,{store,fetch,now});this.onRead=null;this.nodes=[];this.at=0;this.error='';this.nextAt=0;this.polling=null}
  get data(){return this.store.data.probe||null}
  agents(){return this.store.data.agents.filter(a=>a.state!=='revoked')}
  poll(){
    if(!this.data||this.now()<this.nextAt)return Promise.resolve();
    return this.polling??=this.read(this.data).finally(()=>{this.polling=null;try{this.onRead?.()}catch{}});
  }
  async read(data){
    try{const {nodes}=await this.fetch(data.url,{kind:data.kind,token:data.token});if(this.data!==data)return;this.accept(nodes)}
    catch(error){if(this.data===data){this.error=error.message;this.nextAt=this.now()+RETRY_MS}}
  }
  // The verdict is saved, so neither a panel restart nor a silent probe sends viewers back to a
  // machine whose plan is used up. Only a new reading clears it.
  accept(nodes){
    this.nodes=nodes;this.at=this.now();this.error='';this.nextAt=0;let changed=false;
    for(const [id,link] of Object.entries(this.data.machines)){
      const node=nodes.find(n=>n.id===link.node);if(node&&node.used===null)continue;const at=node?cutBytes(link.cut,node):0,over=at>0&&node.used>=at;
      if(!!link.over!==over){link.over=over;changed=true;const name=this.store.data.agents.find(a=>a.id===id)?.name||id;this.store.audit(over?'probe.quota_reached':'probe.quota_cleared','panel',name)}
    }
    if(changed)this.store.save();
  }
  over(id){return !!this.data?.machines[id]?.over}
  // Share of the plan still to be used, up to the amount set by the admin if there is one. A machine
  // without a limit, or not on the probe, counts as untouched; null while its reading is missing.
  left(id){
    const link=this.data?.machines[id];if(!link)return 1;
    const node=this.nodes.find(n=>n.id===link.node);if(!node||node.used===null)return null;
    const all=cutBytes(link.cut,node)||node.limit;return all?Math.max(0,1-node.used/all):1;
  }
  // Everything the machine's network card is sending, not only what the panel relays.
  mbps(id){const link=this.data?.machines[id];return link&&this.now()-this.at<=FRESH_MS?this.nodes.find(n=>n.id===link.node)?.mbps??null:null}
  reading(id){
    const link=this.data?.machines[id],node=link&&this.nodes.find(n=>n.id===link.node);if(!link)return null;
    return{over:!!link.over,cut:link.cut,mbps:this.mbps(id),...(node?{used:node.used,limit:node.limit,base:node.base,cycle:node.cycle}:{used:null,limit:0,base:1024,cycle:true}),error:this.error||(this.at&&!node?'探针里找不到这台机器':node?.used===null?'探针还没有这台机器的数据':'')};
  }
  rows(nodes){
    const saved=this.data?.machines||{};
    return this.agents().map(a=>{const link=saved[a.id],known=link&&nodes.some(n=>n.id===link.node);return{id:a.id,name:a.name,node:known?link.node:matchNode(a.name,nodes),cut:link?.cut||null}});
  }
  view(nodes=this.nodes){const d=this.data;return{url:d?.url||'',kind:PROBE_KINDS[d?.kind]||'',tokenSet:!!d?.token,error:this.error,nodes:nodes.map(({id,name,used,limit,base,cycle})=>({id,name,used,limit,base,cycle})),machines:this.rows(nodes)}}
  // A saved key only ever goes back to the address it was saved for, and never in the clear.
  target(input){
    const url=normalizeProbeUrl(input.url),typed=String(input.token||'').trim();
    if(typed&&!/^[\x21-\x7e]{8,512}$/.test(typed))throw fail('API 密钥格式无效');
    const token=typed||(this.data?.url===url?this.data.token||'':'');
    if(token&&!url.startsWith('https:'))throw fail('填写密钥时，探针地址必须是 https');
    return{url,token};
  }
  async preview(input={}){const {url,token}=this.target(input),{kind,nodes}=await this.fetch(url,{token});return{...this.view(nodes),url,kind:PROBE_KINDS[kind],tokenSet:!!token,error:''}}
  async configure(input={}){
    const {url,token}=this.target(input),{kind,nodes}=await this.fetch(url,{token}),machines={};
    for(const row of Array.isArray(input.machines)?input.machines:[]){
      const agent=this.agents().find(a=>a.id===row?.id);if(!agent||!row.node)continue;
      const node=nodes.find(n=>n.id===String(row.node));if(!node)throw fail(`「${agent.name}」选择的探针机器不存在`);
      let cut=null;
      if(row.cut&&row.cut.value!==''&&row.cut.value!==null){
        const value=Number(row.cut.value),unit=row.cut.unit==='GB'?'GB':'%';
        if(!(value>0)||value>(unit==='%'?100:1e7))throw fail(`「${agent.name}」的切走流量应为${unit==='%'?' 1–100%':'大于 0 的数字'}`);
        if(unit==='%'&&!node.limit)throw fail(`「${agent.name}」在探针里没有设置流量上限，请改按 GB 填写`);
        cut={value,unit};
      }
      machines[agent.id]={node:node.id,cut,over:!!this.data?.machines[agent.id]?.over};
    }
    if(!Object.keys(machines).length)throw fail('请至少对应一台机器');
    this.store.data.probe={url,kind,...(token?{token}:{}),machines};this.accept(nodes);this.store.save();return this.view();
  }
  remove(){delete this.store.data.probe;this.nodes=[];this.at=0;this.error='';this.nextAt=0;this.store.save()}
  start(){const run=()=>this.poll().catch(()=>{});this.timer=setInterval(run,POLL_MS);this.timer.unref?.();run()}
}
