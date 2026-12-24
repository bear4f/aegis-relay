// The panel's own web files. Pages, scripts and styles are read once at start, fingerprinted by
// content and precompressed. Pages link to `file?v=<hash>`, so a matching request may be cached for a
// year and a web-only change (same version) still reaches browsers at once; any other `v` is answered
// with no-cache. JS/CSS/HTML shrink ~4x with brotli/gzip, which on a slow cross-border link is most of
// the panel's load time. Fonts (5 MB, cached by the browser for a year) are read when asked for.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const CACHE_FOREVER='public, max-age=31536000, immutable';
const FONT_NAME=/^[a-z0-9-]+\.woff2$/,CSS='text/css; charset=utf-8';
const hashOf=buf=>crypto.createHash('sha256').update(buf).digest('hex').slice(0,12);
const {BROTLI_PARAM_QUALITY,BROTLI_PARAM_SIZE_HINT}=zlib.constants;
function panelAsset(body,type){
  const buf=Buffer.isBuffer(body)?body:Buffer.from(body);
  return{body:buf,type,hash:hashOf(buf),gzip:zlib.gzipSync(buf,{level:9}),br:zlib.brotliCompressSync(buf,{params:{[BROTLI_PARAM_QUALITY]:9,[BROTLI_PARAM_SIZE_HINT]:buf.length}})};
}
function acceptedEncoding(req){const accept=String(req?.headers?.['accept-encoding']||'');return /\bbr\b/.test(accept)?'br':/\bgzip\b/.test(accept)?'gzip':''}

export class PanelAssets{
  // `headers` adds the panel's security headers to a response.
  constructor({dir,versionLabel,headers}){
    this.headers=headers;this.fontDir=path.join(dir,'fonts');
    const read=name=>fs.readFileSync(path.join(dir,name));
    // Only exact bundled names can ever be served; woff2 is already compressed.
    this.fonts=new Map(fs.readdirSync(this.fontDir).filter(name=>FONT_NAME.test(name)).map(name=>[name,hashOf(fs.readFileSync(path.join(this.fontDir,name)))]));
    const versioned=name=>this.fonts.has(name)?`fonts/${name}?v=${this.fonts.get(name)}`:`fonts/${name}`;
    this.files=new Map([['/app.js',panelAsset(read('app.js'),'text/javascript; charset=utf-8')],['/style.css',panelAsset(read('style.css'),CSS)],['/help.css',panelAsset(read('help.css'),CSS)],
      ['/fonts.css',panelAsset(read('fonts.css').toString('utf8').replace(/url\(fonts\/([a-z0-9-]+\.woff2)\)/g,(m,name)=>`url(${versioned(name)})`),CSS)]]);
    const link=name=>`${name}?v=${this.files.get(`/${name}`).hash}`;
    this.page=panelAsset(read('index.html').toString('utf8').replace('APP_JS',link('app.js')).replace('STYLE_CSS',link('style.css')).replace('HELP_CSS',link('help.css'))
      .replace('href="fonts.css"',`href="${link('fonts.css')}"`).replace(/href="fonts\/([a-z0-9-]+\.woff2)"/g,(m,name)=>`href="${versioned(name)}"`).replaceAll('APP_VERSION',versionLabel),'text/html; charset=utf-8');
  }
  send(req,res,asset,cacheControl){
    const enc=acceptedEncoding(req),body=enc?asset[enc]:asset.body;
    res.writeHead(200,this.headers({'content-type':asset.type,'cache-control':cacheControl,vary:'accept-encoding','content-length':body.length,...(enc?{'content-encoding':enc}:{})}));res.end(body);
  }
  // Answers a request for one of the panel's files; false when there is no such file.
  async serve(req,res,rel,version){
    if(rel==='/'||rel==='/index.html'){this.send(req,res,this.page,'no-store');return true}
    const asset=this.files.get(rel);if(asset){this.send(req,res,asset,version===asset.hash?CACHE_FOREVER:'no-cache');return true}
    const name=rel.startsWith('/fonts/')?rel.slice(7):'',hash=this.fonts.get(name);if(!hash)return false;
    const body=await fs.promises.readFile(path.join(this.fontDir,name));
    res.writeHead(200,this.headers({'content-type':'font/woff2','cache-control':version===hash?CACHE_FOREVER:'public, max-age=86400','content-length':body.length}));res.end(body);return true;
  }
}
