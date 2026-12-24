import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {HostNet,cleanNet} from '../src/host-net.js';
test('host TCP settings are read, dated and turned into a resend share',()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'aegis-net-')),'host-net.json');let now=1e12;const h=new HostNet(file,{now:()=>now}),put=v=>fs.writeFileSync(file,JSON.stringify({cc:'bbr',bbr:true,wmem:4194304,at:now/1000,...v}));
  assert.equal(h.read(),null);put({out:1000,again:10});assert.deepEqual(h.read(),{cc:'bbr',bbr:true,wmem:4194304,lossPct:null});
  now+=60e3;put({out:11000,again:210});assert.equal(h.read().lossPct,2);assert.equal(h.read().lossPct,2);
  now+=60e3;put({out:50,again:0});assert.equal(h.read().lossPct,null,'counters start over with the host');
  now+=11*60e3;assert.equal(h.read(),null,'stale');fs.writeFileSync(file,'{');assert.equal(h.read(),null);
  assert.equal(cleanNet({cc:'<b>',wmem:1}),null);assert.equal(cleanNet({cc:'cubic',wmem:-5,lossPct:900,x:1}).lossPct,null);
});
test('the host script writes safely and changes no setting',()=>{const s=fs.readFileSync(new URL('../scripts/agent-host-net.sh',import.meta.url),'utf8');
  assert.match(s,/mktemp "\$DATA_DIR/);assert.match(s,/mv -fT/);assert.doesNotMatch(s,/sysctl -w|> *\/proc/);
  for(const f of ['agent-install.sh','agent-upgrade.sh'])assert.match(fs.readFileSync(new URL('../scripts/'+f,import.meta.url),'utf8'),/agent-host-net\.sh" install \|\| true/);
});
