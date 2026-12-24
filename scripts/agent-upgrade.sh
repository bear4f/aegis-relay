#!/bin/sh
set -eu
umask 077
INSTALL_DIR=/opt/aegis-relay-agent
REPO=bear4f/aegis-relay
[ "$(id -u)" -eq 0 ] || { echo "请使用 sudo 运行" >&2; exit 1; }
[ -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/data/identity.json" ] || { echo "未找到已注册的 AegisRelay Agent" >&2; exit 1; }
TMP_DIR=$(mktemp -d /tmp/aegis-agent-upgrade.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM
curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" -o "$TMP_DIR/source.tar.gz"
mkdir -p "$TMP_DIR/source"
tar -xzf "$TMP_DIR/source.tar.gz" -C "$TMP_DIR/source" --strip-components=1
# Keep the running machine's Compose file so an unusable new one can be rolled back.
[ -f "$INSTALL_DIR/compose.agent.yml" ] && cp -a "$INSTALL_DIR/compose.agent.yml" "$INSTALL_DIR/compose.agent.yml.bak" || true
cp "$TMP_DIR/source/Dockerfile.agent" "$TMP_DIR/source/compose.agent.yml" "$TMP_DIR/source/package.json" "$INSTALL_DIR/"
rm -rf "$INSTALL_DIR/src"; cp -a "$TMP_DIR/source/src" "$INSTALL_DIR/src"
install -m 0755 "$TMP_DIR/source/scripts/aegis-relay-agent" /usr/local/bin/aegis-relay-agent
install -m 0755 "$TMP_DIR/source/scripts/agent-configure-domain.sh" "$INSTALL_DIR/agent-configure-domain.sh"
install -m 0755 "$TMP_DIR/source/scripts/agent-configure-ip.sh" "$INSTALL_DIR/agent-configure-ip.sh"
set_env(){ KEY=$1 VALUE=$2 FILE="$INSTALL_DIR/.env" TMP="$INSTALL_DIR/.env.tmp"; awk -v key="$KEY" -v value="$VALUE" 'BEGIN{done=0} $0 ~ "^"key"=" {print key"="value;done=1;next} {print} END{if(!done)print key"="value}' "$FILE" > "$TMP"; chmod 600 "$TMP"; mv "$TMP" "$FILE"; }
SOURCE_VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$TMP_DIR/source/package.json" | head -n1)
set_env AGENT_VERSION "$SOURCE_VERSION"
set_env AGENT_PROXY_PUBLISH_IP 127.0.0.1
install -m 0755 "$TMP_DIR/source/scripts/agent-host-domain-apply.sh" "$INSTALL_DIR/agent-host-domain-apply.sh"
# Existing machines predate the domain watcher, so install it here as well.
if command -v systemctl >/dev/null 2>&1 && [ -f "$INSTALL_DIR/agent-host-domain-apply.sh" ]; then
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
# Host TCP settings for the panel to show. Informational only, so a failure never stops this script.
install -m 0755 "$TMP_DIR/source/scripts/agent-host-net.sh" "$INSTALL_DIR/agent-host-net.sh"
sh "$INSTALL_DIR/agent-host-net.sh" install || true
cd "$INSTALL_DIR"; docker build -f Dockerfile.agent -t aegis-relay-agent:local .
compose(){ if docker compose version >/dev/null 2>&1; then docker compose -f compose.agent.yml "$@"; else docker-compose -f compose.agent.yml "$@"; fi; }
# Parse-check the freshly downloaded Compose file BEFORE touching the running container. The recovery
# path below force-removes agent containers to free a stuck port; if the Compose file itself cannot be
# parsed (older docker-compose v1 on Debian 11, for instance) that recovery would destroy a perfectly
# healthy agent and leave the machine offline with no way back. Roll back and stop instead.
if ! compose config >/dev/null 2>&1; then
  echo "新的 compose.agent.yml 无法被本机的 Docker Compose 解析，已回滚到原配置，正在运行的 Agent 未受影响：" >&2
  compose config 2>&1 | sed 's/^/  /' >&2 || true
  if [ -f "$INSTALL_DIR/compose.agent.yml.bak" ]; then mv "$INSTALL_DIR/compose.agent.yml.bak" "$INSTALL_DIR/compose.agent.yml"; fi
  echo "请把上面的报错发给维护者；本机 Agent 仍在按原配置运行。" >&2
  exit 1
fi
rm -f "$INSTALL_DIR/compose.agent.yml.bak"
# Docker leaks the userland `docker-proxy` process that publishes the port when a container dies
# uncleanly (OOM, dockerd crash). It keeps holding 8080 with NO container attached, so removing
# containers does not free it — the process itself has to go. Only ever kill the proxy bound to this
# agent's own published address, never someone else's port mapping.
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
# --force-recreate stops the old container first, so an unrecovered start failure leaves the machine
# with NO agent running and offline in the panel. Escalate through the two known causes of
# "port is already allocated" instead of dying: (1) a stale container the current Compose does not
# recognise as its own — v1 names it `project_service_1`, v2 `project-service-1`; (2) a leaked
# docker-proxy still holding the port. ./data is a host bind mount, so identity, snapshots and
# metrics survive every step.
agent_up(){
  if ERR=$(compose up -d "$@" 2>&1); then printf '%s\n' "$ERR"; return 0; fi
  printf '%s\n' "$ERR" >&2
  # Removing containers is only ever the right answer for a stuck published port. Any other failure
  # (unparseable Compose file, missing image, bad env) must leave the running container alone — the
  # recovery below force-removes containers and would otherwise destroy a healthy agent.
  case "$ERR" in
    *"port is already allocated"*|*"ddress already in use"*) ;;
    *) echo "启动失败的原因不是端口占用，已保留现有容器、不做任何清理。" >&2; return 1;;
  esac
  echo "端口被占用，正在清理残留容器后重试…" >&2
  compose down --remove-orphans >/dev/null 2>&1 || true
  STALE=$(docker ps -aq --filter name=aegis-relay-agent 2>/dev/null || true)
  [ -n "$STALE" ] && docker rm -f $STALE >/dev/null 2>&1 || true
  if compose up -d "$@"; then return 0; fi
  free_agent_port
  if compose up -d "$@"; then return 0; fi
  # Nothing holds the port any more yet Docker still refuses it: dockerd's own port reservation is
  # stale (left behind by an unclean container teardown) and only a daemon restart clears it.
  # Restarting Docker bounces every container on the host, so only do that automatically when this
  # agent is the sole workload; otherwise tell the operator instead of disrupting their services.
  if command -v systemctl >/dev/null 2>&1 && [ -z "$(docker ps -q 2>/dev/null | head -n1)" ]; then
    echo "端口已无进程占用但 Docker 仍拒绝分配，重启 Docker 以清理陈旧端口预留…" >&2
    systemctl restart docker || true
    i=0; while [ "$i" -lt 30 ] && ! docker info >/dev/null 2>&1; do i=$((i+1)); sleep 1; done
    if compose up -d "$@"; then return 0; fi
  fi
  echo "仍无法启动容器。请依次执行：" >&2
  echo "  sudo ss -ltnp | grep 8080" >&2
  echo "  sudo systemctl restart docker" >&2
  echo "  cd $INSTALL_DIR && docker compose -f compose.agent.yml up -d" >&2
  return 1
}
agent_up --force-recreate --remove-orphans
echo "Agent 已升级到 $SOURCE_VERSION，原注册身份、本地快照和流量统计已保留。"
DOMAIN=$(sed -n 's/^AGENT_DOMAIN=//p' "$INSTALL_DIR/.env" | head -n1)
EMAIL=$(sed -n 's/^AGENT_EMAIL=//p' "$INSTALL_DIR/.env" | head -n1)
MODE=$(sed -n 's/^AGENT_PROXY_MODE=//p' "$INSTALL_DIR/.env" | head -n1)
# Re-assert whichever入口 this machine already uses so Nginx stays consistent with the new build;
# both configure scripts are idempotent. env-persisted mode/domain means the入口 survives upgrades.
if [ "$MODE" = ip ]; then
  # Never fail the upgrade over this (the new agent is already running), but do not hide it either:
  # a silently skipped re-config means the machine keeps the OLD Nginx tuning after an update.
  "$INSTALL_DIR/agent-configure-ip.sh" || echo "警告：IP 反代入口重新配置失败，Nginx 仍沿用旧配置（本次更新的 Nginx 调优未应用）。修复后执行: sudo aegis-relay-agent ip" >&2
elif [ -n "$DOMAIN" ] && [ -n "$EMAIL" ]; then
  "$INSTALL_DIR/agent-configure-domain.sh" "$DOMAIN" "$EMAIL" || echo "警告：域名入口重新配置失败，Nginx 仍沿用旧配置（本次更新的 Nginx 调优未应用）。修复后执行: sudo aegis-relay-agent domain $DOMAIN $EMAIL" >&2
else
  echo "若尚未配置入口，请执行 HTTPS: sudo aegis-relay-agent domain 域名 邮箱，或 IP 反代: sudo aegis-relay-agent ip"
fi
