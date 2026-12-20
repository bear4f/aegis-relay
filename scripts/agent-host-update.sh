#!/bin/sh
set -eu
umask 077
INSTALL_DIR="/opt/aegis-relay-agent"
DATA_DIR="$INSTALL_DIR/data"
REQUEST="$DATA_DIR/host-update-request.json"
STATUS="$DATA_DIR/host-update-status.json"

[ "$(id -u)" -eq 0 ] || exit 1
[ -f "$REQUEST" ] || exit 0

# The request comes from the unprivileged agent container and carries nothing but an id: this unit
# can only ever run the same official update as `sudo aegis-relay-agent update`, never anything the
# request names. The file is removed before the update starts, so a restart cannot loop it.
REQUEST_ID=$(python3 -c 'import json,sys; v=json.load(open(sys.argv[1],encoding="utf-8")).get("requestId",""); print(v if isinstance(v,str) else "")' "$REQUEST" 2>/dev/null || true)
rm -f "$REQUEST"
printf '%s' "$REQUEST_ID" | grep -Eq '^[A-Za-z0-9_-]{8,80}$' || exit 1

write_status() {
  python3 - "$STATUS" "$REQUEST_ID" "$1" "$2" <<'PY'
import json,sys,datetime,os,tempfile
file,request_id,state,message=sys.argv[1:]
value={"requestId":request_id,"state":state,"message":message[:500],"updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')}
descriptor,temp=tempfile.mkstemp(prefix='.host-update-status.',dir=os.path.dirname(file))
try:
  with os.fdopen(descriptor,'w',encoding='utf-8') as stream: json.dump(value,stream,separators=(',',':')); stream.write('\n')
  os.chmod(temp,0o644); os.replace(temp,file)
finally:
  if os.path.exists(temp): os.unlink(temp)
PY
}

LOG=$(mktemp /tmp/aegis-agent-update.XXXXXX)
write_status applying "正在下载并更新代理程序"
if /usr/local/bin/aegis-relay-agent update >"$LOG" 2>&1; then
  write_status active "$(tail -n 1 "$LOG" | cut -c1-200)"
  rm -f "$LOG"
  exit 0
fi
ERROR=$(tail -n 8 "$LOG" | tr '\n' ' ' | cut -c1-480)
write_status failed "${ERROR:-更新失败，请在该机器执行 sudo aegis-relay-agent update 查看原因}"
rm -f "$LOG"
exit 1
