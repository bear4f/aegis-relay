// Updates the machines that lag behind the panel, one after another. It can be armed together with a
// panel update: the plan is saved, so it survives the restart and starts once the host reports the
// panel update as finished. One failure stops the rest, since the next machine would likely fail the
// same way; machines that are not online are left out and named.
import { LOCAL_AGENT_ID, remoteAgentStatus } from './agent-registry.js';
import { randomToken } from './security.js';

const MINUTE=60_000,PANEL_LIMIT_MS=30*MINUTE,MACHINE_LIMIT_MS=10*MINUTE,ABSENT_LIMIT_MS=3*MINUTE,SETTLE_MS=10_000,REPORT_LIMIT_MS=75_000;
export const canUpdate=agent=>agent.id!==LOCAL_AGENT_ID&&agent.state!=='revoked'&&(agent.capabilities||[]).includes('host-update-v1');

// An update restarts the relay and cuts whatever is playing. So it waits, unless told not to, until the
// machine has had no playback for QUIET_MS; longer than the pauses of a player that reads in pieces.
export const QUIET_MS=60_000,WAIT_LIMIT_MS=24*60*MINUTE;
export function noteActivity(agent,playing,now=Date.now(),seenAt=now){
  if(playing)agent.quietSince=0;else if(!agent.quietSince||now-seenAt>QUIET_MS)agent.quietSince=now;
}
export const isQuiet=(agent,now=Date.now())=>!agent.telemetry||!!agent.quietSince&&now-agent.quietSince>=QUIET_MS;
// Called on every check-in: the id to hand out now, or '' while there is nothing or it still waits.
export function offeredUpdate(agent,now=Date.now()){
  const r=agent.updateRequest;if(!r)return'';
  if(!r.whenQuiet)return r.id;
  if(!isQuiet(agent,now)){if(now-Date.parse(r.at)>WAIT_LIMIT_MS)delete agent.updateRequest;return'';}
  delete r.whenQuiet;r.at=new Date(now).toISOString();return r.id;
}
export function requestAgentUpdate(agent,now=Date.now(),{whenQuiet=false}={}){
  const at=new Date(now).toISOString();agent.updateRequest={id:randomToken(18),at,...(whenQuiet&&!isQuiet(agent,now)?{whenQuiet:true}:{})};
  agent.updateStatus={requestId:agent.updateRequest.id,state:'pending',message:'等待机器领取更新',updatedAt:at};return agent.updateRequest.id;
}

export class AgentRollout {
  // panelStatus: what the host unit last wrote; inUse: whether viewers are being sent to a machine now
  constructor({store,build,panelStatus=()=>null,inUse=()=>false,now=()=>Date.now()}){Object.assign(this,{store,build,panelStatus,inUse,now});this.bootAt=this.now()}
  get data(){return this.store.data.agentRollout||null}
  get active(){return ['armed','running'].includes(this.data?.state)}
  agent(id){return this.store.data.agents.find(a=>a.id===id)}
  behind(){return this.store.data.agents.filter(a=>a.id!==LOCAL_AGENT_ID&&a.state!=='revoked'&&a.agentVersion&&a.agentBuild!==this.build())}
  // What is on file about a machine may predate the restart; decide once they have all reported again.
  reported(){return this.now()-this.bootAt>=REPORT_LIMIT_MS||this.store.data.agents.every(a=>a.id===LOCAL_AGENT_ID||a.state==='revoked'||Date.parse(a.lastSeen||'')>this.bootAt)}
  save(value){this.store.data.agentRollout=value;this.store.save()}

  arm(panelRequestId){this.save({state:'armed',panelRequestId,at:this.now()})}
  // -> how many machines are lined up
  begin({whenQuiet=true}={}){
    const behind=this.behind(),queue=behind.filter(canUpdate).sort((a,b)=>Number(!!this.inUse(a.id))-Number(!!this.inUse(b.id))).map(a=>a.id);
    this.save({state:queue.length?'running':'done',at:this.now(),queue,total:queue.length,done:0,current:null,movedAt:0,whenQuiet,skipped:[],manual:behind.filter(a=>!canUpdate(a)).map(a=>a.id),message:''});
    this.tick();return queue.length;
  }
  // Do not wait for viewers any longer.
  hurry(){if(this.data?.state==='running')this.save({...this.data,whenQuiet:false});this.tick()}
  stop(message){this.store.audit('agents.rollout_stopped','panel',message);this.save({...this.data,state:'failed',current:null,queue:[],message})}

  tick(){
    const d=this.data,now=this.now();if(!this.active)return;
    if(d.state==='armed'){
      const s=this.panelStatus();
      if(s?.requestId===d.panelRequestId&&s.state==='active'){if(this.reported())this.begin();}
      else if(s?.requestId===d.panelRequestId&&s.state==='failed')this.stop('面板更新失败，代理机器没有更新');
      else if(now-d.at>PANEL_LIMIT_MS)this.stop('面板更新一直没有完成，代理机器没有更新');
      return;
    }
    if(d.current){
      const a=this.agent(d.current.id),s=a?.updateStatus?.requestId===d.current.requestId?a.updateStatus:null;
      if(a&&s?.state==='failed')return this.stop(`${a.name} 更新失败：${s.message||'没有说明原因'}`);
      // The build decides; a machine that finished on newer code than the panel's is fine as well.
      if(!a||s?.state==='active'||a.agentBuild===this.build())return this.save({...d,current:null,done:d.done+(a?1:0),movedAt:now});
      if(now-d.current.at>MACHINE_LIMIT_MS)this.stop(`${a.name} 更新超过 10 分钟没有完成`);
      return;
    }
    // A moment between two machines, so a shared domain sees the last one back before the next restarts.
    if(d.done&&now-d.movedAt<SETTLE_MS)return;
    const queue=d.queue.filter(id=>{const a=this.agent(id);return a&&canUpdate(a)&&a.agentBuild!==this.build()}),online=queue.filter(id=>remoteAgentStatus(this.agent(id),now)==='online'),next=online.find(id=>!d.whenQuiet||isQuiet(this.agent(id),now));
    if(next)return this.save({...d,queue:queue.filter(id=>id!==next),current:{id:next,requestId:requestAgentUpdate(this.agent(next),now),at:now}});
    if(online.length&&now-d.at<WAIT_LIMIT_MS)return; // someone is watching on each of them
    // Right after a panel restart machines need a moment to check in again.
    if(queue.length&&now-Math.max(d.at,d.movedAt)<ABSENT_LIMIT_MS)return;
    this.store.audit('agents.rollout_done','panel',`${d.done} 台`);this.save({...d,state:'done',queue:[],skipped:queue});
  }
  start(){const run=()=>{try{this.tick()}catch(error){console.error('[aegis] agent rollout',error?.message||error)}};this.timer=setInterval(run,3000);this.timer.unref?.();run()}
  view(){
    const d=this.data;if(!d)return null;const names=ids=>(ids||[]).map(id=>this.agent(id)?.name).filter(Boolean);
    const waiting=d.state==='running'&&!d.current&&d.whenQuiet?d.queue.filter(id=>{const a=this.agent(id);return a&&remoteAgentStatus(a,this.now())==='online'&&!isQuiet(a,this.now())}):[];
    return{waiting:names(waiting),state:d.state,total:d.total||0,done:d.done||0,current:d.current?names([d.current.id])[0]||'':'',skipped:names(d.skipped),manual:names(d.manual),message:d.message||'',at:d.at};
  }
}
