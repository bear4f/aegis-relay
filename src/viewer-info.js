// Who is using a node — for the operator to spot a relay that has been redistributed. The real client
// IP comes from the X-Real-IP the fronting Nginx sets (the relay strips it before going upstream, so
// the upstream never sees it); the device fields come from the Emby headers / auth line / query.
const clipText=(v,n=80)=>String(v||'').replace(/[\r\n\0]/g,'').trim().slice(0,n);
export const firstForwarded=v=>String(v||'').split(',')[0].trim();
export function hasViewerIdentity(req,incoming){ const h=req.headers,q=incoming.searchParams; return !!(h['x-emby-authorization']||h['x-emby-token']||h.authorization||q.get('api_key')||q.get('X-Emby-Token')||q.get('X-MediaBrowser-Token')); }
export function accessInfoFrom(req,incoming){
  const h=req.headers;
  const ip=firstForwarded(h['x-real-ip'])||firstForwarded(h['x-forwarded-for'])||String(req.socket?.remoteAddress||'').replace(/^::ffff:/,'');
  if(!ip)return null;
  const auth=String(h['x-emby-authorization']||h.authorization||''),q=incoming.searchParams;
  const field=re=>{const m=auth.match(re);return m?m[1]:'';};
  return { ip:clipText(ip,45),
    deviceName:clipText(h['x-emby-device-name']||field(/Device="([^"]*)"/i)||q.get('X-Emby-Device-Name')||''),
    client:clipText(h['x-emby-client']||field(/Client="([^"]*)"/i)||q.get('X-Emby-Client')||''),
    deviceId:clipText(h['x-emby-device-id']||field(/DeviceId="([^"]*)"/i)||q.get('X-Emby-Device-Id')||q.get('DeviceId')||''),
    ua:clipText(h['user-agent']||'',160) };
}
