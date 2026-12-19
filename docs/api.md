---
description: "Authentication, API keys, scopes and the Hetzner-compatible resource endpoints exposed by codx-cloud-engine."
---

# API

The API is served by each running engine under `/v1`. The engine's own public reference is at `/docs` (also `/api-docs`) and documents authentication, scopes, endpoints and error shapes. A reference deployment is available at [cloud.codx-junior.ai/docs](https://cloud.codx-junior.ai/docs).

## Authentication

Use a bearer token:

```bash
curl -fsS "https://${CJ_CLOUD_HOST}/v1/server_types" \
  -H "Authorization: Bearer ${CJ_CLOUD_TOKEN}"
```

The installation token at `var/token` is a full-access credential. Named API keys can be created from `/dashboard/api-keys`; they are stored as hashes and have `read` or `write` scope and a `user` or `admin` role. Only a browser session can mint or revoke keys.

A `user`-role API key is scoped per server by an explicit link. A link grants four independent permissions: `read` (GET), `restart` (power on, reboot, power cycle, reset), `shutdown` (shut down, power off) and `delete` (delete the server). An unlinked server answers `404 not_found`; a linked server without the required permission answers `403 insufficient_scope`. Other server mutations (rename, resize, rebuild, protection, SSH-key enrollment, custom routes) are operator-only for a user key. Listing, reading, actions, metrics and app logs cover only linked servers with `read`. Volumes remain owned by the user key that created them. A server created through an API key is linked to that key automatically with all four permissions. The installation token, `admin`-role keys and the browser console keep the operator view of every server.

Link and permission changes are made from a server's page under `/dashboard/servers/:id`, or with the session-only `/admin/servers/:id/api-keys` endpoints. `/admin/api-keys` reports `server_count` and the linked `servers` (with permissions) for each key. On the first start after the link migration, servers owned by a user key are linked to it with all four permissions for a write key and `read` only for a read-only key; resources that predate ownership are claimed using `CJ_LEGACY_OWNER_KEY` (id or name) when several user keys exist. Revoking a key does not transfer or delete its resources or links; operator credentials still see them.

## API keys

Create and link named keys from the admin browser session. The installation token and admin API keys authenticate `/v1`, but they cannot mint, revoke or link keys.

1. Sign in at `https://<CJ_CLOUD_HOST>/login` and open `/dashboard/api-keys`.
2. Under **Create API key**, set **Name** (for example `dsh`), **Role** `user` and **Scope** `read-write`, then click **Create key**. Copy the token from the dialog; it is shown only once.
3. Link servers: open a server's page under `/dashboard/servers`, find its **API keys** panel, choose the key, tick `read`, `restart`, `shutdown` and/or `delete`, then click **associate key**. Repeat for each server the key should reach. A server created with the key is linked automatically with all four permissions.

The same flow from a shell. The snippet logs in as the configured admin (with
the password set during first-login setup plus a current TOTP code) to get a
session cookie, mints a key and links one server. It requires `curl` and `jq`,
and uses the admin host because the session cookie is scoped to it. The
account must have completed the first-login password change and 2FA enrollment.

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

# Link one existing server (id or name). Repeat for every server the key should reach.
SERVER_ID=12
curl -fsS -b "$COOKIE_JAR" -X POST "https://${CJ_CLOUD_HOST}/admin/servers/${SERVER_ID}/api-keys" \
  -H 'Content-Type: application/json' \
  -d "{\"api_key_id\":${KEY_ID},\"permissions\":{\"read\":true,\"restart\":true,\"shutdown\":true,\"delete\":true}}"
```

The printed key is a secret. Grant only the permissions the client needs; a read-only key never receives mutation permissions.

The key-management endpoints are:

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/api-keys` | List keys with linked servers and permissions. Admin identity. |
| `POST /admin/api-keys` | Mint a key. Body: `name`, `role` (`user` or `admin`), `scope` (`read` or `write`). Session only. |
| `DELETE /admin/api-keys/:id` | Revoke a key. Session only. |
| `GET /admin/servers/:id/api-keys` | List the keys linked to a server. Admin identity. |
| `POST /admin/servers/:id/api-keys` | Link a key. Body: `api_key_id` and `permissions` (`read`, `restart`, `shutdown`, `delete`). Session only. |
| `PUT /admin/servers/:id/api-keys/:keyId` | Replace a key's permissions on a server. Session only. |
| `DELETE /admin/servers/:id/api-keys/:keyId` | Unlink a key from a server. Session only. |

The same link operations are available under `/admin/api-keys/:id/servers`. See [DeepSeek Harness (MCP)](/guide/mcp) for the complete walkthrough, including connecting the key to DSH.

## MCP

The engine serves a stateless Streamable HTTP MCP endpoint at `/api/mcp` with the same bearer token. On the reference deployment the URL is `https://cloud.codx-junior.ai/api/mcp`. It implements `initialize`, `ping`, `tools/list` and `tools/call`; `GET` and `DELETE` answer `405` because there is no server-initiated stream and no session. The tools project the public `/v1` server, action, volume, SSH key and catalog operations, so server links, per-link permissions, read/write scope, validation and asynchronous actions behave exactly as on the REST API. Read-only tokens receive only read tools.

To use it from DeepSeek Harness, enable **Connectors** on **Plugins** and add a custom MCP server with the URL `https://<CJ_CLOUD_HOST>/api/mcp` and authentication **Bearer token**, or configure the same server through the MCP manager. Use a linked `user`-role key when DSH should only reach specific servers, or an operator key for the full view. The token is stored by the credentials service. DSH exposes the tools as `mcp__<server-name>__<tool>`; server lifecycle tools return an action to poll with `get_action`. For a smaller prompt, set `toolLoading: on-demand` on the server row so the agent loads tool definitions only when it calls them. The full setup, including generating the key and linking servers, is in [DeepSeek Harness (MCP)](/guide/mcp).

## Resources

The engine implements a single-project subset of the Hetzner Cloud v1 API: servers, volumes, SSH keys, images, server types, locations, datacenters, pricing, actions, apps and metadata. Unsupported resource families answer `501 unsupported` with the documented error shape.

- `GET /v1/meta` is public and returns catalog metadata.
- `GET /v1/apps` lists active application presets synchronised from the app
  repositories (`CJ_APP_REPOS`); each app carries its semantic `version`.
- `GET /v1/public/apps` is the public app catalog (pagination, category/tag/q
  filters, tags and logo URLs, no installer scripts); `/v1/public/apps/:id`
  returns one app.
- `POST /v1/servers` accepts an optional `app` id and returns an action. The
  body may carry `env`, an object of string values for the variables declared
  in the app's `env` block; defaults and required values are resolved before
  the server is created and the values are exported to the installer.
- `POST /v1/servers` also accepts `app_source` (a remote git repository URL that
  follows the app format) with an optional `app` id to select one app in the
  repository. The definition is snapshotted on the server and never added to the
  shared catalog. `GET /v1/app-sources/resolve?source=…[&app=…]` previews the
  public app projection for a repository.
- `GET /v1/servers/:id/app` returns the app deployment summary, usage output and installer log.
- App definitions declare `folders` (stable `id`, absolute guest `path` and description) for their persistent data; every app projection carries them and `server.app.folders` exposes the server's app folders. Map a host share with `POST /admin/share-mounts` (`app_folder`) or a block volume with `POST /admin/volume-mounts`; both restart a running server and mount the source at the declared path before the app starts. See [apps.md](/apps#persistent-app-folders).
- `GET /v1/servers/:id/app/status` is the compact status check for the app
  install: `status` (`pending`, `running`, `succeeded`, `failed`), `ready`,
  `done` (terminal), `finished` and the latest deployment id, without the
  installer log. `ready` is true only for `succeeded`.
  `app.status` and `app.ready` on `GET /v1/servers/:id` carry the same signal.
- SSH keys are a project resource: `GET/POST /v1/ssh_keys`,
  `GET/PUT/DELETE /v1/ssh_keys/:id` (register, rename/label and unregister).
  Pass key ids or names in `ssh_keys` on `POST /v1/servers` to enroll them at
  create, or use `GET/POST /v1/servers/:id/ssh_keys` and
  `DELETE /v1/servers/:id/ssh_keys/:key` to add/remove a key on an existing
  server. The change is applied to the guest immediately: a running server is
  patched through qemu-guest-agent when available, otherwise it is stopped and
  patched offline. The first enrolled key exposes SSH on the edge IP at the
  port in the `cj.io/ssh-port` label; removing the last key withdraws that
  exposure. Posting a raw `public_key` registers it when it is new, so a
  client server's `/root/.ssh/id_ed25519.pub` can be added in one call.

See the [API reference](https://cloud.codx-junior.ai/docs) for request and response examples.
