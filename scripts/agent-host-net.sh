#!/bin/sh
# Writes the host's TCP settings and send counters for the agent container to read. Changes nothing.
# `install` sets up the timer that runs it once a minute.
set -eu
umask 077
INSTALL_DIR=/opt/aegis-relay-agent
DATA_DIR="$INSTALL_DIR/data"
[ "$(id -u)" -eq 0 ] || exit 1

if [ "${1:-}" = install ]; then
  command -v systemctl >/dev/null 2>&1 || exit 0
  cat > /etc/systemd/system/aegis-relay-agent-net.service <<EOF
[Unit]
Description=AegisRelay agent host TCP readout

[Service]
Type=oneshot
ExecStart=/bin/sh $INSTALL_DIR/agent-host-net.sh
EOF
  cat > /etc/systemd/system/aegis-relay-agent-net.timer <<EOF
[Unit]
Description=Read host TCP settings for the AegisRelay agent every minute

[Timer]
OnBootSec=30
OnUnitActiveSec=60
AccuracySec=10

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now aegis-relay-agent-net.timer
fi

CC=$(cat /proc/sys/net/ipv4/tcp_congestion_control)
BBR=false; grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control && BBR=true
WMEM=$(awk '{print $3}' /proc/sys/net/ipv4/tcp_wmem)
set -- $(awk '$1=="Tcp:"{if(!n++){for(i=2;i<=NF;i++)c[$i]=i}else print $c["OutSegs"],$c["RetransSegs"]}' /proc/net/snmp)
# The data directory belongs to the container user: write a fresh file and rename it into place, so a
# link planted there is replaced and never followed.
TMP=$(mktemp "$DATA_DIR/.host-net.XXXXXX")
printf '{"cc":"%s","bbr":%s,"wmem":%s,"out":%s,"again":%s,"at":%s}\n' "$CC" "$BBR" "$WMEM" "$1" "$2" "$(date +%s)" > "$TMP"
chmod 644 "$TMP"; mv -fT "$TMP" "$DATA_DIR/host-net.json"
