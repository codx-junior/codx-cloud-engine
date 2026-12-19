---
description: "Host layout, Traefik and DNS setup, installation, upgrades, backup and monitoring for codx-cloud-engine."
---

# Operations

## Host prerequisites

- Linux x86-64 with KVM and a public edge address.
- Node.js 24+ and npm.
- QEMU, `cloud-image-utils`/`genisoimage`, OpenSSL, curl and CA certificates.
- Traefik with a file provider, an `https` entrypoint and a certificate resolver.
- A private address for the engine and QEMU host forwards. The supplied defaults use `10.201.0.1`; `CJ_CLOUD_BIND` and `CJ_CLOUD_EDGE_IFACE_IP` must be reachable from Traefik if you use a different bridge.
- Docker only if you use the default `docker logs traefik` traffic collector.
- netdata only if you want host graphs.

The Node process runs as root because it manages QEMU, disk images and host mounts. Restrict host access accordingly.

## DNS and TLS

Create DNS for:

- the admin host (`CJ_CLOUD_HOST`);
- the Traefik dashboard host (`CJ_TRAEFIK_HOST`);
- the tenant zone (`CJ_CLOUD_EDGE_ZONE`), usually a wildcard.

Both admin names belong under the admin cookie domain. Tenant names must be outside it. TLS is terminated by Traefik; the engine generates per-host routers with the configured certificate resolver. A wildcard DNS record only handles resolution. Wildcard certificates need a DNS challenge in Traefik; with an HTTP-01 resolver Traefik issues a certificate per hostname.

## Traefik

The engine writes only dynamic configuration. A minimal static configuration looks like:

```yaml
entryPoints:
  web:
    address: ":80"
    http:
      redirections:
        entryPoint:
          to: websecure
          scheme: https
  websecure:
    address: ":443"

providers:
  file:
    directory: /etc/traefik/dynamic
    watch: true

certificatesResolvers:
  myresolver:
    acme:
      email: admin@example.com
      storage: /etc/traefik/acme.json
      httpChallenge:
        entryPoint: web

accessLog:
  format: json
```

Set `CJ_CLOUD_TRAEFIK_ROUTES` to the generated file inside that directory, for example `/etc/traefik/dynamic/codx-cloud-engine.yaml`. The certificate resolver name must match `CJ_TRAEFIK_CERT_RESOLVER` (default `myresolver`). The generated dashboard router uses `api@internal` and a `forwardAuth` check against the admin session; the dashboard host must be under the admin cookie domain.

The engine's default bind address is a Docker bridge address. If Traefik runs in a container, make that address reachable from the container (for example a host network or an appropriately routed bridge). If it is not, change `CJ_CLOUD_BIND` and `CJ_CLOUD_EDGE_IFACE_IP` together. The engine listens on the configured bind address and loopback; it never binds the public address.

## Install and update

1. Copy `.env.example` to `.env` and set at least `CJ_CLOUD_PUBLIC_IP`, `CJ_CLOUD_EDGE_ZONE`, `CJ_CLOUD_HOST`, `CJ_TRAEFIK_HOST` and `CJ_CLOUD_TRAEFIK_ROUTES`.
2. Run `sudo bash deploy/install.sh`.
3. Confirm `/healthz` on `127.0.0.1:8788` and open the admin host.

The installer:

- installs QEMU packages and verifies downloaded base images against the vendor checksum manifest;
- sets `CJ_ADMIN_USER` (default `admin`) and generates `CJ_ADMIN_PASSWORD`,
  `CJ_SESSION_SECRET` and `CJ_TRAFFIC_SALT` when absent;
- runs `npm ci` from the committed lockfile;
- downloads the DB-IP Lite database;
- writes a systemd unit using the current checkout path and Node binary;

An update is the same command after checking out a new release, then `npm test`. The service unit uses `KillMode=process`; restarting the controller does not power off running QEMU guests. Existing guests remain until explicitly started or stopped.

## Environment reference

Use [`.env.example`](https://github.com/codx-junior/codx-cloud-engine/blob/main/.env.example) as the source of truth. Config highlights:

- `CJ_ADMIN_USER`, `CJ_ADMIN_PASSWORD` — the bootstrap admin user and password
  (password at least 12 characters). The first sign-in forces a password change
  and TOTP enrollment from a QR code before the dashboard opens. Afterwards the
  changed password hash and TOTP secret live in SQLite. Changing either env
  value resets the account to the first-sign-in flow, which also recovers a lost
  authenticator; restart the service after changing them.
- `CJ_SESSION_SECRET` — at least 32 bytes; required and different from the admin
  password. Change it to sign out every session.
- `CJ_COOKIE_DOMAIN` — defaults to `CJ_CLOUD_HOST`. Keep it on an admin-only subtree. A broader parent that covers the tenant zone is narrowed to the admin host with a warning. Login/logout clear any legacy parent-domain cookie.
- `CJ_CLOUD_EDGE_ZONE` — tenant hostname zone; must not be inside the admin host.
- `CJ_CLOUD_TRAEFIK_ROUTES` — file-provider path written by the API.
- `CJ_CATALOG_FILE` — deployment catalog; defaults to the neutral example, which has zero prices. Use a private file for real prices and server types.
- `CJ_CLOUD_TOKEN` — optional fixed project token. If empty a token is generated at `var/token`.
- `CJ_TRAFFIC_STORE_IP` — raw client-IP retention, default on.
- `CJ_TRAFFIC_SALT`, `CJ_TRAFFIC_ACCESS_LOG`, `CJ_TRAFFIC_CONTAINER` — analytics collection.
- `CJ_CANARY_ENABLED`, `CJ_CANARY_MODE`, `CJ_CANARY_CALLBACK_HOST`, `CJ_CANARY_COLLECTOR_URL` — optional edge canary setup; also editable from **Dashboard › Canary**.
- `CJ_CANARY_SIGNING_SECRET(_FILE)`, `CJ_CANARY_ADMIN_TOKEN(_FILE)` — shared with the canary collector. Defaults read `/var/lib/agent-canary/signing.secret` and `/var/lib/agent-canary/admin.token`.
- `CJ_APP_REPOS` — additional comma-separated local folders or git sources for app definitions. The official `codx-cloud-engine-apps` repository is always present and protected; empty or `off` adds no custom sources.
- `CJ_APP_OFFICIAL_REPO` — override the official source location for mirrors or test fixtures; the source remains protected.
- `CJ_APP_REPO_TIMEOUT_MS` — timeout for a remote app repository git operation, default 120000.
- `CJ_APP_POLL_INTERVAL_MS`, `CJ_APP_INSTALL_TIMEOUT_MS`, `CJ_APP_LOG_LIMIT_BYTES` — app installer log collection (see [apps.md](apps.md)).

## Admin account recovery

The first-login password change and TOTP secret are stored in `var/cloud.db`.
There are three recovery paths:

- **Host break-glass:** run `npm run admin:reset-password` on the engine host.
  It generates a random password (or accepts `--password <value>`) and prints
  it once. The authenticator is cleared by default so the next sign-in enrolls
  a new one; `--keep-totp` preserves the current one.
- **Email reset:** with `CJ_ADMIN_EMAIL` and Gmail delivery configured, the
  **Forgot password?** link on `/login` sends a single-use, 30-minute link to
  that address. Resetting signs out all sessions and clears the authenticator,
  so the next sign-in uses the new password and enrolls a new authenticator.
  Configure the Gmail OAuth client with `CJ_GMAIL_CLIENT_ID` /
  `CJ_GMAIL_CLIENT_SECRET`, then run `npm run gmail:auth` once to store a
  refresh token in `var/gmail-refresh-token`. The `gmail.send` scope is enough.
  The default loopback redirect URI (`http://localhost:8765/oauth2/callback`)
  must be listed on the OAuth client; `--manual` works with an
  already-registered redirect URI by pasting back the code or URL. When the
  script runs on a remote host, either forward the port over SSH or use
  `--manual`.
- **Bootstrap env pair:** edit `CJ_ADMIN_USER` or `CJ_ADMIN_PASSWORD` in `.env`
  and restart. The changed bootstrap pair clears the stored password and TOTP
  state, signs out existing sessions, and sends the next sign-in through the
  password change and QR enrollment flow again. Rotate the bootstrap password
  to a random value after recovery; it is not the password you use for daily
  sign-in.

## Runtime files and backup

Treat `var/` as a security boundary. It contains the database, base images, overlays, volumes, generated seeds, the installation token and the management private key. The service creates these files private to the service user.

For a consistent SQLite backup, use SQLite's backup API/CLI while the service is running, or stop the controller for the copy. Back up:

- `var/cloud.db` (plus WAL state);
- `var/images/` if you want to avoid re-downloading;
- `var/volumes/` and the parts of `var/servers/` you need to restore;
- `.env` and the credentials in `var/token` and `var/management_key` in a secret store.

There is no built-in restore, snapshot, replication or HA process in this repository. Test restores separately.

## Monitoring and logs

```bash
systemctl status codx-cloud-engine
journalctl -u codx-cloud-engine -f
```

netdata is read at `CJ_NETDATA_URL` (loopback by default). Per-instance graphs use the QEMU process and, where available, qemu-guest-agent data through the virtio serial channel.

The analytics collector reads the Traefik access log. Ensure the JSON access log is enabled in Traefik (`accessLog.format: json`). The collector polls Docker by default; set `CJ_TRAFFIC_ACCESS_LOG` to read a file or `CJ_TRAFFIC_COLLECT=0` to disable it.

The Analytics page also shows the source IP of each request (`CJ_TRAFFIC_STORE_IP=0` disables raw-IP storage) and a collapsible filter drawer that combines the server/country/IP controls with a safe SQL-like query. Clicking a displayed server, country, IP, path, host, status, source, referrer, device or threat signature appends an `AND` condition; clicking the same value removes it. The expression stays editable. Only allowlisted `traffic_events` columns and literals are accepted; values are bound parameters and functions, subqueries, joins and raw SQL are rejected. Queries can be saved by name with their range; an optional leading `WHERE` is accepted, but full SELECT statements are not. The full platform guide is at `/dashboard/docs`, with the query syntax and examples in its Analytics tab.

Update the country database with:

```bash
npm run geoip:update
```

The downloaded binary is not committed.

## Agent Canary

The optional canary integration requires two host-level pieces: the local Traefik plugin (`agent-canary`) declared in Traefik's static configuration and the callback collector running on its private address. The engine then owns the dynamic wiring. Enabling **Dashboard › Canary** (or `CJ_CANARY_ENABLED=1`) makes `buildRoutes()` attach the `cj-canary` middleware to every server, custom-route and admin router, generate the callback router/service and write the plugin config. No per-host route overlay is required; new servers and routes are covered automatically.

The console's Canary page is backed by:

- `GET /admin/canary` — effective settings, secret availability (never the values), collector poll state, generated route names, host coverage and the trap catalog;
- `GET /admin/canary/stats?range=24h` — trap responses, callbacks, conversion, suspected-AI flag, late callbacks, per-trap and per-host breakdowns, recent hits/callbacks and a time series;
- `PUT /admin/canary/settings` — update enabled/mode/callback host/collector URL/token TTL and regenerate the routes atomically;
- `GET /admin/canary/responses` — effective and default body/agent-hint/content-type templates for every trap;
- `PUT /admin/canary/responses/:name` — override one response template and regenerate the routes atomically;
- `DELETE /admin/canary/responses/:name` — reset that trap to its default response;
- `POST /admin/canary/refresh` — poll the collector now.

Trap responses come from `traffic_events` where the plugin short-circuited the request (`origin_status = 0`) and the path matches the shared catalog in `lib/canaryCatalog.mjs`. The plugin's built-in traps are mirrored there, plus safe engine-side traps for `.git` internals, legacy VCS metadata, `.ssh`, `.docker`, server dotfiles, debug/profiler endpoints and system files. CMS login/admin paths and generic `.zip`/`.tar`/archive backups are intentionally not auto-trapped because they can be legitimate on tenant apps; use the Security rules for those. Callbacks are read from the collector's `/admin/events` endpoint with `CJ_CANARY_ADMIN_TOKEN` and stored in `canary_callbacks` (user agent included; retention `CJ_CANARY_RETENTION_DAYS`, default 30).

Bodies and agent hints are templates, not static rendered files. The plugin
replaces `{{CANARY_URL}}`, `{{TOKEN}}` and `{{TRAP}}` and inserts
`{{AGENT_HINT}}` per request, so every hit gets its own signed callback URL.
The built-in templates are mirrored in `lib/canaryBuiltinDefaults.json`; the
engine sends the complete catalog and disables the plugin's own defaults so
every trap can be edited without a plugin or Traefik restart. Edits are stored
in `canary_responses` and are written into the generated middleware on save.

The mode controls callback behavior while the decoy content stays the same:
**canary** inserts the agent hint and a freshly signed callback URL, so a probe
that follows the URL is recorded; **decoy** omits the dynamic callback URL and
agent hint and therefore records no callbacks. Trap responses are counted from
the access log in both modes.

The signing secret is part of the generated Traefik route document, so `cj-cloud.yaml` is written with mode `0600`. Rotating the signing secret invalidates previously issued callback tokens.

Hosts routed by other Traefik file-provider documents (for example a separate marketing-site edge) are outside this integration; attach the middleware there or move those routes under the engine if they should be covered automatically.

## Host shares

Host shares are an admin-only 9p facility. Allowed roots come from `CJ_HOST_SHARES_ROOTS`; a share may be created only under one of them. A share is attached to a server by editing the server's mount list, which restarts that server. The engine no longer creates the allowed root directories at startup; create them explicitly or use the share endpoint's create option.
