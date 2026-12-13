#!/bin/sh
# Real legacy login entrypoint; only the account-facing module is replaced. No account,
# bridge profile, token, host port or external network goes into this container.
set -eu
image=${1:-chatgpt-web-bridge:ci}
docker run --rm --init --pull never --network none --cap-drop ALL \
  --security-opt no-new-privileges:true --shm-size 1g --env HOME=/tmp \
  --mount "type=bind,source=$(pwd)/tests/fixtures/legacy-vnc-login.ts,target=/app/deploy/docker-host.ts,readonly" \
  --entrypoint sh "$image" -ec '
    VNC_PASSWORD=$(od -An -N4 -tx1 /dev/urandom | tr -d " \n")
    LEGACY_VNC_FIXTURE_HASH=$(printf "%s" "$VNC_PASSWORD" | sha256sum | cut -d " " -f 1)
    export VNC_PASSWORD LEGACY_VNC_FIXTURE_HASH
    exec /app/deploy/container.sh login
  '
