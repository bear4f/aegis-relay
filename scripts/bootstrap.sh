#!/bin/sh
set -eu
umask 077
REPO="bear4f/aegis-relay"
BRANCH="main"
INSTALL_DIR="/opt/aegis-relay"
[ "$(id -u)" -eq 0 ] || { echo "请使用 sudo 运行安装命令" >&2; exit 1; }

if (exec < /dev/tty > /dev/tty) 2>/dev/null; then
  if [ -f "$INSTALL_DIR/.env" ]; then INSTALL_MODE="更新现有安装（保留主密钥与数据）"; else INSTALL_MODE="全新安装"; fi
  {
    echo
    echo "======== AegisRelay 面板安装 ========"
    echo "  目标目录 : $INSTALL_DIR"
    echo "  操作类型 : $INSTALL_MODE"
    echo "  将执行   : 安装 Docker、Nginx、Certbot 等依赖，构建并启动面板容器"
    echo "-------------------------------------"
    echo "  1) 确认，开始安装"
    echo "  2) 取消"
    printf '请选择 [1]: '
  } > /dev/tty
  IFS= read -r AEGIS_CONFIRM < /dev/tty || AEGIS_CONFIRM=2
  case "$AEGIS_CONFIRM" in 1|'') echo "开始安装……" > /dev/tty;; *) echo "已取消，未做任何修改。" > /dev/tty; exit 0;; esac
fi

if command -v apt-get >/dev/null 2>&1; then
  # 第三方软件源失效（如 402/GPG 过期）不应中断本脚本：所需软件包通常已安装，
  # 真正缺包时下面的 apt-get install 仍会明确报错。
  apt-get update || echo "警告：apt 源索引更新失败（常见于机器上某个第三方软件源失效），将沿用现有索引继续。" >&2
  DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl openssl tar
  command -v docker >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
  if ! docker compose version >/dev/null 2>&1 && ! command -v docker-compose >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-v2 2>/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose
  fi
  if ! command -v apparmor_parser >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y apparmor || true
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet docker 2>/dev/null; then systemctl restart docker || true; fi
  fi
else
  echo "自动安装目前支持 Debian/Ubuntu；其他系统请参照 README 手动部署。" >&2
  exit 1
fi

TMP_DIR=$(mktemp -d /tmp/aegis-relay.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
curl -fsSL "https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz" -o "$TMP_DIR/source.tar.gz"
mkdir -p "$TMP_DIR/source" "$INSTALL_DIR"
tar -xzf "$TMP_DIR/source.tar.gz" -C "$TMP_DIR/source" --strip-components=1
# GitHub archives carry their commit id in the tar header; remember it so the panel can tell whether a newer one exists.
SOURCE_COMMIT=$(gzip -dc "$TMP_DIR/source.tar.gz" 2>/dev/null | head -c 4096 | tr -d '\000' | sed -n 's/.*comment=\([0-9a-f]\{40\}\).*/\1/p' | head -n1 || true)
cp -a "$TMP_DIR/source/." "$INSTALL_DIR/"
cd "$INSTALL_DIR"

if [ ! -f .env ]; then
  APP_KEY=$(openssl rand -base64 48 | tr -d '\n')
  SETUP=$(openssl rand -hex 32)
  ADMIN_SLUG="admin-$(openssl rand -hex 12)"
  sed -e "s|replace-with-at-least-32-random-bytes|$APP_KEY|" -e "s|replace-with-an-independent-random-token|$SETUP|" -e "s|replace-with-a-random-admin-path|$ADMIN_SLUG|" .env.example > .env
  chmod 600 .env
  FIRST_INSTALL=1
else
  FIRST_INSTALL=0
fi

mkdir -p data
chown -R 10001:10001 data
chmod 700 data
# compose.yml 用不带默认值的 ${VAR} 引用发布地址（带默认值的插值语法会让老版 docker-compose 报
# Invalid interpolation format）。因此在启动前保证这两个键一定存在——早期版本创建的 .env 可能没有，
# 缺失会让端口映射插值成空值。已存在的值（例如收口 HTTPS 前的 0.0.0.0）保持不变。
ensure_env(){ grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env; }
ensure_env ADMIN_PUBLISH_IP 0.0.0.0
ensure_env PROXY_PUBLISH_IP 127.0.0.1
if docker compose version >/dev/null 2>&1; then docker compose up -d --build; else docker-compose up -d --build; fi
install -m 0755 scripts/aegis-relay /usr/local/bin/aegis-relay
chmod 0755 scripts/configure-domain.sh scripts/configure-local-domain.sh scripts/host-domain-apply.sh scripts/domain-wizard.sh

if command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/aegis-relay-domain.service <<EOF
[Unit]
Description=AegisRelay constrained local proxy domain switch
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $INSTALL_DIR/scripts/host-domain-apply.sh
EOF
  cat > /etc/systemd/system/aegis-relay-domain.path <<EOF
[Unit]
Description=Watch AegisRelay local proxy domain requests

[Path]
PathExists=$INSTALL_DIR/data/host-domain-request.json
Unit=aegis-relay-domain.service

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-domain.path
fi

# Panel-triggered updates: the panel drops an id-only request file; this unit runs the official update.
if command -v systemctl >/dev/null 2>&1; then
  chmod 0755 scripts/host-panel-update.sh
  cat > /etc/systemd/system/aegis-relay-update.service <<EOF
[Unit]
Description=AegisRelay panel update requested from the panel
After=network-online.target docker.service

[Service]
Type=oneshot
TimeoutStartSec=1800
ExecStart=/bin/sh $INSTALL_DIR/scripts/host-panel-update.sh
EOF
  cat > /etc/systemd/system/aegis-relay-update.path <<EOF
[Unit]
Description=Watch AegisRelay panel update requests

[Path]
PathExists=$INSTALL_DIR/data/host-panel-update-request.json
Unit=aegis-relay-update.service

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-update.path
  printf '1\n' > data/host-panel-update-ready; chmod 644 data/host-panel-update-ready
fi
[ -n "$SOURCE_COMMIT" ] && { printf '%s\n' "$SOURCE_COMMIT" > data/panel-commit; chmod 644 data/panel-commit; } || true
PUBLIC_IP=$(curl -4fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')
ADMIN_SLUG=$(sed -n 's/^ADMIN_PATH=//p' .env | head -n1)
if [ "$FIRST_INSTALL" -eq 1 ]; then
  DOMAIN_DONE=0
  if (exec < /dev/tty > /dev/tty) 2>/dev/null; then
    echo
    echo "AegisRelay 已启动。现在可以直接配置域名并自动申请 HTTPS 证书，"
    echo "跳过临时开放 9080 端口的步骤（需要域名已解析到本机，放行 TCP 80/443）。"
    printf '是否现在配置域名？[Y/n] ' > /dev/tty
    IFS= read -r ANSWER < /dev/tty || ANSWER=n
    case "$ANSWER" in ''|[Yy]*) if sh scripts/domain-wizard.sh; then DOMAIN_DONE=1; else echo "域名配置未完成，可稍后重试：sudo aegis-relay domain" >&2; fi;; esac
  fi
  echo
  if [ "$DOMAIN_DONE" -eq 1 ]; then
    PANEL_BASE=$(sed -n 's/^PUBLIC_BASE_URL=//p' .env | head -n1)
    PROXY_BASE=$(sed -n 's/^LOCAL_PROXY_BASE_URL=//p' .env | head -n1)
    echo "管理地址: $PANEL_BASE/"
    echo "Setup Token: $SETUP"
    echo "Emby 客户端入口: ${PROXY_BASE:-$PANEL_BASE}/<节点别名>/<访问密钥>/"
    echo
    echo "浏览器打开管理地址，用 Setup Token 完成管理员和 2FA 设置。"
    echo "无需在云防火墙开放 9080 端口。"
  else
    echo "AegisRelay 已启动（临时公网初始化模式）"
    echo "管理地址: http://$PUBLIC_IP:9080/$ADMIN_SLUG"
    echo "Setup Token: $SETUP"
    echo
    echo "在云防火墙临时放行 TCP 9080 后完成管理员和 2FA 设置，随后执行："
    echo "sudo aegis-relay domain"
    echo "按提示确认面板域名和 Emby 反代域名（默认同域），证书自动申请。"
  fi
else
  # The proxy kernel and Nginx buffer/keepalive tuning ship together. Re-render the active site on
  # update so the panel machine receives the same data-plane upgrade as every remote agent.
  PANEL_BASE=$(sed -n 's/^PUBLIC_BASE_URL=//p' .env | head -n1)
  PROXY_BASE=$(sed -n 's/^LOCAL_PROXY_BASE_URL=//p' .env | head -n1)
  CERT_EMAIL=$(sed -n 's/^CERTIFICATE_EMAIL=//p' .env | head -n1)
  PANEL_DOMAIN=$(printf '%s' "$PANEL_BASE" | sed -n 's#^https://\([^/:]*\)/\?$#\1#p')
  PROXY_DOMAIN=$(printf '%s' "$PROXY_BASE" | sed -n 's#^https://\([^/:]*\)/\?$#\1#p')
  [ -n "$PROXY_DOMAIN" ] || PROXY_DOMAIN="$PANEL_DOMAIN"
  NGINX_REFRESHED=0
  if [ -n "$PANEL_DOMAIN" ] && [ -n "$CERT_EMAIL" ]; then
    if [ "$PROXY_DOMAIN" != "$PANEL_DOMAIN" ]; then
      if sh scripts/configure-local-domain.sh "$PROXY_DOMAIN" "$CERT_EMAIL"; then NGINX_REFRESHED=1; fi
    elif sh scripts/configure-domain.sh "$PANEL_DOMAIN" "$CERT_EMAIL"; then NGINX_REFRESHED=1
    fi
  fi
  if [ "$NGINX_REFRESHED" -eq 1 ]; then
    echo "AegisRelay 已更新并重新启动；现有密钥与数据保持不变，Nginx 流媒体调优已同步。"
  else
    echo "AegisRelay 已更新并重新启动，现有密钥与数据保持不变。"
    echo "当前未自动重建 HTTPS 站点；如已配置域名，请执行 sudo aegis-relay domain 以同步 Nginx 调优。"
  fi
fi
