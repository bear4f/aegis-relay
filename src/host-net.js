// The host's TCP settings, written once a minute by scripts/agent-host-net.sh: the container has its own
// network namespace, so it cannot see the settings Nginx sends to viewers with.
import fs from 'node:fs';

const STALE_MS=10*60_000,WINDOW_MS=10*60_000,MIN_SEGMENTS=2000;
const whole=v=>{const n=Number(v);return Number.isSafeInteger(n)&&n>=0?n:0};
export function cleanNet(v){
  if(!v||typeof v!=='object'||Array.isArray(v)||!/^[a-z0-9_-]{1,20}$/.test(String(v.cc||'')))return null;
  const loss=Number(v.lossPct);
  return{cc:String(v.cc),bbr:v.bbr===true,wmem:whole(v.wmem),lossPct:v.lossPct!==null&&v.lossPct!==undefined&&loss>=0&&loss<=100?Math.round(loss*100)/100:null};
}
export class HostNet {
  constructor(file,{now=Date.now}={}){this.file=file;this.now=now;this.marks=[];}
  // -> the settings plus the share of segments sent again over the last ten minutes, or null
  read(){
    let v;try{v=JSON.parse(fs.readFileSync(this.file,'utf8'))}catch{return null}
    const at=whole(v?.at)*1000,out=whole(v?.out),again=whole(v?.again),last=this.marks.at(-1);
    if(!at||this.now()-at>STALE_MS)return null;
    if(last&&(out<last.out||again<last.again))this.marks=[]; // the host restarted
    if(at!==this.marks.at(-1)?.at)this.marks.push({at,out,again});
    while(this.marks.length>2&&at-this.marks[0].at>WINDOW_MS)this.marks.shift();
    const first=this.marks[0],sent=out-first.out;
    return cleanNet({...v,lossPct:sent>=MIN_SEGMENTS?(again-first.again)/sent*100:null});
  }
}
