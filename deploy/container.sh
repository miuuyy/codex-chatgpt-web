#!/bin/sh
set -eu
umask 077
if [ "${1:-serve}" = login ]; then
  unset CHATGPT_WEB_OPERATOR_PASSWORD CHATGPT_WEB_COMPAT_TOKEN CHATGPT_WEB_CODEX_TOKEN CHATGPT_WEB_MCP_TUNNEL_ID
  : "${VNC_PASSWORD:?Set an 8-character temporary VNC_PASSWORD}"
  if [ "${#VNC_PASSWORD}" -ne 8 ]; then
    echo 'VNC_PASSWORD must be exactly 8 characters (traditional VNC limit).' >&2
    exit 2
  fi
  case "$VNC_PASSWORD" in
    *[[:cntrl:]]*) echo 'VNC_PASSWORD must not contain control characters.' >&2; exit 2 ;;
  esac
  unset login_vnc_secret
  login_vnc_secret=$VNC_PASSWORD
  unset VNC_PASSWORD
  passfile="$(mktemp)"
  trap 'rm -f "$passfile"' EXIT
  # With only a path, x11vnc reads password, verification, and confirmation on stdin.
  # Supply all three through the shell builtin; never put the password in a helper's argv.
  if ! printf '%s\n%s\ny\n' "$login_vnc_secret" "$login_vnc_secret" | x11vnc -storepasswd "$passfile" >/dev/null 2>&1; then
    echo 'Could not prepare the private VNC authentication file.' >&2
    exit 1
  fi
  unset login_vnc_secret
  [ "$(wc -c < "$passfile")" -eq 8 ] || { echo 'Invalid VNC authentication file.' >&2; exit 1; }
  VNC_PASSFILE="$passfile" bun /app/deploy/private-display.ts sh -eu -c '
    openbox >/tmp/login-window-manager.log 2>&1 &
    x11vnc -display "$DISPLAY" -rfbport 5900 -rfbauth "$VNC_PASSFILE" -forever -nevershared >/tmp/login-vnc.log 2>&1 &
    vnc_pid=$!
    trap "kill $vnc_pid 2>/dev/null || true" EXIT
    bun /app/deploy/docker-host.ts --login
  '
elif [ "${CHATGPT_WEB_OPERATOR_CONSOLE:-0}" = 1 ]; then
  unset VNC_PASSWORD VNC_PASSFILE
  exec bun /app/deploy/operator-console.sh
elif [ "${CHATGPT_WEB_OPERATOR_CONSOLE:-0}" = 0 ]; then
  unset CHATGPT_WEB_OPERATOR_PASSWORD
  unset VNC_PASSWORD VNC_PASSFILE
  exec bun /app/deploy/private-display.ts bun /app/deploy/docker-host.ts
else
  echo 'CHATGPT_WEB_OPERATOR_CONSOLE must be 0 or 1.' >&2
  exit 2
fi
