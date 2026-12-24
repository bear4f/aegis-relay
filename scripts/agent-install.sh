#!/bin/sh
set -eu
umask 077
INSTALL_DIR=/opt/aegis-relay-agent
REPO=bear4f/aegis-relay
PANEL= TOKEN= NAME= DOMAIN= EMAIL= MODE=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --panel) PANEL=${2:-}; shift 2;;
    --token) TOKEN=${2:-}; shift 2;;
    --name) NAME=${2:-}; shift 2;;
    --domain) DOMAIN=${2:-}; shift 2;;
    --email) EMAIL=${2:-}; shift 2;;
    --mode) MODE=${2:-}; shift 2;;
    *) echo "未知参数: $1" >&2; exit 2;;
  esac
done
# No domain means IP reverse-proxy mode: serve Emby over the machine's public IP on plain HTTP.
[ -n "$DOMAIN" ] || MODE=ip
[ "$(id -u)" -eq 0 ] || { echo "请使用 sudo 运行安装命令" >&2; exit 1; }
case "$PANEL" in https://*) ;; *) echo "面板地址必须使用 HTTPS" >&2; exit 1;; esac
[ -n "$TOKEN" ] && [ -n "$NAME" ] || { echo "注册参数不完整" >&2; exit 1; }

if command -v apt-get >/dev/null 2>&1; then
  # 第三方软件源失效（如 402/GPG 过期）不应中断本脚本：所需软件包通常已安装，
  # 真正缺包时下面的 apt-get install 仍会明确报错。
  apt-get update || echo "警告：apt 源索引更新失败（常见于机器上某个第三方软件源失效），将沿用现有索引继续。" >&2
  DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl tar
  command -v docker >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
  if ! docker compose version >/dev/null 2>&1 && ! command -v docker-compose >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-v2 2>/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose
  fi
  # Some minimal VPS images ship an AppArmor-enabled kernel without the apparmor_parser tool, which
  # makes `docker build`/`docker run` abort. Install it if missing and restart dockerd so it re-detects.
  if ! command -v apparmor_parser >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y apparmor || true
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet docker 2>/dev/null; then systemctl restart docker || true; fi
  fi
else
  echo "自动安装目前支持 Debian/Ubuntu。" >&2; exit 1
fi

TMP_DIR=$(mktemp -d /tmp/aegis-agent.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" -o "$TMP_DIR/source.tar.gz"
mkdir -p "$TMP_DIR/source" "$INSTALL_DIR/data"
tar -xzf "$TMP_DIR/source.tar.gz" -C "$TMP_DIR/source" --strip-components=1
# Report the version of the code actually built, so the panel can spot machines running old builds.
SOURCE_VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$TMP_DIR/source/package.json" | head -n1)
cp "$TMP_DIR/source/Dockerfile.agent" "$TMP_DIR/source/compose.agent.yml" "$TMP_DIR/source/package.json" "$INSTALL_DIR/"
rm -rf "$INSTALL_DIR/src"; cp -a "$TMP_DIR/source/src" "$INSTALL_DIR/src"
chown -R 10001:10001 "$INSTALL_DIR/data"; chmod 700 "$INSTALL_DIR/data"
cd "$INSTALL_DIR"; docker build -f Dockerfile.agent -t aegis-relay-agent:local .

TOKEN_ENV="$TMP_DIR/enroll.env"
{
  printf 'PANEL_URL=%s\n' "$PANEL"
  printf 'ENROLLMENT_TOKEN=%s\n' "$TOKEN"
  printf 'AGENT_NAME=%s\n' "$NAME"
  printf 'AGENT_DOMAIN=%s\n' "$DOMAIN"
} > "$TOKEN_ENV"
# Always attempt enrollment with the supplied token; enroll() itself is idempotent — a fresh valid
# token (re-)registers this machine, while a spent/expired token on an already-enrolled machine is a
# no-op instead of a hard error. This keeps reinstall-with-a-new-token working AND stops the accidental
# re-run of the same command from aborting with a stack trace.
docker run --rm --user 10001:10001 --env-file "$TOKEN_ENV" -v "$INSTALL_DIR/data:/app/agent-data" aegis-relay-agent:local node src/agent-main.js --enroll
rm -f "$TOKEN_ENV"; TOKEN=
# This install (re)establishes the domain from --domain (AGENT_DOMAIN in .env) and reconfigures Nginx
# + cert below. A host-domain status/request left from a previous life on this machine would otherwise
# make the agent keep reporting the OLD domain, so clear them and let the freshly configured one win.
rm -f "$INSTALL_DIR/data/host-domain-status.json" "$INSTALL_DIR/data/host-domain-request.json"
{
  printf 'PANEL_URL=%s\n' "$PANEL"
  printf 'AGENT_DOMAIN=%s\n' "$DOMAIN"
  printf 'AGENT_EMAIL=%s\n' "$EMAIL"
  printf 'AGENT_VERSION=%s\n' "$SOURCE_VERSION"
  printf 'AGENT_PROXY_PUBLISH_IP=127.0.0.1\n'
} > .env
chmod 600 .env
compose_up(){ if docker compose version >/dev/null 2>&1; then docker compose -f compose.agent.yml "$@"; else docker-compose -f compose.agent.yml "$@"; fi; }
# Docker leaks the userland `docker-proxy` process that publishes the port when a container dies
# uncleanly; it keeps holding 8080 with NO container attached, so removing containers does not free it.
# Only ever kill the proxy bound to this agent's own published address.
free_agent_port(){
  PUB=$(sed -n 's/^AGENT_PROXY_PUBLISH_IP=//p' "$INSTALL_DIR/.env" 2>/dev/null | head -n1)
  [ -n "$PUB" ] || PUB=127.0.0.1
  for pid in $(ls /proc 2>/dev/null | grep -E '^[0-9]+$'); do
    case "$(readlink "/proc/$pid/exe" 2>/dev/null || true)" in *docker-proxy*) ;; *) continue;; esac
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    case "$cmd" in *"-host-ip $PUB "*) ;; *) continue;; esac
    case "$cmd" in *"-host-port 8080 "*) ;; *) continue;; esac
    echo "清理占用 $PUB:8080 的孤儿 docker-proxy (pid $pid)" >&2
    kill "$pid" 2>/dev/null || true
  done
}
# Reinstalling on a machine that already ran an agent can fail with "port is already allocated".
# Escalate through the two known causes instead of leaving the machine with no agent: (1) a stale
# container the current Compose does not recognise as its own — v1 names it `project_service_1`,
# v2 `project-service-1`; (2) a leaked docker-proxy still holding the port. ./data is a host bind
# mount, so the identity and cached config survive every step.
agent_up(){
  if ERR=$(compose_up up -d "$@" 2>&1); then printf '%s\n' "$ERR"; return 0; fi
  printf '%s\n' "$ERR" >&2
  # Removing containers is only ever the right answer for a stuck published port. Any other failure
  # (unparseable Compose file, missing image, bad env) must leave the running container alone — the
  # recovery below force-removes containers and would otherwise destroy a healthy agent.
  case "$ERR" in
    *"port is already allocated"*|*"ddress already in use"*) ;;
    *) echo "启动失败的原因不是端口占用，已保留现有容器、不做任何清理。" >&2; return 1;;
  esac
  echo "端口被占用，正在清理残留容器后重试…" >&2
  compose_up down --remove-orphans >/dev/null 2>&1 || true
  STALE=$(docker ps -aq --filter name=aegis-relay-agent 2>/dev/null || true)
  [ -n "$STALE" ] && docker rm -f $STALE >/dev/null 2>&1 || true
  if compose_up up -d "$@"; then return 0; fi
  free_agent_port
  if compose_up up -d "$@"; then return 0; fi
  # Nothing holds the port any more yet Docker still refuses it: dockerd's own port reservation is
  # stale (left behind by an unclean container teardown) and only a daemon restart clears it.
  # Restarting Docker bounces every container on the host, so only do that automatically when this
  # agent is the sole workload; otherwise tell the operator instead of disrupting their services.
  if command -v systemctl >/dev/null 2>&1 && [ -z "$(docker ps -q 2>/dev/null | head -n1)" ]; then
    echo "端口已无进程占用但 Docker 仍拒绝分配，重启 Docker 以清理陈旧端口预留…" >&2
    systemctl restart docker || true
    i=0; while [ "$i" -lt 30 ] && ! docker info >/dev/null 2>&1; do i=$((i+1)); sleep 1; done
    if compose_up up -d "$@"; then return 0; fi
  fi
  echo "仍无法启动容器。请依次执行：" >&2
  echo "  sudo ss -ltnp | grep 8080" >&2
  echo "  sudo systemctl restart docker" >&2
  echo "  cd $INSTALL_DIR && docker compose -f compose.agent.yml up -d" >&2
  return 1
}
agent_up --remove-orphans
install -m 0755 "$TMP_DIR/source/scripts/aegis-relay-agent" /usr/local/bin/aegis-relay-agent
install -m 0755 "$TMP_DIR/source/scripts/agent-configure-domain.sh" "$INSTALL_DIR/agent-configure-domain.sh"
install -m 0755 "$TMP_DIR/source/scripts/agent-configure-ip.sh" "$INSTALL_DIR/agent-configure-ip.sh"
install -m 0755 "$TMP_DIR/source/scripts/agent-host-domain-apply.sh" "$INSTALL_DIR/agent-host-domain-apply.sh"
# Host TCP settings for the panel to show. Informational only, so a failure never stops this script.
install -m 0755 "$TMP_DIR/source/scripts/agent-host-net.sh" "$INSTALL_DIR/agent-host-net.sh"
sh "$INSTALL_DIR/agent-host-net.sh" install || true
# The agent container is unprivileged, so a narrowly scoped host unit performs domain switches for it.
if command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/aegis-relay-agent-domain.service <<EOF
[Unit]
Description=AegisRelay agent constrained proxy domain switch
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $INSTALL_DIR/agent-host-domain-apply.sh
EOF
  cat > /etc/systemd/system/aegis-relay-agent-domain.path <<EOF
[Unit]
Description=Watch AegisRelay agent proxy domain requests

[Path]
PathExists=$INSTALL_DIR/data/host-domain-request.json
Unit=aegis-relay-agent-domain.service

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-agent-domain.path
fi
# Panel-triggered updates: the agent drops an id-only request file; this unit runs the official update.
if command -v systemctl >/dev/null 2>&1; then
  install -m 0755 "$TMP_DIR/source/scripts/agent-host-update.sh" "$INSTALL_DIR/agent-host-update.sh"
  cat > /etc/systemd/system/aegis-relay-agent-update.service <<EOF
[Unit]
Description=AegisRelay agent update requested from the panel
After=network-online.target docker.service

[Service]
Type=oneshot
TimeoutStartSec=1200
ExecStart=/bin/sh $INSTALL_DIR/agent-host-update.sh
EOF
  cat > /etc/systemd/system/aegis-relay-agent-update.path <<EOF
[Unit]
Description=Watch AegisRelay agent update requests

[Path]
PathExists=$INSTALL_DIR/data/host-update-request.json
Unit=aegis-relay-agent-update.service

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-agent-update.path
  printf '1\n' > "$INSTALL_DIR/data/host-update-ready"; chmod 644 "$INSTALL_DIR/data/host-update-ready"
fi
# Shared domain: the agent drops the certificate the panel issued; this unit installs the Nginx site.
if command -v systemctl >/dev/null 2>&1; then
  install -m 0755 "$TMP_DIR/source/scripts/agent-host-shared-domain.sh" "$INSTALL_DIR/agent-host-shared-domain.sh"
  cat > /etc/systemd/system/aegis-relay-agent-shared.service <<EOF
[Unit]
Description=AegisRelay agent shared domain site
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $INSTALL_DIR/agent-host-shared-domain.sh
EOF
  cat > /etc/systemd/system/aegis-relay-agent-shared.path <<EOF
[Unit]
Description=Watch AegisRelay agent shared domain requests

[Path]
PathExists=$INSTALL_DIR/data/host-shared-request.json
Unit=aegis-relay-agent-shared.service

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-agent-shared.path
  printf '2\n' > "$INSTALL_DIR/data/host-shared-ready"; chmod 644 "$INSTALL_DIR/data/host-shared-ready"
fi
if [ "$MODE" = ip ]; then
  # IP 反代模式：配置明文 HTTP 入口，再重建容器以读取新写入的 AGENT_PROXY_MODE / AGENT_PROXY_IP。
  if "$INSTALL_DIR/agent-configure-ip.sh"; then
    agent_up --force-recreate --remove-orphans
    echo "Agent 已同步，IP 反代模式已就绪。之后可在面板填写域名切换到 HTTPS。"
  else
    echo "Agent 已同步并监听 127.0.0.1:8080，但 IP 反代配置未完成。可执行: sudo aegis-relay-agent ip" >&2
  fi
elif [ -n "$DOMAIN" ] && [ -n "$EMAIL" ]; then
  if ! "$INSTALL_DIR/agent-configure-domain.sh" "$DOMAIN" "$EMAIL"; then
    echo "Agent 已同步并监听 127.0.0.1:8080，但域名证书配置未完成。修复 DNS 后执行: sudo aegis-relay-agent domain $DOMAIN $EMAIL" >&2
  fi
else
  echo "Agent 已同步并监听 127.0.0.1:8080。配置 HTTPS: sudo aegis-relay-agent domain 域名 邮箱，或 IP 反代: sudo aegis-relay-agent ip"
fi
echo "卸载命令: sudo aegis-relay-agent uninstall"
