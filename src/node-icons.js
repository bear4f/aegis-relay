// Node icons picked from public Emby icon libraries (the {name, icons:[{name,url}]} JSON format that
// SenPlayer, Forward and other players subscribe to). The panel fetches each library and every image
// itself, so the admin's browser never has to reach GitHub, and a chosen icon is stored on disk under
// its content hash: routes only keep that file name, and agents never see it.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import { guardedLookup } from './lookup.js';
import { isPrivateIP } from './security.js';

export const DEFAULT_ICON_LIBRARIES = [
  { id:'lige', name:'离歌 Emby', url:'https://raw.githubusercontent.com/lige47/lige_icon/main/lige-emby-icon.json' },
  { id:'enxiu', name:'恩秀 Emby', url:'https://raw.githubusercontent.com/sooyaaabo/IconLibrary/main/Emby-Icon.json' },
  { id:'dxx', name:'DXX Emby', url:'https://raw.githubusercontent.com/dxxjn99/Emby-icon/main/DXX.json' },
];
export const MAX_CUSTOM_LIBRARIES = 8;
export const MAX_NODE_ICON_BYTES = 512 * 1024;
const MAX_LIBRARY_BYTES = 2 * 1024 * 1024, MAX_LIBRARY_ICONS = 5000, LIBRARY_TTL_MS = 30 * 60_000;
const THUMB_CACHE_BYTES = 24 * 1024 * 1024;
const ICON_NAME = /^[a-f0-9]{20}\.(png|jpg|gif|webp)$/;
const TYPES = { png:'image/png', jpg:'image/jpeg', gif:'image/gif', webp:'image/webp' };

// The bytes decide the format, never the server's content-type: SVG and anything else is refused.
export function imageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return '';
}
export const isIconName = name => ICON_NAME.test(String(name || ''));
export const iconType = name => TYPES[String(name).split('.').pop()] || 'application/octet-stream';

export function normalizeLibraryUrl(value) {
  let url; try { url = new URL(String(value || '').trim()); } catch { throw new Error('图标库地址无效'); }
  if (url.protocol !== 'https:') throw new Error('图标库地址必须是 https 链接');
  if (url.username || url.password) throw new Error('图标库地址不能包含账号信息');
  if (url.href.length > 500) throw new Error('图标库地址过长');
  return url.href;
}

// Thumbnails come in bursts from the same few hosts: reusing TLS connections saves a handshake per image.
const agents = { 'https:':new https.Agent({ keepAlive:true, maxSockets:8, maxFreeSockets:8, timeout:30_000 }), 'http:':new http.Agent({ keepAlive:true, maxSockets:8, maxFreeSockets:8, timeout:30_000 }) };
export function fetchBounded(target, { maxBytes, accept = '*/*', timeout = 12_000, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let url; try { url = new URL(String(target || '')); } catch { return reject(new Error('地址无效')); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return reject(new Error('地址必须是 http(s) 链接'));
    if (url.username || url.password) return reject(new Error('地址不能包含账号信息'));
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && isPrivateIP(literal)) return reject(new Error('该地址指向受保护的内网地址，已拒绝'));
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, { method:'GET', headers:{ accept, 'user-agent':'AegisRelay-Icon/1' }, timeout, lookup:guardedLookup(false), agent:agents[url.protocol] }, res => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('重定向次数过多'));
        let next; try { next = new URL(res.headers.location, url); } catch { return reject(new Error('重定向地址无效')); }
        return resolve(fetchBounded(next.href, { maxBytes, accept, timeout, redirects:redirects - 1 }));
      }
      if (status !== 200) { res.resume(); return reject(new Error(`下载失败（HTTP ${status}）`)); }
      let size = 0, done = false; const chunks = [];
      res.on('data', chunk => { if (done) return; size += chunk.length; if (size > maxBytes) { done = true; req.destroy(); reject(new Error('文件过大')); } else chunks.push(chunk); });
      res.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
      res.on('error', () => { if (!done) { done = true; reject(new Error('下载中断')); } });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code:'ETIMEDOUT' })));
    req.on('error', err => {
      const message = String(err?.message || '').toLowerCase();
      if (message.includes('blocked address')) return reject(new Error('该地址解析到受保护的内网地址，已拒绝'));
      if (err?.code === 'ETIMEDOUT' || message.includes('timeout')) return reject(new Error('下载超时'));
      reject(new Error('下载失败，请检查地址和网络'));
    });
    req.end();
  });
}

export function parseLibrary(text) {
  let data; try { data = JSON.parse(text); } catch { throw new Error('图标库不是有效的 JSON'); }
  const list = Array.isArray(data?.icons) ? data.icons : [];
  const icons = [];
  for (const item of list) {
    if (icons.length >= MAX_LIBRARY_ICONS) break;
    const url = String(item?.url || '');
    if (!/^https?:\/\//i.test(url) || url.length > 600) continue;
    icons.push({ name:String(item?.name || '').slice(0, 80) || `icon-${icons.length + 1}`, url });
  }
  if (!icons.length) throw new Error('图标库里没有可用的图标');
  return { name:String(data?.name || '').slice(0, 60), icons };
}

const THUMB_CONCURRENCY = 8, BACKGROUND_CONCURRENCY = 3, THUMB_RETRY_MS = 60_000, DISK_CACHE_BYTES = 96 * 1024 * 1024;
export class NodeIcons {
  constructor({ dir, fetch = fetchBounded, now = () => Date.now(), warm = true } = {}) {
    this.dir = dir; this.fetch = fetch; this.now = now; this.warmEnabled = warm;
    this.libraries = new Map(); this.pending = new Map();
    this.thumbs = new Map(); this.thumbBytes = 0;
    // Opening a library asks for dozens of thumbnails at once. Share in-flight downloads, cap how many
    // run together (what the admin is looking at goes first, background warming waits), remember a
    // failure briefly, and keep every downloaded thumbnail on disk so the next opening is instant.
    this.thumbJobs = new Map(); this.failed = new Map(); this.active = 0; this.activeBackground = 0;
    this.waiting = []; this.waitingBackground = []; this.warmed = new Map();
    this.cacheDir = path.join(dir, 'cache'); this.cacheBytes = null;
  }
  // A ticket waits in the foreground or background queue; a foreground request that joins a queued
  // background download promotes its ticket so the admin never waits behind the warm-up.
  async slot(task, ticket) {
    const free = () => this.active < THUMB_CONCURRENCY && (!ticket.background || this.activeBackground < BACKGROUND_CONCURRENCY);
    while (!free()) await new Promise(resolve => { ticket.wake = resolve; (ticket.background ? this.waitingBackground : this.waiting).push(ticket); });
    ticket.started = true; const background = ticket.background;
    this.active++; if (background) this.activeBackground++;
    try { return await task(); }
    finally {
      this.active--; if (background) this.activeBackground--;
      (this.waiting.shift() || this.waitingBackground.shift())?.wake();
    }
  }
  promote(ticket) {
    if (!ticket.background || ticket.started) return;
    ticket.background = false;
    const i = this.waitingBackground.indexOf(ticket);
    if (i >= 0) { this.waitingBackground.splice(i, 1); this.waiting.unshift(ticket); if (this.active < THUMB_CONCURRENCY) { this.waiting.splice(this.waiting.indexOf(ticket), 1); ticket.wake(); } }
  }
  cacheFile(url) { return path.join(this.cacheDir, crypto.createHash('sha256').update(url).digest('hex').slice(0, 32)); }
  readCache(url) { try { return fs.readFileSync(this.cacheFile(url)); } catch { return null; } }
  writeCache(url, body) {
    try {
      fs.mkdirSync(this.cacheDir, { recursive:true, mode:0o700 });
      if (this.cacheBytes === null) this.cacheBytes = fs.readdirSync(this.cacheDir).reduce((sum, name) => { try { return sum + fs.statSync(path.join(this.cacheDir, name)).size; } catch { return sum; } }, 0);
      const file = this.cacheFile(url), tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, body, { mode:0o600 }); fs.renameSync(tmp, file); this.cacheBytes += body.length;
      if (this.cacheBytes > DISK_CACHE_BYTES) this.trimCache();
    } catch {}
  }
  // Oldest thumbnails go first once the cache passes its cap.
  trimCache() {
    const files = fs.readdirSync(this.cacheDir).map(name => { const file = path.join(this.cacheDir, name); try { const st = fs.statSync(file); return { file, size:st.size, at:st.mtimeMs }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.at - b.at);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) { if (total <= DISK_CACHE_BYTES * 0.8) break; try { fs.unlinkSync(f.file); total -= f.size; } catch {} }
    this.cacheBytes = total;
  }
  remember(url, entry) {
    this.thumbs.set(url, entry); this.thumbBytes += entry.body.length;
    for (const [key, old] of this.thumbs) { if (this.thumbBytes <= THUMB_CACHE_BYTES) break; this.thumbs.delete(key); this.thumbBytes -= old.body.length; }
  }
  // After a library opens, fetch the rest of its thumbnails quietly so scrolling and searching find
  // them already on disk. Runs at most once per library per half hour.
  warm(lib) {
    if (!this.warmEnabled) return;
    const last = this.warmed.get(lib.url); if (last && this.now() - last < LIBRARY_TTL_MS) return;
    this.warmed.set(lib.url, this.now());
    this.library(lib).then(value => { value.icons.forEach((item, i) => { if (!fs.existsSync(this.cacheFile(item.url))) this.image(lib, i, { background:true }).catch(() => {}); }); }).catch(() => {});
  }
  // Default libraries plus the admin's own, each addressed by a short id the browser can use.
  list(custom = []) {
    return [...DEFAULT_ICON_LIBRARIES, ...custom.slice(0, MAX_CUSTOM_LIBRARIES).map((url, i) => ({ id:`c${i}`, name:'', url, custom:true }))];
  }
  find(id, custom) { return this.list(custom).find(lib => lib.id === id) || null; }
  async library(lib) {
    const hit = this.libraries.get(lib.url);
    if (hit && this.now() - hit.at < LIBRARY_TTL_MS) return hit.value;
    if (this.pending.has(lib.url)) return this.pending.get(lib.url);
    const job = (async () => {
      try {
        const value = parseLibrary((await this.fetch(lib.url, { maxBytes:MAX_LIBRARY_BYTES, accept:'application/json' })).toString('utf8'));
        this.libraries.set(lib.url, { at:this.now(), value });
        return value;
      } catch (error) {
        if (hit) return hit.value;
        throw new Error(`图标库加载失败：${error.message}`);
      } finally { this.pending.delete(lib.url); }
    })();
    this.pending.set(lib.url, job);
    return job;
  }
  async image(lib, index, { background = false } = {}) {
    const value = await this.library(lib), item = value.icons[Number(index)];
    if (!Number.isInteger(Number(index)) || !item) throw Object.assign(new Error('图标不存在'), { status:404 });
    const cached = this.thumbs.get(item.url);
    if (cached) { this.thumbs.delete(item.url); this.thumbs.set(item.url, cached); return cached; }
    const disk = this.readCache(item.url), diskKind = imageKind(disk);
    if (diskKind) { const entry = { body:disk, type:TYPES[diskKind], kind:diskKind, name:item.name }; this.remember(item.url, entry); return entry; }
    const miss = this.failed.get(item.url);
    if (miss && this.now() - miss.at < THUMB_RETRY_MS) throw new Error(miss.message);
    const running = this.thumbJobs.get(item.url);
    if (running) { if (!background) this.promote(running.ticket); return running.job; }
    const ticket = { background, started:false, wake:null };
    const job = this.slot(async () => {
      const body = await this.fetch(item.url, { maxBytes:MAX_NODE_ICON_BYTES, accept:'image/*' });
      const kind = imageKind(body);
      if (!kind) throw new Error('该图标不是 PNG、JPG、GIF 或 WebP 图片');
      const entry = { body, type:TYPES[kind], kind, name:item.name };
      this.remember(item.url, entry); this.writeCache(item.url, body); this.failed.delete(item.url);
      return entry;
    }, ticket).catch(error => {
      this.failed.set(item.url, { at:this.now(), message:error.message });
      if (this.failed.size > 2000) this.failed.delete(this.failed.keys().next().value);
      throw error;
    }).finally(() => this.thumbJobs.delete(item.url));
    this.thumbJobs.set(item.url, { job, ticket });
    return job;
  }
  store(body) {
    const kind = imageKind(body);
    if (!kind) throw new Error('仅支持 PNG、JPG、GIF 或 WebP 图标');
    if (body.length > MAX_NODE_ICON_BYTES) throw new Error('图标不能超过 512KB');
    const name = `${crypto.createHash('sha256').update(body).digest('hex').slice(0, 20)}.${kind}`;
    fs.mkdirSync(this.dir, { recursive:true, mode:0o700 });
    const file = path.join(this.dir, name);
    if (!fs.existsSync(file)) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, body, { mode:0o600 }); fs.renameSync(tmp, file); }
    return name;
  }
  async save(lib, index) { return this.store((await this.image(lib, index)).body); }
  async saveUrl(url) { return this.store(await this.fetch(normalizeLibraryUrl(url), { maxBytes:MAX_NODE_ICON_BYTES, accept:'image/*' })); }
  has(name) { return isIconName(name) && fs.existsSync(path.join(this.dir, name)); }
  read(name) { if (!isIconName(name)) return null; try { return fs.readFileSync(path.join(this.dir, name)); } catch { return null; } }
  // Files no route points at any more are removed, so swapping icons does not pile up old copies.
  prune(used) {
    let names = []; try { names = fs.readdirSync(this.dir); } catch { return 0; }
    let removed = 0;
    for (const name of names) if (isIconName(name) && !used.has(name)) { try { fs.unlinkSync(path.join(this.dir, name)); removed++; } catch {} }
    return removed;
  }
}
