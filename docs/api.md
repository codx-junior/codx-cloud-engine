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

The installation token at `var/token` is a full-access credential. Named API keys can be created from `/dashboard/api-keys`; they are stored as hashes and have `read` or `write` scope. Only a browser session can mint or revoke keys.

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
- `GET /v1/servers/:id/app/status` is the compact status check for the app
  install: `status` (`pending`, `running`, `succeeded`, `failed`), `ready`,
  `done` (terminal), `finished` and the latest deployment id, without the
  installer log. `ready` is true only for `succeeded`.
  `app.status` and `app.ready` on `GET /v1/servers/:id` carry the same signal.

See the [API reference](https://cloud.codx-junior.ai/docs) for request and response examples.
