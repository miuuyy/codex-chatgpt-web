# Host the bridge and browser on Unraid

This is an experimental Docker deployment. It runs the signed-in
Chromium browser and the Bun bridge together in Docker. It does **not** need
your Mac, a desktop launcher, an OpenAI tunnel, or Codex installed in the
container. ChatGPT inference still happens online. Browser automation can
break if the Web UI or sign-in flow changes.

The gateway accepts only two kinds of access:

| Client | Address | Authentication |
| --- | --- | --- |
| Hermes or OpenCode on the shared Docker network | `http://chatgpt-web-bridge:17842/compat/v1` | Shared compatibility bearer token |
| Hermes or OpenCode directly on Unraid | `http://127.0.0.1:17842/compat/v1` | Shared compatibility bearer token |
| OpenCode or Hermes on your tailnet | `https://<unraid-name>.<tailnet>.ts.net:8443/compat/v1` | Tailscale Serve and compatibility bearer token |
| Hermes or OpenCode on another machine | `http://127.0.0.1:17842/compat/v1` after SSH forwarding | SSH and compatibility bearer token |
| Codex on another machine | `http://127.0.0.1:17841/v1` through its own relay | Tailscale HTTPS or SSH, separate gateway token, and existing Codex login |

Do **not** forward either port to the public internet. A compatibility
token can use your signed-in browser. Keep the Docker network limited to
trusted agents, and use Tailscale HTTPS or SSH for cross-machine traffic. The
raw upstream port and the admin routes aren't exposed by this gateway.
Docker releases before 28 can expose localhost-published ports to devices
on the same L2 network. Check your Docker version; on older engines put
the host behind appropriate firewall or network isolation before enabling
the temporary VNC service. See [Docker's publishing documentation](https://docs.docker.com/engine/network/port-publishing/).

The native serving template includes all supported Docker serving variables.
On Unraid, open **Docker → chatgpt-web-bridge → Edit** and switch to **Advanced View**
for browser diagnostics, home paths, the operator console and the Codex MCP
harness. Leave both home paths at `/data`; change **Appdata** to move persistent
files. For a short diagnostic capture, use `structural` for detailed JSON
without screenshots or `1` to include PNGs; return it to `0` afterward.

The legacy `VNC_PASSWORD` is only for the temporary `login` container; it has
no effect in the serving template. The runtime key is a private file, not a
variable. See the [Docker variable reference](../README.md#docker-image-environment-variables)
for these and Compose, host-helper and relay settings.

## Quick install: native Unraid template

The template uses a prebuilt Linux x86-64 image, so there is no checkout, Compose
plugin, or build on Unraid. This route requires Docker Engine 28 or newer for safe
loopback publishing. It is available once the maintainer has published the image
and made the GitHub package public. If the image is not available yet, use the
[source-build instructions](#source-build-with-docker-compose) below.

1. On Unraid, open the web terminal and check `docker version --format '{{.Server.Version}}'`.
   If you are migrating from Compose, stop the existing bridge first, reuse its
   appdata and tokens, and skip browser login if its session still works. Do not
   run two containers against the same profile. The template uses UID/GID
   `1000:1000`; use the same user as your existing profile or keep using Compose.
2. For a fresh install, use the [private operator console](#private-operator-console) (no temporary container); it displays the actual CamoFox browser. The temporary browser below is the legacy Chromium login path only. With the console, create the appdata directory for `1000:1000` with mode `0700`, then skip to step 3. For the temporary browser:

   ```sh
   (
     set -eu
     image=ghcr.io/turtlegostutututu/chatgpt-web-agent-bridge:stable
     data=/mnt/user/appdata/chatgpt-web-bridge
     version="$(docker version --format '{{.Server.Version}}')"
     major="${version%%.*}"
     case "$major" in
       ''|*[!0-9]*) echo "Cannot determine Docker Engine version." >&2; exit 1 ;;
     esac
     [ "$major" -ge 28 ] || { echo "Upgrade to Docker Engine 28 or newer." >&2; exit 1; }
     [ -d "$data" ] || install -d -m 0700 -o 1000 -g 1000 "$data"
     docker pull "$image"
     VNC_PASSWORD="$(openssl rand -hex 4)"
     export VNC_PASSWORD
     printf 'Temporary VNC password: %s\n' "$VNC_PASSWORD"
     docker run --rm --name chatgpt-web-bridge-login --init \
       --user=1000:1000 --cap-drop=ALL --security-opt=no-new-privileges:true --shm-size=1g \
       --publish=127.0.0.1:5900:5900 --volume "$data:/data" \
       --env HOME=/data --env VNC_PASSWORD "$image" login
   )
   ```

   From your workstation, run `ssh -N -L 5900:127.0.0.1:5900 USER@UNRAID`.
   Connect your VNC client to `127.0.0.1:5900` with the temporary password,
   sign in to ChatGPT, then quit Chromium from its menu. Leave the terminal
   open until the login command prints `Verified browser login and saved account capabilities.` and exits.
   VNC is not part of the template and does not stay running.
3. Install the template from your Unraid terminal:

   ```sh
   (
     set -eu
     template=/boot/config/plugins/dockerMan/templates-user/my-chatgpt-web-bridge.xml
     [ ! -e "$template" ] || { echo "A template is already installed."; exit 0; }
     tmp="$(mktemp)"
     trap 'rm -f "$tmp"' EXIT
     curl --fail --show-error --silent --location --output "$tmp" \
       https://raw.githubusercontent.com/TurtleGoStuTuTuTu/chatgpt-web-agent-bridge/main/deploy/unraid/my-chatgpt-web-bridge.xml
     set -C
     cat "$tmp" > "$template"
   )
   ```

   In the WebGUI, open **Docker → Add Container**, then pick
   **chatgpt-web-bridge** from the user templates. Keep the same appdata path.
   Paste a token from `openssl rand -hex 32` into **Hermes and OpenCode token**.
   If you use Codex, generate a second token for **Codex token**; otherwise
   leave it empty. Treat Unraid flash backups as sensitive because they can
   contain saved template values. For Hermes or OpenCode running in Docker on
   Unraid, use a trusted custom Docker bridge network, not the default `bridge`.
   Reuse the clients' trusted network, or run `docker network create --driver bridge agent-net`
   in the Unraid terminal to create one, then select the same network in the
   bridge and client container settings. With the default container name, the
   clients can use `http://chatgpt-web-bridge:17842/compat/v1`. Do not select
   Host, br0, or any network that puts the container directly on your LAN.
   Leave the loopback-only port binding intact. Select **Apply** and look for
   `Private-network gateway listening on container port 17842.` in the logs.
4. Configure your clients with the [provider examples](hermes-opencode.md#connect-to-the-unraid-bridge) and
   try a real prompt. Remote clients still need [private Tailscale HTTPS or
   SSH](#tailscale-https-optional). To sign in again, stop the running bridge
   before running the temporary browser command, then start it from the Docker tab.

## Private operator console

Use this optional console when you want to see the **actual CamoFox tab** the bridge uses. It is off by default: ordinary installations keep their existing browser mode, concurrency and ports. The console is not a CAPTCHA solver, does not change CamoFox’s identity, and cannot lift account restrictions or rate limits.

1. On Docker Engine **28+**, open **Docker → Edit → Advanced View**. Set **Private operator console** to `1`. Set **Operator password** to a separate random password (43–128 letters, digits, underscores or hyphens; a 64-character alphanumeric password from a password manager works). Do not reuse an agent token.
2. In **Extra Parameters**, the new template already includes separate loopback mappings for the API (17842) and the console (17843). Leave the API mapping unchanged. Image updates don't replace an existing saved template. If the console mapping is missing, add it once as shown below. Don't add a second mapping for 17843 if one is already there.
3. Choose how to open the console:
   - **Direct on a trusted LAN (no SSH or reverse proxy):** In **Extra Parameters**, change only the IP on the 17843 mapping from `127.0.0.1` to your Unraid server's specific LAN IPv4 address. For example: `--publish=192.168.1.4:17843:17843`. Use a fixed address or DHCP reservation. Set **WebUI** to `http://[IP]:17843/vnc.html`, click **Apply**, then use the container icon → **WebUI** from a device on that LAN. If Unraid substitutes the wrong address, use the literal LAN address in the WebUI field. **Direct HTTP does not encrypt the password or browser session traffic.** Use this only on a trusted, isolated LAN. Do not bind to all interfaces, forward this port on the router, or allow access from guest or untrusted devices.
   - **Private SSH or HTTPS proxy:** Keep the console mapping at `--publish=127.0.0.1:17843:17843`. For SSH, run `ssh -N -L 127.0.0.1:17843:127.0.0.1:17843 USER@UNRAID` on the viewing device, then manually open `http://127.0.0.1:17843/vnc.html` there. For a private HTTPS proxy, preserve WebSocket upgrades and the original Host/Origin. For Compose, use `docker compose -f compose.yaml -f compose.operator.yaml up -d chatgpt-web-bridge` with the password in a private environment file.

   Sign in as **operator** with the separate password and click **Connect**. Never publish the raw noVNC or CamoFox debugging ports or expose the console via the agents' gateway, a public proxy, or Tailscale Funnel.
4. **First login:** on fresh appdata the API stays offline while you sign into the CamoFox browser in the operator console. Once the ChatGPT composer appears, wait for `Verified browser login and saved account capabilities.` followed by the gateway listening message. Do not quit the browser; the bridge starts and uses the same CamoFox session. An existing verified setup skips this step. Partial or invalid sign-in state is not silently overwritten; use the existing one-time login procedure with the bridge stopped.
5. **Verification during a turn:** the bridge may briefly observe whether a new, not-yet-used page becomes ready naturally. If verification is still required, it returns `chatgpt_security_check` instead of retrying. In console mode it keeps the affected managed turn’s tab open. Inspect it and complete any challenge yourself. **Close that CamoFox tab**, not just the noVNC viewer, to release the hold. No pending turn is replayed on close; inspect any prior actions before starting a new request. A backend security check may not display a clickable challenge. If the site does not permit access, stop and use another supported provider; do not force submission.

A single human controls the whole display. Console mode allows only one managed browser operation at a time and does not queue other callers. A busy request returns `operator_console_busy` without submission. Disable the console and remove the port mapping to restore normal concurrency. A running browser console is as sensitive as sitting in front of the signed-in machine; keep its appdata and Unraid template backups private.

## Update an existing Unraid container

These steps are for the native Unraid template. For a source checkout, see
[Source build with Docker Compose](#source-build-with-docker-compose).

1. In Unraid, open **Docker**. If the container's **Repository** is set to a
   specific commit tag, it won't follow updates to `main`. Edit the
   container and set the Repository to
   `ghcr.io/turtlegostutututu/chatgpt-web-agent-bridge:main` if you want to
   follow the auto-published `main` image again.
2. Click **Check for Updates**, then apply the available update for
   **chatgpt-web-bridge**. If you've confirmed a new image is published but
   Unraid still says the container is up to date, switch to **Advanced View**
   and use **Force update** for that container. If Unraid reports **not available**
   or offers neither update action, edit the container's **Repository** to the
   exact published tag for the build you want (the full commit SHA instead of
   `stable`), then click **Apply**. See [Pin or roll back the image](#pin-or-roll-back-the-image).
3. Once the container is running, send a short prompt from your client. If
   it's not running, check its **Logs** in Unraid. To verify the exact
   running build, inspect the revision label (use your actual container name
   if you changed it):

   ```sh
   docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' chatgpt-web-bridge
   ```

Keep the same appdata mapping, network, and tokens. Replacing the image
doesn't require reinstalling the template or repeating browser sign-in if
the saved session still works. It also doesn't add any new fields to a
template you've already saved.

### Pin or roll back the image

Edit **Repository** and replace `:stable` with the full commit tag of a known
published build, then select **Apply**. Keep the same appdata and tokens.
A pinned container stays on that build until you change the tag.

## Maintainer: publish the image

After merging and reviewing changes, wait for both **Docker bridge CI** jobs
(`verify` and `linux-and-policy`) to pass on the same default-branch push attempt
for that exact commit. Then manually run **Publish Unraid image** on the fork's
default branch. The Unraid image is Linux-only; this gate does not wait for
macOS or Windows. Desktop CI and packaging checks still run separately.
PR checks and manual CI runs do not substitute for push checks. If only failed
jobs were rerun and the gate still reports missing checks, rerun all jobs in
the original Docker bridge push run.

The release checks that the commit is still the default-branch head, builds
and smoke-tests that commit, and checks again before moving `stable`.
If the branch moved, wait for the new commit's push checks before dispatching
again. On the first publication, the maintainer must
[make the GHCR package public](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)
before an anonymous Unraid pull will work. This does not publish an Apps
listing or deploy a container. It does not automatically run after syncing upstream.

## Source build with Docker Compose

1. Install or enable Docker Compose v2 (Unraid does not include Compose
   natively), then clone your fork on Unraid. Run the commands below from
   the patched checkout. See [Unraid container documentation](https://docs.unraid.net/unraid-os/using-unraid-to/run-docker-containers/overview/).
2. Create an appdata directory owned by the non-root UID/GID configured in
   Compose. This is a fresh directory, not your Mac's launcher profile.
   Example for UID/GID 1000 (adjust to your installation):

   ```sh
   install -d -m 0700 -o 1000 -g 1000 /mnt/user/appdata/chatgpt-web-bridge
   docker network inspect agent-net >/dev/null 2>&1 || docker network create agent-net
   umask 077
   printf 'CHATGPT_WEB_COMPAT_TOKEN=%s\nCHATGPT_WEB_CODEX_TOKEN=%s\n' \
     "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
   ```

   Run the `.env` command only once. Omit the Codex token from `.env` to
   leave Codex gateway routes disabled. Optional values: `BRIDGE_APPDATA`,
   `BRIDGE_UID`, `BRIDGE_GID`, `BRIDGE_NETWORK`. Keep `.env` out of Git and
   never commit or share the signed-in browser state in appdata.
3. Start the **temporary login container**, not the API server:

   ```sh
   export VNC_PASSWORD="$(openssl rand -hex 4)"
   printf 'Temporary VNC password: %s\n' "$VNC_PASSWORD"
   docker compose --profile login run --build --rm --service-ports browser-login
   unset VNC_PASSWORD
   ```

   From a trusted workstation, run `ssh -N -L 5900:127.0.0.1:5900 USER@UNRAID`,
   open your VNC client to `127.0.0.1:5900`, and enter the temporary password.
   Sign in directly to ChatGPT in the Chromium window. If asked to verify,
   do so yourself. Once the composer is visible, quit the dedicated Chromium
   window from its menu. The login command then opens its own verification
   window and saves browser state and account model capabilities. Let it finish;
   the login container exits and VNC goes away. Browser isolation here is the
   dedicated non-root container; Chromium's process sandbox is disabled for
   Docker compatibility. Mount only this appdata directory and never mount
   the Docker socket or any unrelated shares.
4. Start the API container:

   ```sh
   docker compose up -d --build chatgpt-web-bridge
   docker compose logs --tail=40 chatgpt-web-bridge
   set -a; . ./.env; set +a
   curl --fail-with-body -sS http://127.0.0.1:17842/compat/v1/models \
     -H "Authorization: Bearer $CHATGPT_WEB_COMPAT_TOKEN"
   ```

   Use a returned model ID. The model list checks gateway access, not whether
   ChatGPT is still signed in. Test a real prompt next. If the session expires,
   stop the API container before repeating the login step on the same appdata.

For Hermes and OpenCode containers, use the existing trusted user-defined
bridge network or add both containers to `agent-net`. Configure that network in
their templates or Compose files so recreation does not lose it. A host-network
container uses Unraid's loopback address instead. See the [client configs](hermes-opencode.md#connect-to-the-unraid-bridge)
for exact provider fields.

## Tailscale HTTPS (optional)

This uses the [Tailscale plugin on the Unraid host](https://docs.unraid.net/unraid-os/system-administration/secure-your-server/tailscale/).
It needs no extra container, Tailscale auth key, subnet router, or router port
forward. Leave Docker publishing the bridge to `127.0.0.1:17842`; Serve
proxies to that loopback address over private tailnet HTTPS.

1. Connect Unraid and your remote clients to the same tailnet. Enable MagicDNS
   and HTTPS certificates if Tailscale prompts you. The HTTPS certificate's
   device hostname is recorded in public certificate transparency logs;
   that does not make the service public.
2. Start the bridge container, then run from this checkout on Unraid:

   ```sh
   sh deploy/tailscale-serve.sh status
   sh deploy/tailscale-serve.sh up
   ```

   For the native template, download [the helper](../deploy/tailscale-serve.sh)
   to Unraid and run it with `BRIDGE_CONTAINER_NAME=chatgpt-web-bridge` set
   for each call, for example:

   ```sh
   BRIDGE_CONTAINER_NAME=chatgpt-web-bridge sh tailscale-serve.sh up
   ```

   Port `8443` is the default; the helper refuses to take over an existing
   Serve or Funnel listener. Set `TAILSCALE_BRIDGE_PORT` for another HTTPS port
   if needed. The helper requires the running bridge container for
   reading the Serve status. It starts **Serve**, never Funnel. Do not expose
   the API or browser login with Funnel.
3. Copy the HTTPS URL printed by Serve. In your Tailscale access rules, allow
   only your intended devices or users to reach that Unraid port. The gateway
   still requires its existing token; it does not use or forward tailnet
   identity headers. For Hermes or OpenCode on another machine, add
   `/compat/v1` to the URL and use the compatibility bearer token. Example:

   ```sh
   curl --fail-with-body -sS "https://<unraid-name>.<tailnet>.ts.net:8443/compat/v1/models" \
     -H "Authorization: Bearer $CHATGPT_WEB_COMPAT_TOKEN"
   ```

   For Codex, use the same HTTPS origin **without** a path in the workstation
   relay, with its separate `CHATGPT_WEB_CODEX_TOKEN`. Then launch Codex as
   shown below. Local containers can keep their direct Docker-network URL.

To turn it off, run `sh deploy/tailscale-serve.sh down` while the bridge
container is running, with the same port and container name settings. This only removes the dedicated
bridge mapping. Verify that `tailscale serve status` still shows the expected
configuration after a host reboot or plugin update. For more detail, see
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve).

## Other machines

### Hermes Agent and OpenCode

Keep the SSH session open while using the provider:

```sh
ssh -N -L 17842:127.0.0.1:17842 USER@UNRAID
```

Use `http://127.0.0.1:17842/compat/v1` as the base URL and set
`CHATGPT_WEB_COMPAT_TOKEN` on that machine. Point to another local port if
17842 is already in use.

### Codex CLI

Use the [Tailscale HTTPS origin](#tailscale-https-optional) or the same SSH forward. On that workstation, from the fork checkout, run
the loopback relay with **the separate Codex token** supplied from your
secret store. It preserves your workstation's Codex Authorization header.

```sh
# Replace the origin with your Serve URL when using Tailscale.
CHATGPT_WEB_UNRAID_URL=http://127.0.0.1:17842 bun run deploy/codex-relay.ts
# In a separate terminal, using your usual Codex login:
codex -c 'openai_base_url="http://127.0.0.1:17841/v1"'
```

Try a Web model in a fresh task. Browser-only mode does not expose native
Codex tools to ChatGPT. To use them, enable the optional Codex MCP harness below.
Desktop automation is not included. The relay covers the
HTTP model/coding routes, not voice, WebSocket passthrough, or launcher admin
calls. The live native Codex catalog and CLI still need verification with your
account. Stop any existing local bridge occupying port 17841 before running
the relay, or change the relay port and use the matching CLI option.

## Optional Codex MCP harness

This is opt-in and only affects the Codex Responses route. Hermes and OpenCode
stay on the Chat Completions route with their own tool and approval handling.
The harness uses the upstream turn-bound MCP connector: tools execute in the
current **Codex task on the workstation**, not on the Unraid host. Use the normal
Codex sandbox and approval settings. The harness does not require a new inbound
port, a public URL, Funnel, or any workspace or Docker socket mount on Unraid.

1. Finish the Docker browser sign-in and workstation relay setup above. Keep
   the separate Codex gateway token configured. Install or build an image that
   includes the MCP option before enabling it.
2. Create a **dedicated** [OpenAI tunnel](https://platform.openai.com/settings/organization/tunnels)
   and a runtime API key with **Tunnels Read + Use**, following the
   [upstream Full harness guide](https://github.com/miuuyy/codex-chatgpt-web#full-harness).
   Do not reuse a tunnel that serves a desktop bridge or share the same appdata
   between running containers.
3. Store the key as a regular file named **`mcp-runtime-key`** in the private
   Unraid appdata directory. Make it readable only by the container UID
   (default `1000`; mode `0600` or `0400`). Do not paste it into the template,
   Compose `.env`, container arguments, or logs. The runtime checks the file
   permissions and verifies the pinned official tunnel client on startup.
4. In Unraid's Docker template, set **Codex MCP harness (optional)** to `1`
   and paste the dedicated ID into **Codex MCP tunnel ID (optional)**. In an
   existing template without these fields or in Compose, use
   `CHATGPT_WEB_MCP_HARNESS=1` and `CHATGPT_WEB_MCP_TUNNEL_ID=tunnel_…`.
   Restart the bridge and wait for **Codex MCP tunnel ready** in its log.
5. In ChatGPT on the **same account used by Chromium**, enable Developer Mode,
   create a custom connector named exactly **Codex Unraid**, choose **Tunnel**,
   and select the dedicated tunnel. Follow the upstream guide's connector
   authentication setting; this is separate from the tokens on the private
   Docker gateway. On the workstation, open a fresh Codex task in a disposable
   directory and try reading a harmless test file. Verify the call runs in that
   task and that the normal local approvals apply before using project files.

If setup fails, turn the harness off (`CHATGPT_WEB_MCP_HARNESS=0`) and restart
to restore browser-only service without signing in again. The gateway does not
start in full mode until the tunnel is ready; this is not a silent fallback.
To remove the integration, disable the connector and revoke the dedicated
runtime key when it is no longer needed. The live connector and account
eligibility require a signed-in test; the Docker smoke test is offline.

## Keep a real fork current without auto-deploying

1. Fork [the upstream repository](https://github.com/miuuyy/codex-chatgpt-web)
   into your account. Apply the supplied patch series on its named upstream
   base, then push the resulting branch as a PR to your own default branch.
   If your fork already advanced beyond the base, merge its default branch
   into the integration branch first. Never force-push your default branch.
2. Once merged, enable Actions on your fork. If you want automatic review PRs,
   enable GitHub's [Actions pull-request permission](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository).
   Run **Review upstream updates** once manually. It then checks weekly,
   proposes a clean merge on `sync/upstream`, and stops on conflicts or upstream
   workflow changes. Review the changes and require passing checks before
   merging; a PR created by the built-in token may require manual approval
   or a manual CI run. Do not auto-merge or deploy this branch.
3. After merging and reviewing, publish a new image for template installs and
   apply the update from Unraid. For source builds, run `git pull --ff-only`
   and `docker compose up -d --build chatgpt-web-bridge`. Keep the prior Git SHA
   and image available for rollback. Review upstream changes that affect
   login, authorization, and browser access before rebuilding.

For a manual sync when the workflow stops, add the upstream remote, fetch,
merge `upstream/main` on a separate branch, then push that branch and open a
PR. See [GitHub's fork sync guide](https://docs.github.com/en/pull-requests/how-tos/work-with-forks/syncing-a-fork).

## Verification scope

The localhost gateway tests exercise HTTP authorization, allowlisting, query
and body forwarding, and Codex bearer preservation. The Docker build,
interactive Chromium sign-in, and deployment on Unraid need a smoke test on a
Docker host before relying on this. The upstream-managed Chromium path is not
the same as the Electron launcher, and no signed-in test was performed.
The included Docker CI job builds the image and opens a local Chromium fixture
without accessing an account.
