import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
test('front-end id selectors resolve to real elements',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');const ids=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(x=>x[1])),referenced=[...js.matchAll(/\$\(['"]#([A-Za-z0-9_-]+)['"]\)/g)].map(x=>x[1]);const missing=[...new Set(referenced.filter(x=>!ids.has(x)))];assert.deepEqual(missing,[])});
test('admin page has no inline executable scripts',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');assert.equal(/<script(?![^>]+src=)/i.test(html),false);assert.match(html,/STYLE_CSS/);assert.match(html,/HELP_CSS/);assert.match(html,/APP_JS/)});
test('node editor uses fixed proxy takeover and supports viewing client addresses',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(html,/高级设置/);assert.match(html,/开启（推荐，防止他人盗用）/);assert.doesNotMatch(html,/遇到 302 播放跳转时/);assert.doesNotMatch(js,/directStream/);assert.match(js,/addr-reveal/);assert.match(js,/addr-copy/);assert.match(js,/\/credentials/)});
test('node credentials support custom keys and use context-specific copy',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(html,/id="access-key"/);assert.match(html,/留空则安全随机生成/);assert.match(js,/askConnectionKey/);assert.match(html,/完整节点地址和连接密码可由管理员随时再次查看/);assert.match(js,/恢复码（每行一个，只显示这一次）/)});
test('admin client derives API path from its script and handles expired sessions',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(js,/document\.currentScript/);assert.match(js,/content-type/);assert.match(js,/登录已失效，请重新登录/);assert.doesNotMatch(js,/response\.json\(\)/)});
test('gateway errors are identified as a restarting management service',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(js,/\[502,503,504\]/);assert.match(js,/容器可能正在重启/)});
test('read-only diagnostics use GET to pass restrictive reverse proxies',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(js,/call\(`\/diagnostics\/\$\{route\.id\}`\)/);assert.match(js,/call\(`\/diagnostics\/\$\{id\}`\)/);assert.match(server,/req\.method===\'GET\'\|\|req\.method===\'POST\'/)});
test('admin server does not return the HTML shell for unknown API-like paths',()=>{const server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(server,/rel!==\'\/\'&&rel!==\'\/index\.html\'/);assert.match(server,/登录已失效，请重新登录/)});
test('container data directory uses the installer-managed non-root identity',()=>{const dockerfile=fs.readFileSync(new URL('../Dockerfile',import.meta.url),'utf8'),compose=fs.readFileSync(new URL('../compose.yml',import.meta.url),'utf8'),bootstrap=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8');assert.match(dockerfile,/AEGIS_UID=10001/);assert.match(compose,/user: "10001:10001"/);assert.match(bootstrap,/chown -R 10001:10001 data/)});
test('agent page supports domains, route selection and explicit offline cleanup',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(html,/失联机器会保留/);assert.match(js,/agent-domain/);assert.match(js,/data-route-id/);assert.match(js,/从面板删除/);assert.match(server,/replaceAgentDeployments/);assert.match(server,/the local agent cannot be deleted/)});
test('glass agent page has global certificate email and a working secure enrollment flow',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(html,/id="add-agent"/);assert.match(html,/id="agent-modal"/);assert.match(html,/id="certificate-email"/);assert.doesNotMatch(html,/id="agent-email"/);assert.match(html,/APP_VERSION/);assert.match(js,/\/agents\/enrollment/);assert.doesNotMatch(js,/value\('#agent-email'\)/);assert.match(css,/\.agent-notice/);assert.match(css,/\.agent-modal-card/);assert.match(server,/settings\.certificateEmail/);assert.match(server,/agent-install\.sh/);assert.match(server,/agent-upgrade\.sh/);assert.match(server,/app\.js\?v=/)});
test('agent installer never persists its single-use enrollment token',()=>{const installer=fs.readFileSync(new URL('../scripts/agent-install.sh',import.meta.url),'utf8'),compose=fs.readFileSync(new URL('../compose.agent.yml',import.meta.url),'utf8');assert.match(installer,/TOKEN_ENV/);assert.match(installer,/rm -f "\$TOKEN_ENV"/);assert.doesNotMatch(compose,/ENROLLMENT_TOKEN/)});
test('agent compatibility upgrade preserves its identity and does not re-enroll',()=>{const upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8'),compose=fs.readFileSync(new URL('../compose.agent.yml',import.meta.url),'utf8');assert.match(upgrade,/data\/identity\.json/);assert.doesNotMatch(upgrade,/ENROLLMENT_TOKEN|--enroll/);assert.match(upgrade,/--force-recreate/);assert.match(compose,/"127\.0\.0\.1:8080:8080"/)});
test('main and agent nginx configurations reject unrelated hostnames',()=>{for(const file of ['../scripts/configure-domain.sh','../scripts/agent-configure-domain.sh']){const script=fs.readFileSync(new URL(file,import.meta.url),'utf8');assert.match(script,/if \(\\\$host != \$DOMAIN\) \{ return 421; \}/);assert.match(script,/tr '\[:upper:\]' '\[:lower:\]'/)}});
test('dashboard shows daily values and per-machine proxy telemetry',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');for(const id of ['m-month-traffic','m-agents','traffic-insights','dashboard-machines'])assert.match(html,new RegExp(`id="${id}"`));assert.match(js,/m\.telemetry\?\.monthBytes/);assert.match(js,/traffic-day/);assert.match(js,/traffic-insights/);assert.match(css,/\.machine-overview/);assert.match(css,/\.traffic-track/);assert.match(server,/aggregateTelemetry/);assert.match(server,/setInterval\(\(\)=>\{if\(dashboardClients\.size\)pushDashboard\(\)\},15000\)/);assert.match(server,/event: rate/);assert.match(js,/event==='rate'/)});
test('panel icon is customizable from account settings via upload or server-side URL fetch',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),icon=fs.readFileSync(new URL('../src/panel-icon.js',import.meta.url),'utf8');assert.match(html,/id="icon-file"/);assert.match(html,/id="icon-url"/);assert.match(html,/id="icon-preview"/);assert.match(js,/applyPanelIcon/);assert.match(js,/\/account\/icon/);assert.match(js,/\/branding/);assert.match(css,/\.brand-mark img/);assert.match(server,/'\/branding'/);assert.match(server,/panelIcon/);assert.match(server,/fetchPanelIcon/);assert.match(icon,/guardedLookup\(false\)/);assert.match(icon,/MAX_ICON_BYTES = 256 \* 1024/);
  // The branding response must not be browser-cached, or a freshly saved icon reverts on refresh.
  const branding=server.match(/rel === '\/branding'\) return json\([^\n]*/);assert.ok(branding);assert.doesNotMatch(branding[0],/max-age/)});
test('agents support IP reverse-proxy mode with panel-driven switching between domain and IP',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),api=fs.readFileSync(new URL('../src/agent-api.js',import.meta.url),'utf8'),main=fs.readFileSync(new URL('../src/agent-main.js',import.meta.url),'utf8'),ip=fs.readFileSync(new URL('../scripts/agent-configure-ip.sh',import.meta.url),'utf8'),install=fs.readFileSync(new URL('../scripts/agent-install.sh',import.meta.url),'utf8'),apply=fs.readFileSync(new URL('../scripts/agent-host-domain-apply.sh',import.meta.url),'utf8');assert.match(html,/留空＝用本机 IP 反代/);assert.match(js,/proxyMode/);assert.match(js,/IP 反代/);assert.match(server,/desiredMode='ip'/);assert.match(server,/本机代理域名不能为空/);assert.match(api,/--mode ip/);assert.match(api,/desiredMode:agent\.desiredMode/);assert.match(main,/requestIpSwitch/);assert.match(main,/function effectiveMode/);assert.match(main,/proxyMode:effectiveMode\(\)/);assert.match(ip,/listen 80 default_server/);assert.match(ip,/AGENT_PROXY_MODE ip/);assert.match(install,/--mode\) MODE=/);assert.match(install,/agent-configure-ip\.sh/);assert.match(apply,/"\$MODE" = ip/);assert.match(apply,/agent-configure-ip\.sh/);const upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8');assert.match(upgrade,/install -m 0755 "\$TMP_DIR\/source\/scripts\/agent-configure-ip\.sh"/);assert.match(upgrade,/"\$MODE" = ip/)});
test('node table becomes cards on phones and the deploy picker is a selectable chip grid',()=>{const css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(css,/@media\(max-width:760px\)\{[^]*\.data-table tr\{display:block/);assert.match(css,/\.agent-route-list\{[^}]*grid-template-columns:repeat\(auto-fill/);assert.match(css,/\.agent-route-list label\.checked\{/);assert.match(js,/route-bulk route-all/);assert.match(js,/route-bulk route-none/);assert.match(js,/classList\.toggle\('checked'/)});
test('the top-right mobile menu can reach every page including account, audit and deployment',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');const menu=html.match(/<nav class="mobile-menu-panel">[\s\S]*?<\/nav>/);assert.ok(menu,'mobile menu exists');const pages=[...menu[0].matchAll(/data-page="([^"]+)"/g)].map(m=>m[1]);for(const page of ['dashboard','nodes','agents','traffic','diagnostics','notifications','audit','account','deployment'])assert.ok(pages.includes(page),`mobile menu missing ${page}`);assert.match(html,/id="nav-toggle"/);assert.match(css,/\.mobile-menu-panel\{/);assert.match(js,/nav-toggle'\)\.onclick/);assert.match(js,/function closeMenu/)});
test('the panel and agent CLIs offer an interactive console and a confirmed one-click uninstall',()=>{const panel=fs.readFileSync(new URL('../scripts/aegis-relay',import.meta.url),'utf8'),agent=fs.readFileSync(new URL('../scripts/aegis-relay-agent',import.meta.url),'utf8');for(const c of [panel,agent]){assert.match(c,/ACTION=\$\{1:-menu\}/);assert.match(c,/AegisRelay .*控制台/);assert.match(c,/do_uninstall\(\)\{/);assert.match(c,/确认卸载请输入 yes/);assert.match(c,/rm -rf -- "\$INSTALL_DIR"/);assert.match(c,/uninstall\) do_uninstall/)}assert.match(panel,/aegis-relay-domain\.path/);assert.match(agent,/aegis-relay-agent-domain\.path/)});
test('help.css no longer hardcodes a dark advanced-settings panel over the theme',()=>{const help=fs.readFileSync(new URL('../web/help.css',import.meta.url),'utf8');assert.doesNotMatch(help,/#0a1018/);assert.doesNotMatch(help,/\.advanced-settings\s*\{[^}]*background:[^};]*#[0-9a-fA-F]/)});
test('a dark theme is available via a persisted top-bar toggle',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');assert.match(html,/id="theme-toggle"/);assert.match(html,/name="color-scheme" content="light dark"/);assert.match(css,/:root\[data-theme="dark"\]\{/);assert.match(css,/:root\[data-theme="dark"\]\{[^}]*--surface:[^}]*--text:/);assert.match(js,/function toggleTheme/);assert.match(js,/dataset\.theme/);assert.match(js,/aegis-theme/)});
test('the login page and shell stay a quiet tool UI without landing-page decoration',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  // no marketing hero, slogans, glow/orb art or decorative metric icons
  for(const gone of ['auth-art','auth-features','auth-grid-glow','orb-one','hero-orbit','metric-icon','你的媒体节点','所有节点，一眼掌握'])assert.doesNotMatch(html,new RegExp(gone));
  // no English uppercase eyebrow labels above Chinese headings
  assert.doesNotMatch(html,/class="eyebrow">[A-Z][A-Z -]+</);assert.doesNotMatch(js,/eyebrow:'[A-Z]/);assert.doesNotMatch(js,/class="eyebrow">[A-Z][A-Z -]+</);
  // the page title lives in the top bar only; page intros carry no duplicate <h2>
  assert.doesNotMatch(html,/class="section-intro"><div><h2>/);
  // the login is one plain card; no gradients anywhere in the stylesheet
  assert.match(html,/class="brand auth-brand"/);assert.doesNotMatch(css,/gradient\(/);
  assert.match(css,/\.empty-state\{/);assert.match(css,/\.dot\.warn\{background:var\(--amber\)\}/)});
test('the desktop node table keeps a bordered address field and a quiet sans path',()=>{const css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');assert.match(css,/\.cell-addr\{[^}]*border:1px solid var\(--line\)[^}]*border-radius/);assert.doesNotMatch(css,/\.node-path\{[^}]*var\(--mono\)/);assert.match(css,/tbody tr:hover td\{background:var\(--surface-2\)\}/);// the compact density overrides that fought the refinement must be gone
  assert.doesNotMatch(css,/\.data-table td\{padding:10px 14px\}/)});
test('the panel installer confirms via a menu on /dev/tty before making any changes',()=>{const bootstrap=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8');assert.match(bootstrap,/AegisRelay 面板安装/);assert.match(bootstrap,/1\) 确认，开始安装/);assert.match(bootstrap,/read -r AEGIS_CONFIRM < \/dev\/tty/);assert.match(bootstrap,/已取消，未做任何修改/);// the confirmation must sit before the apt install so a cancel changes nothing
  assert.ok(bootstrap.indexOf('AegisRelay 面板安装')<bootstrap.indexOf('apt-get update'),'confirmation runs before apt')});
test('installers ensure apparmor_parser exists so docker builds on minimal AppArmor kernels',()=>{const bootstrap=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8'),agent=fs.readFileSync(new URL('../scripts/agent-install.sh',import.meta.url),'utf8');for(const s of [bootstrap,agent]){assert.match(s,/command -v apparmor_parser/);assert.match(s,/apt-get install -y apparmor/)}});
test('a finished domain switch stops surfacing a lingering success banner',()=>{const server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(server,/ongoingDomainChange/);assert.match(server,/change\.state==='active'&&\(!change\.currentDomain\|\|change\.currentDomain===liveEndpoint\)/)});
test('install-time domain wizard confirms panel and proxy domains in two steps with same-domain default',()=>{const wizard=fs.readFileSync(new URL('../scripts/domain-wizard.sh',import.meta.url),'utf8'),bootstrap=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8'),cli=fs.readFileSync(new URL('../scripts/aegis-relay',import.meta.url),'utf8');assert.match(wizard,/步骤 1\/2 - 面板域名/);assert.match(wizard,/步骤 2\/2 - 本机 Emby 反代域名/);assert.match(wizard,/回车默认同面板域名/);assert.match(wizard,/PROXY_DOMAIN="\$PANEL_DOMAIN"/);assert.match(wizard,/< \/dev\/tty/);assert.match(wizard,/configure-domain\.sh/);assert.match(wizard,/configure-local-domain\.sh/);assert.match(bootstrap,/domain-wizard\.sh/);assert.match(bootstrap,/是否现在配置域名/);assert.match(cli,/domain-wizard\.sh/)});
test('local agent domain changes use an automatic constrained host workflow and separated client origin',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),bootstrap=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8'),nginx=fs.readFileSync(new URL('../scripts/configure-local-domain.sh',import.meta.url),'utf8');assert.match(html,/面板一键切换/);assert.match(js,/切换代理域名/);assert.match(js,/watchDomainSwitch/);assert.match(server,/requestDomainSwitch/);assert.match(server,/clientBaseUrl/);assert.match(server,/splitDomains/);assert.match(bootstrap,/aegis-relay-domain\.path/);assert.match(nginx,/控制面/);assert.match(nginx,/本地数据面/);assert.match(nginx,/旧代理域名已从 Nginx 路由移除/)});
test('the mobile menu exposes exactly the same pages, in the same order, as the desktop nav',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');const desktop=[...(html.match(/<nav>([\s\S]*?)<\/nav>/)||['',''])[1].matchAll(/data-page="([^"]+)"/g)].map(m=>m[1]);const mobile=[...((html.match(/mobile-menu-panel">([\s\S]*?)<\/nav>/)||['',''])[1]).matchAll(/data-page="([^"]+)"/g)].map(m=>m[1]);assert.ok(desktop.length>=8,'desktop nav should list every page');assert.deepEqual(mobile,desktop);/* 移动端功能栏必须与桌面导航同步，缺一页就会出现“移动端功能栏没有同步更新” */assert.ok(desktop.includes('access'),'访问监控 must be present in both navs')});
test('single-domain panel setup clears any stale split reverse-proxy domain, while split setup sets it',()=>{const single=fs.readFileSync(new URL('../scripts/configure-domain.sh',import.meta.url),'utf8'),split=fs.readFileSync(new URL('../scripts/configure-local-domain.sh',import.meta.url),'utf8');
  // configure-domain.sh establishes a single-domain panel, so it must clear LOCAL_PROXY_BASE_URL,
  // otherwise a panel that was once split keeps splitDomains=true against a proxy host Nginx no longer
  // serves (node requests on the panel domain then 404). The split wizard re-sets it right after.
  assert.match(single,/set_env LOCAL_PROXY_BASE_URL ""/);
  assert.match(single,/set_env PUBLIC_BASE_URL "https:\/\/\$DOMAIN"/);
  assert.match(split,/set_env LOCAL_PROXY_BASE_URL "https:\/\/\$PROXY_DOMAIN"/);});
test('new-node drawer can pick a deploy agent so the created address uses that machine domain',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  assert.match(html,/id="deploy-agent"/);assert.match(html,/id="deploy-agent-field"/);
  assert.match(js,/populateDeployAgents/);assert.match(js,/agentId:value\('#deploy-agent'\)/);
  // create endpoint deploys onto the chosen agent so credentialsFor()/routeBaseUrl uses its domain
  assert.match(server,/deployAgentId/);assert.match(server,/deploymentId\(deployAgentId,r\.id\)/);});
test('agent container recreate recovers from a port held by a stale container instead of going offline',()=>{const upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8'),install=fs.readFileSync(new URL('../scripts/agent-install.sh',import.meta.url),'utf8'),cli=fs.readFileSync(new URL('../scripts/aegis-relay-agent',import.meta.url),'utf8');
  // --force-recreate stops the old container first, so an unrecovered "port is already allocated"
  // failure leaves the machine with NO agent and offline in the panel. Every path that recreates the
  // container must clean up the stale container and retry.
  for(const [name,script] of [['agent-upgrade.sh',upgrade],['agent-install.sh',install],['aegis-relay-agent',cli]]){
    assert.match(script,/--remove-orphans/,`${name} should prune orphan containers`);
    assert.match(script,/docker ps -aq --filter name=aegis-relay-agent/,`${name} should find the stale container`);
    assert.match(script,/docker rm -f \$STALE/,`${name} should force-remove the stale container`);
    // Removing containers does not free a leaked docker-proxy: it holds the port with no container
    // attached, so the process itself must be reaped — scoped to this agent's own published address.
    assert.match(script,/free_agent_port/,`${name} should reap a leaked docker-proxy`);
    assert.match(script,/-host-port 8080 /,`${name} should match only port 8080 proxies`);
    assert.match(script,/-host-ip \$PUB /,`${name} should match only its own publish address`);
    assert.match(script,/systemctl restart docker/,`${name} should tell the operator the last resort`);
    // Third cause: nothing holds the port but dockerd's own reservation is stale — only a daemon
    // restart clears it. That bounces every container on the host, so it may only happen automatically
    // when this agent is the sole workload; otherwise just instruct the operator.
    assert.match(script,/docker ps -q .*\| head -n1/,`${name} should only auto-restart docker when no other container runs`);
  }});
test('a broken third-party APT repo cannot abort installers or entry reconfiguration',()=>{const files=['../scripts/agent-configure-domain.sh','../scripts/agent-configure-ip.sh','../scripts/configure-domain.sh','../scripts/configure-local-domain.sh','../scripts/agent-install.sh','../scripts/bootstrap.sh'];
  for(const file of files){const script=fs.readFileSync(new URL(file,import.meta.url),'utf8');
    // These scripts run under `set -eu`, so a bare `apt-get update` lets any unrelated dead repo on the
    // machine (e.g. a 402 from a third-party source) abort the whole install/reconfigure.
    assert.doesNotMatch(script,/^\s*apt-get update\s*$/m,`${file} must not let apt-get update abort the script`);
    assert.match(script,/apt-get update \|\| echo/,`${file} should warn and continue when apt indexes fail`);
    // The install itself stays fatal, so a genuinely missing package is still a hard error.
    assert.match(script,/apt-get install -y/,`${file} should still install packages`);}
  // A failed entry reconfiguration must be reported, not swallowed by `|| true`.
  const upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8');
  assert.doesNotMatch(upgrade,/agent-configure-(ip|domain)\.sh[^\n]*\|\| true/,'upgrade must not silently swallow a failed entry reconfigure');
  assert.match(upgrade,/Nginx 仍沿用旧配置/,'upgrade should warn that the new Nginx tuning was not applied');});
test('agent cards can be renamed and reordered from the panel',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  // rename: the PATCH endpoint already accepted a name, the card just had no field for it
  assert.match(js,/class="agent-name"/);
  assert.match(js,/JSON\.stringify\(\{name,routeIds,bandwidthMbps\}\)/);
  assert.match(js,/机器名称不能为空/);
  // a machine is one line that opens; its name is edited in the settings, next to the button that saves it
  assert.match(js,/<label>机器名称<input class="agent-name"/);
  // reorder: drag the card by a handle, same interaction as the node table
  assert.match(js,/bindAgentDrag/);assert.match(js,/persistAgentOrder/);
  assert.match(js,/dragAgentId/);
  assert.doesNotMatch(js,/move-up|move-down/);
  assert.match(css,/\.agent-card\.dragging/);
  assert.match(css,/\.agent-card\.drop-above/);
  assert.match(js,/class="agent-toggle" type="button" aria-expanded/);
  // server must accept and return the order, and list machines by it
  assert.match(server,/agent\.sortOrder=numeric\(b\.sortOrder,-10000,10000\)/);
  assert.match(server,/slimTelemetry\(v\.telemetry\)\}\}\)\.sort\(\(a,b\)=>a\.sortOrder-b\.sortOrder\)/);});
test('compose files stay parseable by docker-compose v1 and a bad one can never destroy a running agent',()=>{
  // Debian 11 ships docker-compose 1.25, which parses a file WITHOUT `version:` as the ancient v1
  // format (top-level keys = service names) and errors out on `services:`.
  for(const file of ['../compose.agent.yml','../compose.yml']){const yml=fs.readFileSync(new URL(file,import.meta.url),'utf8');
    assert.match(yml,/^version: "3\.7"$/m,`${file} must declare a compose file format version`);
    assert.match(yml,/^services:$/m,`${file} must still define services`);}
  const upgrade=fs.readFileSync(new URL('../scripts/agent-upgrade.sh',import.meta.url),'utf8');
  // The new compose file must be parse-checked and rolled back BEFORE any container is touched.
  assert.match(upgrade,/compose\.agent\.yml\.bak/,'upgrade should back up the live compose file');
  assert.match(upgrade,/if ! compose config >\/dev\/null 2>&1; then/,'upgrade should validate the new compose file');
  assert.ok(upgrade.indexOf('compose config')<upgrade.indexOf('agent_up --force-recreate'),'validation must run before the container is recreated');
  // Container removal is only ever correct for a stuck port; every other failure must leave the
  // running agent alone (an unparseable compose file previously destroyed healthy agents).
  for(const [name,file] of [['agent-upgrade.sh','../scripts/agent-upgrade.sh'],['agent-install.sh','../scripts/agent-install.sh'],['aegis-relay-agent','../scripts/aegis-relay-agent']]){
    const script=fs.readFileSync(new URL(file,import.meta.url),'utf8');
    assert.match(script,/\*"port is already allocated"\*\|\*"ddress already in use"\*\) ;;/,`${name} should only clean up on a port conflict`);
    assert.match(script,/已保留现有容器、不做任何清理/,`${name} should say it kept the container`);}});
test('compose files avoid default-value interpolation that older docker-compose rejects',()=>{
  const strip=t=>t.split('\n').filter(l=>!l.trim().startsWith('#')).join('\n');
  const agent=strip(fs.readFileSync(new URL('../compose.agent.yml',import.meta.url),'utf8'));
  const panel=strip(fs.readFileSync(new URL('../compose.yml',import.meta.url),'utf8'));
  // Old docker-compose builds (Debian 11 ships 1.25.x) have been reported to fail on ${VAR:-default}
  // with "Invalid interpolation format". Never use that form in a shipped compose file.
  for(const [name,text] of [['compose.agent.yml',agent],['compose.yml',panel]])
    assert.doesNotMatch(text,/\$\{[^}]*:-/,`${name} must not use default-value interpolation`);
  // The agent's values are constants in practice, so its file needs no interpolation at all.
  assert.doesNotMatch(agent,/\$\{/, 'compose.agent.yml should be free of variable interpolation');
  assert.match(agent,/- "127\.0\.0\.1:8080:8080"/);
  // The panel's publish IPs genuinely change (0.0.0.0 before HTTPS -> 127.0.0.1 after), so they stay
  // variables — which means the installer must guarantee they exist, or they would resolve to empty.
  assert.match(panel,/\$\{PROXY_PUBLISH_IP\}/);assert.match(panel,/\$\{ADMIN_PUBLISH_IP\}/);
  const boot=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8');
  assert.match(boot,/ensure_env ADMIN_PUBLISH_IP/);assert.match(boot,/ensure_env PROXY_PUBLISH_IP/);
  assert.ok(boot.indexOf('ensure_env PROXY_PUBLISH_IP')<boot.indexOf('docker compose up -d --build'),'defaults must be ensured before compose runs');});

// A management-only panel machine has no proxy domain of its own, so the request that saves its
// deployed nodes must not carry `domain` — otherwise the server's local-agent domain validation
// ("代理域名不能与面板域名相同" / "本机代理域名不能为空") rejects the whole PATCH and the node
// selection is silently discarded, leaving the panel machine permanently serving every node.
test('deploying nodes and switching the proxy domain are separate agent-card actions',()=>{
  const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),
        css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
  const save=js.match(/\.save-agent'\)\.onclick=async\(\)=>\{[\s\S]*?\};\n/);
  assert.ok(save,'the agent card must keep a .save-agent handler');
  assert.match(save[0],/routeIds/);
  assert.doesNotMatch(save[0],/domain/,'saving nodes must not submit the proxy domain');
  assert.doesNotMatch(save[0],/watchDomainSwitch/);
  const swap=js.match(/\.switch-domain'\);if\(switchDomain\)switchDomain\.onclick=async\(\)=>\{[\s\S]*?\};\n/);
  assert.ok(swap,'the proxy domain must have its own button');
  assert.match(swap[0],/JSON\.stringify\(\{domain\}\)/,'the domain button submits only the domain');
  assert.doesNotMatch(swap[0],/routeIds/);
  assert.match(swap[0],/watchDomainSwitch/);
  assert.match(js,/class="btn ghost switch-domain"/);
  assert.doesNotMatch(js,/save-agent" \$\{working\?'disabled':''\}/,'a pending domain switch must not block node deployment');
  assert.match(css,/\.agent-domain-row/);
});

// The deploy-target selector must be exclusive: if every new node were also deployed to the panel
// machine, a management-only panel would silently re-acquire every node and the operator would have
// to uncheck it again after every create. The panel stays as the fallback only when nothing usable
// was picked — a remote agent with no domain/IP yet cannot serve the client address it would hand out.
test('a picked remote agent becomes the sole deploy target for a new node',()=>{
  const server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),
        html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
  const create=server.match(/rel === '\/routes'\) \{[\s\S]*?route\.created[^\n]*\n/);
  assert.ok(create,'the POST /routes handler must be findable');
  assert.match(create[0],/const deployAgentId=String\(b\.agentId\|\|''\),deployAgent=/);
  assert.match(create[0],/if\(!deployAgent\|\|!agentEntryUrl\(deployAgent\)\)ensureLocalDeployment/);
  assert.doesNotMatch(create[0],/routes\.push\(r\);ensureLocalDeployment/,'local must no longer be unconditional');
  assert.match(server,/import \{ agentEntryUrl,/);
  assert.match(html,/面板本机不会再跟着开一份/);
});

// Saving a node selection on a remote machine takes effect on that machine's next heartbeat, so the
// card is briefly 「等待同步」. Without a follow-up poll the operator is left staring at a stale card
// and concludes the de-selection did nothing.
test('saving node deployment on a remote machine watches until it is applied',()=>{
  const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(js,/function watchAgentSync\(\)/);
  const save=js.match(/\.save-agent'\)\.onclick=async\(\)=>\{[\s\S]*?\};\n/);
  assert.ok(save);
  assert.match(save[0],/watchAgentSync\(\)/,'a remote save must poll until the machine reports in sync');
  assert.match(save[0],/正在下发到该机器/,'the toast must say the change is still being pushed');
  const watch=js.match(/function watchAgentSync\(\)\{[\s\S]*?\n\}/);
  assert.ok(watch);
  assert.match(watch[0],/!a\.inSync/);
  assert.match(watch[0],/syncWatchUntil/,'the poll must be time-bounded, not endless');
});
test('the panel ships its own fonts and serves only bundled font files with long-lived caching',()=>{
  const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),fonts=fs.readFileSync(new URL('../web/fonts.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  assert.match(html,/<link rel="stylesheet" href="fonts\.css">/);
  // no third-party font hosts: everything is served by the panel itself
  assert.doesNotMatch(html+fonts,/fonts\.googleapis|fonts\.gstatic|cdn\./);
  for(const m of fonts.matchAll(/url\(fonts\/([^)]+)\)/g))assert.ok(fs.existsSync(new URL(`../web/fonts/${m[1]}`,import.meta.url)),`missing ${m[1]}`);
  assert.match(fonts,/font-family: 'Aegis CJK'/);assert.match(css,/--font:"Aegis Sans","Aegis UI","Aegis CJK"/);
  assert.ok(fs.existsSync(new URL('../web/fonts/OFL.txt',import.meta.url)));
  assert.ok(server.includes('/^[a-z0-9-]+\\.woff2$/'));assert.match(server,/immutable/);
});
test('the dashboard draws each node as a coloured line through its proxy machine to the origin',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');assert.match(html,/id="dashboard-nodes" class="route-map"/);assert.match(js,/function renderRouteMap\(/);assert.match(js,/function lineBadge\(/);assert.ok((js.match(/lineBadge\(r\)/g)||[]).length>=2,'node table and traffic table both carry the line badge');for(let i=1;i<=8;i++)assert.match(css,new RegExp(`--l${i}:#`));assert.match(css,/\.rm-track\.off/);assert.doesNotMatch(css,/gradient\(/)});
test('every Chinese character in the panel UI is inside the single-file UI font subset',()=>{const css=fs.readFileSync(new URL('../web/fonts.css',import.meta.url),'utf8'),faces=[...css.matchAll(/font-family: 'Aegis UI';[\s\S]*?unicode-range: ([^;]+);/g)];assert.equal(faces.length,2,'regular and semibold UI faces');const ranges=faces[0][1].split(',').map(x=>x.trim().slice(2).split('-').map(h=>parseInt(h,16)));const covered=c=>ranges.some(([a,b=a])=>c>=a&&c<=b);const missing=new Set();for(const f of ['../web/index.html','../web/app.js'])for(const ch of fs.readFileSync(new URL(f,import.meta.url),'utf8')){const c=ch.codePointAt(0);if(c>=0x4E00&&c<=0x9FFF&&!covered(c))missing.add(ch)}assert.equal([...missing].join(''),'','run scripts/build-ui-font.py to add these characters');for(const w of ['400','600'])assert.ok(fs.existsSync(new URL(`../web/fonts/noto-sans-sc-ui-${w}.woff2`,import.meta.url)))});
test('panel assets are fingerprinted by content, cached long-term only on a matching hash, and precompressed',()=>{const server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(server,/createHash\('sha256'\)/);assert.match(server,/app\.js\?v=\$\{staticAssets\.get\('\/app\.js'\)\.hash\}/);assert.doesNotMatch(server,/app\.js\?v=\$\{APP_VERSION\}/,'a web-only change keeps the version, so a version-keyed cache would go stale');assert.match(server,/u\.searchParams\.get\('v'\)===asset\.hash\?CACHE_FOREVER:'no-cache'/);assert.match(server,/brotliCompressSync/);assert.match(server,/gzipSync/);assert.match(server,/sendAsset\(req,res,ui,'no-store'\)/)});
test('the route map prints each proxy machine once as a shared station column and counts running nodes from all machines',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');assert.match(js,/rm-header/);assert.match(js,/--stations/);assert.match(css,/repeat\(var\(--stations,1\),minmax\(0,1fr\)\)/);assert.match(js,/function badgeCode\(/);assert.match(js,/state\.routes\.filter\(r=>r\.enabled\)\.length\} 个运行中/);assert.doesNotMatch(css,/\.page\{[^}]*max-width:1480px/)});
test('console polish: keyboard closes layers, units stay consistent, secondary pages filter and sort',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
  assert.match(js,/const label=time\+' · '\+rateText\(value,true\)/,'tooltip uses the same Mbps/Gbps formatter as the reading');
  assert.match(js,/\['#login','#login-btn'\],\['#setup','#setup-btn'\]/,'Enter submits login and setup');
  assert.match(js,/\['#agent-modal','#import-modal','#modal'\]\.find/,'Escape closes modals before the drawer');assert.match(js,/closeDrawer\(\)\}\n?\s*else if\(!\$\('#mobile-menu'\)/);
  assert.equal((css.match(/^\.topbar\{/gm)||[]).length,1,'one .topbar rule');assert.equal((css.match(/@media\(max-width:760px\)\{\n/g)||[]).length,1,'one multi-rule 760px block');
  assert.match(css,/\.nav-toggle\{display:none!important/);assert.doesNotMatch(js,/\$\('#nav-toggle'\)\.click\(\)/);
  assert.match(html,/class="dash-pair"/);assert.match(html,/class="account-grid"/);
  assert.match(html,/data-sort="month"/);assert.match(js,/progress\.hidden=!quota/);assert.match(js,/cells\[9\]\.classList\.toggle\('bad'/);
  assert.match(html,/id="access-suspicious"/);assert.match(html,/id="access-search"/);assert.doesNotMatch(js,/⚠ 疑似|✓ 安全/);
  assert.match(js,/const DIAG_CONCURRENCY=2/);assert.match(html,/id="copy-diagnostic"/);
  assert.match(js,/'login\.failed':'登录失败'/);assert.match(html,/id="audit-search"/)});
test('dashboard opens with a full rate trace, 24-hour times, untangled topology and folded offline machines',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  assert.match(server,/rateHistory:rateHistory\.list\(\)/,'dashboard and SSE carry the in-memory rate buffer');
  assert.match(js,/seedRate\(data\.rateHistory\)/);assert.match(js,/\$\('#rate-note'\)\.hidden=samples\.length>=2/);
  assert.doesNotMatch(js,/new Date\([^)]*\)\.toLocale|toLocaleTimeString|toTimeString/,'timestamps go through fmtDateTime / fmtTime');
  assert.match(js,/const fmtDateTime=/);assert.match(js,/const fmtTime=/);
  assert.match(js,/function untangle\(/);assert.match(js,/const \{L:routes,R:stations\}=untangle\(allRoutes,allStations\)/);
  assert.match(js,/class="machine-row"/);assert.match(js,/const machineDown=/);
  assert.match(js,/sort\(\(a,b\)=>Number\(!!b\.suspicious\)-Number\(!!a\.suspicious\)\)/,'suspicious access nodes first');
  assert.match(js,/class="runtime-summary/);
  assert.match(html,/id="rate-y"/);assert.equal((html.match(/class="kpi"/g)||[]).length,4);
  assert.match(css,/\.sidebar\{[^}]*background:var\(--rail\)/);assert.match(css,/--rail:#1b2676/);
  assert.match(css,/\.line-badge\{[^}]*var\(--lc/);
  assert.doesNotMatch(css,/color:var\(--text-2\)!important;font:11px var\(--mono\)/,'line badges are no longer forced grey');
  assert.doesNotMatch(css,/gradient\(/)});
test('nodes can pick an icon from online GitHub icon libraries through the panel proxy',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),snap=fs.readFileSync(new URL('../src/snapshot.js',import.meta.url),'utf8');for(const id of ['icon-modal','icon-lib','icon-search','icon-grid','pick-icon','clear-icon'])assert.match(html,new RegExp(`id="${id}"`));assert.match(js,/\/icon-libraries\//);assert.match(js,/call\('\/node-icons'/);assert.match(server,/routeIcon\(b\.icon\)/);assert.match(server,/pruneNodeIcons\(\)/);assert.doesNotMatch(snap,/icon/)});
test('a topology link stays lit while its node has a connection instead of blinking with the rate',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(server,/links\[n\.id\]=Number\(n\.active\)\|\|0/);assert.match(js,/n\.active=r\.links\[n\.id\]/);assert.match(js,/Number\(n\.active\)>0\)\)e\.busyAt=now/);assert.match(js,/now-\(e\.busyAt\|\|0\)<LINK_HOLD_MS/)});
test('rate smoothing, dense topology, one-click agent update and custom node icons are wired',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
  assert.match(html,/id="rate-smooth"/);assert.match(js,/function smoothSeries/);assert.match(js,/smoothRate\?smoothSeries\(samples\):samples/);
  assert.match(js,/svg\.classList\.toggle\('dense',mapState\.edges\.length>=DENSE_LINKS\)/);assert.match(css,/\.wires\.dense>g\.idle:not\(\.lit\)\{opacity/);assert.match(js,/MAP_VIEW_KEY/);
  assert.match(js,/\/agents\/\$\{agent\.id\}\/update/);assert.match(server,/agents\\\/\(\[\^\/\]\+\)\\\/update\$/);assert.match(js,/sudo aegis-relay-agent update/);
  assert.match(html,/id="icon-image-url"/);assert.match(html,/id="node-icon-file"/);assert.match(server,/data:image\\\/\(\?:png\|jpeg\|gif\|webp\);base64/);
  assert.match(css,/@media\(min-width:961px\) and \(max-height:860px\)/);assert.doesNotMatch(css,/gradient\(/)});
test('recovery codes can be used at login and are only spent after the password checks out',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');assert.match(html,/id="recovery"/);assert.match(html,/id="use-recovery"/);assert.match(js,/recovery:value\('#recovery'\)/);assert.match(server,/if \(passwordOk && totpOn && !second && b\.recovery\)/)});
test('a rejected node edit leaves the node untouched and refreshes keep unsaved machine edits',()=>{const js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');const patch=server.slice(server.indexOf("const nextAlias=b.alias!==undefined"));assert.ok(patch.indexOf('nextUpstreams=upstreamChange?await validateUpstreamList')<patch.indexOf('let switchedKey=null'));assert.match(js,/const drafts=new Map\(\)/);assert.match(js,/input\.value!==input\.defaultValue/)});
test('the panel can check GitHub for a newer commit and update itself through a constrained host unit',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),boot=fs.readFileSync(new URL('../scripts/bootstrap.sh',import.meta.url),'utf8'),host=fs.readFileSync(new URL('../scripts/host-panel-update.sh',import.meta.url),'utf8');
  assert.match(html,/id="panel-update-btn"/);assert.match(js,/function loadPanelUpdate/);assert.match(js,/fetch\(`\$\{base\}\/status`\)/);
  assert.match(server,/rel === '\/panel-update'/);assert.match(server,/verifyPassword\(String\(b\.password\|\|''\),admin\(\)\.passwordHash\)/);assert.match(server,/api\.github\.com\/repos\/bear4f\/aegis-relay\/commits\/main/);
  assert.match(boot,/aegis-relay-update\.path/);assert.match(boot,/data\/panel-commit/);assert.match(boot,/host-panel-update-ready/);
  assert.match(host,/rm -f "\$REQUEST"\nprintf/);assert.match(host,/\/usr\/local\/bin\/aegis-relay update/)});
test('outdated machines can all be updated from one button, or right after the panel itself',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(html,/id="update-all-agents"[^>]*hidden/);assert.match(js,/function updatableAgents/);assert.match(js,/a\.canRemoteUpdate&&a\.status!=='offline'/);assert.match(js,/call\('\/agents\/update-all'/);assert.match(fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8'),/sharedDomains\.items\.some\(item=>item\.data\?\.current===id\)/);assert.match(html,/id="panel-update-machines" type="checkbox" checked/);assert.match(js,/machines:\$\('#panel-update-machines'\)\.checked/)});
test('the live rate is split by machine and every machine card draws its own trace from real samples',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(html,/id="flow"/);assert.match(js,/function renderFlow\(/);assert.match(js,/function trackMachines\(/);assert.match(js,/function paintAgentLive\(/);
  for(let i=1;i<=6;i++)assert.equal((css.match(new RegExp(`--m${i}:#`,'g'))||[]).length,3,'machine colour in light, dark and on the frame');
  const nav=html.match(/<nav>[\s\S]*?<\/nav>/)[0];assert.equal((nav.match(/data-page=/g)||[]).length,(nav.match(/<svg/g)||[]).length,'every nav item has its icon')});

test('shared domain settings keep the token write-only and show who takes new viewers',()=>{
  const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  assert.match(html,/id="shared-token" type="password"/);assert.match(html,/id="shared-panels"/);assert.match(js,/function openAddressMenu/);assert.match(html,/id="channel-base"[^>]*hidden/);
  assert.match(js,/function renderShared/);assert.match(js,/setValue\('#shared-token',''\)/);assert.match(js,/新观众走这台/);
});

test('the overview names what needs attention, lists stay short, and phones see the traffic',()=>{const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),js=fs.readFileSync(new URL('../web/app.js',import.meta.url),'utf8'),css=fs.readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(html,/id="alerts"[^>]*hidden/);assert.match(js,/function dashboardAlerts\(/);assert.match(js,/openMachine\(list\[i\]\.id\)/);
  assert.match(html,/<th>节点<\/th><th>速率<\/th><th>本月流量<\/th>/);assert.match(js,/option\('show-address'/);
  assert.match(js,/class="agent-body"\$\{openAgents\.has\(a\.id\)\?'':' hidden'\}/);
  assert.match(css,/\.traffic-sheet tr\.open td\[data-l\]\{display:block\}/);
  const rateText=eval(js.match(/const rateText=(.*);\n/)[1]);assert.deepEqual([0,.0003,.016,.2912,.9999,12.34,250,1500].map(v=>rateText(v,true)),['0 Mbps','0.3 Kbps','16 Kbps','291 Kbps','1.0 Mbps','12.3 Mbps','250 Mbps','1.50 Gbps']);
});
