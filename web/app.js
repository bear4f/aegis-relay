const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const scriptPath=new URL(document.currentScript?.src||location.href).pathname;
const base=scriptPath.endsWith('/app.js')?scriptPath.replace(/\/app\.js$/,'/api'):location.pathname.replace(/\/$/,'')+'/api';
// Theme: apply the saved (or system) preference before first paint of the app shell.
const THEME_KEY='aegis-theme';
(function(){let t;try{t=localStorage.getItem(THEME_KEY)}catch{}if(t!=='dark'&&t!=='light')t=window.matchMedia&&matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light';document.documentElement.dataset.theme=t})();
function toggleTheme(){const next=document.documentElement.dataset.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=next;try{localStorage.setItem(THEME_KEY,next)}catch{}}
const state={csrf:'',routes:[],agents:[],panelVersion:'',dashboard:null,editing:null,page:'dashboard',panelIcon:''};
const titles={dashboard:'运行概览',nodes:'节点管理',agents:'代理机器',traffic:'流量统计',access:'访问监控',diagnostics:'故障诊断',audit:'安全审计',notifications:'通知提醒',account:'个人设置',deployment:'部署向导'};
// One-click client-identity templates for authorized upstreams. Device ID stays untouched so it remains unique per install.
const UA_PRESETS=[
  {name:'透传（默认）',clear:true},
  {name:'Infuse',userAgent:'Infuse-Direct/8.1.1',client:'Infuse',deviceName:'Infuse'},
  {name:'Emby Web',userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',client:'Emby Web',deviceName:'Chrome'},
  {name:'Emby for Android',userAgent:'Emby/3.4.10 (Android 14; Pixel 8)',client:'Emby for Android',deviceName:'Pixel 8'},
  {name:'Fileball',userAgent:'Fileball/1.5.0',client:'Fileball',deviceName:'Fileball'},
  {name:'SenPlayer',userAgent:'SenPlayer/1.2.0',client:'SenPlayer',deviceName:'SenPlayer'},
  {name:'VidHub',userAgent:'VidHub/1.9 (iOS 17)',client:'VidHub',deviceName:'VidHub'},
];

function showLogin(message='登录已失效，请重新登录'){
  state.csrf='';
  eventController?.abort();
  clearTimeout(retryTimer);
  dismissRowMenu();maskAddresses();
  $('#action-dialog').close();
  samples.length=0;selected=null;plot=[];
  $('#app').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  $('#setup').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#gate-msg').textContent=message;
}
async function call(path,options={}){
  options.headers={'content-type':'application/json',...(state.csrf?{'x-csrf-token':state.csrf}:{}),...(options.headers||{})};
  const response=await fetch(base+path,options),type=String(response.headers.get('content-type')||''),raw=await response.text();
  let data={};
  if(type.includes('application/json')){try{data=raw?JSON.parse(raw):{}}catch{throw Error('管理接口返回了损坏的数据，请刷新页面后重试')}}
  else if(response.status===401&&path!=='/login'){showLogin();throw Error('登录已失效，请重新登录')}
  else if([502,503,504].includes(response.status))throw Error(`管理服务连接中断（HTTP ${response.status}），容器可能正在重启，请稍后重试并检查服务日志`);
  else throw Error(response.ok?`管理接口返回了网页而不是数据（HTTP ${response.status}），请刷新页面后重试`:`请求未到达管理接口（HTTP ${response.status}），请检查 Nginx/CDN 是否允许 /api/ 路径`);
  if(response.status===401&&path!=='/login'){showLogin();throw Error('登录已失效，请重新登录')}
  if(!response.ok)throw Error(data.error||'请求失败');
  return data;
}
const value=id=>$(id).value, bool=id=>value(id)==='true', escapeHtml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function toast(message,error=false){const el=$('#toast');el.textContent=message;el.classList.remove('hidden');el.classList.toggle('error',error);clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.classList.add('hidden'),3200)}
function bytes(n=0){const units=['B','KB','MB','GB','TB'];let i=0;n=Number(n)||0;while(n>=1024&&i<units.length-1){n/=1024;i++}return`${n>=10||i===0?n.toFixed(0):n.toFixed(1)} ${units[i]}`}
function uptime(start){if(!start)return'—';let s=Math.max(0,(Date.now()-new Date(start))/1000),d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?`${d}天 ${h}时`:`${h}时 ${m}分`}
function recentDays(daily,count=14){const rows=[];for(let ago=count-1;ago>=0;ago--){const day=new Date();day.setUTCHours(0,0,0,0);day.setUTCDate(day.getUTCDate()-ago);const key=day.toISOString().slice(0,10);rows.push({key,label:`${day.getUTCMonth()+1}/${day.getUTCDate()}`,bytes:Number(daily?.[key]||0)})}return rows}
function showSecret(content,{eyebrow='',title='节点连接信息',description='完整节点地址和连接密码可由管理员随时再次查看。'}={}){$('#modal-eyebrow').textContent=eyebrow;$('#modal-title').textContent=title;$('#modal-description').textContent=description;$('#secret').textContent=content;$('#modal').classList.remove('hidden')}

const BRAND_MARK='<svg viewBox="0 0 40 40" aria-hidden="true"><path d="M1 35 16 5h9L10 35zM13 35l9-18 4.5 9-4.4 9z"/><path class="mark-bar" d="M22 17l4.6-9.2L40 35H30.8z"/></svg>';
const DEFAULT_FAVICON='data:image/svg+xml;base64,'+btoa(BRAND_MARK.replace('<svg ','<svg xmlns="http://www.w3.org/2000/svg" fill="#305de9" ').replace('class="mark-bar"','opacity=".7"'));
function applyPanelIcon(icon){
  state.panelIcon=String(icon||'');
  for(const el of document.querySelectorAll('.brand-mark,.hero-orbit b')){
    if(state.panelIcon){const img=document.createElement('img');img.src=state.panelIcon;img.alt='面板图标';el.classList.add('custom');el.replaceChildren(img)}
    else{el.classList.remove('custom');el.innerHTML=BRAND_MARK}
  }
  let link=document.querySelector('link[rel="icon"]');
  if(!link){link=document.createElement('link');link.rel='icon';document.head.appendChild(link)}
  link.href=state.panelIcon||DEFAULT_FAVICON;
  const iconState=$('#icon-state');if(iconState){iconState.textContent=state.panelIcon?'自定义':'默认';iconState.className=`pill ${state.panelIcon?'on':''}`}
}

async function enterApp(){$('#auth').classList.add('hidden');$('#app').classList.remove('hidden');await refreshAll();streamDashboard();loadAgents().catch(()=>{});loadPanelUpdate()}
async function start(){
  // The icon is public branding: fetch it before login so the auth page and favicon match the panel.
  applyPanelIcon('');call('/branding').then(d=>applyPanelIcon(d.icon||'')).catch(()=>{});
  // Resume a still-valid session (survives refresh) before falling back to the login screen.
  try{const r=await fetch(base+'/session',{headers:{'content-type':'application/json'}});if(r.ok){const d=await r.json();if(d&&d.csrf){state.csrf=d.csrf;await enterApp();return}}}catch{}
  try{const status=await call('/status');$('#auth').classList.remove('hidden');$(status.initialized?'#login':'#setup').classList.remove('hidden')}catch(e){$('#gate-msg').textContent=e.message}
}
$('#setup-btn').onclick=async()=>{try{await call('/setup',{method:'POST',body:JSON.stringify({username:value('#su-user'),password:value('#su-pass'),setupToken:value('#su-token')})});$('#setup').classList.add('hidden');$('#login').classList.remove('hidden');$('#gate-msg').textContent='管理员已创建，请用密码登录；可稍后在“个人设置”开启两步验证。'}catch(e){$('#gate-msg').textContent=e.message}};
$('#login-btn').onclick=async()=>{try{const data=await call('/login',{method:'POST',body:JSON.stringify({password:value('#password'),code:value('#code'),recovery:value('#recovery').trim()})});state.csrf=data.csrf;setValue('#recovery','');await enterApp()}catch(e){$('#gate-msg').textContent=e.message}};
$('#use-recovery').onclick=()=>{const f=$('#recovery-field'),on=f.hidden;f.hidden=!on;$('#code').closest('label').hidden=on;write($('#use-recovery'),on?'改用动态验证码':'验证器丢了？使用恢复码');if(on)setValue('#code','');else setValue('#recovery','');(on?$('#recovery'):$('#code')).focus()};
// Enter submits the login and setup forms from any field, like a regular form would.
for(const [form,btn] of [['#login','#login-btn'],['#setup','#setup-btn']])$(form).addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing&&e.target.matches('input')){e.preventDefault();$(btn).click()}});
$('#logout').onclick=async()=>{try{await call('/logout',{method:'POST',body:'{}'})}finally{location.reload()}};

async function refreshAll(){const [routes,dashboard]=await Promise.all([call('/routes'),call('/dashboard')]);state.routes=routes.routes;state.dashboard=dashboard;renderRoutes();renderDashboard(dashboard);renderTraffic(dashboard);fillDiagnosticNodes()}
// One 24-hour, zh-CN style for every timestamp in the console: 12-13 13:23 and 13:23:43.
const pad2=n=>String(n).padStart(2,'0');
const toDate=v=>{const d=v instanceof Date?v:new Date(typeof v==='string'&&/^\d+$/.test(v)?Number(v):v);return isNaN(d)?null:d};
const fmtTime=v=>{const d=toDate(v);return d?`${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`:'—'};
const fmtDateTime=v=>{const d=toDate(v);return d?`${pad2(d.getMonth()+1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`:'—'};
const msText=value=>Number(value)>0?`${Math.round(Number(value))} ms`:'—';
const rateText=(value,zero=false)=>{const v=Number(value)||0;if(v<.0001)return zero?'0 Mbps':'—';if(v<.9995)return`${v<.01?(v*1000).toFixed(1):Math.round(v*1000)} Kbps`;return v>=1000?`${(v/1000).toFixed(2)} Gbps`:`${v>=100?Math.round(v):v.toFixed(1)} Mbps`;};

// Where startup time goes, as one proportional bar plus a plain verdict naming the slowest phase.
function renderStartupSplit(q){
  const box=$('#startup-split');if(!box)return;
  box.hidden=!(q.phaseSamples>0);if(box.hidden)return;
  const parts=[['connect',q.connectP50],['wait',q.waitP50],['first',q.firstP50]],total=parts.reduce((n,[,v])=>n+(Number(v)||0),0)||1;
  for(const [k,v] of parts){box.querySelector('.split-bar .s-'+k).style.flexGrow=String(Math.max(.02,(Number(v)||0)/total));write($('#ph-'+k),msText(v)==='—'?'0 ms':msText(v));}
  write($('#warm-rate'),q.warmSamples?q.warmRate+'%':'—');
  const [slow]=parts.slice().sort((a,b)=>(b[1]||0)-(a[1]||0));
  const verdict={connect:'主要慢在连上游：网络或 TLS 握手',wait:'主要慢在等 Emby：打开文件或转码起步',first:'主要慢在首块数据：上游出流慢或本机繁忙'}[slow[0]];
  write($('#split-verdict'),total<150?'起播很快':verdict+' · 近 '+q.phaseSamples+' 次');
}

function write(el,text){
  if(el.textContent!==String(text))el.textContent=text;
}
function figure(id,value){
  const el=typeof id==='string'?$(id):id;
  if(el.dataset.figure===value)return;
  el.dataset.figure=value;
  const m=/^([\d.,]+)\s(.+)$/.exec(value);
  el.textContent=m?m[1]:value;
  if(m){
    const unit=document.createElement('span');
    unit.className='unit';
    unit.textContent=m[2];
    el.append(unit);
  }
}

// Samples come from the panel's own 5-minute rate buffer, then from live updates. Never fill a gap with invented data.
const samples=[],windowMs=300000;
let rateSeeded=false;
// Server timestamps are shifted onto this browser's clock so a skewed clock cannot reorder the trace.
function seedRate(history){
  if(rateSeeded||!Array.isArray(history)||!history.length)return;
  rateSeeded=true;
  const shift=Date.now()-history.at(-1)[0];
  samples.splice(0,samples.length,...history.map(([at,value])=>({at:at+shift,value:Number(value)||0})));
}
const rateBox=$('#rate-chart'),cursor=rateBox.querySelector('.cursor-dot');
const guide=rateBox.querySelector('.cross'),tooltip=rateBox.querySelector('.chart-tip');
let plot=[],selected=null;
function recordRate(value){
  const now=Date.now();
  if(samples.length&&now<samples.at(-1).at)samples.length=0;
  while(samples.length&&samples[0].at<now-windowMs)samples.shift();
  if(samples.length&&now-samples.at(-1).at<500)samples.pop();
  samples.push({at:now,value});
  // Keep the inspected time and trace fixed, while the live counter keeps updating.
  if(selected===null&&state.page==='dashboard')paintRate();
}
// The chart's top is a round number whose thirds are round too, so the grid labels read 0/150/300/450.
function niceTop(peak){const step=Math.max(.03,peak)/3,mag=10**Math.floor(Math.log10(step)),nice=[1,1.5,2,2.5,3,4,5,6,8,10].find(v=>v*mag>=step)*mag;return nice*3}
// Per-second samples spike whenever a player fills its buffer and pauses. The smooth view averages
// the last few seconds (never across a gap) for the line, the tooltip and the big number; the peak
// stays the true one-second maximum.
const SMOOTH_KEY='aegis-rate-smooth',SMOOTH_MS=5000;
let smoothRate=(()=>{try{return localStorage.getItem(SMOOTH_KEY)==='1'}catch{return false}})();
function smoothSeries(list){
  const out=[];let from=0,sum=0;
  list.forEach((s,i)=>{
    if(i&&s.at-list[i-1].at>30000){from=i;sum=0}
    sum+=s.value;
    while(list[from].at<=s.at-SMOOTH_MS){sum-=list[from].value;from++}
    out.push({...s,value:Math.round(sum/(i-from+1)*10000)/10000});
  });
  return out;
}
const shownRate=raw=>smoothRate&&samples.length?smoothSeries(samples).at(-1).value:raw;
function paintSmoothToggle(){const b=$('#rate-smooth');b.setAttribute('aria-pressed',String(smoothRate));b.classList.toggle('on',smoothRate)}
function paintRate(){
  // Only a panel that just started has fewer than two points; say so instead of leaving a chart that looks unloaded.
  $('#rate-note').hidden=samples.length>=2;
  if(!samples.length)return;
  const end=samples.at(-1).at,peak=Math.max(...samples.map(s=>s.value)),top=niceTop(peak);
  write($('#rate-peak'),'峰值 '+rateText(peak,true));
  $$('#rate-y span').forEach((el,i)=>write(el,top>=1000?(top*(3-i)/3000).toFixed(top%3000?1:0)+'G':top<1?(i===3?'0':Math.round(top*1000*(3-i)/3)+'K'):String(Number((top*(3-i)/3).toFixed(1)))));
  plot=(smoothRate?smoothSeries(samples):samples).map(s=>({...s,x:100*(1-(end-s.at)/windowMs),y:96-84*s.value/top}));
  let line='',area='',start;
  plot.forEach(({x,y,at},i)=>{
    const move=!i||at-plot[i-1].at>30000;
    if(move)start=x*6;
    const command=(move?'M':'L')+(x*6).toFixed(2)+' '+y.toFixed(2);
    line+=command;
    area+=command;
    if(!plot[i+1]||plot[i+1].at-at>30000)area+='V100H'+start+'Z';
  });
  $('#rate-line').setAttribute('d',line);
  $('#rate-fill').setAttribute('d',area);
  const axis=$('#rate-axis');
  // Each label stands where that minute begins, so 22:57 on the axis is 22:57:00 on the trace.
  for(let i=0;i<5;i++){
    const label=axis.children[i]||axis.appendChild(document.createElement('span')),at=Math.floor(end/60000-(4-i))*60000;
    write(label,fmtTime(at).slice(0,5));label.style.left=100*(1-(end-at)/windowMs)+'%';
  }
  rateBox.setAttribute('aria-valuemax',plot.length-1);
  inspectSample(plot.length-1,false);
}
function inspectSample(i,inspect=true){
  if(!plot.length)return;
  const {x,y,at,value}=plot[i];
  selected=inspect?i:null;
  cursor.hidden=false;
  cursor.style.left=x+'%';
  cursor.style.top=y+'%';
  guide.hidden=tooltip.hidden=!inspect;
  const time=fmtTime(at);
  const label=time+' · '+rateText(value,true);
  rateBox.setAttribute('aria-valuenow',i);
  rateBox.setAttribute('aria-valuetext',label);
  if(!inspect)return;
  guide.style.setProperty('--x',x+'%');
  guide.style.setProperty('--y',y+'%');
  write(tooltip,label);
  const w=tooltip.offsetWidth;
  tooltip.style.left=Math.max(0,Math.min(rateBox.clientWidth-w,x*rateBox.clientWidth/100-w/2))+'px';
}
function stopInspection(){
  if(selected!==null){selected=null;paintRate()}
}
rateBox.onpointerdown=rateBox.onpointermove=e=>{
  if(!plot.length)return;
  const box=rateBox.getBoundingClientRect(),x=100*(e.clientX-box.left)/box.width;
  inspectSample(plot.reduce((best,p,i)=>Math.abs(p.x-x)<Math.abs(plot[best].x-x)?i:best,0));
};
rateBox.onpointerleave=e=>{if(e.pointerType==='mouse')stopInspection()};
rateBox.onpointercancel=rateBox.onblur=stopInspection;
rateBox.onfocus=()=>{if(rateBox.matches(':focus-visible'))inspectSample(plot.length-1)};
rateBox.onkeydown=e=>{
  if(e.key==='Escape')return stopInspection();
  const end=plot.length-1,i=selected??end;
  const choices={ArrowLeft:i-1,ArrowRight:i+1,ArrowUp:i+1,ArrowDown:i-1,Home:0,End:end};
  if(Object.hasOwn(choices,e.key)){e.preventDefault();inspectSample(Math.max(0,Math.min(end,choices[e.key])))}
};

function positionBar(button){
  const tip=button.querySelector('.tooltip');
  const rect=button.getBoundingClientRect(),chart=button.parentElement.getBoundingClientRect();
  const half=tip.offsetWidth/2;
  const x=Math.min(chart.right-rect.left-half,Math.max(chart.left-rect.left+half,rect.width/2));
  tip.style.setProperty('--tip-x',x+'px');
}
new ResizeObserver(()=>{
  for(const bar of $$('#traffic-chart button:is(:hover,:focus)'))positionBar(bar);
}).observe($('#traffic-chart'));
function dailyChart(days){
  const chart=$('#traffic-chart'),peak=days.reduce((a,b)=>a.bytes>b.bytes?a:b);
  const sum=days.slice(-7).reduce((s,d)=>s+d.bytes,0),all=days.reduce((s,d)=>s+d.bytes,0);
  const totals=$('#traffic-insights');
  [bytes(all),'近 7 天 '+bytes(sum),'单日峰值 '+bytes(peak.bytes)+(peak.bytes?'（'+peak.label+'）':'')].forEach((v,i)=>{
    const el=totals.children[i]||totals.appendChild(document.createElement('span'));
    if(i)write(el,v);else figure(el,v);
  });
  if(!chart.children.length){
    chart.innerHTML='<i><em></em></i>'.repeat(3)+days.map(()=>'<button class="traffic-day"><span class="traffic-track"></span><small></small><span class="tooltip"></span></button>').join('');
    for(const bar of chart.querySelectorAll('button')){
      bar.onfocus=bar.onpointerenter=bar.onclick=()=>positionBar(bar);
    }
  }
  const scale=10**Math.floor(Math.log10(peak.bytes||1));
  const upper=Math.max(2,scale*[1,1.2,1.5,2,2.5,3,4,5,6,8,10].find(v=>scale*v>=peak.bytes));
  chart.querySelectorAll('em').forEach((tick,i)=>write(tick,i===2?'0':bytes(Math.round(upper/(i+1))).replace(/\s|B$/g,'')));
  chart.querySelectorAll('button').forEach((bar,i)=>{
    const d=days[i],label=d.key+' · '+bytes(d.bytes);
    bar.querySelector('.traffic-track').style.height=100*d.bytes/upper+'%';
    write(bar.querySelector('small'),d.label);
    write(bar.querySelector('.tooltip'),label);
    bar.setAttribute('aria-label',label);
    if(bar.matches(':hover,:focus'))positionBar(bar);
  });
}
const healthy=m=>m.status==='online'&&m.proxyHealthy===true;
function machineState(m){
  if(m.status==='online')return m.proxyHealthy?'在线':'代理异常';
  return ({stale:'连接延迟',offline:'失联',revoked:'已撤销'})[m.status]||'未知';
}
// 活动连接 counts playback streams only. The note under it says how many of those have gone quiet
// (a paused or stopped player still holding its socket) and how many API/image requests are open.
function connectionNote(active,idle,waiting){
  if(!active&&!waiting)return`配置 · ${state.routes.filter(r=>r.enabled).length} 个运行中`;
  const parts=[];if(active)parts.push(idle?`传输中 ${active-idle} · 空闲 ${idle}`:`全部在传输`);if(waiting)parts.push(`其他请求 ${waiting}`);
  return parts.join(' · ');
}
function renderDashboard(data){
  const machines=data.machines||[],online=machines.filter(healthy).length;
  const days=recentDays(data.daily),q=data.perf||{};
  // The aggregate includes previous reports from offline agents. Ignore them for live counters.
  const current=machines.filter(healthy).map(m=>m.telemetry).filter(Boolean);
  const rate=machines.length?current.reduce((s,t)=>s+(t.perf?.currentMbps||0),0):q.currentMbps||0;
  const active=machines.length?current.reduce((s,t)=>s+(t.active||0),0):data.active||0;
  const idle=current.reduce((s,t)=>s+(t.idle||0),0),waiting=current.reduce((s,t)=>s+(t.waiting||0),0);
  const available=!machines.length||current.length>0;
  write($('#m-running'),connectionNote(active,idle,waiting));
  write($('#m-nodes'),state.routes.length);
  figure('#m-active',available?active+' 条':'—');
  write($('#m-requests'),Number(data.totalRequests||0).toLocaleString());
  write($('#m-playback'),Number(data.playbackRequests||0).toLocaleString());
  write($('#m-month-traffic'),'本月 '+bytes(data.monthBytes));
  write($('#m-agent-state'),!machines.length?'暂无代理机器':online===machines.length?'全部正常':(machines.length-online)+' 台需关注');
  $('#m-agent-state').classList.toggle('attention',machines.length>online);
  $('#m-agents').closest('.kpi').classList.toggle('alert',machines.length>online);
  write($('#m-p90'),q.ttfbSamples?'中位数 '+msText(q.ttfbP50)+'，P90 '+msText(q.ttfbP90):'暂无播放');
  write($('#machine-count'),machines.length||'');
  write($('#peak-time'),q.peakAt?fmtTime(q.peakAt):'—');
  write($('#avg-samples'),q.avgSamples?'近 '+q.avgSamples+' 个播放流':'暂无完整播放流');
  write($('#ttfb-samples'),q.ttfbSamples?'近 '+q.ttfbSamples+' 次起播':'暂无播放');
  figure('#m-agents',online+' / '+machines.length);
  figure('#m-traffic',bytes(data.totalBytes));
  figure('#m-today',bytes(days.at(-1).bytes));
  figure('#m-ttfb',msText(q.ttfbP50));
  figure('#p90-time',msText(q.ttfbP90));
  renderStartupSplit(q);
  figure('#peak-rate',rateText(q.peakMbps));
  figure('#avg-rate',rateText(q.avgMbps));
  seedRate(data.rateHistory);
  if(available)recordRate(rate);
  figure('#current-rate',available?rateText(shownRate(rate),true):'—');
  dailyChart(days);
  renderAlerts(machines);
  renderFlow(machines);
  renderMachines(machines,data);
  renderRouteMap(machines);
  updateDeployment();
}
// Healthy and lagging machines keep a full tile; offline and revoked ones fold into one-line rows
// below, so an unreachable box no longer leaves a card of empty space on the dashboard.
// Each machine keeps one colour everywhere: its share of the live flow, and its own trace on its card.
const machineTint=id=>{const list=state.dashboard?.machines||state.agents||[],i=list.findIndex(m=>m.id===id);return`--mc:var(--m${Math.max(0,i)%6+1})`};
// Live rate per machine for the last few minutes, collected while the page is open; nothing is invented
// for the time before it was opened.
const machineTrace=new Map(),TRACE_MS=180000;
function trackMachines(machines){
  const now=Date.now();
  for(const m of machines||[]){
    const list=machineTrace.get(m.id)||[];machineTrace.set(m.id,list);
    while(list.length&&list[0].at<now-TRACE_MS)list.shift();
    if(list.length&&now-list.at(-1).at<500)list.pop();
    list.push({at:now,value:healthy(m)?Number(m.telemetry?.perf?.currentMbps)||0:0});
  }
}
// The current rate split by the machine carrying it; the segments always add up to the big number.
function renderFlow(machines){
  const host=$('#flow'),busy=machines.filter(m=>healthy(m)&&Number(m.telemetry?.perf?.currentMbps)>0),sig=busy.map(m=>m.id).join();
  if(host.dataset.sig!==sig||!host.children.length){
    host.dataset.sig=sig;
    host.innerHTML=busy.map(m=>`<div class="flow-part" style="${machineTint(m.id)}"><i></i><span><b></b><em></em></span></div>`).join('')||'<p></p>';
  }
  if(!busy.length){const open=machines.reduce((n,m)=>n+(healthy(m)&&Number(m.telemetry?.active)||0),0);write(host.firstElementChild,open?`${open} 条播放连接开着，播放器这会儿没有读取数据`:'现在没有数据在转发')}
  busy.forEach((m,i)=>{const el=host.children[i],v=Number(m.telemetry.perf.currentMbps);el.style.flexGrow=String(Math.ceil(v*1e4));el.title=m.name+' '+rateText(v);write(el.querySelector('b'),m.name);write(el.querySelector('em'),rateText(v))});
}
function paintAgentLive(){
  const machines=new Map((state.dashboard?.machines||[]).map(m=>[m.id,m])),now=Date.now();
  $$('#agent-grid .agent-card').forEach(card=>{
    const m=machines.get(card.dataset.id),list=machineTrace.get(card.dataset.id)||[],plan=card.querySelector('.agent-traffic'),agent=plan&&m?.traffic&&state.agents.find(a=>a.id===m.id);
    if(agent&&JSON.stringify(agent.traffic)!==JSON.stringify(m.traffic)){agent.traffic=m.traffic;plan.outerHTML=agentTraffic(agent)}
    const live=card.querySelector('.agent-live');if(!live)return;
    const ok=m&&healthy(m)&&m.telemetry,line1=card.querySelector('.agent-rate'),monthCell=card.querySelector('.agent-month');
    write(line1.firstElementChild,ok?rateText(m.telemetry.perf?.currentMbps,true):'—');write(line1.lastElementChild,ok&&m.telemetry.active?m.telemetry.active+' 条连接':'');
    if(m){const html=agentMonth(m);if(monthCell.dataset.html!==html){monthCell.dataset.html=html;monthCell.innerHTML=html}}
    const span=Math.max(15000,now-(list[0]?.at||now)),top=Math.max(1,...list.map(s=>s.value))*1.15;
    figure(live.querySelector('strong'),ok?rateText(m.telemetry.perf?.currentMbps,true):'—');
    live.classList.toggle('quiet',!ok);write(live.querySelector('small'),ok?`${Number(m.telemetry.active)||0} 条播放连接`+wholeRate(m.traffic):'没有实时数据');
    const pts=list.map(s=>[(300*(1-(now-s.at)/span)).toFixed(1),(56-52*s.value/top).toFixed(1)]);
    const line=ok&&pts.length>1?'M'+pts.map(p=>p.join(' ')).join('L'):'';
    live.querySelector('.trace').setAttribute('d',line);
    live.querySelector('.trace-fill').setAttribute('d',line?line+`V60H${pts[0][0]}Z`:'');
  });
}
const machineDown=m=>!['online','stale'].includes(m.status);
// What needs the admin now, by name, above everything else; an empty list takes no room.
function dashboardAlerts(machines){
  const list=[],agents=new Map(state.agents.map(a=>[a.id,a]));
  const dead=state.routes.filter(r=>{const i=routeInfo(r,machines);return r.enabled&&i.serving.length&&!i.live.length});
  if(dead.length)list.push({bad:true,name:dead.length>2?`${dead.length} 个节点`:dead.map(r=>r.name).join('、'),text:'没有可用的机器',page:'nodes'});
  for(const m of machines){const ago=machineDown(m)?agoText(m.lastSeen||m.lastTelemetryAt):'',a=agents.get(m.id);
    if(!healthy(m))list.push({bad:machineDown(m),name:m.name,text:machineState(m)+(ago?'，'+ago:''),id:m.id});
    else if(m.traffic?.over)list.push({name:m.name,text:'流量已到设定值，不接新观众',id:m.id});
    if(a?.updateStatus?.state==='failed'&&agentOutdated(a))list.push({name:m.name,text:'更新失败',id:m.id});}
  return list.sort((x,y)=>Number(!!y.bad)-Number(!!x.bad));
}
function renderAlerts(machines){
  const host=$('#alerts'),list=dashboardAlerts(machines),more=list.length-6,sig=JSON.stringify(list);
  if(host.dataset.sig===sig)return;host.dataset.sig=sig;host.hidden=!list.length;
  host.innerHTML=list.slice(0,6).map(x=>`<button type="button"${x.bad?' class="bad"':''}><b>${escapeHtml(x.name)}</b><span>${escapeHtml(x.text)}</span></button>`).join('')+(more>0?`<button type="button"><span>还有 ${more} 项</span></button>`:'');
  [...host.children].forEach((b,i)=>b.onclick=()=>i<6&&list[i].id?openMachine(list[i].id):switchPage(i<6?list[i].page:'agents'));
}
// Machines are one line each; the ones opened stay open while the page refreshes itself.
const openAgents=new Set();
async function openMachine(id){openAgents.add(id);await switchPage('agents');await loadAgents().catch(()=>{});$(`#agent-grid .agent-card[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({block:'center'})}
function agoText(v){const d=toDate(v);if(!d)return'';const min=Math.max(0,Math.round((Date.now()-d)/60000));return min<1?'刚刚':min<60?min+' 分钟前':min<2880?Math.round(min/60)+' 小时前':Math.round(min/1440)+' 天前'}
// One row per machine, problems first. Healthy and lagging machines show live numbers; offline and
// revoked ones keep a single explanatory row so an unreachable box never looks like an idle one.
function versionState(m){
  if(m.transport==='loopback')return{text:'面板本机',up:false};
  if(!m.agentVersion)return{text:'—',up:false};
  const current=!!state.panelVersion&&m.agentVersion===state.panelVersion&&(!state.panelBuild||!m.agentBuild||m.agentBuild===state.panelBuild);
  return{text:state.panelVersion?(current?'最新':'可更新'):'v'+m.agentVersion,up:!!state.panelVersion&&!current};
}
function renderMachines(machines,data){
  const host=$('#dashboard-machines');
  if(!machines.length){host.dataset.sig='';host.innerHTML='<div class="empty-state"><p>还没有代理机器</p><button class="btn" data-jump="agents">添加机器</button></div>';host.querySelector('[data-jump]').onclick=()=>switchPage('agents');return}
  const rank=m=>machineDown(m)?0:healthy(m)?2:1,rate=m=>healthy(m)&&m.telemetry?Number(m.telemetry.perf?.currentMbps)||0:0;
  const ordered=machines.slice().sort((a,b)=>rank(a)-rank(b)||rate(b)-rate(a)),up=ordered.filter(m=>!machineDown(m)),down=ordered.filter(machineDown);
  const sig=ordered.map(m=>m.id+(machineDown(m)?'!':'')).join();
  if(host.dataset.sig!==sig){
    host.dataset.sig=sig;
    const share='<div class="share">'+'<i></i>'.repeat(12)+'</div>';
    host.innerHTML=`<table class="fleet"><thead><tr><th>机器</th><th class="dom">域名</th><th class="r">速率</th><th class="r">连接</th><th class="r mon">本月</th><th class="shr">本月占比</th><th class="ver">版本</th></tr></thead><tbody>${down.map(()=>`<tr class="machine-row"><td><div class="who"><i class="dot bad"></i><strong></strong><small></small></div></td><td class="dom"><code></code></td><td class="r num">—</td><td class="r num conn">—</td><td class="r num mon"></td><td class="shr"><button type="button" class="link-btn">排查</button></td><td class="ver"></td></tr>`).join('')}${up.map(()=>`<tr class="machine-tile"><td><div class="who"><i class="dot"></i><strong></strong><small></small></div></td><td class="dom"><code></code></td><td class="r num"></td><td class="r num conn"></td><td class="r num mon"></td><td class="shr">${share}</td><td class="ver"></td></tr>`).join('')}</tbody></table>`;
    host.querySelectorAll('.machine-row .link-btn').forEach((b,i)=>b.onclick=()=>openMachine(down[i].id));
  }
  const rows=host.querySelectorAll('tbody tr'),month=machines.reduce((s,m)=>s+(m.telemetry?.monthBytes||0),0);
  ordered.forEach((m,i)=>{
    const el=rows[i],t=m.telemetry,ok=healthy(m),cells=el.cells,v=versionState(m);
    el.dataset.status=m.status;el.style.cssText=machineTint(m.id);
    if(!machineDown(m))el.dataset.tone=ok?'ok':'warn';
    write(el.querySelector('strong'),m.name);
    el.querySelector('.dot').className='dot'+(machineDown(m)?' bad':ok?'':' warn');
    const seen=m.lastSeen||m.lastTelemetryAt,ago=agoText(seen);
    write(el.querySelector('small'),ok?'':machineState(m)+(machineDown(m)&&ago?' · '+ago:''));
    write(cells[1].firstElementChild,m.domain||(m.proxyMode==='ip'?'IP 反代':'—'));
    write(cells[4],t?bytes(t.monthBytes):'—');
    write(cells[6],v.text);cells[6].classList.toggle('up',v.up);
    if(machineDown(m)){el.title=seen?'最近连接 '+fmtDateTime(seen):'';return}
    write(cells[2],t&&ok?rateText(t.perf?.currentMbps,true):'—');
    const conns=t&&ok?Number(t.active)||0:0,idle=t&&ok?Number(t.idle)||0:0;
    cells[3].innerHTML=t&&ok?`${conns} 条${idle?`<small>空闲 ${idle}</small>`:''}`:'—';
    const ratio=month&&t?(t.monthBytes||0)/month:0,on=Math.round(ratio*12);
    cells[5].querySelectorAll('.share i').forEach((seg,k)=>seg.classList.toggle('on',k<on));
    cells[5].firstElementChild.title='占本月流量 '+(ratio*100).toFixed(1)+'%';
  });
}


const LINE_COLORS=8;
function lineStyle(route){const i=Math.max(0,state.routes.findIndex(r=>r.id===route.id));return`--lc:var(--l${i%LINE_COLORS+1})`}
// Badge code: first four letters of the short path; when two lines share them (younopro/younoplus),
// fall back to a mix of leading and trailing letters so every badge on screen stays distinct.
function badgeCode(route){const clean=r=>String(r.alias||'').replace(/[^A-Za-z0-9]/g,'').toUpperCase(),a=clean(route);if(!a)return String(route.name||'?').slice(0,2);const taken=new Set(state.routes.filter(r=>r.id!==route.id).map(r=>clean(r).slice(0,4)));for(const c of [a.slice(0,4),a.slice(0,3)+a.slice(-1),a.slice(0,2)+a.slice(-2),a.slice(0,1)+a.slice(-3)])if(!taken.has(c))return c;return a.slice(0,4)}
// Eight glyph shapes, paired with the eight node colours, for nodes without a picked icon.
const GLYPHS=['<path d="M1 7q5-5 11-1t11-1v5q-5 5-11 1T1 12zm0 8q5-5 11-1t11-1v5q-5 5-11 1T1 20z"/>','<path d="M12 1c1.7 7 4 9.3 11 11-7 1.7-9.3 4-11 11C10.3 16 8 13.7 1 12 8 10.3 10.3 8 12 1Z"/>','<path d="m12 1 11 6-11 6L1 7zm-11 9 11 6 11-6v5l-11 6-11-6z"/>','<path fill-rule="evenodd" d="M12 1 22 7v10l-10 6-10-6V7Zm0 5-5 3v6l5 3 5-3V9Z"/>','<path d="M2 20 9 4h5L7 20zm8 0 7-16h5l-7 16z"/>','<path d="M12 1a11 11 0 0 0-11 11h11zm0 22a11 11 0 0 0 11-11H12zM3 14h7v8a11 11 0 0 1-7-8zm18-4h-7V2a11 11 0 0 1 7 8z"/>','<path d="m1 20 8-16 4 8-4 8zm10 0 6-12 6 12z"/>','<path fill-rule="evenodd" d="M12 1 23 12 12 23 1 12Zm0 6-5 5 5 5 5-5Z"/>'];
const iconUrl=name=>`${base}/node-icons/${encodeURIComponent(name)}`;
function markInner(route,icon=route.icon){const i=Math.max(0,state.routes.findIndex(r=>r.id===route.id));return icon?`<img src="${escapeHtml(iconUrl(icon))}" alt="" loading="lazy">`:`<svg viewBox="0 0 24 24" aria-hidden="true">${GLYPHS[i%GLYPHS.length]}</svg>`}
function lineBadge(route){return`<span class="line-badge${route.enabled===false?' off':''}" style="${lineStyle(route)}" title="${escapeHtml(badgeCode(route))}">${markInner(route)}</span>`}
function originHost(route){try{return new URL(route.upstreams[0]).host}catch{return'源站'}}

const mapHost=$('#dashboard-nodes');
const MAP_VIEW_KEY='aegis-map-view';
const mapState={signature:'',locked:'',hover:'',matrix:(()=>{try{return localStorage.getItem(MAP_VIEW_KEY)==='matrix'}catch{return false}})(),edges:[],stations:[],buttons:new Map()};
function routeInfo(r,machines){
  const serving=machines.filter(m=>m.routeIds?.includes(r.id));
  const live=serving.filter(healthy);
  const nodes=serving.map(m=>m.telemetry?.nodes?.find(n=>n.id===r.id));
  const month=nodes.reduce((s,n)=>s+(n?.monthBytes||0),0);
  const active=nodes.reduce((s,n,i)=>s+(healthy(serving[i])?n?.active||0:0),0);
  let label=live.length+' 台正常';
  if(!r.enabled)label='已停用';
  else if(!serving.length)label='未部署';
  else if(!live.length)label='无健康机器';
  else if(live.length<serving.length)label='部分异常';
  return {serving,live,month,active,label,warning:r.enabled&&(!live.length||live.length<serving.length)};
}
function updateDeployment(){
  for(const row of $('#node-rows').rows){
    const r=state.routes.find(r=>r.id===row.dataset.id);
    if(!r)continue;
    const info=routeInfo(r,state.dashboard.machines||[]);
    const label=row.querySelector('.deployment-state');
    write(label,info.label);
    label.classList.toggle('attention',info.warning);
    const n=state.dashboard.nodes?.find(x=>x.id===r.id)||{},quota=n.quotaBytes||0,used=quota?Math.min(100,(n.monthBytes||0)/quota*100):0,month=row.querySelector('.cell-month'),bar=month.querySelector('.progress');
    const rate=row.querySelector('.cell-rate');write(rate.firstElementChild,rateText(n.currentMbps));rate.classList.toggle('on',n.currentMbps>0);write(rate.lastElementChild,info.active?info.active+' 条连接':'');
    write(month.firstElementChild,bytes(n.monthBytes)+(quota?' / '+bytes(quota):''));bar.hidden=!quota;
    bar.firstElementChild.style.width=used+'%';bar.firstElementChild.className=used>85?'danger':used>50?'warn':'';
  }
}
function endpoint(key,name,sub){
  const el=document.createElement('button');
  el.className='endpoint '+(key.startsWith('m:')?'station':'source');
  el.innerHTML='<span class="endpoint-name"><b></b><small></small></span><span class="endpoint-stat"></span>';
  write(el.querySelector('b'),name);
  write(el.querySelector('small'),sub);
  el.title=name;
  mapState.buttons.set(key,el);
  el.onclick=()=>{mapState.locked=key===mapState.locked?'':key;mapState.hover='';highlightLines()};
  el.onpointerenter=e=>{
    if(e.pointerType!=='touch'&&!mapState.locked){mapState.hover=key;highlightLines()}
  };
  el.onfocus=()=>{if(!mapState.locked&&el.matches(':focus-visible')){mapState.hover=key;highlightLines()}};
  el.onpointerleave=el.onblur=()=>{if(mapState.hover===key){mapState.hover='';highlightLines()}};
  return el;
}
function highlightLines(){
  const key=mapState.locked||mapState.hover,keep=new Set([key]);
  for(const e of mapState.edges){
    const bright=!key||e.from===key||e.to===key;
    e.group.classList.toggle('faded',!bright);
    e.group.classList.toggle('lit',!!key&&bright);
    if(bright){keep.add(e.from);keep.add(e.to)}
  }
  for(const [id,el] of mapState.buttons){
    el.classList.toggle('active',key===id);
    el.classList.toggle('faded',!!key&&!keep.has(id));
    el.setAttribute('aria-pressed',String(id===mapState.locked));
  }
  const focus=mapState.buttons.get(key),bad=mapState.stations.filter(m=>!healthy(m));
  const hint=$('#map-hint');
  hint.classList.toggle('attention',!focus&&!!bad.length);
  if(focus){
    const names=[...keep].slice(1).map(id=>mapState.buttons.get(id).title);
    write(hint,focus.title+' · '+focus.dataset.detail+' · '+(names.join('、')||'暂无分配'));
  }else{
    const missing=state.routes.filter(r=>r.enabled&&!routeInfo(r,mapState.stations).live.length);
    const issues=bad.map(m=>m.name+' '+machineState(m));
    if(missing.length)issues.push(missing.length+' 个节点无健康机器');
    hint.classList.toggle('attention',!!issues.length);
    write(hint,issues.join(' · ')||(mapState.stations.length?'已分配的代理机器全部正常':'暂无部署'));
  }
  $('#unlock-line').hidden=!mapState.locked;
}
function unlockLines(){
  mapState.locked=mapState.hover='';
  highlightLines();
}
$('#rate-smooth').onclick=()=>{smoothRate=!smoothRate;try{localStorage.setItem(SMOOTH_KEY,smoothRate?'1':'0')}catch{}paintSmoothToggle();paintRate();if(samples.length)figure('#current-rate',rateText(shownRate(samples.at(-1).value),true))};
paintSmoothToggle();
$('#unlock-line').onclick=unlockLines;
write($('#map-toggle'),mapState.matrix?'线路':'矩阵');
$('#map-toggle').onclick=()=>{
  mapState.matrix=!mapState.matrix;
  try{localStorage.setItem(MAP_VIEW_KEY,mapState.matrix?'matrix':'lines')}catch{}
  write($('#map-toggle'),mapState.matrix?'线路':'矩阵');
  renderRouteMap(state.dashboard.machines||[]);
};
function layoutLinks(){
  const svg=mapHost.querySelector('.wires');
  if(!svg||!svg.clientWidth)return;
  const rect=svg.getBoundingClientRect(),w=rect.width;
  const centers=new Map();
  for(const [key,el] of mapState.buttons){
    const b=el.getBoundingClientRect();
    centers.set(key,b.top+b.height/2-rect.top);
  }
  for(const e of mapState.edges){
    const y=centers.get(e.from)+e.start,end=centers.get(e.to)+e.end;
    const path=`M4 ${y} C${w*.5} ${y} ${w*.5} ${end} ${w-4} ${end}`;
    e.path.setAttribute('d',path);
    e.first.setAttribute('cy',y);
    e.last.setAttribute('cx',w-4);
    e.last.setAttribute('cy',end);
  }
}
new ResizeObserver(layoutLinks).observe(mapHost);
// Display order only: the saved node and machine order is untouched. A few barycenter sweeps place each
// node beside the machines it runs on (and each machine beside its nodes), keeping the order with the
// fewest crossings; disabled nodes stay at the bottom.
function untangle(routes,stations){
  const edges=[];routes.forEach((r,i)=>stations.forEach((m,j)=>{if(m.routeIds.includes(r.id))edges.push([r,m])}));
  const crossings=(L,R)=>{const li=new Map(L.map((x,i)=>[x,i])),ri=new Map(R.map((x,i)=>[x,i]));let n=0;for(let a=0;a<edges.length;a++)for(let b=a+1;b<edges.length;b++){const d1=li.get(edges[a][0])-li.get(edges[b][0]),d2=ri.get(edges[a][1])-ri.get(edges[b][1]);if(d1*d2<0)n++}return n};
  const sweep=(items,other,linked,pin=()=>0)=>{const at=new Map(other.map((x,i)=>[x,i])),base=new Map(items.map((x,i)=>[x,i]));const key=x=>{const ns=linked(x).map(y=>at.get(y));return ns.length?ns.reduce((a,b)=>a+b,0)/ns.length:Infinity};return[...items].sort((a,b)=>pin(a)-pin(b)||key(a)-key(b)||base.get(a)-base.get(b))};
  const ofRoute=r=>stations.filter(m=>m.routeIds.includes(r.id)),ofStation=m=>routes.filter(r=>m.routeIds.includes(r.id)),off=r=>r.enabled?0:1;
  let L=[...routes].sort((a,b)=>off(a)-off(b)),R=[...stations],best={L,R,n:crossings(L,R)};
  for(let k=0;k<4&&best.n;k++){
    L=sweep(L,R,ofRoute,off);R=sweep(R,L,ofStation);
    const n=crossings(L,R);if(n<best.n)best={L,R,n};
  }
  // Then swap neighbours while that still removes crossings (disabled nodes keep their place at the bottom).
  for(let pass=0,better=true;better&&best.n&&pass<6;pass++){
    better=false;
    for(const side of ['L','R'])for(let i=0;i+1<best[side].length;i++){
      const list=[...best[side]];if(side==='L'&&off(list[i])!==off(list[i+1]))continue;
      [list[i],list[i+1]]=[list[i+1],list[i]];
      const next=side==='L'?{L:list,R:best.R}:{L:best.L,R:list},n=crossings(next.L,next.R);
      if(n<best.n){best={...next,n};better=true}
    }
  }
  return best;
}
const DENSE_LINKS=24;
function buildLinks(allRoutes,allStations){
  const {L:routes,R:stations}=untangle(allRoutes,allStations);
  mapHost.innerHTML='<div class="topology"><div class="lane"></div><div class="wire-box"><svg class="wires" aria-hidden="true"></svg></div><div class="lane"></div></div>';
  const [left,right]=mapHost.querySelectorAll('.lane'),svg=mapHost.querySelector('.wires');
  for(const m of stations)right.append(endpoint('m:'+m.id,m.name,''));
  const offset=(index,count)=>(index-(count-1)/2)*Math.min(9,32/count);
  for(const r of routes){
    const from='r:'+r.id,button=endpoint(from,r.name,'/'+r.alias);
    button.insertAdjacentHTML('afterbegin',lineBadge(r));
    left.append(button);
    const serving=stations.filter(m=>m.routeIds.includes(r.id));
    serving.forEach((m,i)=>{
      const to='m:'+m.id,ids=routes.filter(x=>m.routeIds.includes(x.id));
      const group=document.createElementNS('http://www.w3.org/2000/svg','g');
      group.innerHTML='<path/><circle cx="4" r="3"/><circle r="3"/>';
      group.setAttribute('style',lineStyle(r));
      const [path,first,last]=group.children;
      mapState.edges.push({from,to,group,path,first,last,
        start:offset(i,serving.length),end:offset(ids.indexOf(r),ids.length)});
      svg.append(group);
    });
  }
  // With many links the idle ones fade away so the links carrying playback stand out.
  svg.classList.toggle('dense',mapState.edges.length>=DENSE_LINKS);
  layoutLinks();
}
const LINK_HOLD_MS=12_000;
function updateLinks(routes,stations,info){
  const reports=new Map();
  for(const m of stations){
    const key='m:'+m.id,el=mapState.buttons.get(key),ok=healthy(m),label=machineState(m);
    el.classList.toggle('bad',!ok);
    write(el.querySelector('small'),label);
    write(el.lastElementChild,ok&&m.telemetry?rateText(m.telemetry.perf?.currentMbps,true):'—');
    el.dataset.detail=label+' · '+el.lastElementChild.textContent;
    reports.set(key,{ok,nodes:new Map((m.telemetry?.nodes||[]).map(n=>['r:'+n.id,n]))});
  }
  routes.forEach((r,i)=>{
    const el=mapState.buttons.get('r:'+r.id),d=info[i];
    el.classList.toggle('attention',d.warning);
    el.classList.toggle('off',!r.enabled);
    write(el.lastElementChild,!r.enabled||!d.live.length?d.label:d.active+' 个连接');
    el.dataset.detail=d.label+' · 本月 '+bytes(d.month);
  });
  for(const e of mapState.edges){
    const {ok,nodes}=reports.get(e.to);
    const off=mapState.buttons.get(e.from).classList.contains('off');
    const n=off||!ok?null:nodes.get(e.from),v=n?.currentMbps||0,now=Date.now();
    e.group.classList.toggle('bad',!ok);
    e.group.classList.toggle('off',off);
    // A player that has filled its buffer pauses downloading for seconds at a time, so the rate alone
    // makes a link blink while someone is watching. A link stays lit while it has a connection and for
    // a short hold after its last traffic; width still follows the rate.
    if(n&&(v>0||Number(n.active)>0))e.busyAt=now;
    const busy=!!n&&now-(e.busyAt||0)<LINK_HOLD_MS;
    e.group.classList.toggle('busy',busy);
    e.group.classList.toggle('idle',!busy&&ok&&!off);
    e.path.style.strokeWidth=off||!ok?'1.5':busy?Math.min(4,2.4+v/25).toFixed(2):'1.5';
    e.path.style.opacity=off||!ok||busy?'.95':'.4';
  }
}

// Dense deployments can be inspected as station columns without exposing origins in the graph.
function buildMatrix(routes,stations){
  mapHost.style.setProperty('--stations',Math.max(1,stations.length));
  const head=`<div class="rm-row rm-header"><span class="rm-head">线路</span><div class="rm-grid">${stations.map(m=>`<span class="rm-label" title="${escapeHtml(m.name)}">${escapeHtml(m.name)}</span>`).join('')||'<span>暂无部署</span>'}<span></span></div><span class="rm-head">源站</span><span class="rm-head r">本月</span></div>`;
  mapHost.innerHTML=head+routes.map(r=>`<div class="rm-row">
    <div class="rm-name">${lineBadge(r)}<div><b>${escapeHtml(r.name)}</b><small>/${escapeHtml(r.alias)}</small></div></div>
    <div class="rm-track${r.enabled?'':' off'}" style="${lineStyle(r)}"><span class="rm-rail"></span><div class="rm-grid">
      ${stations.map((m,i)=>`<span class="rm-cell">${r.enabled&&m.routeIds.includes(r.id)?`<i class="rm-dot" data-index="${i}"></i>`:''}</span>`).join('')||'<span></span>'}
      <span class="rm-cell"><i class="rm-end"></i></span></div></div>
    <div class="rm-origin" title="${escapeHtml(originHost(r))}">${escapeHtml(originHost(r))}</div>
    <div class="rm-stat"><b></b><small></small></div></div>`).join('');
}
function renderRouteMap(machines){
  const routes=state.routes,stations=machines.filter(m=>routes.some(r=>m.routeIds?.includes(r.id)));
  mapState.stations=stations;
  const signature=JSON.stringify([mapState.matrix,routes.map(r=>[r.id,r.alias,r.name,r.enabled,originHost(r)]),stations.map(m=>[m.id,m.name,m.routeIds])]);
  if(signature!==mapState.signature){
    mapState.signature=signature;
    mapState.edges=[];mapState.buttons.clear();mapState.hover='';
    if(!routes.length)mapHost.innerHTML='<div class="empty-state">还没有节点。新增一个节点后即可查看线路。</div>';
    else if(mapState.matrix)buildMatrix(routes,stations);
    else buildLinks(routes,stations);
    if(!mapState.buttons.has(mapState.locked))mapState.locked='';
  }
  const info=routes.map(r=>routeInfo(r,stations));
  if(mapState.matrix){
    mapHost.querySelectorAll('.rm-label').forEach((el,i)=>el.classList.toggle('down',!healthy(stations[i])));
    mapHost.querySelectorAll('.rm-dot').forEach(el=>{
      const m=stations[el.dataset.index];
      el.classList.toggle('down',!healthy(m));
      el.title=m.name+' · '+machineState(m);
    });
    mapHost.querySelectorAll('.rm-stat').forEach((el,i)=>{
      write(el.firstElementChild,bytes(info[i].month));
      write(el.lastElementChild,info[i].active?info[i].active+' 个连接':info[i].label);
    });
  }else if(routes.length)updateLinks(routes,stations,info);
  highlightLines();
}


function renderPresets(){const host=$('#profile-presets');if(!host)return;host.innerHTML=UA_PRESETS.map((p,i)=>`<button type="button" class="preset-chip" data-i="${i}">${escapeHtml(p.name)}</button>`).join('');host.querySelectorAll('.preset-chip').forEach(chip=>chip.onclick=()=>applyPreset(UA_PRESETS[+chip.dataset.i]))}
function applyPreset(p){if(p.clear){$('#profile-enabled').checked=false;for(const id of ['#profile-ua','#profile-client','#profile-device'])setValue(id,'')}else{$('#profile-enabled').checked=true;setValue('#profile-ua',p.userAgent||'');setValue('#profile-client',p.client||'');setValue('#profile-device',p.deviceName||'')}markActivePreset()}
function markActivePreset(){const ua=value('#profile-ua'),host=$('#profile-presets');if(!host)return;host.querySelectorAll('.preset-chip').forEach(chip=>{const p=UA_PRESETS[+chip.dataset.i];chip.classList.toggle('active',!p.clear&&!!ua&&p.userAgent===ua)})}
async function testConnection(route,row){const btn=row.querySelector('.test-node');btn.disabled=true;btn.classList.remove('good','warn','bad');btn.textContent='测试中…';try{const d=await call(`/diagnostics/${route.id}`);const p=(d.main||[])[0]||{},lat=Number(p.latencyMs),cls=!p.online?'bad':lat<300?'good':lat<800?'warn':'bad';btn.classList.add(cls);btn.textContent=p.online?(isFinite(lat)?lat+' ms':'在线'):'失败';toast(p.online?`${route.name} 在线 · ${isFinite(lat)?lat+' ms':'—'} · HTTP ${p.status||'—'}${p.embyVersion?` · Emby ${p.embyVersion}`:''}`:`${route.name} 连接失败${p.error?' · '+p.error:''}`,!p.online)}catch(e){btn.classList.add('bad');btn.textContent='失败';toast(e.message,true)}finally{btn.disabled=false}}
function credentialText(route,data){const origin=String(data.publicBaseUrl||location.origin).replace(/\/$/,'');const full=`${origin}${data.clientPath}`;return data.accessKey?`客户端服务器地址（复制这一整行）\n${full}\n\n地址保护码（已经包含在上面的地址中，无需单独填写）\n${data.accessKey}\n\n在 Emby 客户端添加服务器时，只需粘贴完整服务器地址。`:`客户端服务器地址（复制这一整行）\n${full}\n\n此节点没有启用连接密码，知道地址的人都可以访问。`}

const pop=$('#row-pop');
let anchor=null;
function dismissRowMenu(focus=false){
  if(!anchor)return;
  const prev=anchor;
  anchor=null;
  prev.setAttribute('aria-expanded','false');
  pop.hidden=true;
  pop.replaceChildren();
  if(focus&&prev.isConnected)prev.focus({preventScroll:true});
}
function placeRowMenu(){
  if(!anchor)return;
  const r=anchor.getBoundingClientRect(),w=pop.offsetWidth,h=pop.offsetHeight;
  const lower=$('#bottom-nav').getBoundingClientRect().top||innerHeight;
  if(!anchor.isConnected||r.bottom<$('.topbar').offsetHeight||r.top>lower)return dismissRowMenu();
  const top=r.bottom+h+10<=lower?r.bottom+5:r.top-5-h;
  pop.style.left=Math.max(8,Math.min(innerWidth-w-8,r.right-w))+'px';
  pop.style.top=Math.max(8,Math.min(lower-h-8,top))+'px';
}
function menuOption(name,label,run){
  const item=document.createElement('button');
  item.className=name;
  item.setAttribute('role','menuitem');
  item.textContent=label;
  item.onclick=async()=>{
    dismissRowMenu(true);
    try{await run()}catch(e){toast(e.message,true)}
  };
  pop.append(item);
  return item;
}
const hostOf=url=>String(url).replace(/^https:\/\//,'');
// 复制 copies the default address; this menu offers every other one the node answers on.
async function openAddressMenu(b,r){
  if(anchor===b)return dismissRowMenu(true);
  dismissRowMenu();
  const d=await nodeAccess(r);if(!b.isConnected)return;
  anchor=b;
  b.setAttribute('aria-expanded','true');
  (d.entries||[]).forEach((entry,i)=>{
    const item=menuOption('addr-option',hostOf(entry.url),async()=>{await navigator.clipboard.writeText(entry.url.replace(/\/$/,'')+d.clientPath);toast(`已复制 ${hostOf(entry.url)} 的地址`)});
    const note=document.createElement('small');note.textContent=entry.name+(i?'':'，默认');item.append(note);
  });
  pop.hidden=false;
  placeRowMenu();
  pop.firstElementChild?.focus({preventScroll:true});
}
function openRowMenu(b,r){
  if(anchor===b)return dismissRowMenu(true);
  dismissRowMenu();
  anchor=b;
  b.setAttribute('aria-expanded','true');
  const option=menuOption;
  option('edit-node','编辑节点',()=>openDrawer(r));
  option('show-address','显示完整地址',()=>revealAddress(b.closest('tr'),r));
  option('toggle-node',r.enabled?'停用节点':'启用节点',async()=>{
    if(!r.enabled||await confirmAction(`确认停用“${r.name}”？客户端将无法通过该节点连接。`))await patchRoute(r,{enabled:!r.enabled});
  });
  if(r.accessMode!=='alias_only')option('rotate-node','更换密码',async()=>{
    if(!await confirmAction('更换连接密码后，所有使用旧地址的客户端会立即失效。确认继续吗？'))return;
    const custom=await askConnectionKey();
    if(custom===null)return;
    const x=await call(`/routes/${r.id}/rotate-key`,{method:'POST',body:JSON.stringify({accessKey:custom})});
    maskAddresses();
    showSecret(credentialText(r,x));
  });
  if(r.reminderDays)option('reminder-node','已保号',async()=>{
    await call(`/routes/${r.id}/reminder-complete`,{method:'POST',body:'{}'});
    toast('维护提醒周期已重新开始');
    await refreshAll();
  });
  option('delete-node danger','删除节点',async()=>{
    if(!await confirmAction(`确认删除“${r.name}”？`))return;
    await call(`/routes/${r.id}`,{method:'DELETE'});
    toast('节点已删除');
    await refreshAll();
  });
  pop.hidden=false;
  placeRowMenu();
  pop.firstElementChild?.focus({preventScroll:true});
}
for(const type of ['pointerdown','focusin'])document.addEventListener(type,e=>{
  if(anchor&&!pop.contains(e.target)&&!anchor.contains(e.target))dismissRowMenu();
});
document.addEventListener('keydown',e=>{
  if(anchor){
    if(e.key==='Escape'){e.preventDefault();dismissRowMenu(true);return}
    if(e.key==='Tab'){dismissRowMenu(true);return}
    const list=[...pop.querySelectorAll('button:not(:disabled)')],i=list.indexOf(document.activeElement);
    const j={ArrowDown:(i+1)%list.length,ArrowUp:(i+list.length-1)%list.length,Home:0,End:list.length-1}[e.key];
    if(Number.isInteger(j)){e.preventDefault();list[j].focus()}
  }else if(e.key==='Escape'&&!document.querySelector('dialog[open]')&&!$('#icon-modal').classList.contains('hidden')){e.preventDefault();$('#icon-modal').classList.add('hidden');
  }else if(e.key==='Escape'&&!document.querySelector('dialog[open]')){
    // Close the topmost layer first: modals sit above the drawer, the drawer above the page.
    const modal=['#agent-modal','#import-modal','#modal'].find(id=>!$(id).classList.contains('hidden'));
    if(modal){e.preventDefault();if(modal==='#agent-modal')closeAgentModal();else $(modal).classList.add('hidden')}
    else if(!$('#node-drawer').classList.contains('hidden')){e.preventDefault();closeDrawer()}
    else if(!$('#mobile-menu').classList.contains('hidden'))closeMenu();
    else if(state.page==='dashboard'&&mapState.locked)unlockLines();
  }
});
window.addEventListener('scroll',placeRowMenu,true);
window.addEventListener('resize',placeRowMenu);
function confirmAction(message,input=false){
  const dialog=$('#action-dialog'),field=$('#action-input');
  write($('#action-description'),message);
  write($('#action-title'),input?'更换连接密码':'确认操作');
  field.hidden=!input;
  field.disabled=!input;
  field.value='';
  dialog.returnValue='';
  dialog.showModal();
  (input?field:$('#action-cancel')).focus();
  return new Promise(resolve=>{
    dialog.onclose=()=>{
      const ok=dialog.returnValue==='ok';
      const result=input?(ok?field.value:null):ok;
      field.value='';
      resolve(result);
    };
  });
}
function askConnectionKey(){
  return confirmAction('输入新的连接密码（8–64 位字母、数字、下划线或连字符）。留空将安全随机生成。',true);
}
function maskAddress(el){
  clearTimeout(el.maskTimer);
  el.dataset.shown='';
  write(el,ADDR_MASK);
  el.parentElement.classList.remove('shown');el.parentElement.hidden=true;
  el.nextElementSibling.setAttribute('aria-pressed','false');
}
function maskAddresses(){
  $$('.addr-text').forEach(maskAddress);
}
async function revealAddress(row,route){
  const el=row.querySelector('.addr-text');
  if(el.dataset.shown)return maskAddress(el);
  el.dataset.shown='pending';el.parentElement.hidden=false;
  write(el,'加载中…');
  try{
    const url=await nodeUrl(route);
    if(!el.isConnected||!el.dataset.shown||document.hidden||state.page!=='nodes')return;
    write(el,url);
    el.dataset.shown='1';
    el.parentElement.classList.add('shown');
    el.nextElementSibling.setAttribute('aria-pressed','true');
    el.maskTimer=setTimeout(()=>maskAddress(el),15000);
  }catch(e){maskAddress(el);toast(e.message,true)}
}
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){dismissRowMenu();maskAddresses()}
});


$('#action-cancel').onclick=()=>$('#action-dialog').close();
async function viewCredentials(route){try{const data=await call(`/routes/${route.id}/credentials`);if(!data.available){if(!await confirmAction('这个节点由旧版本创建，当时没有保存可恢复的连接密码。是否现在更换密码？更换后旧客户端地址会立即失效。'))return;const custom=await askConnectionKey();if(custom===null)return;const rotated=await call(`/routes/${route.id}/rotate-key`,{method:'POST',body:JSON.stringify({accessKey:custom})});showSecret(credentialText(route,rotated));return}showSecret(credentialText(route,data))}catch(e){toast(e.message,true)}}
const ADDR_MASK='••••••••••••••••••';
async function nodeAccess(r){const d=await call(`/routes/${r.id}/credentials`);if(!d.available)throw new Error('该节点由旧版本创建，未保存可恢复的地址，请先“更换密码”。');return d}
async function nodeUrl(r){const d=await nodeAccess(r);return String(d.publicBaseUrl||location.origin).replace(/\/$/,'')+d.clientPath}
// Only what differs from the normal case gets a word: a node that is on, key-protected and plain says nothing.
function statusPills(r){const pills=[];if(r.accessMode!=='key')pills.push('<span class="pill warn" title="知道短路径即可访问">无连接密码</span>');if(r.clientProfile&&r.clientProfile.enabled)pills.push(`<span class="pill disguise">兼容头${r.clientProfile.client?'：'+escapeHtml(r.clientProfile.client):''}</span>`);if(r.mediaDirect)pills.push('<span class="pill info">视频直连</span>');if(r.streamRewrite&&r.streamRewrite.enabled)pills.push('<span class="pill split">分离推流</span>');const dn=state.dashboard&&state.dashboard.nodes&&state.dashboard.nodes.find(n=>n.id===r.id);if(dn&&dn.suspicious)pills.push(`<span class="pill danger" title="30 天内不同设备 ${dn.distinctDevices} 超过阈值（动态 IP 不计入）">疑似被分发</span>`);return pills.concat((r.tags||[]).map(t=>`<span class="tag">${escapeHtml(t)}</span>`)).join('')}
const EYE_SVG='<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>';
function routeMatches(r,q){if(!q)return true;const hay=`${r.name} ${r.alias} ${(r.tags||[]).join(' ')}`.toLowerCase();return hay.includes(q)}
let dragRouteId=null;
async function persistOrder(){
  const updates=state.routes.map((route,index)=>({route,order:(index+1)*10})).filter(item=>Number(item.route.sortOrder)!==item.order);
  if(!updates.length)return;
  try{
    for(const {route,order} of updates){await call(`/routes/${route.id}`,{method:'PATCH',body:JSON.stringify({sortOrder:order})});route.sortOrder=order}
    toast('排序已保存');
  }catch(error){toast(error.message,true);await refreshAll()}
}
function bindRowDrag(row,route){
  const handle=row.querySelector('.drag-handle');
  if(!handle||!handle.getAttribute('draggable'))return;
  handle.addEventListener('dragstart',event=>{dragRouteId=route.id;row.classList.add('dragging');event.dataTransfer.effectAllowed='move';try{event.dataTransfer.setData('text/plain',route.id)}catch{}});
  handle.addEventListener('dragend',()=>{dragRouteId=null;row.classList.remove('dragging');$$('.drop-above,.drop-below').forEach(el=>el.classList.remove('drop-above','drop-below'))});
  row.addEventListener('dragover',event=>{
    if(!dragRouteId||dragRouteId===route.id)return;
    event.preventDefault();event.dataTransfer.dropEffect='move';
    const box=row.getBoundingClientRect(),after=event.clientY>box.top+box.height/2;
    row.classList.toggle('drop-below',after);row.classList.toggle('drop-above',!after);
  });
  row.addEventListener('dragleave',()=>row.classList.remove('drop-above','drop-below'));
  row.addEventListener('drop',event=>{
    if(!dragRouteId||dragRouteId===route.id)return;
    event.preventDefault();
    const box=row.getBoundingClientRect(),after=event.clientY>box.top+box.height/2;
    const from=state.routes.findIndex(item=>item.id===dragRouteId);
    if(from<0)return;
    const [moved]=state.routes.splice(from,1);
    let to=state.routes.findIndex(item=>item.id===route.id);
    if(to<0)to=state.routes.length-1;
    state.routes.splice(after?to+1:to,0,moved);
    dragRouteId=null;
    renderRoutes();
    persistOrder();
  });
}
function renderRoutes(){
  dismissRowMenu();
  const q=(($('#node-search')||{}).value||'').trim().toLowerCase();
  const visible=state.routes.filter(r=>routeMatches(r,q));
  const body=$('#node-rows'),empty=$('#node-empty'),count=$('#node-count');
  if(count)count.innerHTML=state.routes.length?(q?`<b>${visible.length}</b> / ${state.routes.length} 个`:`${state.routes.length} 个`):'';
  body.innerHTML=visible.map(r=>`<tr data-id="${r.id}">
    <td><div class="cell-name"><span class="drag-handle" title="${q?'搜索时无法拖动排序':'拖动调整顺序'}" ${q?'':'draggable="true"'}><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg></span><button class="star ${r.favorite?'on':''}" title="置顶">${r.favorite?'★':'☆'}</button>${lineBadge(r)}<div style="min-width:0"><button class="text-btn edit-node">${escapeHtml(r.name)}</button><span class="node-path">/${escapeHtml(r.alias)}/${r.accessMode==='key'?'••••••/':''}</span><div class="cell-addr" hidden><code class="addr-text">${ADDR_MASK}</code><button class="icon-btn addr-reveal" aria-pressed="false" aria-label="隐藏完整地址" title="隐藏完整地址">${EYE_SVG}</button></div></div></div></td>
    <td class="cell-rate"><b></b><small></small></td>
    <td class="cell-month"><span></span><div class="progress" hidden><i></i></div></td>
    <td><span class="deployment-state"></span><div class="cell-pills">${statusPills(r)}</div></td>
    <td class="cell-lines${r.upstreams.length===1&&!r.speedLimitMbps&&!r.priority?' plain':''}">${r.upstreams.length} 条上游<br><small class="muted">${r.speedLimitMbps?`限速 ${r.speedLimitMbps} Mbps`:'不限速'}${r.priority?' · 优先':''}</small></td>
    <td><div class="row-actions">
      <button class="btn addr-copy"><svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V3H5a2 2 0 0 0-2 2v10h2"/></svg>复制</button>${r.addressCount>1?`<button class="icon-btn addr-more" aria-label="选择要复制的地址" title="选择要复制的地址" aria-expanded="false" aria-haspopup="menu" aria-controls="row-pop"><svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5"/></svg></button>`:''}
      <button class="btn ghost test-node">测试</button>
      <button class="icon-btn more-node" aria-label="更多节点操作" aria-expanded="false" aria-haspopup="menu" aria-controls="row-pop">•••</button>
    </div></td>
  </tr>`).join('');
  empty.innerHTML=state.routes.length?(visible.length?'':'<div class="empty-state"><h3>没有匹配的节点</h3></div>'):'<div class="empty-state"><h3>还没有节点</h3><p>填写名称、短路径和上游地址即可创建</p><button class="btn primary add-node">新增节点</button></div>';
  empty.querySelectorAll('.add-node').forEach(b=>b.onclick=()=>openDrawer());
  body.querySelectorAll('tr').forEach(row=>{const r=state.routes.find(x=>x.id===row.dataset.id);if(!r)return;
    bindRowDrag(row,r);row.querySelector('.test-node').onclick=()=>testConnection(r,row);
    row.querySelector('.addr-copy').onclick=async()=>{try{await navigator.clipboard.writeText(await nodeUrl(r));toast('客户端地址已复制')}catch(e){toast(e.message,true)}};
    const more=row.querySelector('.addr-more');if(more)more.onclick=()=>openAddressMenu(more,r).catch(e=>toast(e.message,true));
    row.querySelector('.addr-reveal').onclick=()=>revealAddress(row,r);
    row.querySelector('.more-node').onclick=e=>openRowMenu(e.currentTarget,r);
    row.querySelector('.star').onclick=()=>patchRoute(r,{favorite:!r.favorite});
    row.querySelector('.edit-node').onclick=()=>openDrawer(r);
  });
  if(state.dashboard)updateDeployment();
}
async function patchRoute(route,data){try{await call(`/routes/${route.id}`,{method:'PATCH',body:JSON.stringify(data)});await refreshAll()}catch(e){toast(e.message,true)}}

// Route metadata changes on refresh. During streaming, only patch the metric cells; rows are keyed by
// node id so a header sort can reorder them without rebuilding (and without losing hover state).
let trafficRoutes=[];
const trafficSort={key:'',dir:-1};
const trafficKeys={requests:m=>m.requests||0,playback:m=>m.playbackRequests||0,total:m=>m.bytesOut||0,month:m=>m.monthBytes||0,ttfb:m=>m.ttfbSamples?m.ttfbP50:Infinity,errors:m=>m.errors||0};
function renderTraffic(data){
  const table=$('#traffic-table');
  if(trafficRoutes.length!==state.routes.length||state.routes.some((r,i)=>r!==trafficRoutes[i])){
    trafficRoutes=state.routes.slice();
    table.innerHTML=state.routes.map(r=>`<tr data-id="${escapeHtml(r.id)}">
      <td><div class="cell-name">${lineBadge(r)}<div style="min-width:0"><strong>${escapeHtml(r.name)}</strong><span class="node-path">/${escapeHtml(r.alias)}/</span></div><button class="row-more" type="button" aria-expanded="false" aria-label="${escapeHtml(r.name)}的详细数据"></button></div></td>
      <td data-l="请求"></td><td data-l="播放请求"></td><td data-l="总流量"><span></span><div class="node-share" style="${lineStyle(r)}"><i></i></div></td>
      <td class="month-cell"><span></span><div class="progress"><i></i></div><div class="node-share" style="${lineStyle(r)}"><i></i></div></td>
      <td data-l="限速"></td><td data-l="起播" class="perf-cell"></td><td data-l="峰值"></td><td data-l="均速"></td><td data-l="错误" class="err-cell"></td></tr>`).join('');
    for(const tr of table.rows)tr.querySelector('.row-more').onclick=e=>e.currentTarget.setAttribute('aria-expanded',String(tr.classList.toggle('open')));
  }
  const most=Math.max(1,...data.nodes.map(x=>x.bytesOut||0)),mostMonth=Math.max(1,...data.nodes.map(x=>x.monthBytes||0)),metrics=new Map(data.nodes.map(x=>[x.id,x])),rows=new Map([...table.rows].map(tr=>[tr.dataset.id,tr]));
  state.routes.forEach(r=>{
    const cells=rows.get(r.id).cells,m=metrics.get(r.id)||{},quota=m.quotaBytes||0;
    const ratio=quota?Math.min(100,(m.monthBytes||0)/quota*100):0;
    write(cells[1],Number(m.requests||0).toLocaleString());
    write(cells[2],Number(m.playbackRequests||0).toLocaleString());
    write(cells[3].firstElementChild,bytes(m.bytesOut));cells[3].querySelector('i').style.width=100*(m.bytesOut||0)/most+'%';
    write(cells[4].firstElementChild,bytes(m.monthBytes)+' / '+(quota?bytes(quota):'不限额'));
    // An unlimited node has nothing to fill, so it shows no empty track.
    const progress=cells[4].querySelector('.progress'),meter=progress.firstElementChild;
    progress.hidden=!quota;cells[4].lastElementChild.hidden=!!quota;cells[4].lastElementChild.firstElementChild.style.width=100*(m.monthBytes||0)/mostMonth+'%';
    meter.className=ratio>85?'danger':ratio>50?'warn':'';
    meter.style.width=ratio+'%';
    write(cells[5],m.speedLimitMbps?m.speedLimitMbps+' Mbps':'不限速');
    write(cells[6],m.ttfbSamples?msText(m.ttfbP50):'—');write(cells[7],rateText(m.peakMbps));write(cells[8],rateText(m.avgMbps));
    cells[6].title=m.phaseSamples?`起播拆分 P50：连上游 ${msText(m.connectP50)} · 等 Emby 响应 ${msText(m.waitP50)} · 首个数据块 ${msText(m.firstP50)}；预热命中 ${m.warmRate}%`:'';
    write(cells[9],Number(m.errors||0).toLocaleString());
    cells[9].classList.toggle('bad',(m.errors||0)>0);
  });
  const order=trafficSort.key?state.routes.slice().sort((a,b)=>{const f=trafficKeys[trafficSort.key],x=f(metrics.get(a.id)||{}),y=f(metrics.get(b.id)||{});return x===y?0:(x<y?-1:1)*-trafficSort.dir}):state.routes;
  if(order.some((r,i)=>table.rows[i].dataset.id!==r.id))for(const r of order)table.append(rows.get(r.id));
}
// Header click: largest first, then smallest first, then back to the configured order.
$$('.traffic-sheet .sort').forEach(btn=>btn.onclick=()=>{
  const key=btn.dataset.sort;
  if(trafficSort.key!==key){trafficSort.key=key;trafficSort.dir=key==='ttfb'?1:-1}
  else if(trafficSort.dir===(key==='ttfb'?1:-1))trafficSort.dir*=-1;
  else trafficSort.key='';
  $$('.traffic-sheet .sort').forEach(b=>{const on=b.dataset.sort===trafficSort.key;b.classList.toggle('on',on);b.dataset.dir=on?(trafficSort.dir<0?'desc':'asc'):'';b.closest('th').setAttribute('aria-sort',on?(trafficSort.dir<0?'descending':'ascending'):'none')});
  if(state.dashboard)renderTraffic(state.dashboard);
});

function fillDiagnosticNodes(){const select=$('#diag-node'),current=select.value;select.innerHTML=state.routes.map(r=>`<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('')+(state.routes.length>1?`<option value="__all">全部节点（${state.routes.length} 个）</option>`:'');if(current==='__all'&&state.routes.length>1)select.value=current;if(state.routes.some(r=>r.id===current))select.value=current}
// One summary line for the upstream runtime; the per-line pills stay one click away.
let runtimeOpen=false;
async function loadRuntime(){
  const d=await call('/diagnostics'),host=$('#diag-runtime');
  const items=d.nodes.flatMap(n=>n.upstreams.map((u,i)=>({n,u,i,state:u.circuitOpen?'熔断':u.lastError?'异常':'就绪'})));
  if(!items.length){host.innerHTML='';return}
  const count=k=>items.filter(x=>x.state===k).length,ready=count('就绪'),allOk=ready===items.length;
  const text=allOk?`全部 ${items.length} 条线路就绪`:['就绪','熔断','异常'].filter(count).map(k=>`${count(k)} ${k}`).join(' · ');
  host.innerHTML=`<button type="button" class="runtime-summary ${allOk?'good':'warn'}" aria-expanded="${runtimeOpen}"><i></i><span>上游线路</span><b>${text}</b><small>${runtimeOpen?'收起明细':'查看明细'}</small></button><div class="runtime-pills"${runtimeOpen?'':' hidden'}>${items.map(({n,u,i,state})=>`<span class="pill ${state==='就绪'?'on':'warn'}">${escapeHtml(n.alias)} · 线路 ${i+1} · ${state==='异常'?escapeHtml(u.lastError):state}</span>`).join('')}</div>`;
  host.querySelector('.runtime-summary').onclick=()=>{runtimeOpen=!runtimeOpen;const b=host.querySelector('.runtime-summary');b.setAttribute('aria-expanded',runtimeOpen);host.querySelector('.runtime-pills').hidden=!runtimeOpen;write(b.querySelector('small'),runtimeOpen?'收起明细':'查看明细')};
}
$('#refresh-access').onclick=loadAccess;
$('#add-channel').onclick=async()=>{if(!state.editing)return toast('请先保存节点，再添加分发通道',true);const route=state.routes.find(r=>r.id===state.editing);if(!route)return;try{await call(`/routes/${route.id}/channels`,{method:'POST',body:JSON.stringify({label:value('#channel-label').trim()})});setValue('#channel-label','');await renderChannels(route);toast('分发通道已添加')}catch(e){toast(e.message,true)}};
// Diagnostics: one node gives the full cards; 「全部节点」 probes every node two at a time (each probe is
// a light /System/Info/Public request per upstream) and fills a summary table as results arrive.
const DIAG_CONCURRENCY=2;let diagSummary='';
const latClass=(online,lat)=>!online?'bad':lat<300?'good':lat<800?'warn':'bad';
const latBar=(online,lat)=>isFinite(lat)&&online?`<i class="lat-bar"><i style="width:${Math.max(4,Math.min(100,lat/15)).toFixed(0)}%"></i></i>`:'';
function diagText(d){const line=(label,x)=>`${label} ${x.online?'在线':'失败'} · HTTP ${x.status||'—'} · ${isFinite(Number(x.latencyMs))?x.latencyMs+' ms':'—'}${x.tls?` · TLS ${x.tls.authorized?'有效':'未验证'}${x.tls.validTo?'（到期 '+x.tls.validTo+'）':''}`:''}${x.error?' · '+x.error:''}`;return[`■ ${d.node.name} /${d.node.alias||''}/`,...(d.main||[]).map((x,i)=>line(`  主回源 ${i+1}:`,x)),...(d.stream||[]).map((x,i)=>line(`  推流域名 ${i+1}:`,x))].join('\n')}
function diagCards(d){const section=(title,list)=>`<article class="panel diag-card"><span class="eyebrow">${title}</span><h3>${escapeHtml(d.node.name)}</h3>${(list||[]).map(x=>{const lat=Number(x.latencyMs);return`<div class="diag-line"><span>连接状态</span><b class="${x.online?'good':'bad'}">${x.online?'在线':'失败'}</b></div><div class="diag-line"><span>HTTP 状态</span><b>${x.status||'—'}</b></div><div class="diag-line"><span>响应延迟</span><b class="${latClass(x.online,lat)} lat">${latBar(x.online,lat)}${isFinite(lat)?lat+' ms':escapeHtml(String(x.latencyMs))}</b></div><div class="diag-line"><span>Emby 版本</span><b>${escapeHtml(x.embyVersion||'—')}</b></div>${x.tls?`<div class="diag-line"><span>TLS</span><b class="${x.tls.authorized?'good':'warn'}">${x.tls.authorized?'有效':'未验证'}</b></div><div class="diag-line"><span>证书到期</span><b>${escapeHtml(x.tls.validTo||'—')}</b></div>`:''}${x.error?`<div class="diag-line"><span>错误</span><b class="bad">${escapeHtml(x.error)}</b></div>`:''}`}).join('')}</article>`;return section('主回源',d.main)+(d.stream?.length?section('推流域名',d.stream):'')+`<article class="panel diag-card"><span class="eyebrow">请求头</span><h3>请求头策略</h3>${Object.entries(d.headerPreview||{}).map(([k,v])=>`<div class="diag-line"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`).join('')}</article>`}
function diagRow(d){const list=[...(d.main||[]),...(d.stream||[])],ok=list.filter(x=>x.online),lats=ok.map(x=>Number(x.latencyMs)).filter(isFinite),best=lats.length?Math.min(...lats):NaN,tls=list.find(x=>x.tls),err=list.find(x=>x.error);return`<td><b class="${!list.length?'':ok.length===list.length?'good':ok.length?'warn':'bad'}">${ok.length} / ${list.length} 在线</b></td><td><b class="${latClass(ok.length>0,best)} lat">${latBar(ok.length>0,best)}${isFinite(best)?best+' ms':'—'}</b></td><td>${tls?`<span class="${tls.tls.authorized?'good':'warn'}">${tls.tls.authorized?'有效':'未验证'}</span>`:'—'}</td><td class="diag-err">${err?escapeHtml(err.error):'—'}</td>`}
$('#run-diagnostic').onclick=async()=>{const id=value('#diag-node');if(!id)return toast('请先创建节点',true);const host=$('#diagnostic-result'),btn=$('#run-diagnostic');diagSummary='';$('#copy-diagnostic').disabled=true;btn.disabled=true;
  try{
    if(id!=='__all'){host.innerHTML='<article class="panel empty-state"><h3>正在探测回源…</h3></article>';const d=await call(`/diagnostics/${id}`);host.innerHTML=diagCards(d);diagSummary=diagText(d)}
    else{
      const routes=state.routes.slice(),texts=new Array(routes.length);
      host.innerHTML=`<article class="panel table-panel diag-all"><div class="panel-head"><h3>全部节点诊断</h3><span class="muted diag-progress">0 / ${routes.length}</span></div><div class="table-wrap"><table><thead><tr><th>节点</th><th>回源</th><th>最快延迟</th><th>TLS</th><th>问题</th></tr></thead><tbody>${routes.map(r=>`<tr data-id="${escapeHtml(r.id)}"><td><div class="cell-name">${lineBadge(r)}<div style="min-width:0"><strong>${escapeHtml(r.name)}</strong><span class="node-path">/${escapeHtml(r.alias)}/</span></div></div></td><td colspan="4" class="muted">排队中…</td></tr>`).join('')}</tbody></table></div></article>`;
      let next=0,done=0;
      const worker=async()=>{while(next<routes.length){const i=next++,r=routes[i],tr=host.querySelector(`tr[data-id="${CSS.escape(r.id)}"]`);tr.lastElementChild.textContent='探测中…';
        try{const d=await call(`/diagnostics/${r.id}`);tr.lastElementChild.remove();tr.insertAdjacentHTML('beforeend',diagRow(d));texts[i]=diagText(d)}catch(e){tr.lastElementChild.innerHTML=`<b class="bad">${escapeHtml(e.message)}</b>`;texts[i]=`■ ${r.name}: ${e.message}`}
        write(host.querySelector('.diag-progress'),`${++done} / ${routes.length}`)}};
      await Promise.all(Array.from({length:Math.min(DIAG_CONCURRENCY,routes.length)},worker));
      diagSummary=texts.filter(Boolean).join('\n\n');
    }
    if(diagSummary){diagSummary=`AegisRelay 诊断摘要 · ${fmtDateTime(new Date())}\n\n${diagSummary}`;$('#copy-diagnostic').disabled=false}
    await loadRuntime();
  }catch(e){host.innerHTML='<article class="panel empty-state"><h3>诊断失败</h3></article>';toast(e.message,true)}finally{btn.disabled=false}};
$('#copy-diagnostic').onclick=async()=>{try{await navigator.clipboard.writeText(diagSummary);toast('诊断摘要已复制')}catch(e){toast(e.message,true)}};

// Audit events keep their stable English codes on the server; the panel names them in Chinese and groups
// them so the list can be filtered by kind and searched (all client-side over the last 100 events).
const AUDIT_NAMES={'probe.updated':'保存探针流量','probe.removed':'停用探针流量','probe.quota_reached':'机器流量用到设定值','probe.quota_cleared':'机器流量已重置','panel.update.requested':'更新面板','panel.update.denied':'更新面板被拒绝（密码错误）','login.recovery_used':'使用恢复码登录','agent.update.requested':'下发代理更新','agents.rollout_started':'开始逐台更新代理机器','agents.rollout_done':'代理机器更新完成','agents.rollout_stopped':'代理机器更新已停止','login.success':'登录成功','login.failed':'登录失败','login.denied':'登录被拒绝','logout':'退出登录','setup.denied':'初始化被拒绝','admin.initialized':'创建管理员','account.password_changed':'修改密码','account.password_denied':'修改密码被拒绝','account.totp_enabled':'开启两步验证','account.totp_disabled':'关闭两步验证','account.totp_failed':'两步验证失败','account.icon_updated':'更换面板图标','account.icon_reset':'恢复默认图标','route.created':'新增节点','route.updated':'修改节点','route.deleted':'删除节点','route.access_mode_changed':'切换连接密码模式','route.key_rotated':'更换连接密码','route.credentials_viewed':'查看节点凭据','route.channel_added':'添加分发通道','route.channel_removed':'删除分发通道','route.diagnosed':'执行诊断','route.reminder_completed':'完成到期提醒','routes.imported':'批量导入节点','agent.enrollment_created':'生成机器安装指令','agent.enrolled':'代理机器注册','agent.updated':'修改代理机器','agent.deleted':'删除代理机器','agent.local_domain_requested':'切换本机代理域名','deployment.certificate_email_updated':'更新证书邮箱','notifications.updated':'更新通知设置','notifications.tested':'发送测试通知','store.schema_migrated':'数据结构升级'};
const AUDIT_KINDS=[['all','全部'],['login','登录'],['node','节点'],['agent','机器'],['system','系统']];
function auditKind(action){const a=String(action||'');return /^(login|logout|setup)/.test(a)||a.startsWith('account.totp')||a.startsWith('account.password')?'login':/^routes?\./.test(a)?'node':a.startsWith('agent.')?'agent':'system'}
function auditName(action){const a=String(action||'');if(AUDIT_NAMES[a])return AUDIT_NAMES[a];const m=/^agent\.config_(.+)$/.exec(a);if(m)return({applied:'机器应用配置',failed:'机器配置失败',rejected:'机器拒绝配置'})[m[1]]||'机器配置回执';return a}
let auditData=[],auditFilter='all';
async function loadAudit(){const d=await call('/audit');auditData=d.audit||[];renderAudit()}
function renderAudit(){
  const q=$('#audit-search').value.trim().toLowerCase(),counts={all:auditData.length};
  for(const x of auditData){const k=auditKind(x.action);counts[k]=(counts[k]||0)+1}
  $('#audit-kinds').innerHTML=AUDIT_KINDS.map(([k,l])=>`<button type="button" class="preset-chip${auditFilter===k?' active':''}" data-kind="${k}" aria-pressed="${auditFilter===k}">${l}<span>${counts[k]||0}</span></button>`).join('');
  $('#audit-kinds').querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>{auditFilter=b.dataset.kind;renderAudit()});
  const tag={login:'登录',node:'节点',agent:'机器',system:'系统'};
  const list=auditData.filter(x=>(auditFilter==='all'||auditKind(x.action)===auditFilter)&&(!q||[auditName(x.action),x.action,x.ip,x.detail].some(v=>String(v||'').toLowerCase().includes(q))));
  $('#audit-list').innerHTML=list.map(x=>{const k=auditKind(x.action),bad=/(failed|denied)$/.test(x.action);return`<div class="event${bad?' bad':''}"><time>${fmtDateTime(x.at)}</time><div class="event-name"><span class="kind kind-${k}">${tag[k]}</span><strong title="${escapeHtml(x.action)}">${escapeHtml(auditName(x.action))}</strong></div><div class="event-detail">${x.ip?`<code class="ip-badge">${escapeHtml(x.ip)}</code>`:''}<span>${escapeHtml(x.detail||'')}</span></div></div>`}).join('')||`<div class="empty-state"><p>${auditData.length?'没有匹配的事件':'暂无审计事件'}</p></div>`;
}
$('#audit-search').oninput=renderAudit;
// Renumber with gaps so a later single move only has to rewrite the machines that actually moved.
async function persistAgentOrder(){
  const updates=state.agents.map((agent,i)=>({agent,order:(i+1)*10})).filter(x=>Number(x.agent.sortOrder)!==x.order);
  if(!updates.length)return;
  try{for(const {agent,order} of updates){await call(`/agents/${agent.id}`,{method:'PATCH',body:JSON.stringify({sortOrder:order})});agent.sortOrder=order}toast('排序已保存')}
  catch(error){toast(error.message,true);await loadAgents()}
}
let updateWatchTimer=null,updateWatchUntil=0;
async function loadAgents(){
  const d=await call('/agents');state.agents=d.agents||[];state.panelVersion=d.panelVersion||"";state.panelBuild=d.panelBuild||"";state.rollout=d.rollout||null;if(!updateWatchTimer&&(['armed','running'].includes(state.rollout?.state)||state.agents.some(a=>a.updatePending||['pending','applying'].includes(a.updateStatus?.state))))watchAgentUpdates();
  renderAgents();
}
let dragAgentId=null;
// Card drag mirrors the node table's row drag.
function bindAgentDrag(card,agent){
  const handle=card.querySelector('.drag-handle');
  if(!handle||!handle.getAttribute('draggable'))return;
  const side=event=>{const box=card.getBoundingClientRect();return event.clientY>box.top+box.height/2};
  handle.addEventListener('dragstart',event=>{dragAgentId=agent.id;card.classList.add('dragging');event.dataTransfer.effectAllowed='move';try{event.dataTransfer.setData('text/plain',agent.id)}catch{}});
  handle.addEventListener('dragend',()=>{dragAgentId=null;card.classList.remove('dragging');$$('.agent-card').forEach(el=>el.classList.remove('drop-above','drop-below'))});
  card.addEventListener('dragover',event=>{
    if(!dragAgentId||dragAgentId===agent.id)return;
    event.preventDefault();event.dataTransfer.dropEffect='move';
    const after=side(event);card.classList.toggle('drop-below',after);card.classList.toggle('drop-above',!after);
  });
  card.addEventListener('dragleave',()=>card.classList.remove('drop-above','drop-below'));
  card.addEventListener('drop',event=>{
    if(!dragAgentId||dragAgentId===agent.id)return;
    event.preventDefault();
    const after=side(event),from=state.agents.findIndex(item=>item.id===dragAgentId);
    if(from<0)return;
    const [moved]=state.agents.splice(from,1);
    let to=state.agents.findIndex(item=>item.id===agent.id);
    if(to<0)to=state.agents.length-1;
    state.agents.splice(after?to+1:to,0,moved);
    dragAgentId=null;renderAgents();persistAgentOrder();
  });
}
// One line of process health per machine, from its heartbeat; counters run since that proxy started.
// Four readings from the machine's heartbeat; the full counter set stays one hover away.
// Outdated machines get an 更新 button once their host has the update unit (installed by any update
// from now on); older ones still show the command. A running update shows the host's progress.
function updateNotice(a,local,current){
  if(local)return'';
  const u=a.updateStatus,working=a.updatePending||u&&['pending','applying'].includes(u.state),failed=u?.state==='failed'&&!current;
  if(a.updateWaiting)return`<div class="node-test show update-row"><span class="warn">●</span>&nbsp;<span>有人在播，等空闲 1 分钟后自动更新</span><button class="btn update-agent" data-now type="button">立即更新</button></div>`;
  if(working)return`<div class="node-test show"><span class="warn">●</span>&nbsp;正在更新：${escapeHtml(u?.message||'等待机器领取更新')}</div>`;
  if(!a.agentVersion||!state.panelVersion||current)return'';
  const why=a.agentVersion!==state.panelVersion?`代理程序 ${escapeHtml(a.agentVersion)} 落后于面板 ${escapeHtml(state.panelVersion)}`:'面板已更新，这台机器的代理程序还是旧代码';
  if(a.canRemoteUpdate&&a.status!=='offline')return`<div class="node-test show update-row"><span class="${failed?'bad':'warn'}">●</span>&nbsp;<span>${failed?'上次更新失败：'+escapeHtml(u.message):why}</span><button class="btn update-agent" type="button">${failed?'重试更新':'更新'}</button></div>`;
  return`<div class="node-test show"><span class="warn">●</span>&nbsp;${why}，在该机器执行 <code>sudo aegis-relay-agent update</code></div>`;
}
// Machines that would show an 更新 button: remote, reachable, unit installed, behind the panel, idle.
function agentOutdated(a){return a.transport!=='loopback'&&!!a.agentVersion&&!!state.panelVersion&&!(a.agentVersion===state.panelVersion&&(!state.panelBuild||a.agentBuild===state.panelBuild))}
function updatableAgents(){return state.agents.filter(a=>agentOutdated(a)&&a.canRemoteUpdate&&a.status!=='offline'&&!a.updatePending&&!['pending','applying'].includes(a.updateStatus?.state))}
function renderUpdateAll(){const btn=$('#update-all-agents');if(!btn)return;const r=state.rollout;if(['armed','running'].includes(r?.state)){const waits=r.waiting?.length>0;btn.hidden=false;btn.disabled=!waits;btn.textContent=r.state==='armed'?'等待面板更新':waits?'不等了，立即更新':`更新中（${r.done}/${r.total}）`;btn.title=rolloutText(r);return}const remote=state.agents.some(a=>a.transport!=='loopback'),n=updatableAgents().length;btn.hidden=!remote;btn.disabled=!n;btn.textContent=n?`全部更新（${n}）`:'全部已最新';btn.title=n?'':'没有落后于面板的在线机器'}
$('#update-all-agents').onclick=async()=>{const n=updatableAgents().length,btn=$('#update-all-agents'),waits=state.rollout?.waiting||[],now=waits.length>0;if(!now&&!n||!await confirmAction(now?`${waits.join('、')} 有人在播，现在更新会中断播放。`:`逐台更新 ${n} 台机器？有人在播的会等到空闲，一台失败就停下。`))return;btn.disabled=true;try{await call('/agents/update-all',{method:'POST',body:JSON.stringify({now})});toast(now?'不再等待，继续逐台更新':'已开始逐台更新')}catch(e){toast(e.message,true)}await loadAgents();watchAgentUpdates()};
function watchAgentUpdates(){
  clearTimeout(updateWatchTimer);updateWatchUntil=Math.max(updateWatchUntil,Date.now()+20*60_000);
  const tick=async()=>{try{await loadAgents()}catch{}const busy=['armed','running'].includes(state.rollout?.state)||state.agents.some(a=>a.updatePending||['pending','applying'].includes(a.updateStatus?.state));if(busy&&Date.now()<updateWatchUntil)updateWatchTimer=setTimeout(tick,4000);else updateWatchTimer=null};
  updateWatchTimer=setTimeout(tick,4000);
}
function agentStats(a){
  const r=a.telemetry?.relay,t=a.telemetry,live=a.status==='online'&&!!r;
  const heapHigh=r&&r.heapLimitMB&&r.heapUsedMB/r.heapLimitMB>.8,loopHigh=r&&r.loopP99Ms>100,queued=r&&r.media?.queued>0;
  const detail=r?[`堆内存 ${r.heapUsedMB}/${r.heapLimitMB} MB`,`媒体连接 ${r.media?.active||0} 活动 · ${r.media?.free||0} 空闲${queued?` · ${r.media.queued} 排队`:''}`,`续传 ${r.resumeAttempts}`,`播放中换上游 ${r.lineSwitches||0}`,`坏连接重试 ${r.staleRetries}`,`熔断 ${r.circuitOpens}`].join('；')+'（自代理进程启动以来）':'';
  const cell=(label,v,unit,warn)=>`<div${warn?' class="warn"':''}><small>${label}</small><strong>${v}${unit&&v!=='—'?`<span class="unit">${unit}</span>`:''}</strong></div>`;
  return`<div class="agent-stats" title="${escapeHtml(detail)}">${cell('常驻内存',live?r.rssMB:'—','MB',heapHigh)}${cell('事件循环 P99',live?r.loopP99Ms:'—','ms',loopHigh||queued)}${cell('带宽上限',a.bandwidthMbps||'不限',a.bandwidthMbps?'Mbps':'')}</div>${agentNet(a)}`;
}
// The host's own TCP settings: shown, never changed. The buffer bounds one connection: a full window per
// round trip, of which the kernel gives about half to data.
function agentNet(a){
  const n=a.telemetry?.net;if(!n||a.status!=='online')return'';
  const cell=(label,v,warn,tip)=>`<div${warn?' class="warn"':''} title="${escapeHtml(tip)}"><small>${label}</small><strong>${v}</strong></div>`,mb=n.wmem/1048576,top=Math.round(n.wmem/2*8/.2/1e6);
  return`<div class="agent-stats agent-net">${cell('拥塞算法',n.cc==='bbr'?'BBR':escapeHtml(n.cc),n.cc!=='bbr',n.cc==='bbr'?'远距离或有丢包时速度更稳':n.bbr?'系统支持 BBR 但没有启用，远距离或有丢包时速度会明显下降':'系统没有加载 BBR，远距离或有丢包时速度会明显下降')}${cell('发送缓冲',`${mb>=10?Math.round(mb):mb.toFixed(1)}<span class="unit">MB</span>`,mb<8,`延迟 200 毫秒时，单条连接最高约 ${top} Mbps`)}${cell('重传',n.lossPct===null?'—':`${n.lossPct}<span class="unit">%</span>`,n.lossPct>=2,n.lossPct===null?'最近流量太少，还算不出来':'最近 10 分钟整机重发的数据包比例，高说明线路丢包')}</div>`;
}
const planSize=(n,base)=>{let i=0;while(n>=base&&i<5){n/=base;i++}return`${n>=100||Number.isInteger(n)?Math.round(n):n.toFixed(1)} ${['B','KB','MB','GB','TB','PB'][i]}`};
// The probe reads the whole network card: more than the relay's own share when the machine does other work.
const wholeRate=t=>t&&t.mbps!==null&&t.mbps!==undefined?`，整机 ${rateText(t.mbps,true)}`:'';
// This month on the machine's line: against its plan when the probe knows it, else what the relay sent.
function agentMonth(m){
  const t=m.traffic;
  if(t&&t.used!==null)return`<span class="${t.over?'warn':''}">${planSize(t.used,t.base)}${t.limit?` / ${planSize(t.limit,t.base)}`:''}</span>${t.limit?`<i><b style="width:${Math.min(100,t.used/t.limit*100)}%"></b></i>`:''}`;
  return m.telemetry?`<span>${bytes(m.telemetry.monthBytes)}</span>`:'<span>—</span>';
}
function agentTraffic(a){
  const t=a.traffic;if(!t)return'';
  const pct=t.limit&&t.used!==null?Math.min(100,t.used/t.limit*100):0,cut=t.cut?t.cut.value+(t.cut.unit==='%'?'%':' GB'):'';
  return`<div class="agent-traffic${t.over?' over':''}" style="${machineTint(a.id)}"${t.error?` title="${escapeHtml(t.error)}"`:''}><small>${t.cycle===false?'累计流量':'本月流量'}</small>${t.limit?`<i><b style="width:${pct}%"></b></i>`:'<i class="none"></i>'}<span>${t.used===null?escapeHtml(t.error||'读取中'):`${planSize(t.used,t.base)}${t.limit?` / ${planSize(t.limit,t.base)}`:''}`}</span>${t.over?`<em>已用到 ${cut}，不接新观众</em>`:t.error&&t.used!==null?'<em>探针连不上，显示的是上次读数</em>':''}</div>`;
}
function agentNodes(a){
  const list=state.routes.filter(r=>a.routeIds.includes(r.id));
  return`<div class="agent-nodes"><small>节点</small>${list.map(r=>`<span>${lineBadge(r)}${escapeHtml(r.name)}</span>`).join('')||'<span class="muted">未部署</span>'}</div>`;
}
// What a stream's speed depends on right now, told from what the relay spends its time waiting for.
const STREAM_LIMITS={up:['取决于上游','代理大多在等上游发数据。如果正在卡顿，慢的是上游到机器这一段'],line:['取决于观众线路','上游给得够快，数据大多在等观众那边接收。如果正在卡顿，慢的是机器到观众这一段'],full:['缓存已满','播放器之前收得快得多，现在只按播放进度补一点。如果正在卡顿，就是观众线路变慢了'],cap:['达到限速','被节点限速或机器带宽上限压住了']};
// The machine's open requests, longest first, so a count that will not drop can be explained.
function inflightList(list){
  const n=Array.isArray(list)?list.length:0;
  if(!n)return'<details class="agent-inflight"><summary>当前请求 <b>0</b></summary><ul hidden></ul></details>';
  const dur=s=>s<60?s+' 秒':s<3600?Math.floor(s/60)+' 分 '+(s%60)+' 秒':Math.floor(s/3600)+' 小时 '+Math.floor(s%3600/60)+' 分';
  const rows=list.map(x=>{const quiet=x.kind==='stopped'||x.idleSec>=5,lim=STREAM_LIMITS[x.limit];return`<li${quiet?' class="quiet"':''}><code>/${escapeHtml(x.node)}/</code><span>${x.kind==='stream'?'播放流':x.kind==='stopped'?'已停止播放':'其他请求'}</span><span>${dur(x.ageSec)}</span><span>${bytes(x.bytes)}</span><span>${rateText(x.mbps)}</span><span${lim?` title="${lim[1]}"`:''}${x.limit==='up'||x.limit==='line'?' class="look"':''}>${lim?lim[0]:quiet?'空闲 '+dur(x.idleSec):'传输中'}</span></li>`}).join('');
  return`<details class="agent-inflight"><summary>当前请求 <b>${n}</b></summary><ul>${rows}</ul></details>`;
}
function renderAgents(){
  const labels={online:'在线',stale:'连接延迟',offline:'失联',revoked:'已撤销'};
  // Re-rendering after a save or a sync poll keeps whichever sections the admin had open.
  const opened=new Set($$('#agent-grid details[open]').map(d=>d.closest('.agent-card')?.dataset.id+'|'+d.className));
  // Auto-refresh (sync and update polling) rebuilds the cards; carry over anything the admin has typed
  // or ticked but not saved yet, so a refresh never silently reverts an edit in progress.
  const drafts=new Map();
  $$('#agent-grid .agent-card').forEach(card=>{const edits=[];card.querySelectorAll('input').forEach((input,i)=>{const dirty=input.type==='checkbox'?input.checked!==input.defaultChecked:input.value!==input.defaultValue;if(dirty)edits.push([i,input.type==='checkbox'?input.checked:input.value])});if(edits.length)drafts.set(card.dataset.id,edits)});
  renderUpdateAll();
  $('#agent-grid').innerHTML=state.agents.map(a=>{const change=a.domainChange,working=change&&['pending','applying'].includes(change.state),failed=change?.state==='failed',local=a.transport==='loopback',isIp=a.proxyMode==='ip',inputDomain=working||failed?(change.mode==='ip'?'':change.desiredDomain):(isIp?'':a.domain),targetLabel=change?(change.mode==='ip'?'IP 反代':change.desiredDomain||''):'',status=change?`<div class="node-test show"><span class="${failed?'bad':working?'warn':'good'}">●</span>&nbsp;${escapeHtml(change.message||'')}${targetLabel&&targetLabel!==a.domain?` · 目标 ${escapeHtml(targetLabel)}`:''}</div>`:'';const probeVer=local?state.panelVersion:(a.agentVersion||''),probeBuild=local?state.panelBuild:(a.agentBuild||''),probeCurrent=local||(!!state.panelVersion&&probeVer===state.panelVersion&&(!state.panelBuild||probeBuild===state.panelBuild));const busyUpdate=!local&&(a.updatePending||['pending','applying'].includes(a.updateStatus?.state));const sync=working?(change.mode==='ip'?'正在切换 IP 反代':'正在配置域名'):!a.inSync?'等待同步':a.applyState!=='active'?'等待配置':'';const where=isIp?('IP 反代'+(a.domain?' · '+a.domain:'')):(a.domain||'尚未设置域名');return`<article class="node-card agent-card" data-id="${escapeHtml(a.id)}" data-status="${escapeHtml(a.status)}"><div class="agent-row"><span class="drag-handle" title="拖动调整机器顺序" draggable="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg></span><button class="agent-toggle" type="button" aria-expanded="${openAgents.has(a.id)}"><span class="who"><i class="dot${a.status==='online'&&a.proxyHealthy!==false?'':a.status==='stale'||a.status==='online'?' warn':' bad'}"></i><span><b>${escapeHtml(a.name||'')}</b><small>${escapeHtml(where)}</small></span></span><span class="agent-state${a.status==='online'&&!sync&&!busyUpdate?'':' warn'}" title="${a.lastSeen?'最近回执 '+fmtDateTime(a.lastSeen):'尚未连接'}">${labels[a.status]||'失联'}${a.updateWaiting?' · 等空闲更新':busyUpdate?' · 正在更新':sync?' · '+sync:''}</span><span class="agent-rate"><b>—</b><small></small></span><span class="agent-month" style="${machineTint(a.id)}"></span><span class="agent-ver${!local&&probeVer&&!probeCurrent?' up':''}" title="${probeBuild?'代码指纹 '+escapeHtml(probeBuild):'未上报代码指纹'}">${local?'面板本机':probeVer?`v${escapeHtml(probeVer)} ${probeCurrent?'最新':'可更新'}`:'版本未知'}</span></button></div><div class="agent-body"${openAgents.has(a.id)?'':' hidden'}><div class="agent-live" style="${machineTint(a.id)}"><div><strong>—</strong><small></small></div><svg viewBox="0 0 300 60" preserveAspectRatio="none" aria-hidden="true"><path class="trace-fill"/><path class="trace"/></svg></div>${agentNodes(a)}${agentStats(a)}${agentTraffic(a)}${inflightList(a.telemetry?.inflight)}<details class="agent-settings"><summary>设置</summary><div class="agent-editor"><label>机器名称<input class="agent-name" value="${escapeHtml(a.name||'')}" maxlength="80"></label><label>代理域名<div class="agent-domain-row"><input class="agent-domain" value="${escapeHtml(inputDomain||'')}" placeholder="${local?'emby.example.com':'留空＝用本机 IP 反代'}" ${working?'disabled':''}><button type="button" class="btn ghost switch-domain" ${working?'disabled':''}>切换代理域名</button></div><small>${local?'自动配置 Nginx 与证书，须与面板域名不同；只做管理可留空。':'填域名走 HTTPS，留空用本机 IP 走 HTTP。'}</small></label><label>机器总带宽 Mbps<input class="agent-bandwidth" type="number" min="0" max="100000" value="${a.bandwidthMbps||''}" placeholder="0 = 不限"><small>所有节点共用的出口上限，建议填实际带宽的九成。</small></label><details class="agent-routes"><summary>部署节点<span class="routes-count">已选 ${a.routeIds.length} / ${state.routes.length}</span></summary>${state.routes.length?`<div class="route-tools"><button type="button" class="route-bulk route-all">全选</button><button type="button" class="route-bulk route-none">全不选</button>${state.routes.length>8?'<input class="agent-route-search" placeholder="搜索节点">':''}</div>`:''}<div class="agent-route-list">${state.routes.map(r=>`<label class="${a.routeIds.includes(r.id)?'checked':''}" data-search="${escapeHtml((r.name+' '+r.alias).toLowerCase())}"><input type="checkbox" data-route-id="${r.id}" ${a.routeIds.includes(r.id)?'checked':''}><span><b>${escapeHtml(r.name)}</b><small>/${escapeHtml(r.alias)}/</small></span></label>`).join('')||'<small>请先创建 Emby 节点</small>'}</div></details><div class="node-actions"><button class="btn primary save-agent">保存名称、带宽与节点</button>${a.canDelete?'<button class="btn ghost danger delete-agent">从面板删除</button>':''}</div></div></details>${status||a.error?status||`<div class="node-test show"><span class="bad">●</span>&nbsp;${escapeHtml(a.error)}</div>`:''}${updateNotice(a,local,probeCurrent)}</div></article>`}).join('')||'<div class="empty-state"><h3>还没有代理机器</h3><p>生成一次性安装指令，机器注册后自动出现</p><button class="btn primary open-agent">添加机器</button></div>';
  $$('#agent-grid details').forEach(d=>{if(opened.has(d.closest('.agent-card')?.dataset.id+'|'+d.className))d.open=true});
  for(const [id,edits] of drafts){const card=$(`#agent-grid .agent-card[data-id="${CSS.escape(id)}"]`);if(!card)continue;const inputs=card.querySelectorAll('input');for(const [i,v] of edits){const input=inputs[i];if(!input)continue;if(input.type==='checkbox')input.checked=v;else input.value=v}}
  $('#agent-grid').querySelectorAll('.agent-card').forEach(card=>{const agent=state.agents.find(item=>item.id===card.dataset.id);const toggle=card.querySelector('.agent-toggle');toggle.onclick=()=>{const open=!openAgents.has(agent.id);openAgents[open?'add':'delete'](agent.id);toggle.setAttribute('aria-expanded',String(open));card.querySelector('.agent-body').hidden=!open;if(open)paintAgentLive()};const search=card.querySelector('.agent-route-search');if(search)search.oninput=()=>{const q=search.value.trim().toLowerCase();card.querySelectorAll('.agent-route-list label').forEach(l=>{l.style.display=!q||(l.dataset.search||'').includes(q)?'':'none'})};const counter=card.querySelector('.routes-count'),syncRoutes=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.closest('label').classList.toggle('checked',b.checked));if(counter)counter.textContent=`已选 ${card.querySelectorAll('[data-route-id]:checked').length} / ${state.routes.length}`};card.querySelectorAll('[data-route-id]').forEach(box=>box.addEventListener('change',syncRoutes));const allBtn=card.querySelector('.route-all'),noneBtn=card.querySelector('.route-none');if(allBtn)allBtn.onclick=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.checked=true);syncRoutes()};if(noneBtn)noneBtn.onclick=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.checked=false);syncRoutes()};// Deploying nodes and switching the proxy domain are two unrelated operations and must stay on two
// buttons. Sending them together made a management-only panel machine impossible to configure: its
// proxy domain field is empty (or equals the panel domain), the server rejects that with 400/409,
// and the node selection in the same request was thrown away — so its nodes could never be turned
// off. This handler deliberately omits `domain` so the domain validation is never reached.
card.querySelector('.save-agent').onclick=async()=>{try{const routeIds=[...card.querySelectorAll('[data-route-id]:checked')].map(input=>input.dataset.routeId),name=card.querySelector('.agent-name').value.trim(),bandwidthMbps=Math.max(0,Number(card.querySelector('.agent-bandwidth').value)||0);if(!name)return toast('机器名称不能为空',true);await call(`/agents/${agent.id}`,{method:'PATCH',body:JSON.stringify({name,routeIds,bandwidthMbps})});toast(agent.id==='local'?'代理机器配置已保存':'已保存，正在下发到该机器…');await refreshAll();await loadAgents();if(agent.id!=='local')watchAgentSync()}catch(e){toast(e.message,true)}};
const switchDomain=card.querySelector('.switch-domain');if(switchDomain)switchDomain.onclick=async()=>{try{const domain=card.querySelector('.agent-domain').value.trim(),currentInput=agent.proxyMode==='ip'?'':(agent.domain||'');if(domain===currentInput)return toast('代理域名没有变化，无需切换');await call(`/agents/${agent.id}`,{method:'PATCH',body:JSON.stringify({domain})});toast(domain?'域名切换已提交，正在申请证书':'已提交：切换为 IP 反代（HTTP）');await refreshAll();await loadAgents();watchDomainSwitch()}catch(e){toast(e.message,true)}};
const update=card.querySelector('.update-agent');if(update)update.onclick=async()=>{const now='now'in update.dataset;if(now&&!await confirmAction(`${agent.name} 有人在播，现在更新会中断播放。`))return;update.disabled=true;try{const d=await call(`/agents/${agent.id}/update`,{method:'POST',body:JSON.stringify({now})});toast(d.agent?.updateWaiting?'有人在播，空闲后自动更新':'已下发更新，机器会在下次心跳时开始');await loadAgents();watchAgentUpdates()}catch(e){update.disabled=false;toast(e.message,true)}};
bindAgentDrag(card,agent);const remove=card.querySelector('.delete-agent');if(remove)remove.onclick=async()=>{if(!await confirmAction(`确认从面板删除“${agent.name}”？请先在对应机器执行卸载。`))return;try{await call(`/agents/${agent.id}`,{method:'DELETE'});toast('代理机器已从面板删除');await loadAgents()}catch(e){toast(e.message,true)}}});
  $$('.open-agent').forEach(button=>button.onclick=openAgentModal);
  paintAgentLive();
}
// A node selection is pushed to a remote machine on its next heartbeat, so the card is briefly
// 「等待同步」 after saving. Poll until the machine has actually applied it instead of leaving a
// stale card that makes a working change look like it did nothing.
let syncWatchTimer=null,syncWatchUntil=0;
function watchAgentSync(){
  clearTimeout(syncWatchTimer);
  if(!syncWatchUntil)syncWatchUntil=Date.now()+60000;
  syncWatchTimer=setTimeout(async()=>{
    try{
      await loadAgents();
      const pending=state.agents.some(a=>a.id!=='local'&&a.status!=='offline'&&!a.inSync);
      if(pending&&Date.now()<syncWatchUntil){watchAgentSync();return}
      syncWatchUntil=0;
      if(!pending)await refreshAll();
    }catch{if(Date.now()<syncWatchUntil)watchAgentSync();else syncWatchUntil=0}
  },3000);
}
let domainWatchTimer=null;
function watchDomainSwitch(){clearTimeout(domainWatchTimer);domainWatchTimer=setTimeout(async()=>{try{await loadAgents();const working=state.agents.some(a=>a.domainChange&&['pending','applying'].includes(a.domainChange.state));if(working){watchDomainSwitch();return}const failed=state.agents.find(a=>a.domainChange?.state==='failed');if(failed){toast(failed.domainChange.message||'切换失败',true);return}await refreshAll()}catch{watchDomainSwitch()}},4000)}
async function loadDeployment(){const d=await call('/deployment');$('#deployment-status').innerHTML=`<article class="deploy-card"><small>管理面板域名</small><strong>${escapeHtml(d.publicBaseUrl||'尚未设置')}</strong></article><article class="deploy-card"><small>本地代理域名</small><strong>${escapeHtml(d.localProxyBaseUrl||'尚未设置')}</strong></article><article class="deploy-card"><small>域名隔离</small><strong>${d.splitDomains?'已分离':'等待在代理机器中切换'}</strong></article>`;setValue('#certificate-email',d.certificateEmail||'');$('#certificate-email-state').textContent=d.certificateEmail?'已配置':'未配置';$('#certificate-email-state').className=`pill ${d.certificateEmail?'on':'warn'}`;return d}
async function loadNotifications(){const d=await call('/notifications');$('#telegram-state').textContent=d.telegram.configured?'已配置':'未配置';$('#telegram-state').className=`pill ${d.telegram.configured?'on':'warn'}`;$('#telegram-enabled').checked=d.telegram.enabled;setValue('#telegram-chat','');setValue('#telegram-token','')}


function qrSvg(qr){
  const quiet=4,scale=5,dim=(qr.size+quiet*2)*scale;
  let path='';
  qr.rows.forEach((row,y)=>{[...row].forEach((bit,x)=>{if(bit==='1')path+=`M${(x+quiet)*scale} ${(y+quiet)*scale}h${scale}v${scale}h-${scale}z`})});
  return `<svg viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" role="img" aria-label="两步验证二维码"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
function showTotpStage(stage){for(const id of ['#totp-off','#totp-setup','#totp-on'])$(id).classList.toggle('hidden',id!=='#'+stage)}
// Panel self-update: compare the installed commit with GitHub main, then hand the update to the host
// unit. The panel restarts while it runs; the page waits for a new build and reloads itself.
// What the one-by-one update of the machines is doing, in one sentence; '' when there is nothing to say.
function rolloutText(r){
  if(!r)return'';if(r.state==='armed')return'面板更新好以后，会接着逐台更新代理机器。';
  if(r.state==='running')return`正在更新代理机器：已完成 ${r.done} / ${r.total}${r.current?`，现在是 ${r.current}`:r.waiting?.length?`，${r.waiting.join('、')} 有人在播，等空闲后更新`:''}。`;
  const left=[r.skipped.length?`${r.skipped.join('、')} 不在线，没有更新`:'',r.manual.length?`${r.manual.join('、')} 要先在机器上手动更新一次`:''].filter(Boolean).join('；');
  if(r.state==='failed')return`代理机器更新已停止：${r.message}${r.total>r.done+1?'，后面的没有继续':''}。`;
  return Date.now()-r.at<864e5&&(r.done||left)?`${r.done?`${r.done} 台代理机器已更新`:''}${r.done&&left?'；':''}${left}。`:'';
}
let rolloutTimer=null;
async function loadPanelUpdate(fresh=false){
  let d;try{d=await call('/panel-update'+(fresh?'?fresh=1':''))}catch(e){if(fresh)toast(e.message,true);return}
  const rolling=['armed','running'].includes(d.rollout?.state);clearTimeout(rolloutTimer);if(rolling)rolloutTimer=setTimeout(loadPanelUpdate,4000);
  const working=d.pending||['pending','applying'].includes(d.status?.state),failed=d.status?.state==='failed';
  $('#update-dot').hidden=!d.available||working;
  if(!$('#panel-update-hint'))return d;
  const pill=$('#panel-update-state');
  write(pill,working||rolling?'更新中':d.available?'有新版本':d.current&&d.latest?'已是最新':'');pill.className='pill'+(d.available||working||rolling?' warn':'');
  write($('#panel-update-hint'),working?`正在更新：${d.status?.message||'等待主机开始更新'}。面板会重启一两分钟，完成后页面自动刷新。`:
    failed?`上次更新失败：${d.status.message}`:
    !d.ready?'在面板机器执行一次 sudo aegis-relay update 后，就可以在这里一键更新。':
    d.available?`GitHub 上有新版本（${d.latest.slice(0,7)}），当前 ${d.current.slice(0,7)}。`:
    d.current&&d.latest?`当前 ${d.current.slice(0,7)}，已是最新。`:(d.checkError?`暂时无法检查新版本：${d.checkError}`:'无法确定当前安装的版本，仍可直接更新到最新。'));
  const note=rolloutText(d.rollout);$('#rollout-hint').hidden=!note;write($('#rollout-hint'),note);
  $('#panel-update-form').hidden=!d.ready||working||rolling;write($('#panel-update-btn'),d.available?'更新':d.behind?`更新 ${d.behind} 台代理机器`:'重新检查并更新');
  if(working)waitForPanelRestart(d.build);
  return d;
}
let restartWatch=null;
function waitForPanelRestart(build){
  if(restartWatch)return;const until=Date.now()+30*60_000;
  restartWatch=setInterval(async()=>{
    // /status needs no session, so this keeps working while the panel restarts.
    try{const r=await fetch(`${base}/status`);if(r.ok){const d=await r.json();if(d.build&&d.build!==build){clearInterval(restartWatch);location.reload();return}}
      const u=await call('/panel-update').catch(()=>null);if(u&&!u.pending&&u.status?.state==='failed'){clearInterval(restartWatch);restartWatch=null;loadPanelUpdate();return}}catch{}
    if(Date.now()>until){clearInterval(restartWatch);restartWatch=null}
  },5000);
}
$('#panel-update-btn').onclick=async()=>{const password=value('#panel-update-password');if(!password)return toast('请输入登录密码',true);const b=$('#panel-update-btn');b.disabled=true;try{await call('/panel-update',{method:'POST',body:JSON.stringify({password,machines:$('#panel-update-machines').checked})});setValue('#panel-update-password','');const d=await loadPanelUpdate();toast(d?.rollout?.state==='running'?'面板已是最新，开始逐台更新代理机器':'已开始更新，面板稍后会重启')}catch(e){toast(e.message,true)}finally{b.disabled=false}};
$('#panel-update-check').onclick=async()=>{const b=$('#panel-update-check');b.disabled=true;try{const d=await loadPanelUpdate(true);if(d)toast(d.checkError?`检查失败：${d.checkError}`:d.available?'有新版本':'面板已是最新',!!d.checkError)}finally{b.disabled=false}};
$('#update-dot').onclick=()=>switchPage('account');
async function loadAccount(){
  loadPanelUpdate();
  const d=await call('/account');
  $('#account-user').textContent=d.username||'admin';
  $('#totp-state').textContent=d.totpEnabled?'已开启':'未开启';
  $('#totp-state').className=`pill ${d.totpEnabled?'on':'warn'}`;
  $('#totp-hint').textContent=d.totpEnabled?`登录时需要输入动态验证码。剩余恢复码 ${d.recoveryRemaining} 个。`:'开启后，登录时除密码外还需要输入动态验证码。';
  showTotpStage(d.totpEnabled?'totp-on':'totp-off');
  for(const id of ['#pw-current','#pw-new','#pw-confirm','#totp-password','#totp-code','#totp-off-password','#totp-off-code'])setValue(id,'');
}
$('#save-password').onclick=async()=>{
  if(value('#pw-new').length<14)return toast('新密码至少 14 位',true);
  if(value('#pw-new')!==value('#pw-confirm'))return toast('两次输入的新密码不一致',true);
  try{await call('/account/password',{method:'POST',body:JSON.stringify({currentPassword:value('#pw-current'),newPassword:value('#pw-new')})});toast('密码已更新');await loadAccount()}catch(e){toast(e.message,true)}
};
$('#totp-begin').onclick=async()=>{
  try{
    const d=await call('/account/totp/begin',{method:'POST',body:JSON.stringify({password:value('#totp-password')})});
    $('#totp-qr').innerHTML=qrSvg(d.qr);$('#totp-secret').textContent=d.secret;
    showTotpStage('totp-setup');setTimeout(()=>$('#totp-code').focus(),0);
  }catch(e){toast(e.message,true)}
};
$('#totp-cancel').onclick=()=>showTotpStage('totp-off');
$('#totp-confirm').onclick=async()=>{
  try{
    const d=await call('/account/totp/enable',{method:'POST',body:JSON.stringify({code:value('#totp-code')})});
    await loadAccount();
    showSecret(`恢复码（每行一个，只显示这一次）\n${d.recovery.join('\n')}`,{eyebrow:'',title:'两步验证已开启',description:'请立即离线保存这些恢复码；丢失验证器时可用它们登录。'});
  }catch(e){toast(e.message,true)}
};
$('#totp-disable').onclick=async()=>{
  if(!await confirmAction('关闭两步验证后，登录将只需要密码。确认继续吗？'))return;
  try{await call('/account/totp/disable',{method:'POST',body:JSON.stringify({password:value('#totp-off-password'),code:value('#totp-off-code')})});toast('两步验证已关闭');await loadAccount()}catch(e){toast(e.message,true)}
};
async function savePanelIcon(payload){const d=await call('/account/icon',{method:'PUT',body:JSON.stringify(payload)});applyPanelIcon(d.icon||'');return d}
$('#icon-upload').onclick=()=>$('#icon-file').click();
$('#icon-file').onchange=()=>{
  const file=$('#icon-file').files[0];
  if(!file)return;
  if(file.size>256*1024){toast('图标不能超过 256KB',true);$('#icon-file').value='';return}
  const reader=new FileReader();
  reader.onerror=()=>{toast('读取文件失败',true);$('#icon-file').value=''};
  reader.onload=async()=>{try{await savePanelIcon({icon:reader.result});toast('面板图标已更新')}catch(e){toast(e.message,true)}finally{$('#icon-file').value=''}};
  reader.readAsDataURL(file);
};
$('#icon-apply-url').onclick=async()=>{
  const url=value('#icon-url').trim();
  if(!url)return toast('请输入图片地址',true);
  const btn=$('#icon-apply-url');btn.disabled=true;btn.textContent='拉取中…';
  try{await savePanelIcon({url});setValue('#icon-url','');toast('面板图标已更新')}catch(e){toast(e.message,true)}finally{btn.disabled=false;btn.textContent='拉取并使用'}
};
$('#icon-reset').onclick=async()=>{try{await savePanelIcon({icon:''});toast('已恢复默认图标')}catch(e){toast(e.message,true)}};
async function switchPage(page){
  dismissRowMenu();
  if(page!=='nodes')maskAddresses();
  if(page!=='dashboard')stopInspection();
  state.page=page;
  $$('#bottom-nav [data-jump]').forEach(b=>b.classList.toggle('active',b.dataset.jump===page));
  $('#bottom-more').classList.toggle('active',!$('#bottom-nav [data-jump].active'));
  window.scrollTo(0,0);
  $$('.page').forEach(x=>x.classList.add('hidden'));$(`#${page}-page`).classList.remove('hidden');showDashboard();$$('[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===page));$('#page-title').textContent=titles[page];$('#breadcrumb').textContent=`控制台 / ${titles[page]}`;$('#global-add').style.display=page==='dashboard'?'':'none';closeMenu();if(page==='audit')await loadAudit();if(page==='agents'){await loadAgents();await loadShared()}if(page==='deployment')await loadDeployment();if(page==='notifications')await loadNotifications();if(page==='account')await loadAccount();if(page==='diagnostics')await loadRuntime();if(page==='access')await loadAccess()}
// Access records are fetched once per visit; the search box and the 疑似共享 switch filter them in
// place, opening every node and channel that still has a match.
let accessData=[];
async function loadAccess(){const host=$('#access-list');host.innerHTML='<article class="panel empty-state"><h3>正在汇总访问记录…</h3></article>';try{const d=await call('/access');accessData=(d.nodes||[]).filter(n=>state.routes.some(r=>r.id===n.id));renderAccess()}catch(e){accessData=[];write($('#access-count'),'');host.innerHTML=`<article class="panel empty-state"><h3>加载失败</h3><p>${escapeHtml(e.message)}</p></article>`}}
function renderAccess(){
  const host=$('#access-list'),q=$('#access-search').value.trim().toLowerCase(),onlyBad=$('#access-suspicious').checked;
  if(!accessData.length){write($('#access-count'),'');host.innerHTML='<article class="panel empty-state"><h3>暂无访问记录</h3><p>有人通过反代观看后，这里会按“节点 › 分发通道 › 设备”折叠显示。</p></article>';return}
  const fmt=t=>t?fmtDateTime(Number(t)):'—',hit=(...xs)=>!q||xs.some(x=>String(x||'').toLowerCase().includes(q));
  let shownNodes=0,shownViewers=0;
  // Suspicious nodes come first and open by themselves, so the one to act on is at the top.
  const html=[...accessData].sort((a,b)=>Number(!!b.suspicious)-Number(!!a.suspicious)).map(n=>{
    if(onlyBad&&!n.suspicious)return'';
    const nodeHit=hit(n.name,n.alias);
    const channels=(n.channels||[]).map(c=>{
      if(onlyBad&&!c.suspicious)return'';
      const chanHit=nodeHit||hit(c.label),viewers=(c.viewers||[]).filter(v=>chanHit||hit(v.ip,v.deviceName,v.client,v.ua,v.machine));
      if(q&&!chanHit&&!viewers.length)return'';
      shownViewers+=viewers.length;
      const rows=viewers.map(v=>`<tr><td><code class="ip-badge">${escapeHtml(v.ip)}</code></td><td>${escapeHtml(v.deviceName||v.client||'—')}${v.client&&v.deviceName?`<br><small class="muted">${escapeHtml(v.client)}</small>`:''}</td><td><small class="muted">${escapeHtml((v.ua||'').slice(0,50))}</small></td><td>${escapeHtml(v.machine||'—')}</td><td>${v.hits||0}</td><td>${fmt(v.lastSeen)}</td></tr>`).join('');
      return `<details class="chan-detail ${c.suspicious?'suspicious':''}"${q||c.suspicious?' open':''}><summary><span class="chan-name">${escapeHtml(c.label)}</span><span class="pill ${c.suspicious?'warn':'info'}">设备 ${c.distinctDevices}</span><span class="pill off" title="动态 IP 仅供参考">IP ${c.distinctIps}</span>${c.suspicious?'<span class="pill danger">疑似转分发</span>':''}</summary>${rows?`<div class="table-wrap"><table><thead><tr><th>IP</th><th>设备 / 客户端</th><th>UA</th><th>机器</th><th>请求</th><th>最近访问</th></tr></thead><tbody>${rows}</tbody></table></div>`:'<p class="muted">该通道暂无观看记录。</p>'}</details>`;
    }).join('');
    if((q||onlyBad)&&!channels)return'';
    shownNodes++;
    return `<details class="panel access-node ${n.suspicious?'suspicious':''}"${q||onlyBad||n.suspicious?' open':''}><summary class="access-node-head">${lineBadge(state.routes.find(r=>r.id===n.id)||n)}<span class="access-node-name">${escapeHtml(n.name)} <small class="muted">/${escapeHtml(n.alias)}/</small></span><span class="pill ${n.suspicious?'warn':'on'}">${n.suspicious?'疑似多人共享':'正常'}</span><span class="pill off">通道 ${(n.channels||[]).length}</span><span class="pill off">设备合计 ${n.distinctDevices}</span></summary><div class="access-node-body">${channels||'<p class="muted">暂无访问记录。</p>'}</div></details>`;
  }).join('');
  const filtered=q||onlyBad;
  write($('#access-count'),filtered?`匹配 ${shownNodes} 个节点 · ${shownViewers} 台设备`:`${accessData.length} 个节点`);
  host.innerHTML=html||`<article class="panel empty-state"><h3>${onlyBad&&!q?'没有疑似共享的节点':'没有匹配的记录'}</h3><p>${onlyBad&&!q?'各通道的设备数都在预警阈值内。':'换个关键词，或清空搜索框。'}</p></article>`;
}
$('#access-search').oninput=renderAccess;$('#access-suspicious').onchange=renderAccess;
let channelBase='';
async function renderChannels(route){$('#channel-base').hidden=true;const section=$('#channels-section'),list=$('#channels-list'),hint=$('#channels-hint'),lbl=$('#channel-label'),add=$('#add-channel');section.style.display='';
  if(!route){list.innerHTML='';hint.textContent='保存节点后，可在此为不同用户添加分发通道。';lbl.disabled=true;add.disabled=true;return;}
  if(route.accessMode!=='key'){list.innerHTML='';hint.textContent='该节点是公开别名模式（无连接密码），无法区分多用户。请在上方“连接密码保护”开启后再来。';lbl.disabled=true;add.disabled=true;return;}
  lbl.disabled=false;add.disabled=false;hint.textContent='';
  try{const d=await call(`/routes/${route.id}/channels`),entries=d.entries||[],bu=String(entries.some(e=>e.url===channelBase)?channelBase:d.publicBaseUrl||location.origin).replace(/\/$/,'');
    const pick=$('#channel-base');pick.hidden=entries.length<2;pick.innerHTML=entries.map(e=>`<option value="${escapeHtml(e.url)}">${escapeHtml(hostOf(e.url))}（${escapeHtml(e.name)}）</option>`).join('');if(entries.length)pick.value=entries.find(e=>e.url.replace(/\/$/,'')===bu)?.url||entries[0].url;
    pick.onchange=()=>{channelBase=pick.value;renderChannels(route)};
    list.innerHTML=(d.channels||[]).map(c=>`<div class="channel-row" data-cid="${escapeHtml(c.id)}"><div class="channel-info"><strong>${escapeHtml(c.label||'默认')}</strong>${c.isDefault?' <span class="pill off">默认 / 自己</span>':''}<br><code class="muted chan-url">${escapeHtml(bu+c.clientPath)}</code></div><div class="channel-actions"><button type="button" class="btn ghost copy-chan" data-url="${escapeHtml(bu+c.clientPath)}">复制链接</button>${c.isDefault?'':'<button type="button" class="btn ghost danger del-chan">删除</button>'}</div></div>`).join('');
    list.querySelectorAll('.copy-chan').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.url);toast('专属链接已复制')}catch(e){toast(e.message,true)}});
    list.querySelectorAll('.del-chan').forEach(b=>b.onclick=async()=>{const cid=b.closest('.channel-row').dataset.cid;if(!await confirmAction('删除该通道后，用这把密码的用户会立即无法访问（不影响其他人）。确认删除？'))return;try{await call(`/routes/${route.id}/channels/${cid}`,{method:'DELETE'});await renderChannels(route);toast('通道已删除')}catch(e){toast(e.message,true)}});
  }catch(e){list.innerHTML='';hint.textContent=e.message}}
function closeMenu(){$('#mobile-menu').classList.add('hidden')}
$('#theme-toggle').onclick=toggleTheme;
$('#nav-toggle').onclick=()=>$('#mobile-menu').classList.toggle('hidden');
$('#bottom-more').onclick=()=>$('#mobile-menu').classList.toggle('hidden');
$('#mobile-menu').onclick=e=>{if(e.target.id==='mobile-menu')closeMenu()};
$('#nav-logout').onclick=()=>$('#logout').onclick();
$$('[data-page]').forEach(b=>b.onclick=()=>switchPage(b.dataset.page));$$('[data-jump]').forEach(b=>b.onclick=()=>switchPage(b.dataset.jump));

function setValue(id,v){$(id).value=v??''}function resetDrawer(){state.editing=null;state.drawerIcon='';paintDrawerIcon();$('#form-title').textContent='新增节点';for(const id of ['#name','#alias','#access-key','#tags','#notes','#upstreams','#speed-limit','#monthly-quota','#reminder-days','#access-threshold','#profile-ua','#profile-client','#profile-device','#profile-device-id'])setValue(id,'');for(const id of ['#private','#show-home','#favorite','#media-direct','#priority'])setValue(id,'false');setValue('#access-mode','key');setValue('#tls','true');$('#access-mode').disabled=false;$('#access-key').disabled=false;$('#profile-enabled').checked=false;setValue('#stream-rewrite-domains','');$('#stream-rewrite-enabled').checked=false;$('#save-node').textContent='创建节点';renderPresets();markActivePreset();renderChannels(null)}
function openDrawer(route=null){resetDrawer();if(route){state.editing=route.id;state.drawerIcon=route.icon||'';paintDrawerIcon();$('#form-title').textContent=route.name;setValue('#name',route.name);setValue('#alias',route.alias);setValue('#tags',route.tags.join(', '));setValue('#notes',route.notes);setValue('#upstreams',route.upstreams.join('\n'));setValue('#access-mode',route.accessMode);$('#access-mode').disabled=false;$('#access-key').disabled=false;$('#access-key').placeholder=route.accessMode==='key'?'如需更换密码请用列表中的“密码”按钮':'留空则安全随机生成';setValue('#private',String(route.allowPrivate));setValue('#tls',String(route.tlsVerify));setValue('#show-home',String(route.showOnHome));setValue('#favorite',String(route.favorite));setValue('#speed-limit',route.speedLimitMbps);setValue('#media-direct',String(route.mediaDirect===true));setValue('#priority',String(route.priority===true));setValue('#monthly-quota',route.monthlyQuotaGB);setValue('#reminder-days',route.reminderDays);setValue('#access-threshold',route.accessAlertThreshold||0);$('#profile-enabled').checked=route.clientProfile.enabled===true;setValue('#profile-ua',route.clientProfile.userAgent);setValue('#profile-client',route.clientProfile.client);setValue('#profile-device',route.clientProfile.deviceName);setValue('#profile-device-id',route.clientProfile.deviceId);const sr=route.streamRewrite||{};$('#stream-rewrite-enabled').checked=sr.enabled===true;setValue('#stream-rewrite-domains',(sr.domains||[]).join('\n'));$('#save-node').textContent='保存修改';renderChannels(route)}const _deployField=$('#deploy-agent-field');if(route){if(_deployField)_deployField.classList.add('hidden')}else if(_deployField){_deployField.classList.remove('hidden');populateDeployAgents()}markActivePreset();$('#drawer-backdrop').classList.remove('hidden');$('#node-drawer').classList.remove('hidden')}
async function populateDeployAgents(){const sel=$('#deploy-agent');if(!sel)return;sel.innerHTML='<option value="">面板本机（默认）</option>';try{const d=await call('/agents'),remote=(d.agents||[]).filter(a=>a.id&&a.id!=='local');sel.insertAdjacentHTML('beforeend',remote.map(a=>`<option value="${escapeHtml(a.id)}">${escapeHtml(a.name||a.id)}${a.domain?' · '+escapeHtml(a.domain):(a.proxyMode==='ip'?' · IP 反代':'')}</option>`).join(''));if(remote.length===1)sel.value=remote[0].id}catch{}}
function closeDrawer(){$('#drawer-backdrop').classList.add('hidden');$('#node-drawer').classList.add('hidden')}
function formData(){return{icon:state.drawerIcon||'',name:value('#name'),alias:value('#alias'),accessKey:value('#access-key'),tags:value('#tags'),notes:value('#notes'),upstreams:value('#upstreams'),accessMode:value('#access-mode'),allowPrivate:bool('#private'),tlsVerify:bool('#tls'),showOnHome:bool('#show-home'),favorite:bool('#favorite'),speedLimitMbps:Number(value('#speed-limit')||0),mediaDirect:bool('#media-direct'),priority:bool('#priority'),monthlyQuotaGB:Number(value('#monthly-quota')||0),reminderDays:Number(value('#reminder-days')||0),accessAlertThreshold:Number(value('#access-threshold')||0),clientProfile:{enabled:$('#profile-enabled').checked,userAgent:value('#profile-ua'),client:value('#profile-client'),deviceName:value('#profile-device'),deviceId:value('#profile-device-id')},streamRewrite:{enabled:$('#stream-rewrite-enabled').checked,domains:value('#stream-rewrite-domains')}}}
$('#access-mode').onchange=()=>{$('#access-key').disabled=value('#access-mode')==='alias_only';if($('#access-key').disabled)setValue('#access-key','')};
$('#save-node').onclick=async()=>{try{const data=formData();if(state.editing){const before=state.routes.find(x=>x.id===state.editing),changed=before&&before.accessMode!==data.accessMode;if(changed&&!await confirmAction(data.accessMode==='key'?'开启连接密码后，客户端地址会变成带密码的新地址，所有现有客户端都需要重新填写。确认继续吗？':'关闭连接密码后，只要知道短路径的人都能访问这个节点，且客户端地址会变短。确认继续吗？'))return;if(!changed){delete data.accessMode;delete data.accessKey}const updated=await call(`/routes/${state.editing}`,{method:'PATCH',body:JSON.stringify(data)});const target=state.routes.find(x=>x.id===state.editing);if(target)target._url=null;if(changed&&updated.clientPath){closeDrawer();await refreshAll();showSecret(credentialText(updated.route,updated),{title:'客户端地址已更新',description:'连接密码设置已更改，请把下面的新地址同步到所有客户端。'});return}toast('节点已更新')}else{const x=await call('/routes',{method:'POST',body:JSON.stringify({...data,agentId:value('#deploy-agent')})});showSecret(credentialText(x.route,x))}closeDrawer();await refreshAll()}catch(e){toast(e.message,true)}};
$('#profile-ua').oninput=markActivePreset;$('#close-drawer').onclick=closeDrawer;$('#cancel-edit').onclick=closeDrawer;$('#drawer-backdrop').onclick=closeDrawer;$$('.add-node').forEach(b=>b.onclick=()=>openDrawer());$('#global-add').onclick=()=>openDrawer();

// Node icon picker. Libraries and every thumbnail come through the panel, so the browser never talks
// to GitHub; opening it searches the library for the node's own name first.
const picker={libs:[],lib:'',icons:[]};
function drawerRoute(){return state.routes.find(r=>r.id===state.editing)||{id:'',enabled:true}}
function paintDrawerIcon(){const r=drawerRoute();$('#node-icon-preview').innerHTML=`<span class="line-badge" style="${lineStyle(r)}">${markInner(r,state.drawerIcon)}</span>`;$('#clear-icon').hidden=!state.drawerIcon}
async function openIconPicker(){
  picker.guesses=[value('#name').trim(),value('#alias').trim()].filter(Boolean);setValue('#icon-search',picker.guesses[0]||'');
  $('#icon-modal').classList.remove('hidden');
  try{const d=await call('/icon-libraries');picker.libs=d.libraries||[];if(!picker.libs.some(l=>l.id===picker.lib))picker.lib=picker.libs[0]?.id||'';
    $('#icon-lib').innerHTML=picker.libs.map(l=>`<option value="${escapeHtml(l.id)}">${escapeHtml(l.name||new URL(l.url).pathname.split('/').pop())}</option>`).join('');$('#icon-lib').value=picker.lib;
    await loadIconLibrary(picker.lib)}catch(e){$('#icon-grid').innerHTML=`<div class="empty-state"><p>${escapeHtml(e.message)}</p></div>`}
}
async function loadIconLibrary(id){
  picker.lib=id;picker.icons=[];
  const grid=$('#icon-grid');grid.innerHTML='<div class="empty-state"><p>正在加载图标库…</p></div>';
  try{const d=await call(`/icon-libraries/${encodeURIComponent(id)}`);if(picker.lib!==id)return;picker.icons=d.icons||[];guessIconSearch();const opt=$('#icon-lib').querySelector(`option[value="${CSS.escape(id)}"]`);if(opt&&d.name)opt.textContent=d.name;renderIconGrid()}
  catch(e){if(picker.lib===id)grid.innerHTML=`<div class="empty-state"><p>${escapeHtml(e.message)}</p></div>`}
}
// Library names are mostly English while node names are often Chinese, so when the name finds
// nothing the client path (e.g. magpie) is tried before falling back to the whole library.
// Best matches first: exact, then names starting with the query, then a word inside the name
// starting with it (so 「UH」 lists UHD before shouhou), then any other containment.
const iconScore=(q,key)=>key===q?0:key.startsWith(q)?1:new RegExp('(^|[^a-z0-9])'+q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).test(key)?2:key.includes(q)?3:key.length>=2&&q.includes(key)?4:9;
const iconHits=(q,all)=>q?all.map(x=>({...x,score:iconScore(q,x.key)})).filter(x=>x.score<9).sort((a,b)=>a.score-b.score||a.key.length-b.key.length):[];
function guessIconSearch(){
  const current=value('#icon-search').trim();if(current&&!(picker.guesses||[]).includes(current))return;
  const all=picker.icons.map(name=>({key:String(name).toLowerCase()})),hit=(picker.guesses||[]).find(g=>iconHits(g.toLowerCase(),all).length);
  if(hit)setValue('#icon-search',hit);
}
function renderIconGrid(){
  const q=value('#icon-search').trim().toLowerCase(),all=picker.icons.map((name,i)=>({name,i,key:String(name).toLowerCase()}));
  const hits=iconHits(q,all);
  const list=(q&&hits.length?hits:all).slice(0,360);
  $('#icon-grid').innerHTML=list.map(x=>`<button type="button" data-i="${x.i}" class="${q&&hits.length?'match':''}" title="${escapeHtml(x.name)}"><img data-src="${escapeHtml(`${base}/icon-libraries/${encodeURIComponent(picker.lib)}/${x.i}`)}" alt=""><span>${escapeHtml(x.name)}</span></button>`).join('')||'<div class="empty-state"><p>这个图标库是空的</p></div>';
  watchThumbs();
}
// Thumbnails come through the panel, which fetches them from GitHub. Load only what is on screen,
// a few at a time, so opening a 600-icon library does not fire hundreds of requests at once.
const thumbs={queue:[],active:0,observer:null,gen:0};
function watchThumbs(){
  thumbs.observer?.disconnect();thumbs.queue=[];const gen=++thumbs.gen;
  thumbs.observer=new IntersectionObserver(entries=>{for(const e of entries)if(e.isIntersecting){thumbs.observer.unobserve(e.target);thumbs.queue.push(e.target)}pumpThumbs(gen)},{root:$('#icon-grid'),rootMargin:'160px 0px'});
  $$('#icon-grid img[data-src]').forEach(img=>thumbs.observer.observe(img));
}
function pumpThumbs(gen){
  while(gen===thumbs.gen&&thumbs.active<8&&thumbs.queue.length){
    const img=thumbs.queue.shift();if(!img.isConnected)continue;thumbs.active++;
    const done=()=>{thumbs.active--;pumpThumbs(thumbs.gen)};
    img.onload=done;
    img.onerror=async()=>{done();const tile=img.closest('button');tile?.classList.add('failed');try{const r=await fetch(img.dataset.src,{credentials:'same-origin'});const d=await r.json().catch(()=>({}));if(tile)tile.title=`${tile.title}\n加载失败：${d.error||'HTTP '+r.status}`}catch{}};
    img.src=img.dataset.src;
  }
}
$('#icon-grid').onclick=async e=>{const b=e.target.closest('button[data-i]');if(!b)return;b.disabled=true;try{const d=await call('/node-icons',{method:'POST',body:JSON.stringify({library:picker.lib,index:Number(b.dataset.i)})});state.drawerIcon=d.icon;paintDrawerIcon();$('#icon-modal').classList.add('hidden');toast('图标已选好，保存节点后生效')}catch(err){toast(err.message,true)}finally{b.disabled=false}};
let iconSearchTimer;$('#icon-search').oninput=()=>{clearTimeout(iconSearchTimer);iconSearchTimer=setTimeout(renderIconGrid,250)};
$('#icon-lib').onchange=()=>loadIconLibrary(value('#icon-lib'));
$('#pick-icon').onclick=openIconPicker;
async function useCustomIcon(payload){const d=await call('/node-icons',{method:'POST',body:JSON.stringify(payload)});state.drawerIcon=d.icon;paintDrawerIcon();$('#icon-modal').classList.add('hidden');toast('图标已选好，保存节点后生效')}
$('#use-icon-url').onclick=async()=>{const url=value('#icon-image-url').trim();if(!url)return toast('请填写图片链接',true);const b=$('#use-icon-url');b.disabled=true;try{await useCustomIcon({url});setValue('#icon-image-url','')}catch(e){toast(e.message,true)}finally{b.disabled=false}};
$('#upload-node-icon').onclick=()=>$('#node-icon-file').click();
$('#node-icon-file').onchange=()=>{const input=$('#node-icon-file'),file=input.files[0];input.value='';if(!file)return;if(file.size>512*1024)return toast('图标不能超过 512KB',true);
  const reader=new FileReader();reader.onload=async()=>{try{await useCustomIcon({data:String(reader.result)})}catch(e){toast(e.message,true)}};reader.onerror=()=>toast('读取图片失败',true);reader.readAsDataURL(file)};
$('#clear-icon').onclick=()=>{state.drawerIcon='';paintDrawerIcon()};
$('#close-icon-modal').onclick=()=>$('#icon-modal').classList.add('hidden');
$('#icon-modal').onclick=e=>{if(e.target.id==='icon-modal')$('#icon-modal').classList.add('hidden')};
$('#add-icon-lib').onclick=async()=>{const url=value('#icon-lib-url').trim();if(!url)return;try{const urls=picker.libs.filter(l=>l.custom).map(l=>l.url);const d=await call('/icon-libraries',{method:'PUT',body:JSON.stringify({urls:[...urls,url]})});setValue('#icon-lib-url','');picker.libs=d.libraries;const added=picker.libs.find(l=>l.url===url)||picker.libs.at(-1);picker.lib=added.id;await openIconPicker()}catch(e){toast(e.message,true)}};

async function openAgentModal(){try{setValue('#agent-name','');setValue('#agent-domain-new','');$('#agent-command-wrap').classList.add('hidden');$('#agent-enroll-form').classList.remove('hidden');const routesHost=$('#agent-enroll-routes');routesHost.innerHTML=state.routes.map(route=>`<label><input type="checkbox" data-enroll-route="${route.id}"><span><b>${escapeHtml(route.name)}</b><small>/${escapeHtml(route.alias)}/</small></span></label>`).join('')||'<small>暂时不部署节点，注册后仍可选择。</small>';routesHost.onchange=e=>{const box=e.target.closest('[data-enroll-route]');if(box)box.closest('label').classList.toggle('checked',box.checked)};$('#agent-modal').classList.remove('hidden');setTimeout(()=>$('#agent-name').focus(),0)}catch(e){toast(e.message,true)}}
function closeAgentModal(){$('#agent-modal').classList.add('hidden');$('#agent-command').textContent=''}
$('#add-agent').onclick=openAgentModal;$('#close-agent-modal').onclick=closeAgentModal;
$('#create-enrollment').onclick=async()=>{const button=$('#create-enrollment');try{button.disabled=true;button.textContent='正在生成…';const routeIds=[...$$('[data-enroll-route]:checked')].map(input=>input.dataset.enrollRoute),result=await call('/agents/enrollment',{method:'POST',body:JSON.stringify({name:value('#agent-name'),domain:value('#agent-domain-new'),routeIds})});$('#agent-command').textContent=result.command;$('#agent-command-expiry').textContent=`有效期至 ${fmtTime(result.expiresAt)}`;$('#agent-enroll-form').classList.add('hidden');$('#agent-command-wrap').classList.remove('hidden')}catch(e){toast(e.message,true)}finally{button.disabled=false;button.textContent='生成一键安装指令'}};
$('#copy-agent-command').onclick=async()=>{await navigator.clipboard.writeText($('#agent-command').textContent);toast('安装指令已复制')};

// 共用域名：一个地址，按顺序用几台机器（主力在前，备用在后），由面板改 Cloudflare 解析来切换。
let sharedViews=[],sharedEditing=null,sharedOrder=[],sharedTimer=null;
async function loadShared(){
  clearTimeout(sharedTimer);
  if(state.page!=='agents')return;
  if(!document.hidden)try{sharedViews=(await call('/shared-domains')).domains||[];renderShared()}catch{}
  clearTimeout(sharedTimer);if(sharedViews.length)sharedTimer=setTimeout(loadShared,4000);
}
function sharedSummary(v){
  if(!v.cert.notAfter)return v.cert.error?['danger',`证书申请失败：${v.cert.error}`]:['info','正在申请证书，通常一分钟内完成'];
  if(v.dnsError)return['danger',`解析更新失败：${v.dnsError}`];
  if(!v.members.length)return['danger','成员机器都已删除，请重新选择'];
  if(!v.members.some(m=>m.healthy))return v.current?['danger','所有机器都连不上，解析保持不变']:['info','正在配置机器'];
  const at=v.members.findIndex(m=>m.id===v.current);if(at<0)return['info','正在更新解析'];
  const name=v.members[at].name,when=v.changedAt?`${fmtDateTime(v.changedAt)} `:'';
  if(v.mode==='balance'){
    const why={down:'上一台连不上',quota:'上一台流量用到设定值',full:'上一台跑满',busy:'上一台较忙',balance:`${name} 剩余流量更多`}[v.reason];
    return['on',why?`${when}${why}，新观众走 ${name}`:`分摊中，新观众走 ${name}`];
  }
  if(!at)return['on',v.reason==='return'?`${when}主力恢复，已切回`:'主力正常'];
  const back=v.returnMs===null||v.returnMs===undefined?'':v.returnMs>0?`，主力约 ${Math.ceil(v.returnMs/60000)} 分钟后切回`:'，正在切回主力';
  return['warn',({down:`${when}上一台连不上，已切到 ${name}`,full:`${when}上一台跑满，新观众改走 ${name}`,quota:`${when}上一台流量用到设定值，新观众改走 ${name}`}[v.reason]||`正在使用备用机器 ${name}`)+back];
}
function renderShared(){
  const host=$('#shared-panels');host.innerHTML=sharedViews.map(sharedPanel).join('');
  $('#open-shared').hidden=!sharedViews.length&&!state.agents.some(a=>a.transport!=='loopback');
  host.querySelectorAll('[data-shared="edit"]').forEach(b=>b.onclick=()=>openShared(sharedViews.find(v=>v.id===b.closest('article').dataset.id)));
  host.querySelectorAll('[data-shared="primary"]').forEach(b=>b.onclick=async()=>{b.disabled=true;b.textContent='切换中…';try{
    const v=await call(`/shared-domains/${b.closest('article').dataset.id}/primary`,{method:'POST',body:JSON.stringify({member:b.dataset.member})}),m=v.mode==='balance'?v.members.find(x=>x.id===b.dataset.member):v.members[0];
    if(v.dnsError)toast(`解析更新失败：${v.dnsError}`,true);else toast(v.current===m.id?`已切到 ${m.name}，新观众约 1 分钟内改走这台`:`已设为主力，${m.name} ${m.over?'流量已用到设定值，重置后自动切过去':m.full?'现在跑满，有空位后自动切过去':'暂时连不上，恢复后自动切过去'}`);
    sharedViews=sharedViews.map(x=>x.id===v.id?v:x);renderShared()}catch(e){toast(e.message,true);loadShared()}});
  host.querySelectorAll('[data-shared="retry"]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{await call(`/shared-domains/${b.closest('article').dataset.id}/retry`,{method:'POST',body:'{}'});toast('已重新开始');setTimeout(loadShared,1500)}catch(e){toast(e.message,true)}});
}
function sharedPanel(v){
  const [tone,text]=sharedSummary(v),failed=!!(v.cert.error||v.dnsError);
  const share=v.mode==='balance',rank=(m,i)=>share?m.left===null?'—':`剩 ${Math.round(m.left*100)}%`:i?`备用${v.members.length>2?` ${i}`:''}`:'主力';
  const row=(m,i)=>{
    const using=m.id===v.current,st=m.installing?['info','正在配置']:!m.healthy?['danger',m.error||'连不上']:m.over?['warn','流量用到设定值']:m.full?['warn','已跑满']:share&&m.busy?['info','较忙']:['on','正常'],pct=m.load===null?null:Math.min(100,Math.round(m.load*100));
    return`<li${using?' class="using"':''} style="${machineTint(m.id)}"><span class="shared-rank">${rank(m,i)}</span><strong>${escapeHtml(m.name)}</strong><span class="shared-use">${using?'新观众走这台':m.healthy&&!(share&&(m.full||m.over))?`<button class="link-btn" data-shared="primary" data-member="${escapeHtml(m.id)}" type="button">${share?'改走这台':i?'设为主力':'立即切回'}</button>`:''}</span><span class="pill ${st[0]}">${escapeHtml(st[1])}</span><span class="shared-load">${m.capMbps?`${pct===null?'—':pct+'%'}<i><b style="width:${pct||0}%"></b></i>`:'<small>未填带宽上限，不判断跑满</small>'}</span>${m.missing?`<small class="shared-missing">少 ${m.missing} 个节点</small>`:'<small></small>'}</li>`};
  return`<article class="panel shared-panel" data-id="${escapeHtml(v.id)}"><div class="shared-head"><div><h3>${escapeHtml(v.domain)}</h3><span class="pill ${tone}">${escapeHtml(text)}</span></div><div class="shared-actions">${failed?'<button class="btn" data-shared="retry" type="button">立即重试</button>':''}<button class="btn" data-shared="edit" type="button">设置</button></div></div><ol class="shared-list${share?' balanced':''}">${v.members.map(row).join('')}</ol></article>`;
}
function paintSharedMembers(){
  const agents=state.agents.filter(a=>a.transport!=='loopback'),picked=sharedOrder.map(id=>agents.find(a=>a.id===id)).filter(Boolean),rest=agents.filter(a=>!sharedOrder.includes(a.id));
  const row=(a,i)=>{const on=i>=0,able=a.canShareDomain;return`<li data-id="${escapeHtml(a.id)}"${on?' class="on"':''}><label><input type="checkbox"${on?' checked':''}${able||on?'':' disabled'}><b>${escapeHtml(a.name)}</b><small>${!able?'需先更新代理程序':on?(value('#shared-mode')==='balance'?'参与分摊':i?'备用':'主力')+(a.bandwidthMbps?`，上限 ${a.bandwidthMbps} Mbps`:'，未填带宽上限'):''}</small></label>${on&&value('#shared-mode')!=='balance'?`<button type="button" class="icon-btn" data-move="-1" aria-label="上移 ${escapeHtml(a.name)}"${i?'':' disabled'}>↑</button><button type="button" class="icon-btn" data-move="1" aria-label="下移 ${escapeHtml(a.name)}"${i<picked.length-1?'':' disabled'}>↓</button>`:''}</li>`};
  $('#shared-members').innerHTML=picked.map(row).join('')+rest.map(a=>row(a,-1)).join('');
}
function openShared(v=null){
  sharedEditing=v;sharedOrder=v?v.members.map(m=>m.id):[];$('#shared-title').textContent=v?v.domain:'添加共用域名';
  setValue('#shared-domain',v?.domain||'');setValue('#shared-token','');setValue('#shared-threshold',String(v?.threshold||90));setValue('#shared-mode',v?.mode||'primary');paintSharedMode();
  $('#shared-token').placeholder=v?'已保存，留空则不更换':sharedViews.length?'留空则用之前保存的令牌':'';$('#remove-shared').hidden=!v;paintSharedMembers();$('#shared-modal').classList.remove('hidden');
}
function paintSharedMode(){
  const share=value('#shared-mode')==='balance',blind=share&&!state.agents.some(a=>a.traffic);
  $('#shared-legend').textContent=share?'参与分摊的机器':'机器，排在最前的是主力';
  $('#shared-mode-note').textContent=blind?'还没有接探针，现在只会按忙闲换机器。先在「探针流量」里接上，才能按剩余流量分配。':'';
}
$('#shared-mode').onchange=()=>{paintSharedMode();paintSharedMembers()};
const closeShared=()=>{setValue('#shared-token','');$('#shared-modal').classList.add('hidden')};
$('#open-shared').onclick=()=>openShared();$('#close-shared').onclick=closeShared;
$('#shared-members').onchange=e=>{const id=e.target.closest('li')?.dataset.id;if(!id)return;sharedOrder=e.target.checked?[...sharedOrder,id]:sharedOrder.filter(x=>x!==id);paintSharedMembers()};
$('#shared-members').onclick=e=>{const b=e.target.closest('[data-move]');if(!b)return;const i=sharedOrder.indexOf(b.closest('li').dataset.id),j=i+Number(b.dataset.move);[sharedOrder[i],sharedOrder[j]]=[sharedOrder[j],sharedOrder[i]];paintSharedMembers()};
$('#save-shared').onclick=async()=>{const b=$('#save-shared');b.disabled=true;b.textContent='正在检查 Cloudflare…';try{const id=sharedEditing?.id;await call(id?`/shared-domains/${id}`:'/shared-domains',{method:id?'PUT':'POST',body:JSON.stringify({domain:value('#shared-domain'),token:value('#shared-token'),threshold:Number(value('#shared-threshold')),mode:value('#shared-mode'),members:sharedOrder})});closeShared();toast('共用域名已保存');await loadShared()}catch(e){toast(e.message,true)}finally{b.disabled=false;b.textContent='保存'}};
$('#remove-shared').onclick=async()=>{const target=sharedEditing;if(!await confirmAction(`删除共用域名 ${target.domain}？用这个地址的客户端会立即连不上，各机器自己的域名不受影响。`))return;
  const drop=force=>call(`/shared-domains/${target.id}`,{method:'DELETE',body:JSON.stringify({force})});
  try{try{await drop(false)}catch(e){if(!await confirmAction(`${e.message}。仍要删除？Cloudflare 上的解析记录需要你手动清理。`))return;await drop(true)}closeShared();toast('共用域名已删除');await loadShared()}catch(e){toast(e.message,true)}};

// 探针流量：读取管理员自己的极简探针公开页，按机器设定用到多少就不接新观众。
let probeView=null;
function paintProbe(v){
  probeView=v;const none=!v.nodes.length,err=$('#probe-error');
  err.classList.toggle('show',!!v.error);err.textContent=v.error||'';
  const kind=$('#probe-kind');kind.hidden=none||!v.kind;kind.textContent=v.kind?`已识别为 ${v.kind}，${v.nodes.length} 台机器${v.nodes.some(n=>n.cycle===false)?'。显示「累计」的机器没有在 Komari 里设置流量周期，不会按月清零':''}`:'';
  $('#probe-token').placeholder=v.tokenSet?'已保存，留空则不更换':'公开页可不填';$('#remove-probe').hidden=!v.saved;$('#save-probe').hidden=none;
  $('#probe-machines').innerHTML=none?'':v.machines.map(m=>`<li data-id="${escapeHtml(m.id)}"><b>${escapeHtml(m.name)}</b><select data-f="node" aria-label="${escapeHtml(m.name)} 对应的探针机器"><option value="">不对应</option>${v.nodes.map(n=>`<option value="${escapeHtml(n.id)}"${n.id===m.node?' selected':''}>${escapeHtml(n.name)}</option>`).join('')}</select><span class="probe-used"></span><label class="probe-cut">用到<input data-f="value" type="number" min="0" step="any" inputmode="decimal" placeholder="不切" value="${m.cut?.value??''}"><select data-f="unit" aria-label="单位"><option value="%">%</option><option value="GB"${m.cut?.unit==='GB'?' selected':''}>GB</option></select>切走</label></li>`).join('');
  $$('#probe-machines li').forEach(paintProbeRow);
}
function paintProbeRow(li){
  const n=probeView.nodes.find(x=>x.id===li.querySelector('[data-f="node"]').value),unit=li.querySelector('[data-f="unit"]');
  li.querySelector('.probe-used').textContent=n?n.used===null?'还没有数据':`${n.cycle===false?'累计':'本月'} ${planSize(n.used,n.base)}${n.limit?` / ${planSize(n.limit,n.base)}`:'，无上限'}`:'';
  li.classList.toggle('off',!n);li.querySelectorAll('.probe-cut input,.probe-cut select').forEach(x=>x.disabled=!n);
  // A share of nothing is meaningless, so a machine without a limit is set in GB.
  if(n&&!n.limit)unit.value='GB';unit.options[0].disabled=!!n&&!n.limit;
}
const closeProbe=()=>{setValue('#probe-token','');$('#probe-modal').classList.add('hidden')};
$('#close-probe').onclick=closeProbe;
$('#open-probe').onclick=async()=>{try{const v=await call('/probe');setValue('#probe-url',v.url);setValue('#probe-token','');paintProbe({...v,saved:!!v.url});$('#probe-modal').classList.remove('hidden')}catch(e){toast(e.message,true)}};
$('#probe-machines').onchange=e=>{if(e.target.dataset.f==='node')paintProbeRow(e.target.closest('li'))};
$('#read-probe').onclick=async()=>{const b=$('#read-probe');b.disabled=true;b.textContent='读取中…';try{const v=await call('/probe/read',{method:'POST',body:JSON.stringify({url:value('#probe-url'),token:value('#probe-token')})});setValue('#probe-url',v.url);paintProbe({...v,saved:probeView?.saved})}catch(e){paintProbe({nodes:[],machines:[],saved:probeView?.saved,error:e.message})}finally{b.disabled=false;b.textContent='读取'}};
$('#save-probe').onclick=async()=>{const b=$('#save-probe'),get=(li,f)=>li.querySelector(`[data-f="${f}"]`).value;b.disabled=true;try{await call('/probe',{method:'PUT',body:JSON.stringify({url:value('#probe-url'),token:value('#probe-token'),machines:$$('#probe-machines li').map(li=>({id:li.dataset.id,node:get(li,'node'),cut:get(li,'value')?{value:get(li,'value'),unit:get(li,'unit')}:null}))})});closeProbe();toast('探针流量已保存');await loadAgents();loadShared()}catch(e){toast(e.message,true)}finally{b.disabled=false}};
$('#remove-probe').onclick=async()=>{if(!await confirmAction('停用探针流量？机器不再按流量切换。'))return;try{await call('/probe',{method:'DELETE'});closeProbe();toast('探针流量已停用');await loadAgents();loadShared()}catch(e){toast(e.message,true)}};

$('#node-search').oninput=()=>renderRoutes();
$('#export-btn').onclick=async()=>{try{const d=await call('/export'),blob=new Blob([JSON.stringify(d,null,2)],{type:'application/json'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`aegis-relay-${new Date().toISOString().slice(0,10)}.json`;a.click();URL.revokeObjectURL(a.href);toast('配置已导出；连接密码不会包含在文件中')}catch(e){toast(e.message,true)}};
$('#import-btn').onclick=()=>$('#import-modal').classList.remove('hidden');$('#close-import').onclick=()=>$('#import-modal').classList.add('hidden');$('#do-import').onclick=async()=>{try{const parsed=JSON.parse(value('#import-json')),d=await call('/import',{method:'POST',body:JSON.stringify(parsed)});$('#import-modal').classList.add('hidden');const secrets=d.credentials.map(x=>`${x.alias}\n${x.clientPath}${x.accessKey?`\n${x.accessKey}`:''}`).join('\n\n');if(secrets)showSecret(`新生成的节点凭据\n\n${secrets}`,{eyebrow:'',title:'导入节点连接信息',description:'这些节点地址和连接密码可由管理员随时再次查看。'});toast(`已导入 ${d.imported} 个节点`);await refreshAll()}catch(e){toast(e.message,true)}};
$('#close-modal').onclick=()=>$('#modal').classList.add('hidden');$('#copy-secret').onclick=async()=>{await navigator.clipboard.writeText($('#secret').textContent);toast('已复制到剪贴板')};
$('#save-notifications').onclick=async()=>{try{await call('/notifications',{method:'PUT',body:JSON.stringify({telegram:{enabled:$('#telegram-enabled').checked,botToken:value('#telegram-token'),chatId:value('#telegram-chat')}})});toast('通知设置已保存');await loadNotifications()}catch(e){toast(e.message,true)}};$('#test-notifications').onclick=async()=>{try{await call('/notifications/test',{method:'POST',body:'{}'});toast('测试消息已发送')}catch(e){toast(e.message,true)}};
$('#save-certificate-email').onclick=async()=>{try{await call('/deployment',{method:'PUT',body:JSON.stringify({certificateEmail:value('#certificate-email')})});toast('统一证书邮箱已保存');await loadDeployment()}catch(e){toast(e.message,true)}};


// Only the visible page is drawn: a hidden dashboard used to be fully re-rendered on every push,
// which kept the browser busy and made switching between pages sluggish.
function showDashboard(){
  if(!state.dashboard)return;
  if(state.page==='dashboard')renderDashboard(state.dashboard);
  else if(state.page==='traffic')renderTraffic(state.dashboard);
  else if(state.page==='nodes')updateDeployment();
  else if(state.page==='agents')paintAgentLive();
}
// The live rate arrives on its own small event about once a second (probe style); fold it into the
// last full snapshot so every place that shows a rate reads the same, current number.
function mergeLive(data){
  const live=state.live;if(!data||!live)return;
  for(const m of data.machines||[]){const r=live.machines?.[m.id];if(!r||!m.telemetry)continue;
    m.telemetry.perf={...(m.telemetry.perf||{}),currentMbps:r.mbps};if(r.active!==undefined){m.telemetry.active=r.active;m.telemetry.idle=r.idle||0;m.telemetry.waiting=r.waiting||0;}
    for(const n of m.telemetry.nodes||[]){if(n.id in (r.nodes||{}))n.currentMbps=r.nodes[n.id];if(n.id in (r.links||{}))n.active=r.links[n.id];}}
  for(const n of data.nodes||[])n.currentMbps=live.nodes?.[n.id]||0;
}
function applyLive(live){
  state.live={...live,receivedAt:Date.now()};
  const data=state.dashboard;if(!data)return;
  mergeLive(data);trackMachines(data.machines);
  const machines=data.machines||[],available=!machines.length||machines.some(m=>healthy(m)&&m.telemetry);
  if(available)recordRate(live.total);
  if(state.page==='dashboard'){
    figure('#current-rate',available?rateText(shownRate(live.total),true):'—');
    figure('#m-active',available?(live.active||0)+' 条':'—');
    write($('#m-running'),connectionNote(live.active||0,live.idle||0,live.waiting||0));
    renderFlow(machines);
    renderMachines(machines,data);
    renderRouteMap(machines);
  }else if(state.page==='traffic')renderTraffic(data);
  else if(state.page==='nodes')updateDeployment();
  else if(state.page==='agents')paintAgentLive();
}
// Applies what src/json-delta.js wrote: [value] replaces, 0 removes, an object goes one level deeper.
function applyDelta(value,patch){
  if(Array.isArray(patch))return patch[0];
  const out=Array.isArray(value)?value.slice():{...value};
  for(const [key,part] of Object.entries(patch)){if(part===0)delete out[key];else out[key]=applyDelta(out[key],part)}
  return out;
}
let eventController,retryTimer;
function setConnection(live){
  const el=$('#live-state');
  el.classList.toggle('disconnected',!live);
  write(el.lastElementChild,live?'实时':'重连中');
}
async function streamDashboard(){
  if(!state.csrf)return;
  clearTimeout(retryTimer);
  eventController?.abort();
  const controller=eventController=new AbortController();
  try{
    const response=await fetch(base+'/events?delta=1',{headers:{'x-csrf-token':state.csrf},signal:controller.signal});
    if(response.status===401){showLogin();return}
    if(!response.ok||!String(response.headers.get('content-type')||'').includes('text/event-stream'))throw Error('event stream unavailable');
    const reader=response.body.getReader(),decoder=new TextDecoder();
    let buffer='';const received={};
    while(!controller.signal.aborted){
      const {done,value}=await reader.read();
      if(done)break;
      buffer+=decoder.decode(value,{stream:true});
      const chunks=buffer.split(/\r?\n\r?\n/);
      buffer=chunks.pop();
      for(const chunk of chunks){
        const lines=chunk.split(/\r?\n/),line=lines.find(x=>x.startsWith('data:'));
        if(!line||controller.signal.aborted)continue;
        const event=(lines.find(x=>x.startsWith('event:'))||'event: dashboard').slice(6).trim();
        setConnection(true);
        const name=event.replace(/-delta$/,''),data=JSON.parse(line.slice(5));
        // The page adds live figures to its copy, so the feed's own copy is kept apart.
        received[name]=name===event?data:applyDelta(received[name],data);
        const current=structuredClone(received[name]);
        if(name==='rate'){applyLive(current);continue}
        state.dashboard=current;trackMachines(current.machines);
        showDashboard();
      }
    }
  }catch(error){
    if(controller.signal.aborted)return;
    console.warn('实时更新中断',error);
  }
  if(state.csrf&&!controller.signal.aborted){
    controller.abort();
    setConnection(false);
    retryTimer=setTimeout(streamDashboard,5000);
  }
}
start();
