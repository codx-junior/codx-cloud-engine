# codx-cloud-engine

<p align="center">
  <img src="./console/social-card.png" alt="codx-cloud-engine" width="600" />
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-DC28AA?style=flat-square"></a>
  <a href="package.json"><img alt="Node.js 24 or newer" src="https://img.shields.io/badge/node-%3E%3D24-5FA04E?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white"></a>
  <a href="https://cxj-cloud-engine.codx-junior.ai"><img alt="Documentation" src="https://img.shields.io/badge/docs-published-DC28AA?style=flat-square"></a>
  <a href="https://cxj-cloud-engine.codx-junior.ai/api"><img alt="Hetzner-compatible API" src="https://img.shields.io/badge/API-Hetzner--compatible-DC28AA?style=flat-square"></a>
  <a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-DC28AA?style=flat-square"></a>
</p>

A single-host KVM cloud with a Hetzner Cloud v1-compatible API and an operator console. It turns one Linux host into a small IaaS: QEMU virtual machines, a private edge, TLS by hostname, SSH consoles, volumes, traffic analytics and per-server edge rules.

This repository contains the engine only. It does not include a tenant-facing portal.

**Status:** single-host MVP. There is no multi-node scheduling, HA controller or automatic failover. The service is privileged: it manages QEMU, host shares and the edge configuration.

**Documentation:** <https://cxj-cloud-engine.codx-junior.ai>

**Media:** [Brand artwork, banners and screenshots](media/README.md)

## What it does

- Creates, starts, stops, rebuilds and deletes KVM guests through a Hetzner-compatible subset of `/v1/*`.
- Links each user-role API key to specific servers with read, restart, shutdown and delete permissions, and serves a bearer-authenticated MCP endpoint at `/api/mcp` for DeepSeek Harness agents.
- Deploys apps from versioned app repositories (WordPress, codx-junior, DeepSeek Harness, ...) with cloud-init installers, and keeps each app's usage output and installer log in SQLite.
- Gives each server a hostname on one shared edge IP; Traefik terminates TLS and routes by `Host()`.
- Exposes an operator console at `/dashboard` with monitoring, volumes, server types, shares, routes, analytics, security rules, API keys, SSH keys and an in-browser SSH terminal.
- Includes an optional Agent Canary edge honeypot: the plugin middleware is attached automatically to every generated server, custom route and admin host, with callback stats and setup in the console.
- Keeps state in SQLite under `var/cloud.db`.
- Stores the generated edge routes in the Traefik file-provider file configured by `CJ_CLOUD_TRAEFIK_ROUTES`.

## Screenshots

<p align="center">
  <a href="https://cxj-cloud-engine.codx-junior.ai/screenshots"><img src="media/screenshots/console-servers.webp" alt="Operator console: virtual server instances" width="49%"></a>
  <a href="https://cxj-cloud-engine.codx-junior.ai/screenshots"><img src="media/screenshots/console-apps.webp" alt="Application presets in the operator console" width="49%"></a>
</p>

<p align="center"><sub>Virtual server instances and application presets in the operator console. Tenant names, domains and catalog labels are anonymized.</sub></p>

More views are in the [screenshot gallery](https://cxj-cloud-engine.codx-junior.ai/screenshots).

## Requirements

- Linux x86-64 with KVM (`/dev/kvm`), root access, and an unused private bridge address (default `10.201.0.1`).
- Node.js 24 or newer and npm.
- QEMU (`qemu-system-x86` and `qemu-utils`), `cloud-image-utils` or `genisoimage`, OpenSSL, Docker (for the default traffic-log collector), Traefik and optionally netdata.
- A public address for the edge, TLS termination at Traefik, and DNS for:
  - the admin host (`CJ_CLOUD_HOST`), for example `cloud.example.com`;
  - the Traefik dashboard host (`CJ_TRAEFIK_HOST`), for example `traefik.cloud.example.com`;
  - the tenant hostname zone (`CJ_CLOUD_EDGE_ZONE`), for example `vm.example.com`.

The admin and Traefik hosts must share an **admin-only** cookie domain, and tenant hosts must not be inside it. A safe layout is:

```text
admin cookie domain:  .cloud.example.com
cloud host:           cloud.example.com
Traefik host:         traefik.cloud.example.com
tenant hosts:         *.vm.example.com
```

Set the cookie domain to `.cloud.example.com`, never to `.example.com`. The service refuses or narrows an unsafe parent-domain setting and can reject tenant hostnames that fall inside the admin subtree.

Traefik must be configured with a file provider pointing at `CJ_CLOUD_TRAEFIK_ROUTES`, an `https` entrypoint, and the certificate resolver named by `CJ_TRAEFIK_CERT_RESOLVER` (default `myresolver`). The engine only generates the dynamic routers, services and middlewares; it does not install Traefik or DNS.

## Installation

Prepare these before the first install:

- a Traefik instance with the file provider and certificate resolver;
- the wildcard/admin DNS records;
- Docker/netdata if you want the default traffic and host-monitor integrations;
- capacity for the base images under `var/images/`.

Then clone the repository, copy the example configuration, fill in the required hostnames, public IP, Traefik route path and admin credentials, and run the installer:

```bash
git clone https://github.com/codx-junior/codx-cloud-engine.git
cd codx-cloud-engine
cp .env.example .env
$EDITOR .env
sudo bash deploy/install.sh
```

`install.sh` installs QEMU and the small Node dependency set, verifies the base-image downloads against the vendor checksum manifests, generates missing admin/session/traffic secrets, installs the `codx-cloud-engine.service` unit and starts the service. It refuses to start until the required `.env` values are filled in.

See [docs/operations.md](docs/operations.md) for the host layout and operational steps.

## API

The public reference is served at `/docs` (also `/api-docs`) and is available without an admin session. It documents authentication, scopes, endpoints and the error shape.

The installation-time project token is generated once at `var/token` (mode `0600`). It is a full-access credential. Additional named API keys can be created from the console; keys are stored as hashes and can be read-only or read-write. A `user`-role key can only reach the servers linked to it, with read, restart, shutdown and delete granted per server; servers it creates are linked automatically. Link a key from a server's detail page (or the session-only `/admin/servers/:id/api-keys` API). The API key list shows the number of linked servers and expands to show each server's permissions. The installation token, `admin`-role keys and the browser console keep the operator view. Admin API keys can call operator endpoints, but only a browser session can create or revoke keys or change links.

```bash
TOKEN="$(cat var/token)"
curl -fsS https://"$CJ_CLOUD_HOST"/v1/server_types \
  -H "Authorization: Bearer $TOKEN"
```

The engine implements one project and one operator surface. The project token and admin keys can manage every server on the host; treat them as administrator credentials. Use a user-role API key for automation that should only reach its linked servers with the permissions you grant. The same API is projected as MCP tools at `/api/mcp`; see [docs/guide/mcp.md](docs/guide/mcp.md) for creating a scoped API key, linking servers and connecting DeepSeek Harness.

## Console

The operator console is at `/dashboard` and is protected by a username, password
and TOTP 2FA. `CJ_ADMIN_USER` and `CJ_ADMIN_PASSWORD` bootstrap the first
sign-in; that first login must replace the password and enroll an authenticator
app by scanning the setup QR and confirming a current code before the dashboard
opens. Both are stored in SQLite afterwards. It includes:

- host and per-instance graphs (netdata plus process sampling);
- server, volume, server-type, app deployment and host-share management (the Apps page lists repository presets, sync sources and retained installer logs);
- edge route and Traefik configuration views;
- traffic analytics (click-built AND query filters, country/IP/source drilldowns, saved queries) and per-server security rules;
- canary setup and stats: trap responses, signed callbacks, conversion, suspected-AI signal, per-trap and per-host breakdowns;
- a platform guide at `/dashboard/docs` covering every console section, with the Analytics query syntax and examples;
- an in-browser SSH terminal (WebSocket, xterm.js, ssh2).

The browser terminal uses a platform management key generated at `var/management_key` and enrolled in new servers. A root password returned by the API is not persisted for new servers; older rows may still carry a legacy password for console fallback. Resetting a root password enrolls the management key and makes the new password available to the operator.

## Configuration

All configuration is environment-based. [`.env.example`](.env.example) documents every variable and includes a safe hostname layout. The key security rules are:

- `CJ_ADMIN_USER`, `CJ_ADMIN_PASSWORD` and `CJ_SESSION_SECRET` are required.
  The env pair bootstraps the first sign-in (forced password change + 2FA
  enrollment from a QR). Afterwards the changed password hash and TOTP secret
  are stored in SQLite; rotating `CJ_SESSION_SECRET` signs out every session,
  and changing the env pair resets the account to the first-sign-in setup flow
  (the recovery path if the authenticator is lost).
- `CJ_ADMIN_EMAIL` (optional) enables email password recovery for that address.
  With `CJ_GMAIL_CLIENT_ID` / `CJ_GMAIL_CLIENT_SECRET` and a refresh token
  created by `npm run gmail:auth`, **Forgot password?** on `/login` sends a
  single-use 30-minute link through the Gmail API. `npm run admin:reset-password`
  remains the host-level break-glass command.
- `CJ_COOKIE_DOMAIN` defaults to the admin host. It may not cover tenant hostnames.
- `CJ_CATALOG_FILE` points at the deployment's server/location/image/price catalog. It defaults to the neutral example under `config/`; supply your own file for production data.
- `CJ_CLOUD_EDGE_ZONE` is the zone used to qualify simple server names. It must not be inside `CJ_CLOUD_HOST`.
- `CJ_CLOUD_PUBLIC_IP` is advertised by the API as the shared edge address.
- `CJ_CLOUD_TRAEFIK_ROUTES` is the file-provider path Traefik reads. The API rewrites it atomically.

Runtime data lives in `var/`: the SQLite database, base images, overlays, volumes, management key, project token and generated seeds. Treat it as sensitive; it is ignored by Git.

## Apps

`GET /v1/apps` returns the active app catalog. Apps are synchronised from repositories that follow the [codx-cloud-engine-apps](https://github.com/codx-junior/codx-cloud-engine-apps) format (`CJ_APP_REPOS` or **Dashboard › Apps › App repositories**) and the resulting rows are editable through the Apps page and `/admin/apps`. `GET /v1/public/apps` is the public, paginated view with tags and logo URLs for tenant-facing sites. Select one with `"app": "<id>"` in `POST /v1/servers` or from the **Create virtual server** form in the console. The DSH app installs DeepSeek Harness at `/dsh` behind nginx on port 80; DSH authenticates with its own process token and the usage output contains the tokenized launch URL. Installer output is collected over qemu-guest-agent and stored in `server_app_deployments`; the server page and `/admin/app-deployments` keep it reviewable. See [docs/apps.md](docs/apps.md) and [docs/operations.md](docs/operations.md).

## Agent Canary

The optional Agent Canary integration uses the `codx-junior-traefik-ai-bot-honeypot` local Traefik plugin. Once enabled, the controller attaches its middleware to every generated server, custom-route and admin router and generates the callback router and collector service itself. The host still needs the local plugin declaration and a running collector; the `deploy/agent-canary` kit documents that one-time setup. Signing material is read from `CJ_CANARY_SIGNING_SECRET(_FILE)` and `CJ_CANARY_ADMIN_TOKEN(_FILE)` (default files under `/var/lib/agent-canary`).

Enable and inspect it at **Dashboard › Canary** (`/dashboard/canary`). The view shows generated trap responses and signed callbacks, conversion, per-trap/per-host breakdowns, recent hits and the setup status. Trap hits are counted from the Traefik access log with `origin_status = 0`; callbacks are polled from the collector's private admin endpoint and retained in SQLite. Callback user agents are stored for the canary retention window. A callback is instruction-following evidence, not a confirmed bot or AI identity. The same page shows the response templates and lets you edit each trap's body, content type and agent hint; placeholders such as `{{CANARY_URL}}` and `{{AGENT_HINT}}` are rendered per request, and the generated middleware is updated without restarting Traefik. In **canary** mode the hint and signed callback URL are inserted and callbacks are recorded; **decoy** mode serves the same decoy templates without the dynamic hint or callback URL and records no callbacks. Trap responses are counted in both modes.

Hosts routed by files outside the engine's generated Traefik document (for example a separate marketing-site edge) are not modified by this integration.

## Health and tests

```bash
npm test
curl -fsS http://127.0.0.1:8788/healthz
bash deploy/smoke.sh
```

`npm test` runs the cloud unit and HTTP integration tests. The smoke test creates and deletes a real server and needs a configured host with the base images present.

## Security and limitations

See [SECURITY.md](SECURITY.md) for the reporting process and the current trust model. Important limitations of this single-host engine:

- The admin console uses a password plus TOTP 2FA, not OIDC or WebAuthn. Email
  password reset can be enabled for one recovery address; it also clears the
  authenticator so the next sign-in enrolls a new one. Without email delivery,
  reset the account with `npm run admin:reset-password` or by changing the
  `.env` admin pair. There is no server-side session revocation list; change
  `CJ_SESSION_SECRET` to sign out every session.
- The engine is one project, not a multi-tenant control plane.
- The host is trusted; a host compromise compromises every guest. Host and QEMU patching are the operator's responsibility.
- There is no built-in HA, backup or disaster recovery. Back up `var/` and the SQLite database separately.
- Traffic analytics stores raw client IPs for the retention window by default (`CJ_TRAFFIC_STORE_IP=0` disables that).
- Canary callback events store the callback user agent (and forwarded address) for the canary retention window. The auto-attached catalog deliberately excludes CMS login/admin paths and generic archive extensions so it does not break legitimate WordPress sites or asset downloads; those remain visible to the Security rules.
- The platform management key and root-password reset paths give an administrator root-level access to guests.

## License and marks

Licensed under the GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE). The names, logos and brand assets are governed by [TRADEMARKS.md](TRADEMARKS.md). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

This project speaks a subset of the Hetzner Cloud API for compatibility. It is not affiliated with or endorsed by Hetzner Online GmbH.
