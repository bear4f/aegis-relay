// Bounded in-memory cache for Emby/Jellyfin artwork (posters, backdrops, logos).
//
// A library page fires dozens of `/Items/<id>/Images/<type>?tag=<hash>` requests at once. Over a
// long relay line every one of them pays a full upstream round trip, which is why poster walls
// "load in slowly" even when the video itself is fast. The `tag` query parameter is a content hash
// that changes whenever the artwork changes, so a tagged URL is effectively immutable and safe to
// keep for hours.
//
// It behaves as a conservative RFC 9111 shared cache:
//   * only GET, only a tagged `/Images/` path, never with a Range header;
//   * only a 200 image/* body without Set-Cookie, content-encoding or an exotic Vary;
//   * never `no-store`/`private`/`no-cache`, and `max-age` (if given) shortens the lifetime;
//   * a request that carried credentials may only populate the cache when the origin explicitly
//     marked the response `public` (a shared cache must not reuse authorised responses otherwise).
// Entries live per route (the route id is part of the key), are LRU-bounded in count and bytes,
// and nothing is ever written to disk.

export const IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const IMAGE_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
export const IMAGE_CACHE_MAX_ENTRIES = 4096;
export const IMAGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const IMAGE_PATH = /\/images\//i;
const KEPT_HEADERS = ['content-type', 'etag', 'last-modified', 'cache-control', 'expires', 'access-control-allow-origin', 'vary'];
const HARMLESS_VARY = new Set(['accept-encoding', 'origin']);

function hasCredentials(headers, search) {
  if (headers.authorization || headers['x-emby-authorization'] || headers['x-emby-token'] || headers['x-mediabrowser-token'] || headers.cookie) return true;
  return /(?:^|[?&])(?:api_key|x-emby-token|x-mediabrowser-token)=/i.test(search || '');
}

function directives(value) {
  const out = new Map();
  for (const part of String(value || '').toLowerCase().split(',')) {
    const [name, arg] = part.trim().split('=');
    if (name) out.set(name, arg === undefined ? true : arg.replace(/"/g, ''));
  }
  return out;
}

// Request side: is this a cacheable artwork fetch at all?
export function imageCacheKey(method, routeId, rest, search, headers) {
  if (method !== 'GET' || headers.range || !IMAGE_PATH.test(rest || '')) return null;
  if (!/(?:^|[?&])tag=[^&]/i.test(search || '')) return null;
  const req = directives(headers['cache-control']);
  if (req.has('no-store')) return null;
  return `${routeId}\0${rest}${search || ''}`;
}

// Response side: returns the lifetime in ms, or 0 when the response must not be stored.
export function imageCacheLifetime(status, headers, requestHeaders, search) {
  if (status !== 200) return 0;
  if (!/^image\//i.test(String(headers['content-type'] || ''))) return 0;
  if (headers['set-cookie'] || headers['content-encoding']) return 0;
  const length = headers['content-length'];
  if (length !== undefined && Number(length) > IMAGE_CACHE_MAX_ENTRY_BYTES) return 0;
  const vary = String(headers.vary || '').toLowerCase().split(',').map(v => v.trim()).filter(Boolean);
  if (vary.some(v => !HARMLESS_VARY.has(v))) return 0;
  const cc = directives(headers['cache-control']);
  if (cc.has('no-store') || cc.has('private') || cc.has('no-cache')) return 0;
  if (hasCredentials(requestHeaders, search) && !cc.has('public') && !cc.has('s-maxage')) return 0;
  let ttl = IMAGE_CACHE_TTL_MS;
  const maxAge = Number(cc.get('s-maxage') ?? cc.get('max-age'));
  if (cc.has('s-maxage') || cc.has('max-age')) {
    if (!Number.isFinite(maxAge) || maxAge <= 0) return 0;
    ttl = Math.min(ttl, maxAge * 1000);
  }
  return ttl;
}

export class ImageCache {
  constructor({ maxBytes = IMAGE_CACHE_MAX_BYTES, maxEntries = IMAGE_CACHE_MAX_ENTRIES, now = Date.now } = {}) {
    this.maxBytes = maxBytes; this.maxEntries = maxEntries; this.now = now;
    this.entries = new Map(); this.bytes = 0;
    this.hits = 0; this.misses = 0;
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry) { this.misses++; return null; }
    if (entry.expires <= this.now()) { this.#drop(key, entry); this.misses++; return null; }
    this.entries.delete(key); this.entries.set(key, entry); // LRU touch
    this.hits++;
    return entry;
  }
  set(key, headers, body, ttl) {
    if (!key || ttl <= 0 || body.length > IMAGE_CACHE_MAX_ENTRY_BYTES || body.length > this.maxBytes) return false;
    const kept = {};
    for (const name of KEPT_HEADERS) if (headers[name] !== undefined) kept[name] = headers[name];
    kept['content-length'] = String(body.length);
    const old = this.entries.get(key); if (old) this.#drop(key, old);
    this.entries.set(key, { headers: kept, body, expires: this.now() + ttl });
    this.bytes += body.length;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
      const [oldestKey, oldest] = this.entries.entries().next().value;
      this.#drop(oldestKey, oldest);
    }
    return true;
  }
  #drop(key, entry) { this.entries.delete(key); this.bytes -= entry.body.length; }
  clear() { this.entries.clear(); this.bytes = 0; }
  dropPrefix(prefix) { for (const [key, entry] of this.entries) if (key.startsWith(prefix)) this.#drop(key, entry); }
  pruneExpired() { const now = this.now(); for (const [key, entry] of this.entries) if (entry.expires <= now) this.#drop(key, entry); }
  stats() { return { entries: this.entries.size, bytes: this.bytes, hits: this.hits, misses: this.misses }; }
}

// Serve a cached entry (GET only), answering a matching If-None-Match with 304.
export function serveCachedImage(req, res, entry) {
  const headers = { ...entry.headers, 'x-aegis-cache': 'HIT' };
  const inm = req.headers['if-none-match'];
  if (inm && entry.headers.etag && inm.split(',').map(v => v.trim().replace(/^W\//, '')).includes(String(entry.headers.etag).replace(/^W\//, ''))) {
    delete headers['content-length']; delete headers['content-type'];
    res.writeHead(304, headers); res.end();
    return { status: 304, bytes: 0 };
  }
  res.writeHead(200, headers);
  res.end(entry.body);
  return { status: 200, bytes: entry.body.length };
}

// Collects a response body for the cache while it streams to the client; gives up past the cap.
// Images still downloading are held outside the LRU, so a fast scroll through a large library could
// pile up far more than the cache cap. All in-flight collections share one byte budget: past it, an
// image is still streamed to the player as usual, just not kept for the cache.
export const IMAGE_INFLIGHT_MAX_BYTES = 32 * 1024 * 1024;
let inflightBytes = 0;
export const imageInflightBytes = () => inflightBytes;
export function collectImage(stream, onDone) {
  const chunks = []; let size = 0, over = false, held = 0;
  const release = () => { inflightBytes -= held; held = 0; };
  const giveUp = () => { over = true; chunks.length = 0; release(); };
  stream.on('data', chunk => {
    if (over) return;
    size += chunk.length;
    if (size > IMAGE_CACHE_MAX_ENTRY_BYTES || inflightBytes + chunk.length > IMAGE_INFLIGHT_MAX_BYTES) return giveUp();
    chunks.push(chunk); held += chunk.length; inflightBytes += chunk.length;
  });
  stream.on('end', () => { if (over) return; const body = Buffer.concat(chunks, size); release(); onDone(body); });
  stream.on('close', release);
  stream.on('error', giveUp);
}

export const sharedImageCache = new ImageCache();
// Expired artwork was only dropped when looked up again or pushed out by size, so a 6-hour-old poster
// wall kept its memory. Sweep it every few minutes.
const imageSweep = setInterval(() => sharedImageCache.pruneExpired(), 5 * 60_000);
imageSweep.unref?.();
