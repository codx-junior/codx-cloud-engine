---
description: "Create a scoped API key, link servers and connect DeepSeek Harness to the codx-cloud-engine MCP endpoint."
---

# DeepSeek Harness (MCP)

DeepSeek Harness (DSH) can manage servers through the engine's Model Context Protocol endpoint. The endpoint is stateless Streamable HTTP and authenticates with the same bearer token as `/v1`.

| Setting | Value |
| --- | --- |
| MCP URL | `https://<CJ_CLOUD_HOST>/api/mcp` |
| Reference deployment | `https://cloud.codx-junior.ai/api/mcp` |
| Authentication | `Authorization: Bearer <API key>` |
| Recommended key | `user` role, `write` scope, linked to the servers DSH should manage |

A `user`-role key only reaches servers linked to it. A link grants `read`, `restart`, `shutdown` and `delete` independently; a server created with the key is linked automatically with all four permissions. The installation token, `admin`-role keys and the browser console are operator credentials and see every server. Use a user-role key when DSH should be restricted.

## 1. Create the API key

### From the dashboard

1. Sign in at `https://<CJ_CLOUD_HOST>/login` and open **API keys** at `/dashboard/api-keys`.
2. Under **Create API key**, set **Name** (for example `dsh`), **Role** `user` and **Scope** `read-write`, then click **Create key**.
3. Copy the token from the dialog. The server stores only its hash, so the token cannot be shown again.
4. Link servers: open **Servers**, select a server and find its **API keys** panel. Choose the key, tick `read`, `restart`, `shutdown` and/or `delete`, then click **associate key**. Repeat for every server DSH should see. A new user-role key with no links sees no existing servers.

::: tip
A server created with the key is linked to it automatically with all four permissions. A new key can create servers even before it is linked to any existing server.
:::

### From a shell

The admin API mints and links keys only for a browser session. This snippet logs in with the admin username, the password set during first-login setup and a current TOTP code, saves the session cookie, mints a key, links one server and prints the two values to give DSH. It requires `curl` and `jq`. Use the admin host, not `127.0.0.1` or `localhost`: the session cookie is scoped to it. The account must have completed the first-login password change and 2FA enrollment.

```bash
set -euo pipefail
export CJ_CLOUD_HOST=cloud.example.com
export CJ_ADMIN_USER=admin
export CJ_ADMIN_PASSWORD='...'
read -rsp '2FA code: ' CJ_ADMIN_TOTP_CODE; echo

umask 077
COOKIE_JAR=$(mktemp)
trap 'rm -f "$COOKIE_JAR"' EXIT

curl -fsS -c "$COOKIE_JAR" -o /dev/null -X POST "https://${CJ_CLOUD_HOST}/login" \
  --data-urlencode "username=${CJ_ADMIN_USER}" \
  --data-urlencode "password=${CJ_ADMIN_PASSWORD}" \
  --data-urlencode "code=${CJ_ADMIN_TOTP_CODE}" \
  --data-urlencode "next=/dashboard/api-keys"

KEY_JSON=$(curl -fsS -b "$COOKIE_JAR" -X POST "https://${CJ_CLOUD_HOST}/admin/api-keys" \
  -H 'Content-Type: application/json' \
  -d '{"name":"dsh","role":"user","scope":"write"}')
TOKEN=$(printf '%s' "$KEY_JSON" | jq -r '.token')
KEY_ID=$(printf '%s' "$KEY_JSON" | jq -r '.api_key.id')

printf 'MCP URL: https://%s/api/mcp\nAPI key: %s\n' "$CJ_CLOUD_HOST" "$TOKEN"

# Link one existing server to the key. Repeat for every server DSH should manage.
# The endpoint accepts a server id or name.
SERVER_ID=12
curl -fsS -b "$COOKIE_JAR" -X POST "https://${CJ_CLOUD_HOST}/admin/servers/${SERVER_ID}/api-keys" \
  -H 'Content-Type: application/json' \
  -d "{\"api_key_id\":${KEY_ID},\"permissions\":{\"read\":true,\"restart\":true,\"shutdown\":true,\"delete\":true}}"
```

Keep the printed key private and paste it into DSH's token field; the script removes its session cookie jar on exit.

Grant only the permissions DSH needs. `read` is required to list and read a server; `restart` allows power on, reboot, power cycle and reset; `shutdown` allows shutdown and power off; `delete` allows deletion. Other server changes (rename, resize, rebuild, protection, SSH-key enrollment and custom routes) need an operator credential. A read-only key never receives mutation permissions.

::: warning
Only a browser session can mint, revoke or link keys. The installation token and admin API keys authenticate the `/v1` and `/api/mcp` APIs but cannot create another key. Do not give an admin-role key or the installation token to DSH if it should only reach linked servers: those credentials see every server.
:::

## 2. Add the MCP server to DSH

DSH's Connectors tab manages custom MCP servers and stores bearer tokens in its credentials service.

1. In DSH, open **Plugins**. If there is no **Connectors** tab, enable **Connectors** under **Experimental plugins**.
2. Open **Connectors** and choose **Add MCP server**.
3. Enter:
   - **Name:** `engine`
   - **URL:** `https://<CJ_CLOUD_HOST>/api/mcp`
   - **Authentication:** **Bearer token**
   - **Token:** the API key from step 1
4. Save the server. DSH stores the token as a credential and writes the server row. The tools appear as `mcp__engine__<tool>`; server lifecycle tools return an action to poll with `mcp__engine__get_action`.

For the reference deployment, the URL is `https://cloud.codx-junior.ai/api/mcp`.

These are the connection values to pass to another DSH session or MCP client:

```text
Name: engine
URL: https://<CJ_CLOUD_HOST>/api/mcp
Header: Authorization: Bearer <API key>
```

For a smaller prompt, set `toolLoading: on-demand` on the server row. DSH then lists the tools in the prompt and loads the full definitions when the agent calls them.

## 3. Verify

In DSH, the tools include `mcp__engine__list_servers`, `mcp__engine__get_server`, `mcp__engine__create_server`, `mcp__engine__power_on_server`, `mcp__engine__shutdown_server` and `mcp__engine__delete_server`. Ask the agent to list the servers visible to the key. From a shell, the endpoint can be probed directly:

```bash
# TOKEN is the API key printed in step 1.
curl -sS "https://${CJ_CLOUD_HOST}/api/mcp" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools | length'

curl -sS "https://${CJ_CLOUD_HOST}/api/mcp" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_servers","arguments":{"per_page":50}}}' \
  | jq -r '.result.content[0].text' | jq .
```

If the key is not linked to a server, `list_servers` returns an empty list; that is expected.

## Permissions and tool behavior

The link permissions decide which server operations succeed:

| Permission | Server operations |
| --- | --- |
| `read` | List and get servers, action history, metrics, app status and logs, attached SSH-key and route listings |
| `restart` | Power on, reboot, power cycle and reset |
| `shutdown` | Shut down and power off |
| `delete` | Delete the server |

Rename/labels, resize, rebuild, protection flags, SSH-key enrollment and custom-route changes are operator-only for user keys. For a write key, the MCP tool catalog still lists those tools; a user-role key calling them on a linked server gets `403 insufficient_scope`. Read-only tokens receive only read tools, and unlinked servers answer `404 not_found`. A linked server without the required permission also answers `403 insufficient_scope`. A missing or revoked token answers `401 unauthorized`.

Volumes remain owned by the user key that created them. Project SSH keys remain a project-wide registry; a write key can register keys, but enrolling a key on a server is an operator action.

## Troubleshooting

- **DSH sees no servers:** link the key to the servers from the server page (or use `POST /admin/servers/:id/api-keys`), or create servers with the key.
- **A tool returns `403 insufficient_scope`:** the link on that server lacks the permission, or the operation is operator-only. Grant the permission or use an operator key, which sees every server.
- **A server returns `404 not_found`:** the key is not linked to it.
- **The MCP server does not start in DSH:** check the URL includes `/api/mcp`, the token is pasted without extra whitespace, and the engine host is reachable from DSH. A missing **Connectors** tab needs the Experimental plugins bundle enabled.
- **The token is lost:** the server stores only its hash. Revoke the key on `/dashboard/api-keys` and create a new one.
