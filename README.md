# ChatGPT Web Agent Bridge

Use the ChatGPT Web models available to your account as a provider for **Hermes Agent**, **OpenCode**, and **Codex**. The bridge runs alongside a signed-in Chromium session and can be hosted in Docker on Unraid, without a Mac on the network.

This is an experimental, unofficial integration. ChatGPT still runs online and account limits still apply.

## Get started

Already installed? [Update your Unraid container](docs/unraid.md#update-an-existing-unraid-container).

1. Start with the [Unraid Docker guide](docs/unraid.md). Use the native Unraid template and a prebuilt image when available, or follow the source-build option.
2. Use the [Hermes and OpenCode configuration examples](docs/hermes-opencode.md#connect-to-the-unraid-bridge) to add the bridge without changing your default model. If the client and bridge share a trusted custom Docker network on Unraid, use `http://chatgpt-web-bridge:17842/compat/v1`. The template does not expose the API on your LAN IP.
3. Test a simple prompt, then a read-only tool call in a disposable workspace. For Codex on another machine, follow the [Codex CLI relay instructions](docs/unraid.md#codex-cli).

| Client | Interface | Tool support |
| --- | --- | --- |
| Hermes Agent | Authenticated Chat Completions | Hermes decides which proposed calls it can execute. |
| OpenCode | Authenticated Chat Completions | OpenCode handles tool calls and permissions. |
| Codex CLI | Responses through a private relay | Browser-only by default. Enable the [optional full MCP harness](docs/unraid.md#optional-codex-mcp-harness) to use tools from the current Codex task. |

Hermes and OpenCode can connect directly from a trusted Docker network. For clients on a different machine, use [Tailscale Serve](docs/unraid.md#tailscale-https-optional) or an SSH tunnel. Don't publish the bridge, its browser session, or its tokens on the public internet.

## Docker image environment variables

Set container variables in **Unraid → Docker → Edit → Add another Path, Port,
Variable, Label or Device → Variable**, in Compose under the relevant service's
`environment:`, or with `docker run --env`. Use the existing template field if one
already sets the same variable. The image does not read a host `.env` file on its own.

| Variable | When needed / default | What it does |
| --- | --- | --- |
| `CHATGPT_WEB_COMPAT_TOKEN` | Required in `serve`; no default | Unique random token, at least 32 characters. Use it as the API key for Hermes and OpenCode. |
| `CHATGPT_WEB_CODEX_TOKEN` | Optional in `serve`; unset disables Codex relay routes | Separate random token, at least 32 characters and different from the compatibility token. Set the same value in the workstation relay. |
| `CHATGPT_WEB_MCP_HARNESS` | `0` (or unset) by default; `1` enables it | Starts the optional full harness for Codex only. Requires a Codex token, the dedicated tunnel ID below, and the runtime-key file. Does not change Hermes or OpenCode tool handling. |
| `CHATGPT_WEB_MCP_TUNNEL_ID` | Required only when the harness is `1`; no default | Dedicated OpenAI tunnel ID, `tunnel_` followed by 32 lowercase hexadecimal characters. This is an ID, not the runtime key. |
| `CHATGPT_WEB_OPERATOR_CONSOLE` | `0` (default), `1` to enable | Private human-operated [console and first-run sign-in](docs/unraid.md#private-operator-console). Serializes managed-browser operations while enabled. |
| `CHATGPT_WEB_OPERATOR_PASSWORD` | Required only for console; 43–128 random letters, digits, `_` or `-` | Separate from API tokens; generate with `openssl rand -hex 32`. Grants complete control of the signed-in display. |
| `CHATGPT_WEB_HEADLESS` | `0` (default), `1` for headless | Existing default is headed on a virtual display. Console requires `0`. Headless mode is not a workaround for site checks. |
| `VNC_PASSWORD` | Required only for the temporary `login` command; exactly 8 characters | Protects temporary VNC access. Generate a fresh value with `openssl rand -hex 4`. Do not set it on the serving container. |
| `CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS` | Optional in `serve`; screenshots off unless set to `1` | Routine checkpoints record timing and stage only; failures retain structural diagnostics. Set to `structural` to capture full structural JSON at each checkpoint without screenshots, or `1` to also add PNGs under `/data/diagnostics/browser-turns/` with the standard layout. Enable only for a short reproduction, then remove it. Screenshots can contain private chats or account data; don't share them uncropped. |
| `HOME` | `/data` in the Unraid template and included Compose file | Keeps the browser's home on the appdata mount. Set to `/data` for both `login` and `serve` when using `docker run`. |
| `CODEX_CHATGPT_WEB_HOME` | Baked into the image as `/data`; leave unchanged for this deployment | Directory for bridge config, saved sign-in state, and diagnostics. Keep the same writable appdata mount for both modes. |

For the [Codex MCP harness](docs/unraid.md#optional-codex-mcp-harness), the runtime
key goes in `/data/mcp-runtime-key` (a regular container-owned file, mode
`0400` or `0600`), **not** in an environment variable. Treat tokens and appdata
as secrets. Publish the gateway only to host loopback; use a trusted Docker
network, private Tailscale Serve, or SSH for access.

### Compose and host-only settings

These settings belong to the tools that start or connect to the image, not
to the bridge container's environment.

| Variable | Where to set it | Default / purpose |
| --- | --- | --- |
| `BRIDGE_APPDATA` | Compose host shell or `.env` | `/mnt/user/appdata/chatgpt-web-bridge`; mounted at `/data`. |
| `BRIDGE_UID`, `BRIDGE_GID` | Compose host shell or `.env` | `1000`, `1000`; must match the appdata owner. In native Unraid this is a Docker user setting, not an environment variable. |
| `BRIDGE_NETWORK` | Compose host shell or `.env` | `agent-net`; name of an existing trusted Docker bridge network. |
| `BRIDGE_CONTAINER_NAME` | Host [Tailscale helper](docs/unraid.md#tailscale-https-optional) | Unset uses the Compose service; set to the actual container name (normally `chatgpt-web-bridge`) for the native template. |
| `TAILSCALE_BRIDGE_PORT` | Host Tailscale helper | `8443`; HTTPS port for private Tailscale Serve. |
| `CHATGPT_WEB_UNRAID_URL` | Workstation [Codex relay](docs/unraid.md#codex-cli) | `http://127.0.0.1:17842` for an SSH forward, or your private Tailscale HTTPS origin. No path or credentials. |

The in-container gateway port is fixed at `17842`; the workstation relay
listens on `127.0.0.1:17841`. Desktop launcher, developer, and CI variables are
not supported Docker configuration knobs.

## Web models and reasoning effort

For Hermes and OpenCode, use a model ID returned by the bridge's
`GET /compat/v1/models` for the signed-in browser account. That endpoint lists
model IDs, not their supported efforts. Availability depends on the Web model
options the bridge detects for that account, not just the subscription name.

| Web model | Supported effort values | Account requirement |
| --- | --- | --- |
| Luna (`chatgpt-web/gpt-5.6-luna`) | `low` (ordinary), `medium` (Think) | Listed when Sol isn't detected |
| GPT-6.2, 6 or 5.6 Sol Instant (e.g. `chatgpt-web/gpt-6.2-sol-instant`) | `low` only | Sol detected |
| GPT-6.2, 6 or 5.6 Sol (e.g. `chatgpt-web/gpt-6.2-sol`) | `medium`, `high`; `xhigh` only if Extra High is detected | Sol detected |
| GPT-6 Pro or GPT-5.6 Pro (`chatgpt-web/gpt-6-pro` or `chatgpt-web/gpt-5.6-pro`) | `max` only | Sol and Pro detected |

`max` is not an option on regular Sol, even when Pro is available. In Hermes,
use `/reasoning low` for Instant, or `/reasoning high` or `/reasoning medium`
for regular Sol. These commands change the current session, not your global
default. [Provider setup](docs/hermes-opencode.md#connect-to-the-unraid-bridge)

## Verification

Protocol and gateway tests cover streaming, tool-call round trips with a mocked browser, and access controls. The Docker CI workflow builds the image and opens a local Chromium fixture without account credentials. That smoke test does not verify a signed-in ChatGPT session or a live Unraid deployment.

## Upstream updates

The fork includes a [weekly GitHub workflow](.github/workflows/fork-upstream-sync.yml) that proposes upstream changes in a review PR. It does not merge changes or deploy them to Unraid. See [how to enable and use it](docs/unraid.md#keep-a-real-fork-current-without-auto-deploying).

## Credits and license

Based on [miuuyy/codex-chatgpt-web](https://github.com/miuuyy/codex-chatgpt-web). The original project is credited under the [MIT license](LICENSE). This fork is independent and is not affiliated with OpenAI.
