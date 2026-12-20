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

const BRAND_MARK='<svg viewBox="0 0 32 34" aria-hidden="true"><path d="M16 2 29 7v10q-1 9-13 15Q4 26 3 17V7Z"/><path class="mark-bar" d="M9 21 16 9l7 12h-4l-3-5-3 5Z"/></svg>';
const DEFAULT_FAVICON='data:image/svg+xml;base64,'+btoa(BRAND_MARK.replace('<svg ','<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="#07956a" stroke-width="2.4" ').replace('class="mark-bar"','fill="#07956a" stroke="none"'));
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

async function enterApp(){$('#auth').classList.add('hidden');$('#app').classList.remove('hidden');await refreshAll();streamDashboard()}
async function start(){
  // The icon is public branding: fetch it before login so the auth page and favicon match the panel.
  applyPanelIcon('');call('/branding').then(d=>applyPanelIcon(d.icon||'')).catch(()=>{});
  // Resume a still-valid session (survives refresh) before falling back to the login screen.
  try{const r=await fetch(base+'/session',{headers:{'content-type':'application/json'}});if(r.ok){const d=await r.json();if(d&&d.csrf){state.csrf=d.csrf;await enterApp();return}}}catch{}
  try{const status=await call('/status');$('#auth').classList.remove('hidden');$(status.initialized?'#login':'#setup').classList.remove('hidden')}catch(e){$('#gate-msg').textContent=e.message}
}
$('#setup-btn').onclick=async()=>{try{await call('/setup',{method:'POST',body:JSON.stringify({username:value('#su-user'),password:value('#su-pass'),setupToken:value('#su-token')})});$('#setup').classList.add('hidden');$('#login').classList.remove('hidden');$('#gate-msg').textContent='管理员已创建，请用密码登录；可稍后在“个人设置”开启两步验证。'}catch(e){$('#gate-msg').textContent=e.message}};
$('#login-btn').onclick=async()=>{try{const data=await call('/login',{method:'POST',body:JSON.stringify({password:value('#password'),code:value('#code')})});state.csrf=data.csrf;await enterApp()}catch(e){$('#gate-msg').textContent=e.message}};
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
const rateText=(value,zero=false)=>{const v=Number(value)||0;if(!v)return zero?'0 Mbps':'—';return v>=1000?`${(v/1000).toFixed(2)} Gbps`:`${v>=100?Math.round(v):v.toFixed(1)} Mbps`;};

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
function paintRate(){
  // Only a panel that just started has fewer than two points; say so instead of leaving a chart that looks unloaded.
  $('#rate-note').hidden=samples.length>=2;
  if(!samples.length)return;
  const end=samples.at(-1).at,peak=Math.max(...samples.map(s=>s.value));
  write($('#rate-peak'),'峰值 '+rateText(peak,true));
  plot=samples.map(s=>({...s,x:100*(1-(end-s.at)/windowMs),y:96-84*s.value/Math.max(1,peak)}));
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
  for(let i=0;i<=5;i++){
    const label=axis.children[i]||axis.appendChild(document.createElement('span'));
    write(label,fmtTime(end-(5-i)*60000).slice(0,5));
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
  const sum=days.slice(-7).reduce((s,d)=>s+d.bytes,0);
  const totals=$('#traffic-insights');
  ['今日 '+bytes(days.at(-1).bytes),'近 7 天 '+bytes(sum),'单日峰值 '+bytes(peak.bytes)+(peak.bytes?' · '+peak.label:'')].forEach((v,i)=>{
    write(totals.children[i]||totals.appendChild(document.createElement('span')),v);
  });
  if(!chart.children.length){
    chart.innerHTML='<i><em></em></i>'.repeat(3)+days.map(()=>'<button class="traffic-day"><span class="traffic-track"></span><small></small><span class="tooltip"></span></button>').join('');
    for(const bar of chart.querySelectorAll('button')){
      bar.onfocus=bar.onpointerenter=bar.onclick=()=>positionBar(bar);
    }
  }
  const scale=10**Math.floor(Math.log10(peak.bytes||1));
  const upper=Math.max(2,scale*[1,1.2,1.5,2,2.5,3,4,5,6,8,10].find(v=>scale*v>=peak.bytes));
  chart.querySelectorAll('em').forEach((tick,i)=>write(tick,i===2?'0':bytes(Math.round(upper/(i+1)))));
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
  write($('#m-active'),available?active:'—');
  write($('#m-requests'),Number(data.totalRequests||0).toLocaleString());
  write($('#m-playback'),Number(data.playbackRequests||0).toLocaleString());
  write($('#m-month-traffic'),'本月 '+bytes(data.monthBytes));
  write($('#m-agent-state'),!machines.length?'暂无代理机器':online===machines.length?'全部正常':(machines.length-online)+' 台需关注');
  $('#m-agent-state').classList.toggle('attention',machines.length>online);
  $('#m-agents').closest('.kpi').classList.toggle('alert',machines.length>online);
  write($('#m-p90'),q.ttfbSamples?'P90 '+msText(q.ttfbP90):'暂无播放');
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
  figure('#current-rate',available?rateText(rate,true):'—');
  seedRate(data.rateHistory);
  if(available)recordRate(rate);
  dailyChart(days);
  renderMachines(machines,data);
  renderRouteMap(machines);
  updateDeployment();
}
// Healthy and lagging machines keep a full tile; offline and revoked ones fold into one-line rows
// below, so an unreachable box no longer leaves a card of empty space on the dashboard.
const machineDown=m=>!['online','stale'].includes(m.status);
function agoText(v){const d=toDate(v);if(!d)return'';const min=Math.max(0,Math.round((Date.now()-d)/60000));return min<1?'刚刚':min<60?min+' 分钟前':min<2880?Math.round(min/60)+' 小时前':Math.round(min/1440)+' 天前'}
function renderMachines(machines,data){
  const host=$('#dashboard-machines');
  if(!machines.length){host.dataset.sig='';host.innerHTML='<div class="empty-state"><p>还没有代理机器。添加一台后，这里会显示它的流量与健康状态。</p><button class="btn" data-jump="agents">添加机器</button></div>';host.querySelector('[data-jump]').onclick=()=>switchPage('agents');return}
  const up=machines.filter(m=>!machineDown(m)),down=machines.filter(machineDown),sig=up.map(m=>m.id).join()+'|'+down.map(m=>m.id).join();
  const labels=['累计流量','本月流量','请求 / 播放','启播 P50','今日峰值','平均速率'];
  if(host.dataset.sig!==sig){
    host.dataset.sig=sig;
    host.innerHTML=up.map(()=>`<div class="machine-tile">
      <div class="machine-title"><div><strong></strong><small></small></div><div class="tag-row"><span></span><span></span></div></div>
      <div class="machine-main"><div><small>实时速率</small><strong></strong></div><div><small>活动连接</small><strong></strong></div></div>
      <div class="machine-stats">${labels.map(l=>'<div><small>'+l+'</small><strong></strong></div>').join('')}</div>
      <div class="machine-share"><i></i></div><small class="machine-report"></small></div>`).join('')+down.map(()=>`<div class="machine-row"><i class="machine-dot"></i><strong></strong><small></small><span class="pill warn"></span><button type="button" class="link-btn">排查</button></div>`).join('');
    host.querySelectorAll('.machine-row .link-btn').forEach(b=>b.onclick=()=>switchPage('agents'));
  }
  const tiles=host.querySelectorAll('.machine-tile'),rows=host.querySelectorAll('.machine-row');
  up.forEach((machine,i)=>{
    const el=tiles[i],t=machine.telemetry,ok=healthy(machine);
    const share=data.totalBytes&&t?Math.min(100,t.totalBytes/data.totalBytes*100):0;
    el.dataset.status=machine.status;
    el.dataset.tone=ok?'ok':'warn';
    write(el.querySelector('strong'),machine.name);
    write(el.querySelector('small'),machine.domain||machine.transport||'尚未设置域名');
    const [status,sync]=el.querySelectorAll('.tag-row span');
    status.className='pill '+(ok?'on':'warn');
    sync.className='pill '+(machine.inSync?'info':'warn');
    write(status,machineState(machine));
    write(sync,machine.inSync?'已同步':'待同步');
    const main=el.querySelectorAll('.machine-main strong');
    figure(main[0],t&&ok?rateText(t.perf?.currentMbps,true):'—');
    write(main[1],t&&ok?String(t.active||0):'—');
    el.querySelector('.machine-stats').hidden=!t;
    if(t){
      const values=[bytes(t.totalBytes),bytes(t.monthBytes),t.totalRequests.toLocaleString()+' / '+t.playbackRequests.toLocaleString(),msText(t.perf?.ttfbP50),rateText(t.perf?.peakMbps),rateText(t.perf?.avgMbps)];
      el.querySelectorAll('.machine-stats strong').forEach((v,k)=>write(v,values[k]));
    }
    el.querySelector('.machine-share i').style.width=share+'%';
    write(el.querySelector('.machine-report'),t?'占全网流量 '+share.toFixed(1)+'% · 最近上报 '+fmtDateTime(machine.lastTelemetryAt):'等待该 Agent 升级后上报流量');
  });
  down.forEach((machine,i)=>{
    const el=rows[i],seen=machine.lastSeen||machine.lastTelemetryAt,ago=agoText(seen);
    el.dataset.status=machine.status;
    write(el.querySelector('strong'),machine.name);
    write(el.querySelector('small'),machine.domain||machine.transport||'');
    write(el.querySelector('.pill'),machineState(machine)+(ago?' · '+ago:''));
    el.title=seen?'最近连接 '+fmtDateTime(seen):'';
  });
}


const LINE_COLORS=8;
function lineStyle(route){const i=Math.max(0,state.routes.findIndex(r=>r.id===route.id));return`--lc:var(--l${i%LINE_COLORS+1})`}
// Badge code: first four letters of the short path; when two lines share them (younopro/younoplus),
// fall back to a mix of leading and trailing letters so every badge on screen stays distinct.
function badgeCode(route){const clean=r=>String(r.alias||'').replace(/[^A-Za-z0-9]/g,'').toUpperCase(),a=clean(route);if(!a)return String(route.name||'?').slice(0,2);const taken=new Set(state.routes.filter(r=>r.id!==route.id).map(r=>clean(r).slice(0,4)));for(const c of [a.slice(0,4),a.slice(0,3)+a.slice(-1),a.slice(0,2)+a.slice(-2),a.slice(0,1)+a.slice(-3)])if(!taken.has(c))return c;return a.slice(0,4)}
function lineBadge(route){const code=badgeCode(route);return`<span class="line-badge${route.enabled?'':' off'}" style="${lineStyle(route)}">${escapeHtml(code)}</span>`}
function originHost(route){try{return new URL(route.upstreams[0]).host}catch{return'源站'}}

const mapHost=$('#dashboard-nodes');
const mapState={signature:'',locked:'',hover:'',matrix:false,edges:[],stations:[],buttons:new Map()};
const reduced=matchMedia('(prefers-reduced-motion: reduce)');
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
$('#unlock-line').onclick=unlockLines;
$('#map-toggle').onclick=()=>{
  mapState.matrix=!mapState.matrix;
  write($('#map-toggle'),mapState.matrix?'拓扑视图':'矩阵视图');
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
    const path=`M4 ${y} H${w*.13} C${w*.49} ${y} ${w*.51} ${end} ${w*.87} ${end} H${w-4}`;
    e.path.setAttribute('d',path);
    e.motion.setAttribute('path',path);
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
      group.innerHTML=`<path/><circle cx="4" r="3"/><circle r="3"/><g>
        <circle r="6.5" opacity=".15"/><circle r="3.2" stroke="var(--surface)" stroke-width=".9"/>
        <animateMotion repeatCount="indefinite" begin="-1.2s"/></g>`;
      const [path,first,last,particle]=group.children;
      mapState.edges.push({from,to,group,path,first,last,particle,motion:particle.lastElementChild,
        start:offset(i,serving.length),end:offset(ids.indexOf(r),ids.length)});
      svg.append(group);
    });
  }
  layoutLinks();
}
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
    const v=off||!ok?0:nodes.get(e.from)?.currentMbps||0;
    e.group.classList.toggle('bad',!ok);
    e.group.classList.toggle('off',off);
    e.path.style.strokeWidth=off||!ok?'1.5':Math.min(3.2,1.4+v/22).toFixed(2);
    e.path.style.opacity=ok&&!off&&!v?'.45':'.9';
    e.particle.style.display=v&&!reduced.matches?'':'none';
    const dur=Math.max(1.6,4.8-v/14).toFixed(2)+'s';
    if(e.motion.getAttribute('dur')!==dur)e.motion.setAttribute('dur',dur);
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
function openRowMenu(b,r){
  if(anchor===b)return dismissRowMenu(true);
  dismissRowMenu();
  anchor=b;
  b.setAttribute('aria-expanded','true');
  function option(name,label,run){
    const item=document.createElement('button');
    item.className=name;
    item.setAttribute('role','menuitem');
    item.textContent=label;
    item.onclick=async()=>{
      dismissRowMenu(true);
      try{await run()}catch(e){toast(e.message,true)}
    };
    pop.append(item);
  }
  option('edit-node','编辑节点',()=>openDrawer(r));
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
  el.parentElement.classList.remove('shown');
  el.nextElementSibling.setAttribute('aria-pressed','false');
}
function maskAddresses(){
  $$('.addr-text').forEach(maskAddress);
}
async function revealAddress(row,route){
  const el=row.querySelector('.addr-text');
  if(el.dataset.shown)return maskAddress(el);
  el.dataset.shown='pending';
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
async function nodeUrl(r){const d=await call(`/routes/${r.id}/credentials`);if(!d.available)throw new Error('该节点由旧版本创建，未保存可恢复的地址，请先“更换密码”。');return String(d.publicBaseUrl||location.origin).replace(/\/$/,'')+d.clientPath}
function statusPills(r){const pills=[`<span class="pill ${r.enabled?'on':'off'}">${r.enabled?'已启用':'已停用'}</span>`,`<span class="pill ${r.accessMode==='key'?'lock':'off'}">${r.accessMode==='key'?'密钥':'公开'}</span>`];if(r.clientProfile&&r.clientProfile.enabled)pills.push(`<span class="pill disguise">伪装${r.clientProfile.client?'：'+escapeHtml(r.clientProfile.client):''}</span>`);if(r.mediaDirect)pills.push('<span class="pill">视频直连</span>');if(r.streamRewrite&&r.streamRewrite.enabled)pills.push(`<span class="pill split">分离推流</span>`);const dn=state.dashboard&&state.dashboard.nodes&&state.dashboard.nodes.find(n=>n.id===r.id);if(dn&&dn.suspicious)pills.push(`<span class="pill danger" title="30 天内不同设备 ${dn.distinctDevices} 超过阈值（动态 IP 不计入）">疑似被分发</span>`);return pills.concat(r.tags.map(t=>`<span class="tag">${escapeHtml(t)}</span>`)).join('')}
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
  if(count)count.innerHTML=state.routes.length?`共 <b>${state.routes.length}</b> 个节点${q?` · 匹配 <b>${visible.length}</b>`:''}`:'';
  body.innerHTML=visible.map(r=>`<tr data-id="${r.id}">
    <td><div class="cell-name"><span class="drag-handle" title="${q?'搜索时无法拖动排序':'拖动调整顺序'}" ${q?'':'draggable="true"'}><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg></span><button class="star ${r.favorite?'on':''}" title="置顶">${r.favorite?'★':'☆'}</button>${lineBadge(r)}<div style="min-width:0"><button class="text-btn edit-node">${escapeHtml(r.name)}</button><span class="node-path">/${escapeHtml(r.alias)}/${r.accessMode==='key'?'••••••/':''}</span></div></div></td>
    <td><div class="cell-addr"><code class="addr-text">${ADDR_MASK}</code><button class="icon-btn addr-reveal" aria-pressed="false" aria-label="显示或隐藏完整地址" title="显示 / 隐藏完整地址">${EYE_SVG}</button></div></td>
    <td><span class="deployment-state"></span><div class="cell-pills">${statusPills(r)}</div></td>
    <td class="cell-lines"><small class="muted">${r.upstreams.length} 上游${r.streamRewrite&&r.streamRewrite.enabled?' · 分离推流':''}${r.mediaDirect?' · 视频直连':''}<br>${r.speedLimitMbps?`${r.speedLimitMbps} Mbps`:'不限速'}${r.priority?' · 优先':''}</small></td>
    <td><div class="row-actions">
      <button class="btn addr-copy"><svg viewBox="0 0 24 24"><path d="M9 8h11v13H9zM5 16H3V3h11v2"/></svg>复制地址</button>
      <button class="btn ghost test-node">测试</button>
      <button class="icon-btn more-node" aria-label="更多节点操作" aria-expanded="false" aria-haspopup="menu" aria-controls="row-pop">•••</button>
    </div></td>
  </tr>`).join('');
  empty.innerHTML=state.routes.length?(visible.length?'':'<article class="panel empty-state"><h3>没有匹配的节点</h3><p>试着清空搜索条件。</p></article>'):'<article class="panel empty-state"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/></svg><h3>创建第一个 Emby 节点</h3><p>只需填写名称、短路径和上游地址。</p></article>';
  body.querySelectorAll('tr').forEach(row=>{const r=state.routes.find(x=>x.id===row.dataset.id);if(!r)return;
    bindRowDrag(row,r);row.querySelector('.test-node').onclick=()=>testConnection(r,row);
    row.querySelector('.addr-copy').onclick=async()=>{try{await navigator.clipboard.writeText(await nodeUrl(r));toast('客户端地址已复制')}catch(e){toast(e.message,true)}};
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
      <td><div class="cell-name">${lineBadge(r)}<div style="min-width:0"><strong>${escapeHtml(r.name)}</strong><span class="node-path">/${escapeHtml(r.alias)}/</span></div></div></td>
      <td></td><td></td><td></td>
      <td><span></span><div class="progress"><i></i></div></td>
      <td></td><td class="perf-cell"></td><td class="err-cell"></td></tr>`).join('');
  }
  const metrics=new Map(data.nodes.map(x=>[x.id,x])),rows=new Map([...table.rows].map(tr=>[tr.dataset.id,tr]));
  state.routes.forEach(r=>{
    const cells=rows.get(r.id).cells,m=metrics.get(r.id)||{},quota=m.quotaBytes||0;
    const ratio=quota?Math.min(100,(m.monthBytes||0)/quota*100):0;
    write(cells[1],Number(m.requests||0).toLocaleString());
    write(cells[2],Number(m.playbackRequests||0).toLocaleString());
    write(cells[3],bytes(m.bytesOut));
    write(cells[4].firstElementChild,bytes(m.monthBytes)+' / '+(quota?bytes(quota):'不限额'));
    // An unlimited node has nothing to fill, so it shows no empty track.
    const progress=cells[4].querySelector('.progress'),meter=progress.firstElementChild;
    progress.hidden=!quota;
    meter.className=ratio>85?'danger':ratio>50?'warn':'';
    meter.style.width=ratio+'%';
    write(cells[5],m.speedLimitMbps?m.speedLimitMbps+' Mbps':'不限速');
    const measured=Boolean(m.ttfbSamples||m.peakMbps);
    cells[6].classList.toggle('muted',!measured);
    write(cells[6],measured?`${msText(m.ttfbP50)} / ${rateText(m.peakMbps)} / ${rateText(m.avgMbps)}`:'—');
    cells[6].title=m.phaseSamples?`起播拆分 P50：连上游 ${msText(m.connectP50)} · 等 Emby 响应 ${msText(m.waitP50)} · 首个数据块 ${msText(m.firstP50)}；预热命中 ${m.warmRate}%`:'';
    write(cells[7],Number(m.errors||0).toLocaleString());
    cells[7].classList.toggle('bad',(m.errors||0)>0);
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
const AUDIT_NAMES={'login.success':'登录成功','login.failed':'登录失败','login.denied':'登录被拒绝','logout':'退出登录','setup.denied':'初始化被拒绝','admin.initialized':'创建管理员','account.password_changed':'修改密码','account.password_denied':'修改密码被拒绝','account.totp_enabled':'开启两步验证','account.totp_disabled':'关闭两步验证','account.totp_failed':'两步验证失败','account.icon_updated':'更换面板图标','account.icon_reset':'恢复默认图标','route.created':'新增节点','route.updated':'修改节点','route.deleted':'删除节点','route.access_mode_changed':'切换连接密码模式','route.key_rotated':'更换连接密码','route.credentials_viewed':'查看节点凭据','route.channel_added':'添加分发通道','route.channel_removed':'删除分发通道','route.diagnosed':'执行诊断','route.reminder_completed':'完成到期提醒','routes.imported':'批量导入节点','agent.enrollment_created':'生成机器安装指令','agent.enrolled':'代理机器注册','agent.updated':'修改代理机器','agent.deleted':'删除代理机器','agent.local_domain_requested':'切换本机代理域名','deployment.certificate_email_updated':'更新证书邮箱','notifications.updated':'更新通知设置','notifications.tested':'发送测试通知','store.schema_migrated':'数据结构升级'};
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
async function loadAgents(){
  const d=await call('/agents');state.agents=d.agents||[];state.panelVersion=d.panelVersion||"";state.panelBuild=d.panelBuild||"";
  renderAgents();
}
let dragAgentId=null;
// Card drag mirrors the node table's row drag; cards sit in a grid, so left/right halves decide the
// drop side instead of top/bottom.
function bindAgentDrag(card,agent){
  const handle=card.querySelector('.drag-handle');
  if(!handle||!handle.getAttribute('draggable'))return;
  const side=event=>{const box=card.getBoundingClientRect();return event.clientX>box.left+box.width/2};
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
function relayHealth(r){
  if(!r)return'';
  const heapHigh=r.heapLimitMB&&r.heapUsedMB/r.heapLimitMB>.8,loopHigh=r.loopP99Ms>100,queued=r.media?.queued>0;
  const parts=[`堆内存 ${r.heapUsedMB}/${r.heapLimitMB} MB`,`常驻 ${r.rssMB} MB`,`事件循环 P99 ${r.loopP99Ms} ms`,`媒体连接 ${r.media?.active||0} 活动 · ${r.media?.free||0} 空闲${queued?` · ${r.media.queued} 排队`:''}`,`续传 ${r.resumeAttempts}`,`坏连接重试 ${r.staleRetries}`,`熔断 ${r.circuitOpens}`];
  return`<div class="agent-health${heapHigh||loopHigh||queued?' warn':''}" title="自该机器代理进程启动以来的累计次数；堆内存接近上限、事件循环延迟高或连接排队时标黄"><small>运行状态</small><span>${parts.map(escapeHtml).join('<i></i>')}</span></div>`;
}
// The machine's open requests, longest first, so a count that will not drop can be explained.
function inflightList(list){
  if(!Array.isArray(list)||!list.length)return'';
  const dur=s=>s<60?s+' 秒':s<3600?Math.floor(s/60)+' 分 '+(s%60)+' 秒':Math.floor(s/3600)+' 小时 '+Math.floor(s%3600/60)+' 分';
  const rows=list.map(x=>{const quiet=x.idleSec>=10;return`<li${quiet?' class="quiet"':''}><code>/${escapeHtml(x.node)}/</code><span>${x.kind==='stream'?'播放流':'其他请求'}</span><span>已持续 ${dur(x.ageSec)}</span><span>已发 ${bytes(x.bytes)}</span><span>${quiet?'空闲 '+dur(x.idleSec):'传输中'}</span></li>`}).join('');
  return`<details class="agent-inflight"><summary>当前打开的请求 ${list.length} 个</summary><ul>${rows}</ul></details>`;
}
function renderAgents(){
  const labels={online:'在线',stale:'连接延迟',offline:'失联',revoked:'已撤销'};
  $('#agent-grid').innerHTML=state.agents.map(a=>{const change=a.domainChange,working=change&&['pending','applying'].includes(change.state),failed=change?.state==='failed',local=a.transport==='loopback',isIp=a.proxyMode==='ip',inputDomain=working||failed?(change.mode==='ip'?'':change.desiredDomain):(isIp?'':a.domain),targetLabel=change?(change.mode==='ip'?'IP 反代':change.desiredDomain||''):'',status=change?`<div class="node-test show"><span class="${failed?'bad':working?'warn':'good'}">●</span>&nbsp;${escapeHtml(change.message||'')}${targetLabel&&targetLabel!==a.domain?` · 目标 ${escapeHtml(targetLabel)}`:''}</div>`:'';const probeVer=local?state.panelVersion:(a.agentVersion||''),probeBuild=local?state.panelBuild:(a.agentBuild||''),probeCurrent=local||(!!state.panelVersion&&probeVer===state.panelVersion&&(!state.panelBuild||probeBuild===state.panelBuild));return`<article class="node-card agent-card" data-id="${escapeHtml(a.id)}" data-status="${escapeHtml(a.status)}"><div class="node-card-head"><span class="drag-handle" title="拖动调整机器顺序" draggable="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg></span><div style="min-width:0;flex:1"><h3><label class="agent-name-wrap" title="直接修改名称，点「保存名称与节点」后生效"><input class="agent-name" value="${escapeHtml(a.name||'')}" maxlength="80" aria-label="机器名称"><svg class="edit-hint" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg></label></h3><span class="node-path">${escapeHtml(a.transport==='loopback'?'本机环回':'安全轮询')}</span></div></div><div class="tag-row"><span class="pill ${a.status==='online'?'on':'warn'}">${labels[a.status]||'失联'}</span><span class="pill ${working||!a.inSync||a.applyState!=='active'?'warn':'info'}" title="${a.applyState==='active'?'代理运行中':'已注册，等待首次配置'}">${working?(change.mode==='ip'?'正在切换 IP 反代':'正在配置域名'):!a.inSync?'等待同步':a.applyState!=='active'?'等待配置':'配置已同步'}</span><span class="pill">${local?'面板本机':isIp?'IP 反代':'HTTPS 域名'}</span></div><div class="node-meta"><div><small>当前生效域名</small><strong>${isIp?('IP 反代'+(a.domain?' · '+escapeHtml(a.domain):'')):escapeHtml(a.domain||'尚未设置')}</strong></div><div><small>已选节点</small><strong>${a.routeIds.length} 个</strong></div><div><small>探针·反代版本</small><strong title="${probeBuild?'代码指纹 '+escapeHtml(probeBuild)+'：与面板一致才算最新':'该机器的代理程序较旧，未上报代码指纹'}">${probeVer?`v${escapeHtml(probeVer)}${probeBuild?` <span class="build-id">${escapeHtml(probeBuild.slice(0,7))}</span>`:''}${state.panelVersion?` <span style="color:var(--${probeCurrent?'green':'amber'})">· ${probeCurrent?'最新':'待升级'}</span>`:''}`:'未知'}</strong></div><div><small>最近回执</small><strong>${a.lastSeen?fmtDateTime(a.lastSeen):'尚未连接'}</strong></div></div>${relayHealth(a.telemetry?.relay)+inflightList(a.telemetry?.inflight)}<div class="agent-editor"><label>代理域名<div class="agent-domain-row"><input class="agent-domain" value="${escapeHtml(inputDomain||'')}" placeholder="${local?'emby.example.com':'留空＝用本机 IP 反代'}" ${working?'disabled':''}><button type="button" class="btn ghost switch-domain" ${working?'disabled':''}>切换代理域名</button></div><small title="${local?'只有点「切换代理域名」才会改域名：自动配置 Nginx、申请证书并停用旧代理域名，必须与面板域名不同。本机只做面板管理、不承担反代时留空即可，不用点这个按钮。':'只有点「切换代理域名」才会改域名：填写域名自动申请证书走 HTTPS；留空则以本机公网 IP 明文 HTTP 反代。'}">${local?'点「切换代理域名」才生效：自动配 Nginx 与证书，须与面板域名不同；不反代可留空。':'点「切换代理域名」才生效：填域名走 HTTPS，留空用本机 IP 走 HTTP。'}</small></label><label>机器总带宽 Mbps<input class="agent-bandwidth" type="number" min="0" max="100000" value="${a.bandwidthMbps||''}" placeholder="0 = 不限"><small title="这台机器上所有节点的播放流量共用这个上限。建议填实际出口带宽的九成左右：跑满时先按节点优先级分配，而不是所有人一起卡。点「保存名称与节点」生效。">所有节点共用的出口上限，跑满时优先节点先分；建议填实际带宽的九成。</small></label><details class="agent-routes"><summary>部署节点<span class="routes-count">已选 ${a.routeIds.length} / ${state.routes.length}</span></summary>${state.routes.length?`<div class="route-tools"><button type="button" class="route-bulk route-all">全选</button><button type="button" class="route-bulk route-none">全不选</button>${state.routes.length>8?'<input class="agent-route-search" placeholder="搜索节点">':''}</div>`:''}<div class="agent-route-list">${state.routes.map(r=>`<label class="${a.routeIds.includes(r.id)?'checked':''}" data-search="${escapeHtml((r.name+' '+r.alias).toLowerCase())}"><input type="checkbox" data-route-id="${r.id}" ${a.routeIds.includes(r.id)?'checked':''}><span><b>${escapeHtml(r.name)}</b><small>/${escapeHtml(r.alias)}/</small></span></label>`).join('')||'<small>请先创建 Emby 节点</small>'}</div></details><div class="node-actions"><button class="btn primary save-agent">保存名称与节点</button>${a.canDelete?'<button class="btn ghost danger delete-agent">从面板删除</button>':''}</div></div>${status||a.error?status||`<div class="node-test show"><span class="bad">●</span>&nbsp;${escapeHtml(a.error)}</div>`:''}${!local&&a.agentVersion&&state.panelVersion&&!probeCurrent?`<div class="node-test show"><span class="warn">●</span>&nbsp;${a.agentVersion!==state.panelVersion?`代理程序 ${escapeHtml(a.agentVersion)} 落后于面板 ${escapeHtml(state.panelVersion)}`:'面板已更新，这台机器的代理程序还是旧代码'}，在该机器执行：<code>sudo aegis-relay-agent update</code></div>`:''}</article>`}).join('')||'<article class="panel empty-state"><svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M12 7v4M6.7 16.8l3.8-4M17.3 16.8l-3.8-4"/></svg><h3>添加第一台代理机器</h3><p>生成一次性安装指令，机器注册后会自动出现。</p><button class="btn primary open-agent">添加机器</button></article>';
  $('#agent-grid').querySelectorAll('.agent-card').forEach(card=>{const agent=state.agents.find(item=>item.id===card.dataset.id);const search=card.querySelector('.agent-route-search');if(search)search.oninput=()=>{const q=search.value.trim().toLowerCase();card.querySelectorAll('.agent-route-list label').forEach(l=>{l.style.display=!q||(l.dataset.search||'').includes(q)?'':'none'})};const counter=card.querySelector('.routes-count'),syncRoutes=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.closest('label').classList.toggle('checked',b.checked));if(counter)counter.textContent=`已选 ${card.querySelectorAll('[data-route-id]:checked').length} / ${state.routes.length}`};card.querySelectorAll('[data-route-id]').forEach(box=>box.addEventListener('change',syncRoutes));const allBtn=card.querySelector('.route-all'),noneBtn=card.querySelector('.route-none');if(allBtn)allBtn.onclick=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.checked=true);syncRoutes()};if(noneBtn)noneBtn.onclick=()=>{card.querySelectorAll('[data-route-id]').forEach(b=>b.checked=false);syncRoutes()};// Deploying nodes and switching the proxy domain are two unrelated operations and must stay on two
// buttons. Sending them together made a management-only panel machine impossible to configure: its
// proxy domain field is empty (or equals the panel domain), the server rejects that with 400/409,
// and the node selection in the same request was thrown away — so its nodes could never be turned
// off. This handler deliberately omits `domain` so the domain validation is never reached.
card.querySelector('.save-agent').onclick=async()=>{try{const routeIds=[...card.querySelectorAll('[data-route-id]:checked')].map(input=>input.dataset.routeId),name=card.querySelector('.agent-name').value.trim(),bandwidthMbps=Math.max(0,Number(card.querySelector('.agent-bandwidth').value)||0);if(!name)return toast('机器名称不能为空',true);await call(`/agents/${agent.id}`,{method:'PATCH',body:JSON.stringify({name,routeIds,bandwidthMbps})});toast(agent.id==='local'?'代理机器配置已保存':'已保存，正在下发到该机器…');await refreshAll();await loadAgents();if(agent.id!=='local')watchAgentSync()}catch(e){toast(e.message,true)}};
const switchDomain=card.querySelector('.switch-domain');if(switchDomain)switchDomain.onclick=async()=>{try{const domain=card.querySelector('.agent-domain').value.trim(),currentInput=agent.proxyMode==='ip'?'':(agent.domain||'');if(domain===currentInput)return toast('代理域名没有变化，无需切换');await call(`/agents/${agent.id}`,{method:'PATCH',body:JSON.stringify({domain})});toast(domain?'域名切换已提交，正在申请证书':'已提交：切换为 IP 反代（HTTP）');await refreshAll();await loadAgents();watchDomainSwitch()}catch(e){toast(e.message,true)}};
bindAgentDrag(card,agent);const remove=card.querySelector('.delete-agent');if(remove)remove.onclick=async()=>{if(!await confirmAction(`确认从面板删除“${agent.name}”？请先在对应机器执行卸载。`))return;try{await call(`/agents/${agent.id}`,{method:'DELETE'});toast('代理机器已从面板删除');await loadAgents()}catch(e){toast(e.message,true)}}});
  $$('.open-agent').forEach(button=>button.onclick=openAgentModal);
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
async function loadNotifications(){const d=await call('/notifications');$('#telegram-state').textContent=d.telegram.configured?'已配置':'未配置';$('#telegram-enabled').checked=d.telegram.enabled;setValue('#telegram-chat','');setValue('#telegram-token','')}


function qrSvg(qr){
  const quiet=4,scale=5,dim=(qr.size+quiet*2)*scale;
  let path='';
  qr.rows.forEach((row,y)=>{[...row].forEach((bit,x)=>{if(bit==='1')path+=`M${(x+quiet)*scale} ${(y+quiet)*scale}h${scale}v${scale}h-${scale}z`})});
  return `<svg viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" role="img" aria-label="两步验证二维码"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
function showTotpStage(stage){for(const id of ['#totp-off','#totp-setup','#totp-on'])$(id).classList.toggle('hidden',id!=='#'+stage)}
async function loadAccount(){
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
  $$('.page').forEach(x=>x.classList.add('hidden'));$(`#${page}-page`).classList.remove('hidden');showDashboard();$$('[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===page));$('#page-title').textContent=titles[page];$('#breadcrumb').textContent=`控制台 / ${titles[page]}`;$('#global-add').style.display=page==='dashboard'?'':'none';closeMenu();if(page==='audit')await loadAudit();if(page==='agents')await loadAgents();if(page==='deployment')await loadDeployment();if(page==='notifications')await loadNotifications();if(page==='account')await loadAccount();if(page==='diagnostics')await loadRuntime();if(page==='access')await loadAccess()}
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
    return `<details class="panel access-node ${n.suspicious?'suspicious':''}"${q||onlyBad||n.suspicious?' open':''}><summary class="access-node-head"><span class="access-node-name">${escapeHtml(n.name)} <small class="muted">/${escapeHtml(n.alias)}/</small></span><span class="pill ${n.suspicious?'warn':'on'}">${n.suspicious?'疑似多人共享':'正常'}</span><span class="pill off">通道 ${(n.channels||[]).length}</span><span class="pill off">设备合计 ${n.distinctDevices}</span></summary><div class="access-node-body">${channels||'<p class="muted">暂无访问记录。</p>'}</div></details>`;
  }).join('');
  const filtered=q||onlyBad;
  write($('#access-count'),filtered?`匹配 ${shownNodes} 个节点 · ${shownViewers} 台设备`:`${accessData.length} 个节点`);
  host.innerHTML=html||`<article class="panel empty-state"><h3>${onlyBad&&!q?'没有疑似共享的节点':'没有匹配的记录'}</h3><p>${onlyBad&&!q?'各通道的设备数都在预警阈值内。':'换个关键词，或清空搜索框。'}</p></article>`;
}
$('#access-search').oninput=renderAccess;$('#access-suspicious').onchange=renderAccess;
async function renderChannels(route){const section=$('#channels-section'),list=$('#channels-list'),hint=$('#channels-hint'),lbl=$('#channel-label'),add=$('#add-channel');section.style.display='';
  if(!route){list.innerHTML='';hint.textContent='保存节点后，可在此为不同用户添加分发通道。';lbl.disabled=true;add.disabled=true;return;}
  if(route.accessMode!=='key'){list.innerHTML='';hint.textContent='该节点是公开别名模式（无连接密码），无法区分多用户。请在上方“连接密码保护”开启后再来。';lbl.disabled=true;add.disabled=true;return;}
  lbl.disabled=false;add.disabled=false;hint.textContent='';
  try{const d=await call(`/routes/${route.id}/channels`),bu=String(d.publicBaseUrl||location.origin).replace(/\/$/,'');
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

function setValue(id,v){$(id).value=v??''}function resetDrawer(){state.editing=null;$('#form-title').textContent='新增 Emby 节点';for(const id of ['#name','#alias','#access-key','#tags','#notes','#upstreams','#speed-limit','#monthly-quota','#reminder-days','#access-threshold','#profile-ua','#profile-client','#profile-device','#profile-device-id'])setValue(id,'');for(const id of ['#private','#show-home','#favorite','#media-direct','#priority'])setValue(id,'false');setValue('#access-mode','key');setValue('#tls','true');$('#access-mode').disabled=false;$('#access-key').disabled=false;$('#profile-enabled').checked=false;setValue('#stream-rewrite-domains','');$('#stream-rewrite-enabled').checked=false;$('#save-node').textContent='创建节点';renderPresets();markActivePreset();renderChannels(null)}
function openDrawer(route=null){resetDrawer();if(route){state.editing=route.id;$('#form-title').textContent=`编辑 · ${route.name}`;setValue('#name',route.name);setValue('#alias',route.alias);setValue('#tags',route.tags.join(', '));setValue('#notes',route.notes);setValue('#upstreams',route.upstreams.join('\n'));setValue('#access-mode',route.accessMode);$('#access-mode').disabled=false;$('#access-key').disabled=false;$('#access-key').placeholder=route.accessMode==='key'?'如需更换密码请用列表中的“密码”按钮':'留空则安全随机生成';setValue('#private',String(route.allowPrivate));setValue('#tls',String(route.tlsVerify));setValue('#show-home',String(route.showOnHome));setValue('#favorite',String(route.favorite));setValue('#speed-limit',route.speedLimitMbps);setValue('#media-direct',String(route.mediaDirect===true));setValue('#priority',String(route.priority===true));setValue('#monthly-quota',route.monthlyQuotaGB);setValue('#reminder-days',route.reminderDays);setValue('#access-threshold',route.accessAlertThreshold||0);$('#profile-enabled').checked=route.clientProfile.enabled===true;setValue('#profile-ua',route.clientProfile.userAgent);setValue('#profile-client',route.clientProfile.client);setValue('#profile-device',route.clientProfile.deviceName);setValue('#profile-device-id',route.clientProfile.deviceId);const sr=route.streamRewrite||{};$('#stream-rewrite-enabled').checked=sr.enabled===true;setValue('#stream-rewrite-domains',(sr.domains||[]).join('\n'));$('#save-node').textContent='保存修改';renderChannels(route)}const _deployField=$('#deploy-agent-field');if(route){if(_deployField)_deployField.classList.add('hidden')}else if(_deployField){_deployField.classList.remove('hidden');populateDeployAgents()}markActivePreset();$('#drawer-backdrop').classList.remove('hidden');$('#node-drawer').classList.remove('hidden')}
async function populateDeployAgents(){const sel=$('#deploy-agent');if(!sel)return;sel.innerHTML='<option value="">面板本机（默认）</option>';try{const d=await call('/agents'),remote=(d.agents||[]).filter(a=>a.id&&a.id!=='local');sel.insertAdjacentHTML('beforeend',remote.map(a=>`<option value="${escapeHtml(a.id)}">${escapeHtml(a.name||a.id)}${a.domain?' · '+escapeHtml(a.domain):(a.proxyMode==='ip'?' · IP 反代':'')}</option>`).join(''));if(remote.length===1)sel.value=remote[0].id}catch{}}
function closeDrawer(){$('#drawer-backdrop').classList.add('hidden');$('#node-drawer').classList.add('hidden')}
function formData(){return{name:value('#name'),alias:value('#alias'),accessKey:value('#access-key'),tags:value('#tags'),notes:value('#notes'),upstreams:value('#upstreams'),accessMode:value('#access-mode'),allowPrivate:bool('#private'),tlsVerify:bool('#tls'),showOnHome:bool('#show-home'),favorite:bool('#favorite'),speedLimitMbps:Number(value('#speed-limit')||0),mediaDirect:bool('#media-direct'),priority:bool('#priority'),monthlyQuotaGB:Number(value('#monthly-quota')||0),reminderDays:Number(value('#reminder-days')||0),accessAlertThreshold:Number(value('#access-threshold')||0),clientProfile:{enabled:$('#profile-enabled').checked,userAgent:value('#profile-ua'),client:value('#profile-client'),deviceName:value('#profile-device'),deviceId:value('#profile-device-id')},streamRewrite:{enabled:$('#stream-rewrite-enabled').checked,domains:value('#stream-rewrite-domains')}}}
$('#access-mode').onchange=()=>{$('#access-key').disabled=value('#access-mode')==='alias_only';if($('#access-key').disabled)setValue('#access-key','')};
$('#save-node').onclick=async()=>{try{const data=formData();if(state.editing){const before=state.routes.find(x=>x.id===state.editing),changed=before&&before.accessMode!==data.accessMode;if(changed&&!await confirmAction(data.accessMode==='key'?'开启连接密码后，客户端地址会变成带密码的新地址，所有现有客户端都需要重新填写。确认继续吗？':'关闭连接密码后，只要知道短路径的人都能访问这个节点，且客户端地址会变短。确认继续吗？'))return;if(!changed){delete data.accessMode;delete data.accessKey}const updated=await call(`/routes/${state.editing}`,{method:'PATCH',body:JSON.stringify(data)});const target=state.routes.find(x=>x.id===state.editing);if(target)target._url=null;if(changed&&updated.clientPath){closeDrawer();await refreshAll();showSecret(credentialText(updated.route,updated),{title:'客户端地址已更新',description:'连接密码设置已更改，请把下面的新地址同步到所有客户端。'});return}toast('节点已更新')}else{const x=await call('/routes',{method:'POST',body:JSON.stringify({...data,agentId:value('#deploy-agent')})});showSecret(credentialText(x.route,x))}closeDrawer();await refreshAll()}catch(e){toast(e.message,true)}};
$('#profile-ua').oninput=markActivePreset;$('#close-drawer').onclick=closeDrawer;$('#cancel-edit').onclick=closeDrawer;$('#drawer-backdrop').onclick=closeDrawer;$$('.add-node').forEach(b=>b.onclick=()=>openDrawer());$('#global-add').onclick=()=>openDrawer();

async function openAgentModal(){try{setValue('#agent-name','');setValue('#agent-domain-new','');$('#agent-command-wrap').classList.add('hidden');$('#agent-enroll-form').classList.remove('hidden');const routesHost=$('#agent-enroll-routes');routesHost.innerHTML=state.routes.map(route=>`<label><input type="checkbox" data-enroll-route="${route.id}"><span><b>${escapeHtml(route.name)}</b><small>/${escapeHtml(route.alias)}/</small></span></label>`).join('')||'<small>暂时不部署节点，注册后仍可选择。</small>';routesHost.onchange=e=>{const box=e.target.closest('[data-enroll-route]');if(box)box.closest('label').classList.toggle('checked',box.checked)};$('#agent-modal').classList.remove('hidden');setTimeout(()=>$('#agent-name').focus(),0)}catch(e){toast(e.message,true)}}
function closeAgentModal(){$('#agent-modal').classList.add('hidden');$('#agent-command').textContent=''}
$('#add-agent').onclick=openAgentModal;$('#close-agent-modal').onclick=closeAgentModal;
$('#create-enrollment').onclick=async()=>{const button=$('#create-enrollment');try{button.disabled=true;button.textContent='正在生成…';const routeIds=[...$$('[data-enroll-route]:checked')].map(input=>input.dataset.enrollRoute),result=await call('/agents/enrollment',{method:'POST',body:JSON.stringify({name:value('#agent-name'),domain:value('#agent-domain-new'),routeIds})});$('#agent-command').textContent=result.command;$('#agent-command-expiry').textContent=`有效期至 ${fmtTime(result.expiresAt)}`;$('#agent-enroll-form').classList.add('hidden');$('#agent-command-wrap').classList.remove('hidden')}catch(e){toast(e.message,true)}finally{button.disabled=false;button.textContent='生成一键安装指令'}};
$('#copy-agent-command').onclick=async()=>{await navigator.clipboard.writeText($('#agent-command').textContent);toast('安装指令已复制')};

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
}
// The live rate arrives on its own small event about once a second (probe style); fold it into the
// last full snapshot so every place that shows a rate reads the same, current number.
function mergeLive(data){
  const live=state.live;if(!data||!live||Date.now()-live.receivedAt>5000)return;
  for(const m of data.machines||[]){const r=live.machines?.[m.id];if(!r||!m.telemetry)continue;
    m.telemetry.perf={...(m.telemetry.perf||{}),currentMbps:r.mbps};if(r.active!==undefined){m.telemetry.active=r.active;m.telemetry.idle=r.idle||0;m.telemetry.waiting=r.waiting||0;}
    for(const n of m.telemetry.nodes||[])if(n.id in (r.nodes||{}))n.currentMbps=r.nodes[n.id];}
  for(const n of data.nodes||[])n.currentMbps=live.nodes?.[n.id]||0;
}
function applyLive(live){
  state.live={...live,receivedAt:Date.now()};
  const data=state.dashboard;if(!data)return;
  mergeLive(data);
  const machines=data.machines||[],available=!machines.length||machines.some(m=>healthy(m)&&m.telemetry);
  if(available)recordRate(live.total);
  if(state.page==='dashboard'){
    figure('#current-rate',available?rateText(live.total,true):'—');
    write($('#m-active'),available?String(live.active||0):'—');
    write($('#m-running'),connectionNote(live.active||0,live.idle||0,live.waiting||0));
    renderMachines(machines,data);
    renderRouteMap(machines);
  }else if(state.page==='traffic')renderTraffic(data);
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
    const response=await fetch(base+'/events',{headers:{'x-csrf-token':state.csrf},signal:controller.signal});
    if(response.status===401){showLogin();return}
    if(!response.ok||!String(response.headers.get('content-type')||'').includes('text/event-stream'))throw Error('event stream unavailable');
    const reader=response.body.getReader(),decoder=new TextDecoder();
    let buffer='';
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
        if(event==='rate'){applyLive(JSON.parse(line.slice(5)));continue}
        state.dashboard=JSON.parse(line.slice(5));
        mergeLive(state.dashboard);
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
