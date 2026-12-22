// A public name served by several machines, primary/backup. The panel owns the Cloudflare A record
// (DNS only, short TTL) and the certificate; every member machine serves the name with that same
// certificate. The record points at the first machine in the admin's order that answers for the name
// and still has room, so a dead primary is replaced and a saturated one stops taking new viewers.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { Cloudflare, RECORD_COMMENT } from './cloudflare.js';
import { issueCertificate, LETS_ENCRYPT, newAccountKey } from './acme.js';
import { isPrivateIP, randomToken } from './security.js';
import { SHARED_MULTI_CAPABILITY } from './agent-config.js';
import { LOCAL_AGENT_ID, normalizeAgentDomain, remoteAgentStatus, routeIdsForAgent } from './agent-registry.js';

export const SHARED_CAPABILITY='shared-domain-v1',MAX_SHARED_DOMAINS=10;
export const TICK_MS=10_000,WATCH_MS=3_000,RECHECK_MS=1_000,FULL_AFTER_MS=60_000,CLEAR_AFTER_MS=180_000,RETURN_AFTER_MS=180_000,BALANCE_HOLD_MS=10*60_000,BALANCE_GAP=.05;
const DNS_TTL=60,FAILS_TO_DOWN=2,DNS_REFRESH_MS=10*60_000,CERT_RETRY_MS=[10*60_000,30*60_000,60*60_000,6*60*60_000];
const NAME=/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const publicIPv4=value=>net.isIPv4(String(value||''))&&!isPrivateIP(value);

// Pure choice. members keep the admin's order: {id,healthy,full,load,steadySince}. steadySince is when
// the machine last became both healthy and not full; moving back up the order waits for it to hold,
// except when nothing went wrong in the first place (`hold` false): the backup is only in use because
// it was ready first, or the admin has just changed the order.
export function chooseMember(members,current,now=Date.now(),hold=true){
  const here=members.find(m=>m.id===current&&m.healthy);
  const open=members.filter(m=>m.healthy&&!m.full);
  if(open.length){
    if(!here||here.full)return open[0].id;
    const at=members.indexOf(here),better=open.find(m=>members.indexOf(m)<at&&(!hold||now-m.steadySince>=RETURN_AFTER_MS));
    return better?better.id:here.id;
  }
  // A used-up plan costs money or gets cut off, so it gives way even to a machine that is only busy.
  if(here&&!(here.over&&members.some(m=>m.healthy&&!m.over)))return here.id;
  // Everyone reachable is full: the least loaded one. Nobody reachable: leave the record alone.
  const alive=members.filter(m=>m.healthy).sort((a,b)=>!!a.over-!!b.over||(a.load??0)-(b.load??0));
  return alive[0]?.id||current||'';
}

// Pure choice when the machines share the load: one at a time, the one with the largest share of its
// traffic left. A player that reconnects follows the record, so moving is kept rare: at once when the
// machine in use is out or busy, otherwise only for a clearly better one, and not again for a while.
// Only a machine that has let viewers down (`lapsed`) has to hold steady before it is chosen again.
export function chooseBalanced(members,current,now=Date.now(),movedAt=0){
  const open=members.filter(m=>m.healthy&&!m.full),calm=open.filter(m=>!m.busy),pool=calm.length?calm:open;
  if(!pool.length)return chooseMember(members,current,now);
  const left=m=>m.left??-1,best=list=>list.reduce((a,b)=>left(b)>left(a)?b:a),here=pool.find(m=>m.id===current);
  if(!here)return best(pool).id;
  if(here.left===null||now-movedAt<BALANCE_HOLD_MS)return here.id;
  const next=best([here,...pool.filter(m=>m!==here&&(!m.lapsed||now-m.steadySince>=RETURN_AFTER_MS))]);
  return left(next)-here.left>=BALANCE_GAP?next.id:here.id;
}

// Asks a machine for the shared name over TLS, exactly as a player would, but by address.
export function probeEntry(ip,domain,{ca,port=443,timeout=3000}={}){
  return new Promise(resolve=>{
    let settled=false;const done=error=>{if(settled)return;settled=true;clearTimeout(timer);req.destroy();resolve(error)};
    const req=https.request({host:ip,port,servername:domain,path:'/',method:'GET',headers:{host:domain},agent:false,...(ca?{ca}:{})},res=>{res.resume();done(res.statusCode<400?'':`HTTP ${res.statusCode}`)});
    const timer=setTimeout(()=>done('连接超时，请检查 443 端口'),timeout);
    req.on('error',error=>done(/CERT|certificate|altname|self.signed/i.test(`${error.code} ${error.message}`)?'证书未就绪':error.code==='ECONNREFUSED'?'443 端口未开放':String(error.code||error.message).slice(0,80)));
    req.end();
  });
}

export class SharedDomain{
  constructor({id,store,load=()=>null,over=()=>false,left=()=>1,panelHost=()=>'',cloudflare=token=>new Cloudflare(token),issue=issueCertificate,probe=probeEntry,resolve=host=>dns.resolve4(host),directory=LETS_ENCRYPT,now=()=>Date.now()}){
    Object.assign(this,{id,store,load,over,left,panelHost,cloudflare,issue,probe,resolve,directory,now});
    this.live=new Map();this.ticking=null;this.issuing=false;this.dnsError='';this.dnsAt=0;this.movedAt=0;this.picked='';
  }
  get all(){return this.store.data.sharedDomains}
  get data(){return this.all.find(item=>item.id===this.id)||null}
  replace(value){const list=this.all,at=list.findIndex(item=>item.id===this.id);if(!value){if(at>=0)list.splice(at,1)}else if(at>=0)list[at]=value;else list.push(value)}
  members(){const data=this.data;return data?data.members.map(id=>this.store.data.agents.find(a=>a.id===id&&a.id!==LOCAL_AGENT_ID&&a.state!=='revoked')).filter(Boolean):[]}
  audit(action,detail){this.store.audit(action,'panel',detail)}

  // Checked before and after talking to Cloudflare: another save may have finished in between.
  assertFree(domain){
    if(this.all.some(item=>item.id!==this.id&&item.domain===domain))throw fail('这个共用域名已经存在');
    if(this.store.data.agents.some(a=>[a.domain,a.desiredDomain].includes(domain)))throw fail('这个域名已被某台机器单独使用，请换一个');
  }
  // Without a new token, one saved for another shared domain will do if it can see this zone.
  async findZone(domain,tokens){
    let error;for(const token of tokens)try{return{token,zone:await this.cloudflare(token).zoneFor(domain)}}catch(e){error=e}
    throw error;
  }
  async configure(input={}){
    const old=this.data;let domain;try{domain=normalizeAgentDomain(input.domain||old?.domain||'')}catch{throw fail('共用域名格式无效')}
    if(!NAME.test(domain))throw fail('请填写完整域名，例如 us.example.com');
    if(domain===String(this.panelHost()||'').toLowerCase())throw fail('共用域名不能与面板域名相同');
    this.assertFree(domain);
    const members=[...new Set(Array.isArray(input.members)?input.members.map(String):[])];
    if(members.length<2||members.length>16)throw fail('请至少选择两台机器');
    for(const id of members){const agent=this.store.data.agents.find(a=>a.id===id&&a.id!==LOCAL_AGENT_ID);if(!agent)throw fail('选择的机器不存在');if(!(agent.capabilities||[]).includes(SHARED_CAPABILITY))throw fail(`「${agent.name}」需要先更新代理程序`);if(!agent.capabilities.includes(SHARED_MULTI_CAPABILITY)&&this.all.some(item=>item.id!==this.id&&item.members.includes(id)))throw fail(`「${agent.name}」已在另一个共用域名里，要再加入一个需要先更新代理程序`)}
    const threshold=Math.round(Number(input.threshold??old?.threshold??90));if(!(threshold>=50&&threshold<=100))throw fail('满载阈值应在 50–100% 之间');
    const mode=(input.mode??old?.mode)==='balance'?'balance':'primary';
    const typed=String(input.token||'').trim();if(typed&&!/^[A-Za-z0-9_-]{20,200}$/.test(typed))throw fail('Cloudflare 令牌格式无效');
    const tokens=typed?[typed]:[...new Set([old?.token,...this.all.map(item=>item.token)])].filter(Boolean);if(!tokens.length)throw fail('请填写 Cloudflare API 令牌');
    const same=old?.domain===domain;let token=old?.token,zone={id:old?.zoneId,name:old?.zoneName};
    if(!same||typed){
      ({token,zone}=await this.findZone(domain,tokens));const cf=this.cloudflare(token);
      const taken=(await cf.records(zone.id,domain)||[]).filter(r=>['A','AAAA','CNAME'].includes(r.type)&&!(same&&r.id===old.recordId)&&r.comment!==RECORD_COMMENT);
      if(taken.length)throw fail(`${domain} 在 Cloudflare 上已有 ${taken[0].type} 记录，请先删除它`,409);
    }
    if(old&&!same)await this.clearDns(old);
    this.assertFree(domain);if(old&&!this.data)throw fail('这个共用域名已被删除',404);
    this.replace({...(same?this.data||old:{id:this.id,acme:old?.acme,createdAt:new Date(this.now()).toISOString()}),domain,token,zoneId:zone.id,zoneName:zone.name,members,threshold,mode});
    if(members.join()!==old?.members.join()||mode!==(old?.mode||'primary')){this.data.reason='';this.movedAt=0}
    delete this.data.certFailure;this.dnsAt=0;this.dnsError='';if(!same)this.live.clear();
    this.store.save();this.tick().catch(()=>{});
    return this.view();
  }
  // The admin picks who goes first. It takes effect in this call when that machine can take viewers.
  async setPrimary(id){
    const old=this.data;if(!old)throw fail('共用域名不存在',404);
    if(!old.members.includes(id))throw fail('这台机器不在这个共用域名里');
    // Sharing the load has no primary: the choice moves viewers now and holds until something better shows.
    if(old.mode==='balance')this.picked=id;else this.replace({...old,members:[id,...old.members.filter(x=>x!==id)],reason:''});this.store.save();
    this.audit('shared_domain.primary',`${old.domain} ${this.store.data.agents.find(a=>a.id===id)?.name||id}`);
    await this.ticking?.catch(()=>{});this.dnsAt=0;await this.tick();this.picked='';this.store.save();
    return this.view();
  }
  async clearDns(data){
    const cf=this.cloudflare(data.token);
    for(const r of await cf.records(data.zoneId,data.domain)||[])if(r.type==='A'&&(r.id===data.recordId||r.comment===RECORD_COMMENT))await cf.remove(data.zoneId,r.id);
  }
  // Dropping the token first would leave a record nobody manages, so a Cloudflare failure stops the
  // removal unless the admin insists (for instance because the token has already been revoked).
  async remove({force=false}={}){
    const data=this.data;if(!data)return;
    try{await this.clearDns(data)}catch(error){if(!force)throw error}
    this.replace(null);this.live.clear();this.store.save();
  }

  // What a member machine must serve; null for everyone else.
  siteFor(agent){
    const data=this.data;if(!data?.cert||!data.members.includes(agent.id)||Date.parse(data.cert.notAfter)<=this.now())return null;
    return{hash:this.bundleHash(data),domain:data.domain,cert:data.cert.cert,key:data.cert.key};
  }
  bundleHash(data){return crypto.createHash('sha256').update(`${data.domain}\n${data.cert.cert}`).digest('base64url')}
  // The address to hand out for a node: only once the record is live and every member serves the node.
  baseUrlFor(routeId){const data=this.data,members=this.members();return data?.current&&data.recordId&&members.length&&members.every(a=>routeIdsForAgent(this.store.data,a.id).includes(routeId))?`https://${data.domain}`:''}

  stateOf(id){let s=this.live.get(id);if(!s){s={known:false,healthy:false,fails:0,error:'',ip:'',samples:[],full:false,steadySince:0};this.live.set(id,s)}return s}
  async addresses(agent,last){
    const out=[last],host=String(agent.domain||'');
    if(net.isIPv4(host))out.push(host);else if(host)try{out.push(...await this.resolve(host))}catch{}
    out.push(agent.publicIp);return[...new Set(out)].filter(publicIPv4).slice(0,4);
  }
  async check(agent){
    const s=this.stateOf(agent.id),data=this.data;let error=data.cert?'':'等待证书';
    if(data.cert){const list=await this.addresses(agent,s.ip);error='未找到公网 IP';for(const ip of list){error=await this.probe(ip,data.domain);if(!error){s.ip=ip;break}}}
    if(!error){s.fails=0;s.known=s.healthy=true;s.error=''}
    else{s.error=error;if(++s.fails>=FAILS_TO_DOWN){s.known=true;s.healthy=false}}
  }
  // Full means a minute above the threshold; room again means three minutes clearly below it. Video
  // arrives in bursts, so both look at averages rather than at single readings. Busy is the same
  // judgement at two thirds of the threshold: when sharing the load, viewers move on before it hurts.
  measure(agent){
    const s=this.stateOf(agent.id),now=this.now(),cap=Number(agent.bandwidthMbps||0),mbps=remoteAgentStatus(agent,now)==='online'?this.load(agent):null;
    if(!cap||mbps===null){s.samples=[];s.full=s.busy=false;s.load=null;return}
    s.load=mbps/cap;s.samples=s.samples.filter(x=>now-x.at<=CLEAR_AFTER_MS);s.samples.push({at:now,v:s.load});
    const judge=(key,limit)=>{
      // Once flagged, only what came after that counts.
      const from=s[`${key}At`]||0,list=s.samples.filter(x=>x.at>=from);
      const mean=ms=>{const w=list.filter(x=>now-x.at<=ms);return now-list[0].at>=ms-TICK_MS*1.5?w.reduce((n,x)=>n+x.v,0)/w.length:null};
      const minute=mean(FULL_AFTER_MS),longer=mean(CLEAR_AFTER_MS);
      if(!s[key]&&minute!==null&&minute>=limit){s[key]=true;s[`${key}At`]=now}
      else if(s[key]&&longer!==null&&longer<=limit-.15)s[key]=false;
    };
    const limit=this.data.threshold/100;judge('full',limit);judge('busy',limit*2/3);
  }

  tick(){
    if(!this.data)return Promise.resolve();
    return this.ticking??=this.run().finally(()=>{this.ticking=null});
  }
  async run(){
    this.maybeIssue();
    const data=this.data,agents=this.members();for(const agent of agents)this.measure(agent);
    await Promise.all(agents.map(agent=>this.check(agent)));
    await this.decide(data,agents);
  }
  // Between full rounds only the machine in use is watched, often. Two failures a second apart move
  // the record at once, on what the last round found out about the others: probing everyone again,
  // the dead machine included, is what used to make a switch slow.
  async watch(){
    const data=this.data,s=data?.current&&this.live.get(data.current);if(!s?.healthy||!data.cert||this.ticking||this.watching)return;
    const agent=this.members().find(a=>a.id===data.current);if(!agent)return;this.watching=true;
    try{
      await this.check(agent);
      if(s.fails&&s.healthy){await this.pause(RECHECK_MS);if(this.data===data&&s.healthy)await this.check(agent)}
      if(s.healthy)return;
      await this.ticking?.catch(()=>{});
      if(this.data===data&&!s.healthy&&this.live.get(data.current)===s)await(this.ticking??=this.decide(data,this.members()).finally(()=>{this.ticking=null}));
    }finally{this.watching=false}
  }
  pause(ms){return new Promise(resolve=>setTimeout(resolve,ms))}
  async decide(data,agents){
    if(this.data!==data)return;
    const now=this.now();
    const list=agents.map(a=>{const s=this.stateOf(a.id);s.over=!!this.over(a.id);const steady=s.healthy&&!s.full&&!s.over;if(!steady){if(s.steadySince)s.lapsed=true;s.steadySince=0}else if(!s.steadySince)s.steadySince=now;return{id:a.id,...s,left:this.left(a.id),full:s.full||s.over}});
    // Right after a restart one failed probe is not yet a verdict on the machine in use.
    if(list.some(m=>m.id===data.current&&!m.known))return;
    const picked=list.find(m=>m.id===this.picked&&m.healthy&&!m.full);
    const next=data.mode!=='balance'?chooseMember(list,data.current||'',now,!!data.reason):picked?picked.id:chooseBalanced(list,data.current||'',now,this.movedAt),ip=list.find(m=>m.id===next&&m.healthy)?.ip;
    if(ip&&(next!==data.current||ip!==data.ip||!data.recordId||now-this.dnsAt>=DNS_REFRESH_MS))await this.point(data,next,ip);
  }
  async point(data,id,ip){
    const record={type:'A',name:data.domain,content:ip,ttl:DNS_TTL,proxied:false,comment:RECORD_COMMENT},cf=this.cloudflare(data.token);
    try{
      let saved=null;
      if(data.recordId)try{saved=await cf.update(data.zoneId,data.recordId,record)}catch(error){if(error.status!==404)throw error}
      if(!saved){const mine=(await cf.records(data.zoneId,data.domain)||[]).find(r=>r.type==='A'&&r.comment===RECORD_COMMENT);saved=mine?await cf.update(data.zoneId,mine.id,record):await cf.create(data.zoneId,record)}
      if(this.data!==data){if(this.data?.domain!==data.domain)await cf.remove(data.zoneId,saved.id);return}
      this.dnsError='';this.dnsAt=this.now();
      if(data.current!==id||data.ip!==ip||data.recordId!==saved.id){
        const from=data.current,shares=data.mode==='balance',why=from&&from!==id&&(shares||data.reason||data.members.indexOf(from)<data.members.indexOf(id))?this.stateOf(from):null;
        Object.assign(data,{current:id,ip,recordId:saved.id,changedAt:new Date(this.now()).toISOString(),reason:!why?'':!why.healthy?'down':why.over?'quota':why.full?'full':!shares?'return':this.picked===id?'':why.busy?'busy':'balance'});
        if(from&&from!==id)this.movedAt=this.now();
        const name=key=>this.store.data.agents.find(a=>a.id===key)?.name||key;
        this.audit('shared_domain.switched',`${data.domain} ${from?`${name(from)} -> `:''}${name(id)}${data.reason?` (${data.reason})`:''}`);
      }
    }catch(error){this.dnsError=String(error.message||'更新解析失败').slice(0,240);this.dnsAt=this.now()-DNS_REFRESH_MS+30_000}
  }

  certDue(data,now=this.now()){
    if(!data.cert)return true;
    const end=Date.parse(data.cert.notAfter),start=Date.parse(data.cert.notBefore);return end-now<(end-start)/3;
  }
  maybeIssue(){
    const data=this.data;if(this.issuing||!data||!this.certDue(data)||Date.parse(data.certFailure?.retryAt||'')>this.now())return;
    this.issuing=true;this.issuePromise=this.renew(data).finally(()=>{this.issuing=false});
  }
  async renew(data){
    try{
      if(!data.acme||data.acme.directory!==this.directory)data.acme={key:newAccountKey(),kid:'',directory:this.directory};
      const cf=this.cloudflare(data.token);
      const result=await this.issue({domain:data.domain,email:this.store.data.settings?.certificateEmail||'',accountKey:data.acme.key,kid:data.acme.kid,directory:this.directory,
        setTxt:async(name,value)=>{const record=await cf.create(data.zoneId,{type:'TXT',name,content:`"${value}"`,ttl:60,comment:RECORD_COMMENT});return()=>cf.remove(data.zoneId,record.id)}});
      // The admin may have edited the settings meanwhile; the certificate belongs to the name.
      const now=this.data;if(now?.domain!==data.domain)return;
      const {kid,...cert}=result;now.cert=cert;now.acme={...data.acme,kid};delete now.certFailure;
      this.audit('shared_domain.certificate',`${data.domain} until ${cert.notAfter}`);
    }catch(error){
      const now=this.data;if(now?.domain!==data.domain)return;
      const count=(now.certFailure?.count||0)+1;now.acme=data.acme;now.certFailure={count,message:String(error.message||'申请失败').slice(0,300),retryAt:new Date(this.now()+CERT_RETRY_MS[Math.min(count,CERT_RETRY_MS.length)-1]).toISOString()};
      this.audit('shared_domain.certificate_failed',now.certFailure.message);
    }
  }
  retry(){if(this.data){delete this.data.certFailure;this.dnsAt=0;this.tick().catch(()=>{})}}

  // Everything the admin page needs, and none of the secrets.
  view(){
    const data=this.data;if(!data)return null;
    const members=this.members(),primary=members[0]&&this.stateOf(members[0].id),sets=members.map(a=>new Set(routeIdsForAgent(this.store.data,a.id))),all=new Set(sets.flatMap(s=>[...s]));
    return{id:data.id,domain:data.domain,zoneName:data.zoneName,threshold:data.threshold,mode:data.mode||'primary',tokenSet:true,current:data.current||'',ip:data.ip||'',changedAt:data.changedAt||'',reason:data.reason||'',returnMs:data.mode!=='balance'&&primary?.steadySince&&data.current&&data.current!==members[0].id?Math.max(0,RETURN_AFTER_MS-(this.now()-primary.steadySince)):null,dnsError:this.dnsError,
      cert:{notAfter:data.cert?.notAfter||'',issuing:this.issuing,error:data.certFailure?.message||'',retryAt:data.certFailure?.retryAt||''},
      members:members.map((a,i)=>{const s=this.stateOf(a.id),host=a.sharedStatus;return{id:a.id,name:a.name,healthy:s.healthy,full:s.full,over:!!this.over(a.id),busy:!!s.busy,left:this.left(a.id),load:s.load??null,capMbps:Number(a.bandwidthMbps||0),error:host?.state==='failed'?host.message:s.error,installing:['pending','applying'].includes(host?.state),missing:all.size-sets[i].size}})};
  }
}

// Every shared domain on the panel. A machine may serve several; it gets them as one sealed bundle.
export class SharedDomains{
  constructor(options){
    this.options=options;this.store=options.store;const data=this.store.data;
    if(!Array.isArray(data.sharedDomains))data.sharedDomains=[];
    // The first release kept a single one.
    if(data.sharedDomain){data.sharedDomains.push({id:randomToken(9),...data.sharedDomain});delete data.sharedDomain;this.store.save()}
    this.items=data.sharedDomains.map(item=>this.open(item.id));
  }
  open(id){return new SharedDomain({...this.options,id})}
  get(id){return this.items.find(item=>item.id===id)||null}
  uses(domain){return !!domain&&this.store.data.sharedDomains.some(item=>item.domain===domain)}
  async create(input){
    if(this.items.length>=MAX_SHARED_DOMAINS)throw fail(`最多 ${MAX_SHARED_DOMAINS} 个共用域名`,409);
    const item=this.open(randomToken(9));await item.configure(input);this.items.push(item);return item.view();
  }
  async remove(id,options){await this.get(id).remove(options);this.items=this.items.filter(item=>item.id!==id)}
  start(){const tick=()=>{for(const item of this.items)item.tick().catch(()=>{})};this.timer=setInterval(tick,TICK_MS);this.timer.unref?.();
    this.watcher=setInterval(()=>{for(const item of this.items)item.watch().catch(()=>{})},WATCH_MS);this.watcher.unref?.();tick()}
  view(){return this.items.map(item=>item.view()).filter(Boolean)}
  baseUrls(routeId){return this.items.map(item=>item.baseUrlFor(routeId)).filter(Boolean)}
  // One site keeps the original bundle shape, so machines on the first release go on working and
  // nobody reinstalls anything because the panel was updated.
  bundleFor(agent){
    let sites=this.items.map(item=>item.siteFor(agent)).filter(Boolean);
    if(!(agent.capabilities||[]).includes(SHARED_MULTI_CAPABILITY))sites=sites.slice(0,1);
    if(!sites.length)return null;
    if(sites.length===1)return{kind:'shared-domain',revision:1,...sites[0]};
    return{kind:'shared-domain',revision:1,hash:crypto.createHash('sha256').update(sites.map(s=>s.hash).sort().join('\n')).digest('base64url'),sites:sites.map(({domain,cert,key})=>({domain,cert,key}))};
  }
}
