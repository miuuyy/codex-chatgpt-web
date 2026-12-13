#!/bin/sh
# Run on Unraid. For a native template, set BRIDGE_CONTAINER_NAME instead of using Compose.
set -eu
action="${1:-status}"
port="${TAILSCALE_BRIDGE_PORT:-8443}"
target="http://127.0.0.1:17842"
case "$action" in
  status) exec tailscale serve status ;;
  up|down) ;;
  *) echo "Usage: sh deploy/tailscale-serve.sh [status|up|down]" >&2; exit 2 ;;
esac
# Use the deployed container's Bun binary to inspect structured host Serve
# state. Fail closed if the container is down or the status cannot be read.
state_json="$(tailscale serve status --json)"
inspect_serve() {
  if [ -n "${BRIDGE_CONTAINER_NAME:-}" ]; then
    case "$BRIDGE_CONTAINER_NAME" in
      -*|*[!a-zA-Z0-9_.-]*) echo "Invalid BRIDGE_CONTAINER_NAME." >&2; return 2 ;;
    esac
    docker exec -i "$BRIDGE_CONTAINER_NAME" bun /app/deploy/tailscale-status.ts "$port"
  else
    docker compose exec -T chatgpt-web-bridge bun /app/deploy/tailscale-status.ts "$port"
  fi
}
state="$(printf '%s' "$state_json" | inspect_serve)"
case "$state:$action" in
  free:up) exec tailscale serve --bg --https="$port" "$target" ;;
  bridge:down) exec tailscale serve --bg --https="$port" "$target" off ;;
  bridge:up) exec tailscale serve status ;;
  free:down) echo "No bridge Serve listener is configured on port $port." ;;
  *) echo "Port $port already has another Serve or Funnel configuration; refusing to change it." >&2; exit 1 ;;
esac
