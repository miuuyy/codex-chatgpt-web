#!/bin/sh
# The dedicated non-root container is the browser isolation boundary.
unset CHATGPT_WEB_OPERATOR_PASSWORD CHATGPT_WEB_COMPAT_TOKEN CHATGPT_WEB_CODEX_TOKEN CHATGPT_WEB_MCP_TUNNEL_ID VNC_PASSWORD VNC_PASSFILE
exec /usr/bin/chromium --no-sandbox --password-store=basic "$@"
