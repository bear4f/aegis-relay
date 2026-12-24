// Minimal ACME (RFC 8555) client: one DNS name, DNS-01 only, no dependencies. DNS-01 is what lets the
// panel get a certificate for a shared name whose A record points at only one of its machines.
import crypto from 'node:crypto';
import { httpFetch } from './http-client.js';

export const LETS_ENCRYPT='https://acme-v02.api.letsencrypt.org/directory';
const b64=value=>Buffer.from(value).toString('base64url');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function der(tag,...parts){
  const body=Buffer.concat(parts),n=body.length;
  const length=n<128?Buffer.from([n]):n<256?Buffer.from([0x81,n]):Buffer.from([0x82,n>>8,n&255]);
  return Buffer.concat([Buffer.from([tag]),length,body]);
}
const oid=hex=>der(0x06,Buffer.from(hex,'hex'));
export function makeCsr(domain,privateKey){
  const spki=crypto.createPublicKey(privateKey).export({format:'der',type:'spki'});
  const san=der(0x30,der(0x82,Buffer.from(domain,'ascii')));
  const extensions=der(0x30,der(0x30,oid('551d11'),der(0x04,san)));
  const info=der(0x30,der(0x02,Buffer.from([0])),der(0x30),spki,der(0xa0,der(0x30,oid('2a864886f70d01090e'),der(0x31,extensions))));
  const signature=crypto.sign('sha256',info,privateKey);
  return der(0x30,info,der(0x30,oid('2a8648ce3d040302')),der(0x03,Buffer.from([0]),signature));
}

export const newAccountKey=()=>crypto.generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'pem',type:'pkcs8'});

class AcmeClient{
  constructor({directory,accountKey,kid=''}){this.directoryUrl=directory;this.key=crypto.createPrivateKey(accountKey);this.kid=kid;this.nonce='';
    const jwk=crypto.createPublicKey(this.key).export({format:'jwk'});this.jwk={crv:jwk.crv,kty:jwk.kty,x:jwk.x,y:jwk.y};
    this.thumbprint=b64(crypto.createHash('sha256').update(JSON.stringify(this.jwk)).digest());}
  async open(){const response=await httpFetch(this.directoryUrl,{timeoutMs:20_000});if(!response.ok)throw new Error(`证书服务不可用（HTTP ${response.status}）`);this.dir=await response.json();}
  async post(url,payload,{useJwk=false,retries=3}={}){
    if(!this.nonce){const head=await httpFetch(this.dir.newNonce,{method:'HEAD',timeoutMs:20_000});this.nonce=head.headers.get('replay-nonce')||'';}
    const header=b64(JSON.stringify({alg:'ES256',nonce:this.nonce,url,...(useJwk?{jwk:this.jwk}:{kid:this.kid})})),body=payload===null?'':b64(JSON.stringify(payload));this.nonce='';
    const signature=b64(crypto.sign('sha256',Buffer.from(`${header}.${body}`),{key:this.key,dsaEncoding:'ieee-p1363'}));
    const response=await httpFetch(url,{method:'POST',headers:{'content-type':'application/jose+json'},body:JSON.stringify({protected:header,payload:body,signature}),timeoutMs:30_000});
    this.nonce=response.headers.get('replay-nonce')||'';
    const text=await response.text();let data=null;try{data=JSON.parse(text)}catch{}
    if(!response.ok){
      if(retries&&data?.type==='urn:ietf:params:acme:error:badNonce')return this.post(url,payload,{useJwk,retries:retries-1});
      throw Object.assign(new Error(`证书服务拒绝：${String(data?.detail||`HTTP ${response.status}`).slice(0,240)}`),{acmeType:data?.type||''});
    }
    return{data,text,location:response.headers.get('location')||''};
  }
  async poll(url,ready,failed,pollMs,limit=60){
    for(let i=0;i<limit;i++){const {data}=await this.post(url,null);if(ready.includes(data.status))return data;if(failed.includes(data.status))throw new Error(`证书验证失败：${String(data.challenges?.find(c=>c.error)?.error?.detail||data.error?.detail||data.status).slice(0,240)}`);await sleep(pollMs);}
    throw new Error('证书验证超时');
  }
}

// setTxt(name,value) publishes the challenge and returns a function that removes it.
export async function issueCertificate({domain,email='',accountKey,kid='',directory=LETS_ENCRYPT,setTxt,settle=()=>sleep(20_000),pollMs=2000}){
  const client=new AcmeClient({directory,accountKey,kid});await client.open();
  const register=async()=>{const account=await client.post(client.dir.newAccount,{termsOfServiceAgreed:true,...(email?{contact:[`mailto:${email}`]}:{})},{useJwk:true});client.kid=account.location;};
  if(!client.kid)await register();
  const request=()=>client.post(client.dir.newOrder,{identifiers:[{type:'dns',value:domain}]});
  let order;try{order=await request()}catch(error){if(!/accountDoesNotExist/.test(error.acmeType))throw error;await register();order=await request();}
  const orderUrl=order.location;
  for(const url of order.data.authorizations){
    const auth=(await client.post(url,null)).data;if(auth.status==='valid')continue;
    const challenge=auth.challenges.find(item=>item.type==='dns-01');if(!challenge)throw new Error('证书服务未提供 DNS 验证');
    const undo=await setTxt(`_acme-challenge.${domain}`,b64(crypto.createHash('sha256').update(`${challenge.token}.${client.thumbprint}`).digest()));
    try{await settle();await client.post(challenge.url,{});await client.poll(url,['valid'],['invalid','deactivated','expired','revoked'],pollMs);}
    finally{try{await undo?.()}catch{}}
  }
  await client.poll(orderUrl,['ready','valid'],['invalid'],pollMs);
  const {privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'});
  await client.post(order.data.finalize,{csr:b64(makeCsr(domain,privateKey))});
  const done=await client.poll(orderUrl,['valid'],['invalid'],pollMs),cert=(await client.post(done.certificate,null)).text.trim()+'\n';
  const leaf=new crypto.X509Certificate(cert);
  if(!leaf.checkHost(domain)||!leaf.checkPrivateKey(privateKey))throw new Error('签发的证书与域名不匹配');
  return{cert,key:privateKey.export({format:'pem',type:'pkcs8'}),notBefore:new Date(leaf.validFrom).toISOString(),notAfter:new Date(leaf.validTo).toISOString(),kid:client.kid};
}
