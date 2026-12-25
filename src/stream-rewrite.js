// Rewriting stream addresses inside text responses, for upstreams that play from another domain.
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';

// Front/back-split Emby servers hand the client a stream URL on a *different* domain than the one it
// logged in through. We rewrite those absolute URLs in text/API responses to route through this
// relay under a dedicated path so the client never leaves our domain, and proxy the path back to the
// real stream domain. Only operator-declared stream hosts are ever reachable through it (SSRF guard).
const RELAY_VOD_SEGMENT = '.aegis-vod';
// Operator-declared backend stream hosts for this node (host or host:port), only when the feature is
// enabled. These are the sole domains the /.aegis-vod/ path may reach and the only ones we rewrite.
export function streamRewriteDomains(route) {
  const sr=route&&route.streamRewrite;
  if(!sr||sr.enabled!==true||!Array.isArray(sr.domains))return [];
  return sr.domains.map(d=>String(d||'').trim().toLowerCase()).filter(Boolean);
}
// Resolve a /.aegis-vod/<scheme>/<host>/<rest> request back to the real stream domain. The scheme is
// the upstream transport (http|https) and the host must be one the operator declared for this node —
// anything else is rejected so the path can't be turned into an open proxy. Returns null when the
// request is not a stream-relay path.
export function vodTarget(found, search) {
  const rest=found.rest||'', marker=`/${RELAY_VOD_SEGMENT}/`;
  if(!rest.startsWith(marker))return null;
  const allowed=streamRewriteDomains(found.route);
  if(!allowed.length)throw new Error('stream rewrite disabled');
  const seg=rest.slice(marker.length).split('/');
  const scheme=(seg[0]||'').toLowerCase(), token=(seg[1]||'').toLowerCase(), name=token.split(':')[0];
  if(scheme!=='http'&&scheme!=='https')throw new Error('invalid stream scheme');
  if(!token||!(allowed.includes(token)||allowed.includes(name)))throw new Error('stream host not allowed');
  const target=new URL(`${scheme}://${token}`);
  if(target.username||target.password||target.pathname!=='/'||target.hostname!==name)throw new Error('invalid stream host');
  target.pathname='/'+seg.slice(2).join('/'); target.search=search||'';
  return {target,token};
}
// A text/manifest rewriter that turns absolute stream-domain URLs into paths on this relay, or null
// when the feature is off or the public host is unknown. Scheme-qualified and boundary-guarded so a
// declared host is never matched as a suffix of a lookalike domain (e.g. vod.example inside
// vod.example.evil). The upstream scheme is preserved in the path; ws/wss map to the relay's own
// websocket scheme so live sockets stay on our domain too.
export function buildStreamRewriter(route, publicContext, prefix) {
  const domains=streamRewriteDomains(route);
  if(!domains.length||!publicContext.host)return null;
  const base=`${publicContext.proto}://${publicContext.host}${prefix}/${RELAY_VOD_SEGMENT}/`;
  const wsBase=`${publicContext.proto==='https'?'wss':'ws'}://${publicContext.host}${prefix}/${RELAY_VOD_SEGMENT}/`;
  const alt=domains.map(d=>d.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
  const regex=new RegExp('(https?|wss?):\\/\\/('+alt+')(:\\d+)?(?=[/"\'?#\\\\]|$)','g');
  const replacer=m=>{ const s=m[1].toLowerCase(), secure=s==='https'||s==='wss', ws=s==='ws'||s==='wss';
    return (ws?wsBase:base)+(secure?'https':'http')+'/'+m[2]+(m[3]||''); };
  // Longest possible match: scheme + longest declared host + ":65535". Carry this many trailing chars
  // between chunks so a URL split across chunk boundaries is never mis-emitted.
  const keep=Math.max(...domains.map(d=>d.length))+16;
  return { regex, replacer, keep };
}
function isRewritableType(contentType) {
  const ct=String(contentType||'').toLowerCase();
  return /^text\//.test(ct) || /(json|xml|javascript|ecmascript|mpegurl|dash\+xml)/.test(ct);
}
function isHlsManifestResponse(contentType, pathname='') {
  const ct=String(contentType||'').toLowerCase(),path=String(pathname||'').toLowerCase();
  return /mpegurl/.test(ct)||/\.m3u8(?:$|[?#])/i.test(path);
}
export function shouldRewriteM3u8RootPaths({method='GET',status=200,headers={},pathname=''}) {
  if(String(method).toUpperCase()==='HEAD'||status<200||status>=300||headers.range||headers['content-range']||status===206||status===204||status===304)return false;
  return isHlsManifestResponse(headers['content-type'],pathname);
}
export class M3u8RootPathRewrite extends Transform {
  constructor(prefix, basePath=''){
    super();
    this.prefix=String(prefix||'').replace(/\/+$/,'');
    const bp=String(basePath||'').replace(/\/+$/,'');
    this.basePath=bp&&bp!=='/'?bp:'';
    this.decoder=new StringDecoder('utf8');
    this.carry='';
  }
  _prefixPath(p){
    if(!this.prefix||!p.startsWith('/')||p.startsWith('//'))return p;
    if(p===this.prefix||p.startsWith(this.prefix+'/'))return p;
    if(this.basePath&&(p===this.basePath||p.startsWith(this.basePath+'/'))){
      p=p.slice(this.basePath.length)||'/';
    }
    return this.prefix+p;
  }
  _rewriteLine(line){
    const cr=line.endsWith('\r')?'\r':'';
    const body=cr?line.slice(0,-1):line;
    if(!body||!this.prefix)return line;
    if(body.startsWith('#')){
      return body.replace(/\bURI="(\/(?!\/)[^"]*)"/g,(m,p)=>`URI="${this._prefixPath(p)}"`)+cr;
    }
    const trimmed=body.trim();
    if(trimmed.startsWith('/')&&!trimmed.startsWith('//')){
      return this._prefixPath(trimmed)+cr;
    }
    return line;
  }
  _transform(chunk,_enc,cb){
    const s=this.carry+this.decoder.write(chunk);
    const lines=s.split('\n');
    this.carry=lines.pop();
    if(lines.length)this.push(lines.map(l=>this._rewriteLine(l)).join('\n')+'\n');
    if(this.carry.length>65536){
      this.push(this.carry);
      this.carry='';
    }
    cb();
  }
  _flush(cb){
    const tail=this.carry+this.decoder.end();
    if(tail)this.push(this._rewriteLine(tail));
    cb();
  }
}
function isManifestResponse(contentType, pathname='') {
  const ct=String(contentType||'').toLowerCase(),path=String(pathname||'').toLowerCase();
  return /(mpegurl|dash\+xml)/.test(ct)||/\.(?:m3u8|mpd)(?:$|[?#])/i.test(path);
}
// A playback URL is a byte stream unless it is unmistakably an HLS/DASH manifest. Some Emby/CDN
// stacks return a first, non-Range media response as HTTP 200 and occasionally mislabel it as
// text/plain or application/json. Sending that body through StringDecoder/RegExp corrupts bytes,
// burns CPU and throttles the stream. Keep the entire media path zero-copy by default; API responses
// such as PlaybackInfo are not classified as playback and remain eligible for URL rewriting.
export function shouldRewriteStreamBody({method='GET',status=200,headers={},playback=false,pathname=''}) {
  if(String(method).toUpperCase()==='HEAD'||headers.range||headers['content-range']||status===206||status===204||status===304)return false;
  if(!isRewritableType(headers['content-type']))return false;
  if(playback&&!isManifestResponse(headers['content-type'],pathname))return false;
  return true;
}
// A streaming stream-URL rewriter. It never buffers the whole body — it rewrites matches as bytes
// flow through and only holds back a short tail (a possible partial URL at a chunk boundary), so the
// client starts receiving the response immediately. This keeps playback start fast and can never
// stall a stream, even if a body is large or a response is misclassified as rewritable.
export class StreamRewrite extends Transform {
  constructor({regex,replacer,keep}){ super(); this.regex=regex; this.replacer=replacer; this.keep=keep; this.decoder=new StringDecoder('utf8'); this.carry=''; }
  _transform(chunk,_enc,cb){
    const s=this.carry+this.decoder.write(chunk);
    if(s.length<=this.keep){ this.carry=s; return cb(); }
    const safe=s.length-this.keep; this.regex.lastIndex=0;
    let out='',lastEnd=0,m;
    while((m=this.regex.exec(s))){
      if(m.index>=safe)break;              // starts in the carry zone — might be incomplete, defer it
      out+=s.slice(lastEnd,m.index)+this.replacer(m); lastEnd=m.index+m[0].length;
    }
    const emitEnd=Math.max(lastEnd,safe);
    out+=s.slice(lastEnd,emitEnd); this.carry=s.slice(emitEnd);
    if(out)this.push(out); cb();
  }
  _flush(cb){ const s=this.carry+this.decoder.end(); this.regex.lastIndex=0; this.push(s.replace(this.regex,(...a)=>this.replacer(a))); cb(); }
}
// Streaming decompressor matched to the body's encoding, or null for identity/none. Undefined return
// means an encoding we can't decode — the caller then streams the body through untouched.
export function decompressor(encoding){
  const e=String(encoding||'').toLowerCase();
  if(!e||e==='identity')return null;
  if(e==='gzip'||e==='x-gzip')return zlib.createGunzip();
  if(e==='deflate')return zlib.createInflate();
  if(e==='br')return zlib.createBrotliDecompress();
  return undefined;
}
