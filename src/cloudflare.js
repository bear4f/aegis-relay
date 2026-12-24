import { httpFetch } from './http-client.js';

// The few Cloudflare DNS calls the shared domain needs. The token goes to api.cloudflare.com and
// nowhere else, and never appears in an error message.
const API='https://api.cloudflare.com/client/v4';
export const RECORD_COMMENT='AegisRelay shared domain';

export class Cloudflare{
  constructor(token,{api=API,fetchImpl=httpFetch}={}){this.token=token;this.api=api;this.fetch=fetchImpl;}
  async call(method,path,payload){
    let response,data=null;
    try{response=await this.fetch(`${this.api}${path}`,{method,headers:{authorization:`Bearer ${this.token}`,...(payload?{'content-type':'application/json'}:{})},...(payload?{body:JSON.stringify(payload)}:{}),timeoutMs:15_000});}
    catch{throw Object.assign(new Error('无法连接 Cloudflare，请稍后再试'),{status:502});}
    try{data=await response.json()}catch{}
    if(response.ok&&data?.success!==false)return data?.result;
    if([401,403].includes(response.status)||(response.status===400&&path.startsWith('/zones?')))throw Object.assign(new Error('Cloudflare 令牌无效，或没有该域名的「编辑 DNS」权限'),{status:400});
    throw Object.assign(new Error(`Cloudflare：${String(data?.errors?.[0]?.message||`HTTP ${response.status}`).slice(0,200)}`),{status:response.status===404?404:502});
  }
  // The zone is the longest suffix of the name this token can see.
  async zoneFor(domain){
    const labels=domain.split('.');
    for(let i=0;i<labels.length-1;i++){const name=labels.slice(i).join('.'),zones=await this.call('GET',`/zones?name=${encodeURIComponent(name)}`),zone=zones?.find(item=>item.name===name);if(zone)return{id:zone.id,name:zone.name};}
    throw Object.assign(new Error('这个令牌看不到该域名，请确认域名在 Cloudflare 上，且令牌选中了它'),{status:400});
  }
  records(zone,name){return this.call('GET',`/zones/${zone}/dns_records?name=${encodeURIComponent(name)}&per_page=100`)}
  create(zone,record){return this.call('POST',`/zones/${zone}/dns_records`,record)}
  update(zone,id,record){return this.call('PUT',`/zones/${zone}/dns_records/${id}`,record)}
  async remove(zone,id){try{await this.call('DELETE',`/zones/${zone}/dns_records/${id}`)}catch(error){if(error.status!==404)throw error}}
}
