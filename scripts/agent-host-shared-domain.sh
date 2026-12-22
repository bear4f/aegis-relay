#!/bin/sh
# 共用域名：把面板下发的证书和站点装进本机 Nginx，或把它们撤掉。只处理共用域名这一个站点文件，不碰机器自己的入口。
set -eu
umask 077
INSTALL_DIR="${AEGIS_AGENT_DIR:-/opt/aegis-relay-agent}"
NGINX_DIR="${AEGIS_NGINX_DIR:-/etc/nginx}"
CERT_DIR="${AEGIS_SHARED_CERT_DIR:-/etc/aegis-relay-agent/shared}"
REQUEST="$INSTALL_DIR/data/host-shared-request.json"
STATUS="$INSTALL_DIR/data/host-shared-status.json"
SITE="$NGINX_DIR/sites-available/aegis-relay-agent.shared.conf"
LINK="$NGINX_DIR/sites-enabled/aegis-relay-agent.shared.conf"

[ "$(id -u)" -eq 0 ] || exit 1
[ -f "$REQUEST" ] || exit 0
WORK=$(mktemp -d /tmp/aegis-agent-shared.XXXXXX)
trap 'rm -rf "$WORK"' EXIT INT TERM
# The request holds a private key: take it out of the shared directory before doing anything else.
mv "$REQUEST" "$WORK/request.json"

# It comes from an unprivileged container, so every field is re-validated before it reaches Nginx.
python3 -I - "$WORK" <<'PY' || exit 1
import json,re,sys,os
work=sys.argv[1]
value=json.load(open(os.path.join(work,'request.json'),encoding='utf-8'))
def text(key):
  item=value.get(key,'')
  return item if isinstance(item,str) else ''
action,ident=text('action'),text('hash')
if action not in ('apply','remove'): sys.exit(1)
if action=='apply':
  if not re.fullmatch(r'[A-Za-z0-9_-]{8,80}',ident): sys.exit(1)
  # Several domains come as a list; a single one may still use the original flat shape.
  sites=value.get('sites') if 'sites' in value else [value]
  if not isinstance(sites,list) or not 1<=len(sites)<=16: sys.exit(1)
  seen=set()
  for index,site in enumerate(sites):
    if not isinstance(site,dict) or not all(isinstance(site.get(k),str) for k in ('domain','cert','key')): sys.exit(1)
    domain=site['domain']
    if domain in seen or len(domain)>253 or not re.fullmatch(r'([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?',domain): sys.exit(1)
    seen.add(domain)
    body=r'[A-Za-z0-9+/=\n]+'
    if not re.fullmatch(r'(-----BEGIN CERTIFICATE-----\n'+body+r'-----END CERTIFICATE-----\n+){1,6}',site['cert']): sys.exit(1)
    if not re.fullmatch(r'-----BEGIN PRIVATE KEY-----\n'+body+r'-----END PRIVATE KEY-----\n*',site['key']): sys.exit(1)
    target=os.path.join(work,'sites','%02d'%index);os.makedirs(target)
    for name,item in (('domain',domain),('fullchain.pem',site['cert']),('privkey.pem',site['key'])):
      with open(os.path.join(target,name),'w',encoding='utf-8') as stream: stream.write(item)
else: ident=''
for name,item in (('action',action),('hash',ident)):
  with open(os.path.join(work,name),'w',encoding='utf-8') as stream: stream.write(item)
PY
ACTION=$(cat "$WORK/action") HASH=$(cat "$WORK/hash")

write_status() {
  python3 -I - "$STATUS" "$HASH" "$1" "$2" <<'PY'
import json,sys,datetime,os,tempfile
file,ident,state,message=sys.argv[1:]
value={"hash":ident,"state":state,"message":message[:300],"updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')}
descriptor,temp=tempfile.mkstemp(prefix='.host-shared-status.',dir=os.path.dirname(file))
try:
  with os.fdopen(descriptor,'w',encoding='utf-8') as stream: json.dump(value,stream,separators=(',',':')); stream.write('\n')
  os.chmod(temp,0o644); os.replace(temp,file)
finally:
  if os.path.exists(temp): os.unlink(temp)
PY
}
fail() { write_status failed "$1"; exit 1; }
reload_nginx() { systemctl reload nginx 2>/dev/null || nginx -s reload; }

if [ "$ACTION" = remove ]; then
  rm -f "$LINK" "$SITE"; rm -rf "$CERT_DIR"
  if command -v nginx >/dev/null 2>&1 && nginx -t >/dev/null 2>&1; then reload_nginx || true; fi
  write_status removed "已撤下共用域名"
  exit 0
fi

write_status applying "正在配置共用域名"
command -v nginx >/dev/null 2>&1 || fail "这台机器还没有 Nginx，请先配置它自己的域名或 IP 入口"
command -v openssl >/dev/null 2>&1 || fail "缺少 openssl"
for DIR in "$WORK"/sites/*; do
  DOMAIN=$(cat "$DIR/domain")
  # `x509 -checkhost` exits 0 even when the name does not match, so read what it says.
  openssl x509 -in "$DIR/fullchain.pem" -noout -checkhost "$DOMAIN" 2>/dev/null | grep -q 'does match' || fail "$DOMAIN 的证书与域名不匹配"
  openssl x509 -in "$DIR/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1 || fail "$DOMAIN 的证书已过期"
  [ "$(openssl x509 -in "$DIR/fullchain.pem" -noout -pubkey)" = "$(openssl pkey -in "$DIR/privkey.pem" -pubout 2>/dev/null)" ] || fail "$DOMAIN 的证书与私钥不匹配"
done

# Keep what is running now, so a configuration Nginx rejects leaves the machine exactly as it was.
OLD_SITE=0 OLD_CERT=0 OLD_LINK=0
[ -f "$SITE" ] && { cp -a "$SITE" "$WORK/old.conf"; OLD_SITE=1; }
[ -L "$LINK" ] && OLD_LINK=1
[ -d "$CERT_DIR" ] && { cp -a "$CERT_DIR" "$WORK/old.cert"; OLD_CERT=1; }
rollback() {
  rm -rf "$CERT_DIR"; if [ "$OLD_CERT" = 1 ]; then cp -a "$WORK/old.cert" "$CERT_DIR"; fi
  if [ "$OLD_SITE" = 1 ]; then cp -a "$WORK/old.conf" "$SITE"; else rm -f "$SITE"; fi
  if [ "$OLD_LINK" = 0 ]; then rm -f "$LINK"; fi
}
rm -rf "$CERT_DIR"
cat > "$SITE" <<EOF
map \$http_upgrade \$aegis_shared_connection_upgrade { default upgrade; '' ''; }
upstream aegis_shared_backend {
    server 127.0.0.1:8080;
    keepalive 64;
}
EOF
for DIR in "$WORK"/sites/*; do
  DOMAIN=$(cat "$DIR/domain")
  mkdir -p "$CERT_DIR/$DOMAIN"
  install -m 0600 "$DIR/fullchain.pem" "$DIR/privkey.pem" "$CERT_DIR/$DOMAIN/"
  cat >> "$SITE" <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    access_log off;
    return 301 https://\$host\$request_uri;
}
server {
    listen 443 ssl;
    server_name $DOMAIN;
    ssl_certificate $CERT_DIR/$DOMAIN/fullchain.pem;
    ssl_certificate_key $CERT_DIR/$DOMAIN/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:aegis_shared:10m;
    ssl_session_timeout 1d;
    access_log off;
    client_max_body_size 0;
    if (\$host != $DOMAIN) { return 421; }
    location / {
        proxy_pass http://aegis_shared_backend;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$aegis_shared_connection_upgrade;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_set_header Range \$http_range;
        proxy_set_header If-Range \$http_if_range;
        proxy_max_temp_file_size 0;
        proxy_buffer_size 256k;
        proxy_buffers 4 256k;
        proxy_busy_buffers_size 512k;
        proxy_ignore_headers X-Accel-Buffering X-Accel-Limit-Rate;
        proxy_socket_keepalive on;
        proxy_limit_rate 0;
        limit_rate 0;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        send_timeout 3600s;
    }
}
EOF
done
chmod 644 "$SITE"
ln -sfn "$SITE" "$LINK"
if ! nginx -t >"$WORK/log" 2>&1; then
  rollback
  fail "Nginx 配置校验失败，已还原：$(tail -n 3 "$WORK/log" | tr '\n' ' ' | cut -c1-240)"
fi
reload_nginx || fail "Nginx 重载失败"
write_status active "共用域名已就绪"
