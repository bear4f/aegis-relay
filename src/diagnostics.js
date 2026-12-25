import http from 'node:http';
import https from 'node:https';
import { guardedLookup } from './lookup.js';

function probeError(error) {
  const code=String(error?.code||''),message=String(error?.message||'').toLowerCase();
  if(code==='ECONNRESET'||message.includes('aborted')||message.includes('socket hang up'))return'上游响应中途断开';
  if(code==='ETIMEDOUT'||message.includes('timeout'))return'上游连接超时';
  if(code==='ENOTFOUND'||code==='EAI_AGAIN')return'上游域名解析失败';
  if(code==='ECONNREFUSED')return'上游拒绝连接';
  if(code.includes('CERT')||message.includes('certificate')||message.includes('self-signed'))return'上游 TLS 证书验证失败';
  if(message.includes('blocked address'))return'上游解析到受保护地址，请确认“内网上游”设置';
  return'上游探测失败';
}

export function probe(value,{allowPrivate=false,tlsVerify=true,timeout=8000}={}){
  return new Promise(resolve=>{const started=Date.now(),url=new URL(value),transport=url.protocol==='https:'?https:http;let settled=false,tls=null;
    const finish=result=>{if(settled)return;settled=true;resolve({target:'[encrypted upstream]',latencyMs:Date.now()-started,...result})};
    const captureTls=socket=>{
      if(url.protocol!=='https:'||!socket)return;
      let cert;try{cert=socket.getPeerCertificate?.()}catch{}
      const validTo=cert?.valid_to||'',issuer=cert?.issuer?.O||cert?.issuer?.CN||'',authorized=socket.authorized===true;
      if(!tls||(!tls.validTo&&validTo)||(!tls.authorized&&authorized))tls={authorized,issuer,validTo};
    };
    const req=transport.request({protocol:url.protocol,hostname:url.hostname,port:url.port,path:(url.pathname.replace(/\/$/,'')||'')+'/System/Info/Public',method:'GET',headers:{accept:'application/json','user-agent':'AegisRelay-Diagnostics/1'},timeout,rejectUnauthorized:tlsVerify,lookup:guardedLookup(allowPrivate)},res=>{
      // Node 22 detaches res.socket back to the keep-alive pool before 'end' fires, so capture TLS
      // state as soon as response headers arrive (and on secureConnect below).
      captureTls(res.socket||req.socket);
      let version='',body='';const status=res.statusCode||0;res.setEncoding('utf8');
      res.on('data',c=>{if(body.length<4096)body+=c});
      res.on('aborted',()=>finish({online:false,status,error:'上游响应中途断开'}));
      res.on('error',err=>finish({online:false,status,error:probeError(err)}));
      res.on('end',()=>{captureTls(res.socket||req.socket);try{version=JSON.parse(body).Version||''}catch{}finish({online:status<500,status,embyVersion:version,tls:url.protocol==='https:'?(tls||{authorized:false,issuer:'',validTo:''}):null})});
    });
    req.on('socket',socket=>{
      if(url.protocol!=='https:')return;
      if(socket.connecting)socket.once('secureConnect',()=>captureTls(socket));
      else captureTls(socket);
    });
    req.on('timeout',()=>req.destroy(Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})));req.on('error',err=>finish({online:false,error:probeError(err)}));req.end();
  });
}

// The stream-rewrite (前后端分离推流) domains are proxied just like the upstreams, so diagnostics
// probe them with the same logic. Config stores host or host:port with no scheme; stream domains are
// served over HTTPS, so probe them as https reachability checks.
function streamProbeTargets(route){
  const sr=route?.streamRewrite;
  if(!sr||sr.enabled!==true||!Array.isArray(sr.domains))return [];
  return sr.domains.map(d=>String(d||'').trim().toLowerCase()).filter(Boolean).map(h=>`https://${h}`);
}
export async function diagnoseRoute(route){const main=route.upstreams?.length?route.upstreams:(route.upstream?[route.upstream]:[]);const options={allowPrivate:route.allowPrivate,tlsVerify:route.tlsVerify!==false};const streamTargets=streamProbeTargets(route);return{node:{id:route.id,alias:route.alias,name:route.name},main:await Promise.all(main.map(x=>probe(x,options))),stream:streamTargets.length?await Promise.all(streamTargets.map(x=>probe(x,options))):null,headerPreview:route.clientProfile?.enabled?{userAgent:route.clientProfile.userAgent||'',client:route.clientProfile.client||'',deviceName:route.clientProfile.deviceName||'',deviceId:route.clientProfile.deviceId?'[configured]':''}:{mode:'pass-through'}}}
