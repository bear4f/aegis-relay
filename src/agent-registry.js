export const LOCAL_AGENT_ID = 'local';

const iso = value => {
  const date = new Date(value || 0);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

export function normalizeAgentDomain(value) {
  const input=String(value||'').trim();
  if(!input)return '';
  let url;
  try { url=new URL(input.includes('://')?input:`https://${input}`); }
  catch { throw new Error('invalid agent domain'); }
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||!url.hostname)throw new Error('agent domain must be a bare HTTPS host');
  return url.host.toLowerCase();
}

export function deploymentId(agentId, routeId) {
  return `${agentId}:${routeId}`;
}

export function ensureLocalDeployment(data, routeId, at=new Date().toISOString()) {
  data.deployments=Array.isArray(data.deployments)?data.deployments:[];
  const current=data.deployments.find(item=>item.agentId===LOCAL_AGENT_ID&&item.routeId===routeId);
  if(current)return current;
  const deployment={id:deploymentId(LOCAL_AGENT_ID,routeId),agentId:LOCAL_AGENT_ID,routeId,enabled:true,createdAt:at,updatedAt:at};
  data.deployments.push(deployment);
  return deployment;
}

export function ensureAgentRegistry(data, at=new Date().toISOString(), {deployAllLocal=false}={}) {
  let changed=false;
  if(!Array.isArray(data.agents)){data.agents=[];changed=true;}
  if(!Array.isArray(data.deployments)){data.deployments=[];changed=true;}
  let local=data.agents.find(agent=>agent.id===LOCAL_AGENT_ID);
  if(!local){
    local={id:LOCAL_AGENT_ID,name:'本地 Agent',transport:'loopback',domain:'',state:'active',enrolledAt:at,createdAt:at,updatedAt:at};
    data.agents.push(local);changed=true;
  }
  if(deployAllLocal){
    for(const route of Array.isArray(data.routes)?data.routes:[]){
      if(!data.deployments.some(item=>item.agentId===LOCAL_AGENT_ID&&item.routeId===route.id)){
        ensureLocalDeployment(data,route.id,at);changed=true;
      }
    }
  }
  return {changed,local};
}

export function routesForAgent(data, agentId) {
  const selected=new Set((Array.isArray(data.deployments)?data.deployments:[]).filter(item=>item.agentId===agentId&&item.enabled!==false).map(item=>item.routeId));
  const routes=(Array.isArray(data.routes)?data.routes:[]).filter(route=>selected.has(route.id));
  // The machine's total bandwidth cap travels inside each of its nodes, so it is covered by the same
  // signed snapshot (the snapshot body itself only carries nodes). Absent when unset: hashes of
  // machines without a cap are unchanged.
  const cap=Number((Array.isArray(data.agents)?data.agents:[]).find(agent=>agent.id===agentId)?.bandwidthMbps||0);
  return cap>0?routes.map(route=>({...route,machineCapMbps:cap})):routes;
}

export function routeIdsForAgent(data, agentId) {
  return routesForAgent(data,agentId).map(route=>route.id);
}

export function replaceAgentDeployments(data, agentId, routeIds, at=new Date().toISOString()) {
  const wanted=new Set(routeIds);
  data.deployments=(Array.isArray(data.deployments)?data.deployments:[]).filter(item=>item.agentId!==agentId);
  for(const route of Array.isArray(data.routes)?data.routes:[]){
    if(wanted.has(route.id))data.deployments.push({id:deploymentId(agentId,route.id),agentId,routeId:route.id,enabled:true,createdAt:at,updatedAt:at});
  }
  return routeIdsForAgent(data,agentId);
}

export function removeRouteDeployments(data, routeId) {
  data.deployments=(Array.isArray(data.deployments)?data.deployments:[]).filter(item=>item.routeId!==routeId);
}

export function remoteAgentStatus(agent, now=Date.now()) {
  const seen=iso(agent.lastSeen),age=seen?Math.max(0,now-new Date(seen).getTime()):Infinity;
  if(agent.state==='revoked')return 'revoked';
  if(age<=90_000)return 'online';
  if(age<=300_000)return 'stale';
  return 'offline';
}

// The public entry URL a node is actually distributed on: a remote agent serves it on its own domain
// (https) or public IP (http, IP-mode), whereas the panel/local agent serves it on the panel domain.
// Returns '' for the local agent or an agent without a known host, so callers fall back to the panel.
export function agentEntryUrl(agent) {
  if(!agent||agent.id===LOCAL_AGENT_ID)return '';
  const host=String(agent.domain||'').trim();
  if(!host)return '';
  const mode=agent.proxyMode||(agent.domain?'domain':'ip');
  return `${mode==='ip'?'http':'https'}://${host}`;
}

// Where a node's client address should point. A node deployed to a remote agent is distributed on that
// agent's domain/IP, not the panel's — so prefer the first remote deployment's entry URL and fall back
// to the panel base only when the node is served locally (or the remote host is not yet known).
export function routeEntryBaseUrl(data, routeId, fallback) {
  const deployments=Array.isArray(data?.deployments)?data.deployments:[];
  const agents=Array.isArray(data?.agents)?data.agents:[];
  for(const item of deployments){
    if(item.routeId!==routeId||item.enabled===false||item.agentId===LOCAL_AGENT_ID)continue;
    const url=agentEntryUrl(agents.find(agent=>agent.id===item.agentId));
    if(url)return url;
  }
  return fallback;
}

export function publicAgent(agent, data, runtime=null, now=Date.now()) {
  const local=agent.id===LOCAL_AGENT_ID,status=local?(runtime?.status||'online'):remoteAgentStatus(agent,now);
  return {
    id:agent.id,name:agent.name||agent.id,transport:agent.transport||'poll',domain:agent.domain||'',proxyMode:local?'domain':(agent.proxyMode||(agent.domain?'domain':'ip')),status,
    sortOrder:Number(agent.sortOrder||0),
    routeIds:routeIdsForAgent(data,agent.id),lastSeen:runtime?.lastSeen||agent.lastSeen||agent.enrolledAt||null,
    applyState:runtime?.applyState||agent.applyState||'waiting',proxyHealthy:runtime?.proxyHealthy===true||agent.proxyHealthy===true,
    desiredRevision:Number(runtime?.desiredRevision??agent.desiredRevision??0),appliedRevision:Number(runtime?.appliedRevision??agent.appliedRevision??0),
    inSync:runtime?.inSync===true||(Number(agent.desiredRevision||0)===Number(agent.appliedRevision||0)&&agent.applyState==='active'),
    lastAck:runtime?.lastAck||agent.lastAck||null,error:runtime?.error||agent.error||'',telemetry:runtime?.telemetry||agent.telemetry||null,lastTelemetryAt:runtime?.lastTelemetryAt||agent.lastTelemetryAt||null,canDelete:!local,bandwidthMbps:Number(agent.bandwidthMbps||0),agentVersion:local?'':String(agent.agentVersion||''),agentBuild:local?'':String(agent.agentBuild||''),
    canShareDomain:!local&&(agent.capabilities||[]).includes('shared-domain-v1'),canRemoteUpdate:!local&&(agent.capabilities||[]).includes('host-update-v1'),updatePending:!local&&!!agent.updateRequest,updateWaiting:!local&&!!agent.updateRequest?.whenQuiet,updateStatus:local?null:(agent.updateStatus||null)
  };
}
