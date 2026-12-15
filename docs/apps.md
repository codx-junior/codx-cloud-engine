---
description: "Application presets loaded from app repositories, deployment records, usage output and installer logs in codx-cloud-engine."
---

# Apps

An **app** is a deployment preset — the Hetzner Cloud Console idea — not a
machine size. A template chooses the machine (vCPU, RAM, disk, image); an app
chooses what runs on it. Use both together when needed.

The catalog is synchronised from app repositories that follow the
[codx-cloud-engine-apps](https://github.com/codx-junior/codx-cloud-engine-apps)
format and remains operator-owned. The official repository supplies the 20
built-in presets; any local folder or git repository in the same format can be
added as another source. `GET /v1/apps` lists active apps; `GET /v1/apps/:id`
returns one by id or name. The **public, token-free catalog** for marketing
sites is `GET /v1/public/apps` (and `GET /v1/public/apps/:id`): the same public
projection with pagination (`page`, `per_page`), `category`, `tag` and `q`
filters, and no installer scripts. Every app carries `tags` and a real
`logo_url` that operators can edit. The create-server console form has an **App
(optional)** select, and `POST /v1/servers` accepts `"app": "<id>"`. The chosen
app is stored on the server, reported as `server.app`, and recorded in the
`cj.io/app` label.

## App repositories

`CJ_APP_REPOS` is a comma-separated list of local folders and git repositories.
Each entry can be a repository root, an `apps/` directory or a single app
folder:

```text
/srv/codx-cloud-engine-apps
https://github.com/codx-junior/codx-cloud-engine-apps.git
https://github.com/org/apps.git#v1.2.3::apps/my-app
```

`#ref` pins a branch, tag or commit; `::subpath` selects a folder inside the
source. An unset `CJ_APP_REPOS` defaults to the official repository; set it to
an empty value or `off` to disable repository sync. Remote repositories are
cached under `var/app-repos/` and refreshed on startup and on an explicit sync.

An app folder contains `app.json` plus a self-contained `install.sh` and
optional `migrations/` scripts. The format is documented in the
[app repository](https://github.com/codx-junior/codx-cloud-engine-apps/blob/main/docs/FORMAT.md):
`app.json` carries the id, semantic version, metadata, runtime defaults, tags,
logo, install path and migration declarations. The engine checks every
manifest, referenced file, bash syntax and image name before inserting it.

Sources can also be managed from **Dashboard › Apps › App repositories** or:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/admin/app-repos` | List env and operator sources, last sync and errors |
| `POST` | `/admin/app-repos` | Add a source (`spec`, optional `label`) and sync |
| `DELETE` | `/admin/app-repos/:id` | Remove a source; existing catalog rows stay |
| `POST` | `/admin/app-repos/sync` | Sync all sources (`force`, `update`, `refresh`) |

A sync creates missing rows, follows repository versions when the row has no
local edits, adopts matching pre-repository rows, and never overwrites local
operator edits unless `force` is true. Deleted rows are not resurrected. Each
row records its source, source path, version, migrations and a content hash.

## Catalog

| Id | Category | What it installs |
| --- | --- | --- |
| `dsh` | AI | DeepSeek Harness at `/dsh` behind nginx on port 80, authenticated with the DSH process token |
| `wordpress` | CMS | WordPress, nginx, PHP-FPM, MariaDB (admin account generated) |
| `codx-junior` | AI | published `codxjuniorai/codx-junior` image |
| `nextcloud` | Files | Nextcloud + MariaDB containers |
| `ghost` | CMS | Ghost + MariaDB containers |
| `gitea` | Dev | Gitea with SQLite and an admin user |
| `gitlab` | Dev | GitLab CE with root password and external URL |
| `grafana` | Monitoring | Grafana OSS with an admin account |
| `prometheus` | Monitoring | Prometheus with a self-scrape config |
| `portainer` | Containers | Portainer CE with the Docker socket |
| `n8n` | Automation | n8n with persistent data |
| `uptime-kuma` | Monitoring | Uptime Kuma with SQLite data |
| `code-server` | Dev | VS Code in the browser with a generated password |
| `jupyter` | AI | JupyterLab with a generated token |
| `static-website` | Website | nginx serving `/var/www/html` |
| `nodejs-website` | Website | Node.js 24 app behind nginx |
| `python-website` | Website | Flask + Gunicorn on port 80 |
| `docker` | Containers | Docker Engine only |
| `postgresql` | Database | PostgreSQL with generated password and an `app` database |
| `redis` | Database | Redis with generated `requirepass` on loopback |

Apps that serve HTTP listen on guest port 80 so the existing edge route works.
The two databases and the Docker host do not take over port 80.

## The DSH app

`dsh` installs DeepSeek Harness from npm, runs `dsh --profile web` as the
unprivileged `dsh` user on `127.0.0.1:3080`, and puts nginx on **port 80**
serving the UI under `/dsh/`:

- the server root and the bare `/dsh` redirect to `/dsh/`;
- nginx strips the `/dsh` prefix before proxying to the listener and rewrites
  DSH's session cookies to `Path=/dsh/` with `Secure`, so the browser can
  authenticate under the mount;
- no HTTP basic auth: nginx forwards directly and DSH authenticates the browser
  with its one-time process token;
- websocket upgrade headers and a long proxy timeout;
- `--trusted-host <server hostname>` and
  `--public-url https://<server hostname>/dsh/` so DSH advertises the mounted
  browser-facing URL and accepts the browser-facing authority.

The installer waits for DSH's startup line and captures its tokenized launch
URL. The usage output is:

```text
URL: https://<hostname>/dsh/
DSH launch URL (contains the one-time process token): https://<hostname>/dsh/?token=...
```

Open the DSH launch URL to sign in. DSH mints its own signed session cookie from
that token; there is no separate nginx credential. DSH's launch token changes on
each restart, so read it from the usage output or with:

```sh
ssh <server> journalctl -u cj-dsh -n 200 --no-pager | grep 'dsh web:'
```

The installer also reloads nginx after writing the site: the nginx package can
start with its default site before the app config exists, and without the reload
the guest would keep showing "Welcome to nginx!" until a reboot.

## Editing the catalog

Apps are data, not code. The console **Apps** page (`/dashboard/apps`) has a
**new app** button, an edit form per app and a delete action. The admin API is
the same source of truth:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/admin/apps?include_deleted=1` | Catalog including soft-deleted apps and current server usage counts |
| `GET` | `/admin/apps/:id` | One app, including its installer script |
| `POST` | `/admin/apps` | Create an app |
| `PUT` | `/admin/apps/:id` | Edit an app (omitted fields keep their stored value) |
| `DELETE` | `/admin/apps/:id` | Soft-delete an app |

A create body accepts `name`, optional `id` (derived from `name` when omitted),
`category`, `description`, `image`, `port`, `cpus`/`memory`/`disk` (or
`defaults`), `website`, `documentation`, `tags`, `logo_url` and `script`.
`tags` is an array (or comma-separated string) of up to eight short labels;
`logo_url` is an absolute http(s) URL or a path. `script` is the shell body
executed by the generated installer; it can use `$CJ_HOSTNAME`, `$CJ_APP_ID`,
`$CJ_APP_VERSION`, `$APP_DIR`, `$STATE_FILE`, `$USAGE_FILE` and `$LOG_FILE`, and
must write connection details to `$USAGE_FILE`. The id is immutable after
creation. Editing an app affects
servers created afterwards, and a **rebuild** regenerates the server seed from
the current app definition (preserving the root password, tenant SSH keys and
user-data) before the fresh overlay boots, so a rebuild also picks up the new
installer. Delete is allowed even while servers use the app: those servers keep
their captured script and continue running, while the app disappears from
`/v1/apps` and the create form. Update/delete use the stored row, so a built-in
can be customised or removed like any other app.

## How deployment and logs work

The installer is generated server-side and placed in the cloud-init
**vendor-data** as `/usr/local/sbin/cj-app-install` (base64). It therefore:

- is generated by the control plane instead of the caller's `user_data`;
- is not subject to the 32 KiB `user_data` limit;
- runs once per fresh overlay (creation or rebuild), not on every boot.

The script disables the landing page when the app owns port 80, installs the
service, and reports through three files under `/var/lib/cj-app/`:

| File | Content |
| --- | --- |
| `state` | `running`, `done` or `failed` |
| `usage` | Human-readable connection details, credentials and commands |
| `install.log` | Full installer output |

The control plane polls those files through `qemu-guest-agent` (the agent is
installed by the base vendor-data). It stores the result in the
`server_app_deployments` table: one row per deployment, with `status` in
`pending`, `running`, `succeeded` or `failed`, the `usage` text and the bounded
installer log tail (`CJ_APP_LOG_LIMIT_BYTES`, default 128 KiB). The installer
log inside the guest is not truncated; the host keeps the latest bounded tail.

Rows are **kept** when the installer finishes, when the server is stopped or
rebuilt, and even when the server is deleted: soft-deletion never removes
`server_app_deployments`. Read them with:

- `GET /v1/servers/:id/app` (app metadata, usage and the retained deployments);
- `GET /v1/servers/:id/app/status` (compact install status: `status`, `ready`,
  `done`, `finished`; no log);
- `GET /v1/servers/:id` (detail response includes `server.app`);
- `GET /admin/servers/:id/app`;
- `GET /admin/app-deployments` (all deployments, filters `server`, `app`,
  `status`, `limit`, and `include_output=0` for a light list);
- `GET /admin/app-deployments/:id` (one deployment with full log);
- the console server page, which shows the latest usage and installer log plus a
  collapsible history of earlier deployments;
- the console Apps page (`/dashboard/apps`), which lists the catalog and every
  retained deployment with a **view output** button.

The background collector resumes on a controller restart for deployments still
pending/running. A server created with `start_after_create: false` keeps its
deployment pending; the power-on action starts collecting. Rebuilding a server
creates a new deployment row.

## Status check and ready signal

`status` is the single install state machine (`pending` → `running` →
`succeeded` or `failed`). The deployment projection adds two explicit flags:
`ready` is true only when `status` is `succeeded`, and `done` is true for any
terminal deployment (`succeeded` or `failed`). The app block of a server
carries the same signal at `server.app.status` / `server.app.ready`.
`finished` is the timestamp of the terminal transition.

Clients that only need to wait for the app should poll
`GET /v1/servers/:id/app/status` instead of `GET /v1/servers/:id/app`: the
response has no installer log or usage text, so repeated checks stay small.
The full `/app` response remains the place to read the log and connection
details once the status is `succeeded`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `CJ_APP_REPOS` | official `codx-cloud-engine-apps` repository | Comma-separated local folders or git sources to sync; empty or `off` disables sync |
| `CJ_APP_REPO_TIMEOUT_MS` | `120000` | Timeout for a remote git operation |
| `CJ_APP_POLL_INTERVAL_MS` | `5000` | Guest-agent polling interval while an install is running |
| `CJ_APP_INSTALL_TIMEOUT_MS` | `1800000` | Give up after this long (a deployment is marked failed) |
| `CJ_APP_LOG_LIMIT_BYTES` | `131072` | Bound on the retained installer log tail |
