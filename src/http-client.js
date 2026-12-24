// The small part of fetch() the panel and the agents need, on node's own http module. The built-in
// fetch brings a second HTTP stack with it: on a machine reporting every second that was most of the
// program's memory and four times the CPU per report.
import http from 'node:http';
import https from 'node:https';

const MAX_BYTES = 32 * 1024 * 1024, MAX_REDIRECTS = 3;
// Idle connections are dropped before common servers and CDNs close them from their side.
const pool = { keepAlive:true, maxFreeSockets:4, timeout:30_000 };
const httpAgent = new http.Agent(pool), httpsAgent = new https.Agent(pool);
const STALE = new Set(['ECONNRESET', 'EPIPE']);

function once(url, { method, headers, payload, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:', req = (secure ? https : http).request(url, { method, headers, agent:secure ? httpsAgent : httpAgent });
    let answered = false;
    // Covers the whole exchange, body included. Destroying the request also drops a dead connection.
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('request timed out'), { code:'ETIMEDOUT' })), timeoutMs);
    const fail = error => { clearTimeout(timer); reject(Object.assign(error, { stale:req.reusedSocket && !answered && STALE.has(error.code) })); };
    req.on('error', fail);
    req.on('response', res => {
      answered = true; const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_BYTES) req.destroy(new Error('response too large')); else chunks.push(chunk); });
      res.on('error', fail);
      res.on('end', () => { clearTimeout(timer); resolve({ status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks) }); });
    });
    req.end(payload);
  });
}

export async function httpFetch(target, { method = 'GET', headers = {}, body = null, timeoutMs = 20_000 } = {}) {
  let url = new URL(target);
  const payload = body === null || body === undefined ? null : Buffer.from(body);
  const options = { method, payload, timeoutMs, headers:payload ? { ...headers, 'content-length':payload.length } : headers };
  for (let hop = 0; ; hop++) {
    let answer;
    // The other side may close a kept connection just as it is reused; that request never got through.
    try { answer = await once(url, options); } catch (error) { if (!error.stale) throw error; answer = await once(url, options); }
    const repeatable = [307, 308].includes(answer.status) || ([301, 302].includes(answer.status) && ['GET', 'HEAD'].includes(method));
    if (repeatable && answer.headers.location && hop < MAX_REDIRECTS) {
      const next = new URL(answer.headers.location, url);
      if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('refusing a redirect away from https');
      if (next.origin !== url.origin) options.headers = Object.fromEntries(Object.entries(options.headers).filter(([k]) => !['authorization', 'cookie'].includes(k.toLowerCase())));
      url = next; continue;
    }
    const text = () => answer.body.toString('utf8');
    return { status:answer.status, ok:answer.status >= 200 && answer.status < 300, body:answer.body, text, json:() => JSON.parse(text()),
      headers:{ get:name => { const v = answer.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : v; } } };
  }
}
