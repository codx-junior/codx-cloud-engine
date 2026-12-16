# Agent Canary edge deployment kit

This kit installs the host prerequisites for the Agent Canary Traefik plugin on
the codx-junior-cloud edge, then enables the engine-managed canary through the
engine's local admin API.

The engine now owns dynamic canary wiring. When canary is enabled,
`buildRoutes()` attaches the `cj-canary` middleware to every server, custom
route, admin and Traefik dashboard router and generates the
`cj-canary-callback` route and collector service in `cj-cloud.yaml`. No
per-host route overlay is installed. Enabling the same feature from
**Dashboard › Canary** is equivalent and is the normal day-to-day control.

Nothing in this directory changes the running server until `deploy.sh` is
executed.

## What the host deployment changes

1. Adds a read-only bind mount of the plugin source to the `traefik` service in
   `/home/shared/codx-junior-cloud/docker/docker-compose.yaml`:

   ```yaml
   - "/home/shared/codx-junior-projects/codx-junior-traefik-ai-bot-honeypot:/plugins-local/src/github.com/codx-junior/codx-junior-traefik-ai-bot-honeypot:ro"
   ```

2. Appends the local plugin declaration to
   `/home/shared/codx-junior-cloud/docker/traefik/traefik.yaml`:

   ```yaml
   experimental:
     localPlugins:
       agent-canary:
         moduleName: github.com/codx-junior/codx-junior-traefik-ai-bot-honeypot
   ```

3. Creates the shared signing secret and collector admin token and starts the
   private collector container defined by
   [collector-compose.yaml.in](collector-compose.yaml.in). The collector is
   bound to `10.201.0.1:18790` and its admin endpoint is not published through
   Traefik.

4. Recreates Traefik, then calls the engine's
   `PUT /admin/canary/settings` with `enabled: true` so the engine generates
   the plugin middleware and callback route for every engine-managed host.

The kit no longer installs an `agent-canary.yaml` overlay. The engine route
file `cj-cloud.yaml` is the source of truth and is written with mode `0600`
because it carries the plugin signing secret. The plugin source is not copied
or modified.

## Files

| File | Purpose |
| --- | --- |
| `deploy.sh` | Preflight, host install, engine canary enable and automatic rollback on failure |
| `rollback.sh` | Disable engine canary, restore the host prerequisites and recreate Traefik |
| `preflight.sh` | Load the plugin in a disposable Traefik container on loopback |
| `report.sh` | Query the engine canary stats from the command line |
| `patch-compose.py` | Add the plugin bind mount to the existing compose file |
| `lib.sh` | Shared paths, defaults and Docker/health helpers |
| `collector-compose.yaml.in` | Collector container template |

## Prerequisites

- Root access and the `docker` CLI with `docker compose`.
- The plugin checkout at
  `/home/shared/codx-junior-projects/codx-junior-traefik-ai-bot-honeypot`.
- The `node:24-alpine` image already present (`docker image inspect
  node:24-alpine`).
- A running engine with canary support, its project token at
  `/home/shared/codx-junior-projects/codx-junior-cloud/cloud/var/token`, and
  canary currently disabled. The kit targets `http://127.0.0.1:8788` by
  default; it refuses to install if engine-managed canary is already enabled.
- `TARGET_HOST` must be a host already covered by the engine canary (one of the
  engine's servers, custom routes or admin hosts). The default is
  `website.vm.codx-junior.ai`. The kit checks the engine's coverage list before
  making changes.
- `CANARY_HOST` (`canary.vm.codx-junior.ai`) must resolve to this edge and be
  able to obtain a certificate. The engine's callback route is verified after
  enabling.
- A clean first install of the host prerequisites: `traefik.yaml` must not
  already have an `experimental` block, the compose file must not already mount
  the plugin, no legacy `agent-canary.yaml` overlay may exist, and no collector
  container may already use the chosen name.

The kit stops before changing anything if the engine canary API is missing,
the engine canary is already enabled, the target host is not in the engine
coverage, or the host files/ports are not in the expected clean state.

## Pre-deployment checks

Run the non-mutating check first:

```bash
cd /home/shared/codx-junior-projects/codx-junior-cloud
sudo bash cloud/deploy/agent-canary/deploy.sh --check
```

This checks the host files, compose configuration, collector image and port,
engine canary API/state and target-host coverage, then runs `preflight.sh`. The
preflight starts a disposable Traefik container on `127.0.0.1` using the same
image as the running production container, loads the local plugin and requests
the decoy `/.env`. It does not modify the production container or its ports.

The engine owns the trap catalog and path coverage, so the old per-target
origin collision probe is no longer part of this check. The catalog contains
only paths that must never be served; CMS login/admin paths and generic
archive/backup extensions remain under the Security rules.

## Deployment

Run this only in the maintenance window:

```bash
cd /home/shared/codx-junior-projects/codx-junior-cloud
sudo bash cloud/deploy/agent-canary/deploy.sh
```

The sequence is:

1. Run the host, engine and preflight checks.
2. Snapshot the current host compose/static configuration.
3. Create or reuse the signing/admin secrets and render the collector compose
   file under `/var/lib/agent-canary`.
4. Start the collector container and wait for `/healthz`.
5. Patch the compose mount and append the static plugin declaration.
6. Recreate Traefik. This is the only step that interrupts production traffic
   on the host edge.
7. Verify Traefik and the target host still respond.
8. Enable the engine canary through the engine's local API. The engine writes
   the `cj-canary` middleware and callback route into `cj-cloud.yaml` for all
   engine-managed hosts.
9. Verify a `/.env` request on `TARGET_HOST` returns the decoy with a signed
   URL, follow that URL through the local edge with normal TLS verification,
   and verify the collector recorded the callback.

If anything fails after the first production file change, the EXIT handler
calls `rollback.sh`, which disables engine canary before restoring the host
files. If only the collector failed to start, the collector is removed and
Traefik is not restarted.

Expected success output ends with:

```text
Agent Canary is deployed.
...
One synthetic trap request and one callback were recorded during verification.
```

The verification request is a real request against the target host and adds
one trap hit to the access log and one callback event to the collector. It is
not an external bot test.

## Rollback

In an emergency, or after reviewing the result:

```bash
cd /home/shared/codx-junior-projects/codx-junior-cloud
sudo bash cloud/deploy/agent-canary/rollback.sh
```

`rollback.sh` uses `/var/backups/agent-canary/latest` by default. To use a
specific snapshot:

```bash
sudo bash cloud/deploy/agent-canary/rollback.sh \
  --backup /var/backups/agent-canary/<timestamp>
```

It verifies the snapshot checksums, disables the engine-managed canary through
the engine's local admin API so the engine regenerates its routes without the
plugin, removes any legacy overlay route, stops the collector container,
restores the original `docker-compose.yaml` and `traefik.yaml`, validates the
restored compose file, recreates Traefik and verifies the old edge is healthy.
It does not overwrite `cj-cloud.yaml` directly, or touch `website.yaml`,
`dynamic_config.yaml` or any other route file.

If the engine cannot be reached to disable canary, the rollback stops rather
than leaving the engine generating routes for a missing plugin. If the
automatic rollback during `deploy.sh` fails, the console prints the snapshot
path and says manual recovery is required. The immediate manual steps are:

```bash
# Disable the engine-owned canary first so it stops generating plugin routes.
TOKEN="$(cat /home/shared/codx-junior-projects/codx-junior-cloud/cloud/var/token)"
curl -fsS -X PUT \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"enabled":false}' \
  http://127.0.0.1:8788/admin/canary/settings >/dev/null

BACKUP=/var/backups/agent-canary/<timestamp>
cd /home/shared/codx-junior-cloud/docker
cp -a "$BACKUP/traefik.yaml" traefik/traefik.yaml
cp -a "$BACKUP/docker-compose.yaml" docker-compose.yaml
rm -f traefik/routes/agent-canary.yaml
docker compose up -d --force-recreate --no-build --pull never traefik
docker logs traefik --tail 100
```

The collector is only needed by the plugin. To stop it separately:

```bash
docker compose -p agent-canary -f /var/lib/agent-canary/collector-compose.yaml down
```

Secrets and callback data under `/var/lib/agent-canary` are intentionally left
in place for investigation. Rotate the signing secret if the route file or state
directory was exposed; rotating it invalidates every previously issued callback
token.

## Backups and rollback safety

At deploy time, before any production file is changed:

```text
/var/backups/agent-canary/
  latest -> /var/backups/agent-canary/<UTC timestamp>
  <UTC timestamp>/
    docker-compose.yaml
    traefik.yaml
    routes/agent-canary.yaml       # only if a legacy overlay existed
    routes.list
    traefik-container.json
    traefik-image.id
    meta.env
    manifest.sha256
```

The snapshot preserves file ownership and modes. `rollback.sh` runs
`sha256sum -c manifest.sha256` before restoring anything. The only production
files restored are the two files `deploy.sh` directly modifies; the engine's
generated `cj-cloud.yaml` is controlled through the engine API and is not
overwritten by the rollback.

## Analytics and verification

The primary view is **Dashboard › Canary** (`/dashboard/canary`). It shows
generated trap responses, signed callbacks, conversion, suspected-AI flags,
late callbacks, per-trap and per-host breakdowns, recent hits/callbacks and the
current setup/coverage.

From a shell, the read-only helper calls the same engine API:

```bash
sudo bash cloud/deploy/agent-canary/report.sh --range 24h
```

The engine does not receive trap-hit events from the stateless plugin:
"responses generated" is counted from the Traefik access log using
`origin_status = 0` and the shared trap catalog. Callbacks are polled from the
collector's private admin endpoint and retained in SQLite. A callback is
evidence that something followed the signed instruction URL, not proof of a
bot, an AI model or malicious intent; `suspectedAI` is only the initial-request
user-agent/header heuristic. Conversion is omitted when callbacks outnumber
responses in the selected window because callback tokens can outlive that
window.

Hosts routed by files outside the engine's generated Traefik document (for
example a separate marketing-site edge) are not covered by the engine canary and
are not modified by this kit.

## Defaults and overrides

The defaults match the current production deployment. Override these
environment variables for another host/port:

| Variable | Default |
| --- | --- |
| `TARGET_HOST` | `website.vm.codx-junior.ai` |
| `CANARY_HOST` | `canary.vm.codx-junior.ai` |
| `COLLECTOR_BIND` | `10.201.0.1` |
| `COLLECTOR_PORT` | `18790` |
| `CERT_RESOLVER` | `myresolver` |
| `HEALTH_HOST` | `cloud.codx-junior.ai` |
| `STATE_DIR` | `/var/lib/agent-canary` |
| `BACKUP_ROOT` | `/var/backups/agent-canary` |
| `DOCKER_DIR` | `/home/shared/codx-junior-cloud/docker` |
| `PLUGIN_DIR` | `/home/shared/codx-junior-projects/codx-junior-traefik-ai-bot-honeypot` |
| `CLOUD_DIR` | `/home/shared/codx-junior-projects/codx-junior-cloud/cloud` |
| `CLOUD_LOCAL_URL` | `http://127.0.0.1:8788` |
| `CLOUD_TOKEN_FILE` | `$CLOUD_DIR/var/token` |
| `TRAEFIK_PROJECT` | `docker` |
| `PREFLIGHT_PORT` | first free port in `18081-18090` |
