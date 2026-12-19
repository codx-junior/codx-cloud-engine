---
description: "How codx-cloud-engine is put together: the API and console process, QEMU guests, storage, edge routing and SQLite state."
---

# Architecture

## Scope

`codx-cloud-engine` is one Node.js process managing KVM guests on one Linux host. It speaks a curated subset of the Hetzner Cloud v1 API, serves an operator console, and writes dynamic routing configuration for a shared Traefik edge. SQLite is the source of truth. There is no controller/agent split, message broker or multi-node scheduler in this repository.

## Processes and interfaces

| Component | Process | Role |
| --- | --- | --- |
| API and console | Node (`server.mjs`) | Bearer API, admin session, static console assets, generated Traefik routes |
| State | SQLite (`var/cloud.db`) | Servers, actions, volumes, routes, API keys, metrics, traffic, security and app deployment history |
| Hypervisor | `qemu-system-x86_64` per server | Guest CPU, RAM, disk, user-mode networking and host forwards |
| Edge | Traefik | Public TLS endpoint, hostname routing, forwardAuth for the dashboard, optional access log |
| Monitoring | netdata plus `/proc` or qemu-guest-agent | Host graphs and per-instance counters |
| Traffic analytics | Traefik JSON access log | Per-request rows attributed to `cj-server-<id>` routers |
| Browser terminal | `ssh2` WebSocket bridge | SSH into a guest through its host-forwarded loopback port |

Traefik and netdata are deployment prerequisites, not processes started by the engine. The default traffic collector reads the Traefik container log through Docker, or a configured log file.

## Request paths

```text
API client ── HTTPS ──► Traefik (CJ_CLOUD_HOST) ──► Node /v1/*
Operator   ── HTTPS ──► Traefik (CJ_CLOUD_HOST) ──► Node /dashboard, /admin/*
Tenant     ── HTTPS ──► Traefik Host(hostname)  ──► QEMU host-forward → guest :80
Browser    ── WSS   ──► Traefik (CJ_CLOUD_HOST) ──► Node /admin/ssh/:id ──► ssh2 → 127.0.0.1:ssh_port
```

- The edge terminates TLS and routes by hostname. Per-server routers are generated from the database and written atomically to `CJ_CLOUD_TRAEFIK_ROUTES`; Traefik is expected to watch that file.
- A server can have a path-prefix route and a non-80 target port. A non-80 target requires a QEMU host-forward and restarts the server when it changes.
- The server process listens on the private bridge address and loopback only. It does not terminate TLS.
- `GET /v1/meta` is public and serves catalog metadata. All other `/v1/*` endpoints require a bearer credential.
- Browser sessions and bearer API keys are separate credentials. Only a browser session can create or revoke API keys.

## Guests

Each server is a `qemu-system-x86_64` process with:

- a qcow2 overlay whose backing image is one of the installed base images;
- a NoCloud seed (metadata, vendor-data, user-data and network config) written before first boot; a selected app installs its script in the vendor-data;
- QEMU user-mode networking with explicit host forwards for HTTP and SSH;
- a virtio serial channel for `qemu-guest-agent` and a QMP socket for volume hotplug and lifecycle operations;
- optional mount tags for admin-controlled 9p host shares.

The engine writes the edge route for a server when it is created, renamed or deleted. For the default configuration, HTTP goes to the private bridge address and SSH is forwarded to `127.0.0.1`. A server flag can expose SSH more broadly; that is an operator choice.

Consequences of the user-mode network model:

- Guests cannot reach each other through a shared L2 segment.
- A guest has no public address of its own; every server advertises the shared edge address.
- The host provides SSH forwarding, host shares and metadata through its own interfaces. The host is inside the trust boundary.

## Apps

`POST /v1/servers` accepts an optional `app` id from `/v1/apps`. Built-ins are
seeded once into the `apps` table and are editable through the Apps page and
`/admin/apps`; the installer is rendered into the server's vendor-data as
`/usr/local/sbin/cj-app-install` and writes
`/var/lib/cj-app/{state,usage,install.log}` in the guest. A rebuild regenerates
the seed from the current app row (preserving the root password, keys and
user-data) before the fresh overlay boots. A background collector polls those
files over qemu-guest-agent and stores the usage and the bounded installer log
in `server_app_deployments`; rows survive server soft-deletion. The server page and `/admin/app-deployments` expose them for
review at any time. See [apps.md](apps.md).

## State and data

`var/` is runtime state and must be backed up separately from the source tree. It contains:

- `cloud.db` — SQLite with WAL mode;
- `images/` — the installed Ubuntu and Debian base images;
- `servers/<id>/` — qcow2 overlays and NoCloud seeds;
- `volumes/` — qcow2 volume files;
- `token` — the generated project token (mode `0600`);
- `management_key` — the platform SSH private key (mode `0600`);
- `geoip/` — the DB-IP Lite country database.

The database uses integer IDs, an actions table with `running`/`success`/`error` states, and an API-key table that stores hashes and prefixes only. Secret fields are not displayed in list responses. The `admin_account` table stores the admin username, salted scrypt password hash, TOTP secret/state and a bootstrap fingerprint of the `.env` pair.

## Authentication

- **Project/API keys:** opaque bearer tokens. The installation token and named keys are stored as SHA-256 hashes. Named keys have `read`/`write` scope and `user`/`admin` role; admin keys can call operator endpoints, but still cannot mint or revoke keys.
- **Admin:** username, password and TOTP 2FA. The `.env` pair only bootstraps the first sign-in: that session can reach the password-change and QR 2FA enrollment pages, not the dashboard or admin API, until both are completed. Sessions are signed HttpOnly cookies keyed from `CJ_SESSION_SECRET` and the stored password hash/TOTP state; changing the session secret, changing the password or resetting the `.env` pair invalidates sessions. The cookie is scoped to an admin-only domain; tenant hostnames must stay outside it.
- **Browser terminal:** authenticated by the admin session cookie and an Origin check. It cannot be opened with an API key. The server then authenticates to the guest with an operator-supplied key, the platform management key, or a legacy stored password.

## Edge generation

`buildRoutes()` reads the active server rows and enabled custom routes and produces a Traefik file-provider document containing:

- one `Host(<hostname>)` router and service per server;
- one router for the admin host;
- one router for the Traefik dashboard, gated by a `forwardAuth` middleware that validates the admin session;
- optional per-server rate-limit and request-blocking guard routers/middlewares.

The file is rewritten atomically. The guard service is a small deny listener on the private bridge, so a blocked request never reaches a guest.

## Operational boundaries

- The control plane is one process and one SQLite database; a host failure takes the API, edge and local guests with it.
- The project token and an admin key have control of the whole host. User-role keys are limited to the servers linked to them and the read, restart, shutdown and delete permissions granted on each link; the engine does not implement per-tenant quotas, private networks or billing.
- There is no snapshot, backup, live migration or automatic failover implementation in this repository.
- QEMU, the host kernel and Traefik remain the security boundary for guest isolation and public ingress and must be patched by the operator.
- The browser console is an operator tool. It is not a tenant portal.
