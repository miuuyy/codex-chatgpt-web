#!/bin/sh
# This optional console proxies the CamoFox browser's noVNC display. The browser
# and its profile live in the camofox-browser container; this container only
# terminates the private password and WebSocket forwarding.
# Never publish the raw noVNC or WebSocket listener.
set -eu
umask 077

# Keep the service credentials in unexported shell variables until spawning the host.
# This also protects short-lived helpers (openssl, mktemp, sed and sleep).
unset password service_compat service_codex service_tunnel
password=${CHATGPT_WEB_OPERATOR_PASSWORD:-}
service_compat=${CHATGPT_WEB_COMPAT_TOKEN:-}
service_codex=${CHATGPT_WEB_CODEX_TOKEN:-}
service_tunnel=${CHATGPT_WEB_MCP_TUNNEL_ID:-}
unset CHATGPT_WEB_OPERATOR_PASSWORD CHATGPT_WEB_COMPAT_TOKEN CHATGPT_WEB_CODEX_TOKEN CHATGPT_WEB_MCP_TUNNEL_ID VNC_PASSWORD VNC_PASSFILE
case "$password" in
  *[!A-Za-z0-9_-]*|"")
    echo 'Set a separate random CHATGPT_WEB_OPERATOR_PASSWORD (43+ letters, digits, underscores or hyphens).' >&2
    exit 2 ;;
esac
if [ "${#password}" -lt 43 ] || [ "${#password}" -gt 128 ] \
   || [ "$password" = "$service_compat" ] \
   || [ "$password" = "$service_codex" ]; then
  echo 'Set a separate random CHATGPT_WEB_OPERATOR_PASSWORD (43-128 characters, different from agent tokens).' >&2
  exit 2
fi

runtime="$(mktemp -d /tmp/chatgpt-operator.XXXXXX)"
host_pid=
nginx_pid=
camofox_url="${CHATGPT_WEB_CAMOFOX_URL:-${CAMOFOX_URL:-http://camofox-browser:9377}}"
camofox_target="${camofox_url#*://}"
camofox_target="${camofox_target%%/*}"
case "$camofox_target" in
  *:9377) camofox_novnc="${camofox_target%:9377}:6080" ;;
  *) camofox_novnc="${camofox_target}:6080" ;;
esac
cleanup() {
  for pid in "$nginx_pid"; do
    [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
  done
  if [ -n "$host_pid" ]; then
    kill "$host_pid" 2>/dev/null || true
    wait "$host_pid" 2>/dev/null || true
  fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Pass the password via stdin rather than argv. Nginx sees only the salted hash.
hash="$(printf '%s\n' "$password" | openssl passwd -6 -stdin)"
unset password
printf 'operator:%s\n' "$hash" > "$runtime/credentials"
unset hash
sed -e "s|OPERATOR_RUNTIME_DIR|$runtime|g" \
  -e "s|CAMOFOX_NOVNC_UPSTREAM|$camofox_novnc|g" \
  /app/deploy/operator-nginx.conf > "$runtime/nginx.conf"

# Avoid passing agent or Codex credentials to operator-console helpers.
console_env() {
  exec env -u CHATGPT_WEB_COMPAT_TOKEN -u CHATGPT_WEB_CODEX_TOKEN -u CHATGPT_WEB_MCP_TUNNEL_ID "$@"
}

# The CamoFox container owns the browser and its display; expose it only over
# this authenticated noVNC/WebSocket endpoint.
console_env nginx -e stderr -t -q -p "$runtime/" -c nginx.conf
console_env nginx -e stderr -p "$runtime/" -c nginx.conf &
nginx_pid=$!

CHATGPT_WEB_COMPAT_TOKEN="$service_compat" CHATGPT_WEB_CODEX_TOKEN="$service_codex" \
  CHATGPT_WEB_MCP_TUNNEL_ID="$service_tunnel" bun /app/deploy/docker-host.ts &
host_pid=$!
unset service_compat service_codex service_tunnel
# An unreachable operator console must not leave the bridge accepting requests or
# claiming that a human can recover a held tab. No helper gets silently restarted.
while kill -0 "$host_pid" 2>/dev/null; do
  if ! kill -0 "$nginx_pid" 2>/dev/null; then
    echo 'Operator console helper exited; shutting down the bridge. Check private console configuration and logs.' >&2
    exit 1
  fi
  sleep 1
done
wait "$host_pid"
