# Use ChatGPT Web from Hermes and OpenCode

This experimental compatibility provider lets Hermes Agent and OpenCode **use
ChatGPT Web as a model backend**. It is not a UI for their existing sessions.
## Connect to the Unraid bridge

Follow the [Unraid Docker guide](unraid.md#quick-install-native-unraid-template).
The container starts the bridge automatically. Do not run `bun run start`
separately. Use the template's **Hermes and OpenCode token** (or
`CHATGPT_WEB_COMPAT_TOKEN` from Compose) as the client API key.

| Client location | Base URL |
| --- | --- |
| Container on the same trusted custom Docker network | `http://chatgpt-web-bridge:17842/compat/v1` |
| Process directly on Unraid, outside Docker | `http://127.0.0.1:17842/compat/v1` |
| Another machine using [Tailscale Serve](unraid.md#tailscale-https-optional) | `https://<unraid-name>.<tailnet>.ts.net:8443/compat/v1` |
| Another machine using an [SSH tunnel](unraid.md#hermes-agent-and-opencode) | `http://127.0.0.1:17842/compat/v1` on the machine running the tunnel |

If Hermes or OpenCode runs in Docker on Unraid, put both containers on the
same trusted user-defined bridge network. In a client container,
`127.0.0.1` refers to that container, not the Unraid host. Keep the bridge
published on Unraid's loopback only. The Unraid LAN IP won't work with the
template. Port `17841` is for the separate Codex relay or a standalone
desktop bridge, not Unraid's Hermes/OpenCode gateway.

From the client network, check the applicable base URL with an authenticated
request to `/models`. For the shared Docker network:

```sh
curl --fail-with-body -sS http://chatgpt-web-bridge:17842/compat/v1/models \
  -H "Authorization: Bearer $CHATGPT_WEB_COMPAT_TOKEN"
```

If the connection is refused, check the address and network first. A `401`
from the compatibility endpoint means the token is missing or wrong. Use an
exact model ID from the model list, then send a real prompt to verify the
ChatGPT session.

## Desktop or source checkout

1. Set up a signed-in browser using the [upstream README](https://github.com/miuuyy/codex-chatgpt-web#readme). Use
   automatic browser mode, not Zero Risk. Browser-only mode is sufficient;
   the Codex MCP connector and tunnel aren't used by this endpoint. To test an
   existing install, use its current configuration and browser profile. Stop
   the running bridge cleanly before starting the patched server on the same port.
2. From the patched checkout with the Bun version in `package.json`:

   ```sh
   bun install --frozen-lockfile
   export CHATGPT_WEB_COMPAT_TOKEN="$(openssl rand -hex 32)"
   bun run start
   ```

   Save the token in your secret store and use the same value for the server and
   each client. This is a new bridge-only secret, **not** a ChatGPT credential or
   the launcher control token. Restart with the same secret for persistent configs.
3. In another shell with that variable available, list the model IDs:

   ```sh
   curl --fail-with-body -sS http://127.0.0.1:17841/compat/v1/models \
     -H "Authorization: Bearer $CHATGPT_WEB_COMPAT_TOKEN"
   ```

   Use an exact ID from that list in the samples below. Edit the port if you
   changed the upstream default. If the route returns 404, check that the patched
   server was launched with the variable set. A 401 means the client token differs.

## Hermes Agent

The provider examples below use the **Unraid shared Docker network** URL.
Substitute the address for your setup (desktop default:
`http://127.0.0.1:17841/compat/v1`) and an available model ID from `/models`.

Merge this into the existing `config.yaml` rather than replacing it. Put
`CHATGPT_WEB_COMPAT_TOKEN` in the Hermes process environment, or in its
`~/.hermes/.env` file on a default install.

```yaml
providers:
  chatgpt-web-bridge:
    name: ChatGPT Web Bridge
    api: http://chatgpt-web-bridge:17842/compat/v1
    key_env: CHATGPT_WEB_COMPAT_TOKEN
    transport: chat_completions
    default_model: chatgpt-web/gpt-6.2-sol
```

Choose the provider via `hermes model` or test without replacing your default:

```sh
hermes chat --provider custom:chatgpt-web-bridge --model chatgpt-web/gpt-6.2-sol
```

Hermes defaults to sending `medium` reasoning effort to custom endpoints.
For `chatgpt-web/gpt-6.2-sol-instant`, run `/reasoning low` in the current
session before sending a prompt: Instant only accepts `low`. To keep
`medium`, use `chatgpt-web/gpt-6.2-sol` if it appears in `/models`.

See [Hermes custom providers](https://hermes-agent.nousresearch.com/docs/integrations/providers#named-custom-providers).

## OpenCode

Use the same base URL and model-selection guidance as for Hermes.

For OpenCode 1.x using the `provider` schema, merge this provider into a
disposable project's `opencode.json`. For OpenCode builds using the newer
`providers` schema, see the second example.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "chatgpt-web-bridge": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "ChatGPT Web Bridge",
      "options": {
        "baseURL": "http://chatgpt-web-bridge:17842/compat/v1",
        "apiKey": "{env:CHATGPT_WEB_COMPAT_TOKEN}"
      },
      "models": {
        "chatgpt-web/gpt-6.2-sol": { "name": "ChatGPT Web Sol", "limit": { "context": 32000, "output": 4000 } }
      }
    }
  }
}
```

With the newer [OpenCode provider schema](https://opencode.ai/docs/providers):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "chatgpt-web-bridge": {
      "name": "ChatGPT Web Bridge",
      "env": ["CHATGPT_WEB_COMPAT_TOKEN"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://chatgpt-web-bridge:17842/compat/v1"
      },
      "models": {
        "chatgpt-web/gpt-6.2-sol": { "name": "ChatGPT Web Sol" }
      }
    }
  }
}
```

Use `/models` to try it without changing your default model. Grant only the
permissions needed for a disposable project. Start with “Read README.md and
tell me its first heading” and verify that the client actually ran the read tool.

## What this first version does and doesn't do

- Supports an authenticated model list, streaming and non-streaming chat,
  text and inline user images, and client-side function call/result history.
- For tool turns the browser returns structured JSON, which is buffered before
  any tool suggestions are emitted. Hermes or OpenCode validates the arguments,
  applies its own permission policy, and executes calls. The bridge does not
  execute shell or file operations, connect the Codex MCP tools, or auto-approve
  requests. Do not point it at a client with broad automatic tool approvals.
- The client resends conversation history. Each API call uses a new browser
  conversation; there is no remote session resume or claim of long-context
  reliability. Structured tool calls can fail if the Web model doesn't return
  valid JSON. Custom response formats, hosted tools, remote image URLs,
  multiple choices, and exact API sampling/token limits are not supported.
- Requests use the signed-in ChatGPT account and send the selected client's
  history and tool results to ChatGPT Web. This isn't local inference.
  Browser UI changes and account limits still apply.
