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
- `GET /v1/apps` lists built-in application presets.
- `POST /v1/servers` accepts an optional `app` id and returns an action.
- `GET /v1/servers/:id/app` returns the app deployment summary, usage output and installer log.

See the [API reference](https://cloud.codx-junior.ai/docs) for request and response examples.
