#!/bin/sh
set -eu

image="${1:-chatgpt-web-bridge:ci}"
base="bridge-operator-smoke-$$"
network="$base"
fixture="$(pwd)/deploy/operator-fixture.ts"
export CHATGPT_WEB_OPERATOR_PASSWORD
CHATGPT_WEB_OPERATOR_PASSWORD="$(openssl rand -hex 32)"
cleanup() {
  docker rm -f "$base-enabled" "$base-disabled" >/dev/null 2>&1 || :
  docker network rm "$network" >/dev/null 2>&1 || :
}
trap cleanup EXIT
docker network create --internal "$network" >/dev/null

start() {
  name=$1
  shift
  docker run -d --name "$name" --network "$network" --init --cap-drop ALL \
    --security-opt no-new-privileges:true --shm-size 1g \
    --env CHATGPT_WEB_COMPAT_TOKEN=fixture-compat-display-test --env CHATGPT_WEB_CODEX_TOKEN=fixture-codex-display-test \
    --env CHATGPT_WEB_MCP_TUNNEL_ID=fixture-tunnel-display-test \
    --mount "type=bind,source=$fixture,target=/app/deploy/docker-host.ts,readonly" \
    "$@" "$image" >/dev/null
  for i in $(seq 1 50); do
    if docker logs "$name" 2>&1 | grep -qF 'Operator fixture ready.'; then return; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then break; fi
    sleep 1
  done
  docker logs "$name"
  return 1
}
probe() {
  docker run --rm --network "$network" --cap-drop ALL --security-opt no-new-privileges:true \
    --env CHATGPT_WEB_OPERATOR_PASSWORD --entrypoint bun "$image" \
    /app/deploy/operator-smoke-probe.ts "$1" "$base-$1"
}

start "$base-disabled"
probe disabled
start "$base-enabled" --env CHATGPT_WEB_OPERATOR_CONSOLE=1 --env CHATGPT_WEB_OPERATOR_PASSWORD
probe enabled
