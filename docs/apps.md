---
description: "Application presets loaded from app repositories, deployment records, usage output and installer logs in codx-cloud-engine."
---

# Apps

An **app** is a deployment preset — the Hetzner Cloud Console idea — not a
machine size. A template chooses the machine (vCPU, RAM, disk, image); an app
chooses what runs on it. Use both together when needed.

The catalog is synchronised from app repositories that follow the
[codx-cloud-engine-apps](https://github.com/codx-junior/codx-cloud-engine-apps)
format and remains operator-owned. The official repository supplies the 51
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

## Persistent app folders

An app `app.json` can declare the guest folders where it stores important
data. Each entry has a stable `id`, an absolute `path` and a `description`:

```json
"folders": [
  { "id": "site", "path": "/opt/cj-python-site", "description": "Website source and content" }
]
```

The app projection returned by `GET /v1/apps`, `GET /v1/public/apps` and
`GET /v1/servers/:id` carries `folders`, so clients can offer the app's folder
list when mapping data. A server volume (block disk) or a host share/subfolder
is mapped to a folder path and mounted in the guest before the app boots:

| Method | Path | Body |
| --- | --- | --- |
| `GET` | `/admin/volume-mounts?server=<id>` | List block volume folder maps |
| `POST` | `/admin/volume-mounts` | `server`, `volume`, `app_folder` (or `mount_point`), `readonly` |
| `DELETE` | `/admin/volume-mounts/:id` | Remove a volume folder map |
| `POST` | `/admin/share-mounts` | `server`, `share`, `subpath`, `app_folder` (or `mount_point`), `readonly` |

`app_folder` accepts the declared folder id or path. A volume must already be
attached to that server. Mapping changes restart a running server. Block
volumes are formatted as ext4 on first use when they have no filesystem, then
mounted at the folder; host shares use the existing 9p mount. App-declared
paths are the supported way to map into locations such as `/var/lib/odoo`; the
engine still rejects arbitrary system directories. The folder format is
defined in the app repository's
[format documentation](https://github.com/codx-junior/codx-cloud-engine-apps/blob/main/docs/FORMAT.md).

## App repositories

The official repository
`https://github.com/codx-junior/codx-cloud-engine-apps.git` is always loaded as
the protected source `official` and cannot be removed through the Apps page or
the admin API. `CJ_APP_REPOS` adds custom sources as a comma-separated list of
local folders and git repositories. Each entry can be a repository root, an
`apps/` directory or a single app folder:

```text
/srv/codx-cloud-engine-apps
https://github.com/org/apps.git#v1.2.3::apps/my-app
```

`#ref` pins a branch, tag or commit; `::subpath` selects a folder inside the
source. An unset or empty `CJ_APP_REPOS` (or `off`) leaves only the official
repository. Remote repositories are cached under `var/app-repos/` and refreshed
on startup and on an explicit sync. `CJ_APP_OFFICIAL_REPO` can point the
protected official source at a mirror or local fixture for air-gapped
deployments; it still cannot be removed.

An app folder contains `app.json` plus a self-contained `install.sh` and
optional `migrations/` scripts. The format is documented in the
[app repository](https://github.com/codx-junior/codx-cloud-engine-apps/blob/main/docs/FORMAT.md):
`app.json` carries the id, semantic version, metadata, runtime defaults, tags,
logo, env declarations, install path and migration declarations. The engine
checks every manifest, referenced file, bash syntax and image name before
inserting it. An app's `env` block declares the variables a deployment
receives; the reserved `CODX_JUNIOR_AI_URL`, `CODX_JUNIOR_AI_KEY` and
`CODX_JUNIOR_AI_MODEL` names are prefilled by the codx-junior portal from the
customer's wallet and the platform AI gateway when an app is deployed.

Sources can also be managed from **Dashboard › Apps › App repositories** or:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/admin/app-repos` | List official, env and operator sources with last sync and errors |
| `POST` | `/admin/app-repos` | Add a custom source (`spec`, optional `label`) and sync |
| `DELETE` | `/admin/app-repos/:id` | Remove a custom source; the official source answers 409 and catalog rows stay |
| `POST` | `/admin/app-repos/sync` | Sync all sources (`force`, `update`, `refresh`) |

A sync creates missing rows, follows repository versions when the row has no
local edits, adopts matching pre-repository rows, and never overwrites local
operator edits unless `force` is true. Deleted rows are not resurrected. Each
row records its source, source path, version, migrations and a content hash.

## Creating an app from a git repository URL

The Apps page also has a **Create app from git repository** form for importing a
single app definition straight from a git repository (or local folder) without
registering the repository as a sync source. It uses the same source syntax as
`CJ_APP_REPOS` (`#ref::folder`), and a repository with several apps takes an
`app` id/name to select one. The imported definition is captured as a catalog
row (a snapshot): later edits are made in the console and later repository
changes do not overwrite them. Use **App repositories** when the catalog should
follow the repository over time.

The same operation is available through the admin API:

| Method | Path | Body |
| --- | --- | --- |
| `POST` | `/admin/apps/from-repo` | `source` (git URL or folder) and optional `app` |
| `POST` | `/admin/apps` | `source` / `spec` / `repo` instead of the manual app fields |

The new app is immediately in `/v1/apps` and the public catalog.

## Deploying a server from a git repository URL

`POST /v1/servers` can attach an app from a git repository that follows the app
format instead of a catalog id:

```json
{
  "name": "my-site",
  "server_type": "small",
  "app": "my-app",
  "app_source": "https://github.com/org/apps.git#main::apps/my-app"
}
```

`app_source` must be a remote git URL (`https://`, `ssh://`, `git://` or an SCP
style `git@host:repo`); local folders and `file://` are refused on the public
API. `app` selects the app inside the repository when it contains more than one
(a single-app repository does not need it). The engine resolves the repository,
stores the definition as `app_definition` and the source as `app_source` on the
server row, and installs it from that snapshot. The app does not enter the
shared catalog, and the server keeps working if the catalog row changes or the
repository later becomes unreachable. A rebuild reuses the stored snapshot.

Clients can preview a repository before creating a server with:

`GET /v1/app-sources/resolve?source=<git url>[&app=<id>]` — returns the public
app projection (`{ app, source }`) without writing anything. It needs the usual
project token and accepts only remote git URLs.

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
| `online-store` | E-commerce | WooCommerce store on WordPress, nginx, PHP-FPM and MariaDB |
| `photo-gallery` | Photos | Lychee photo gallery with albums, sharing and a generated admin account |
| `appointments` | Scheduling | Easy!Appointments booking site with MySQL |
| `crm` | CRM | EspoCRM for leads, contacts, companies and pipeline |
| `invoicing` | Finance | Invoice Ninja for invoices, quotes and client payments |
| `email-marketing` | Marketing | Listmonk newsletter and campaign manager with PostgreSQL |
| `helpdesk` | Support | FreeScout shared inbox and ticketing with MariaDB |
| `project-management` | Project management | Vikunja projects, tasks and team lists on SQLite |
| `time-tracking` | Time tracking | Kimai billable hours and timesheets with MySQL |
| `online-courses` | Education | WordPress with Tutor LMS for courses and lessons |
| `contracts` | Documents | DocuSeal contracts, forms and e-signatures on SQLite |
| `odoo` | Business suite | Odoo ERP/CRM, sales, invoicing, inventory and website |
| `prestashop` | E-commerce | PrestaShop storefront with MySQL and automatic installation |
| `nitropage` | Website builder | Nitropage visual drag-and-drop website builder |
| `drupal` | CMS | Drupal enterprise CMS with MySQL |
| `mautic` | Marketing | Mautic marketing automation, campaigns and lead nurturing |
| `akaunting` | Finance | Akaunting accounting and bookkeeping |
| `chatwoot` | Support | Chatwoot live chat, shared inbox and website widget |
| `postiz` | Marketing | Postiz social media scheduling across channels |
| `bookstack` | Knowledge base | BookStack team wiki and documentation |
| `umami` | Analytics | Umami privacy-first website analytics |
| `mastodon` | Social media | Mastodon federated social network with PostgreSQL and Redis |
| `peertube` | Social media | PeerTube federated video platform with PostgreSQL and Redis |
| `linkstack` | Social media | LinkStack link-in-bio page builder |
| `penpot` | Design | Penpot design and prototyping workspace |
| `castopod` | Podcasting | Castopod podcast hosting with MySQL, Redis and federation |
| `excalidraw` | Whiteboard | Excalidraw hand-drawn whiteboard and diagram editor |
| `pocketbase` | Mobile backend | PocketBase SQLite backend with auth, storage and REST APIs |
| `directus` | Mobile backend | Directus headless data platform with PostgreSQL |
| `appsmith` | App builder | Appsmith low-code internal and mobile-friendly app builder |
| `nocodb` | No-code database | NocoDB spreadsheet-style no-code database and API |

The entrepreneur-focused apps carry the `entrepreneur` tag (alongside tags such
as `business`, `sales`, `finance` and `marketing`) so the portal can present
them as a business-ready catalog.

The newbie-ready apps carry the `starter-kit` tag: WordPress and Ghost (sites
and blogs), WooCommerce (`online-store`) and PrestaShop (shops), Nitropage
(visual pages), Easy!Appointments (bookings), Tutor LMS (`online-courses`),
LinkStack (link page), Castopod (podcast) and the Lychee photo gallery
(`photo-gallery`). Their installers provide a browser admin (a generated
account or a first-run setup form), so content is managed without the shell.

Apps that serve HTTP listen on guest port 80 so the existing edge route works.
The two databases and the Docker host do not take over port 80.

## The DSH app

`dsh` installs DeepSeek Harness from npm, runs `dsh --profile web` as the
unprivileged `dsh` user on `127.0.0.1:3080`, and puts nginx on **port 80**
serving the UI under `/dsh/`. The installer adds `dsh` to the `sudo` group and
writes `/etc/sudoers.d/cj-dsh` (`dsh ALL=(ALL:ALL) NOPASSWD:ALL`), so DSH agents
can run `sudo` commands on the guest without a password. The service also sets
`DSH_PERMISSION_MODE=danger-full-access`, so DSH sessions start with full file
access and approval policy `never`: agents can edit `/etc`, manage nginx and
restart services without sandbox escalation prompts. The gateway model is
declared as a DeepSeek reasoning model (`thinkingFormat: deepseek`,
`reasoningEffort` levels `off`/`low`/`high`/`max`), so the Web UI shows the
effort selector and thinking works through the platform gateway as it did on a
direct DeepSeek endpoint. The rest of the install:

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
**new app** button, an edit form per app and a delete action. The catalog can
be filtered by free text (id, name, category, description or tag) and by a tag
select. **Sync latest apps** in the Catalog panel runs
`POST /admin/app-repos/sync` immediately, so repository changes are loaded
without waiting for a restart. The admin API is the same source of truth:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/admin/apps?include_deleted=1` | Catalog including soft-deleted apps and current server usage counts |
| `GET` | `/admin/apps/:id` | One app, including its installer script |
| `POST` | `/admin/apps` | Create an app |
| `PUT` | `/admin/apps/:id` | Edit an app (omitted fields keep their stored value) |
| `DELETE` | `/admin/apps/:id` | Soft-delete an app |

A create body accepts `name`, optional `id` (derived from `name` when omitted),
`category`, `description`, `image`, `port`, `cpus`/`memory`/`disk` (or
`defaults`), `website`, `documentation`, `tags`, `logo_url`, `folders` and `script`.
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
| `CJ_APP_REPOS` | empty | Additional comma-separated local folders or git sources to sync alongside the official repository; empty or `off` adds none |
| `CJ_APP_OFFICIAL_REPO` | official `codx-cloud-engine-apps` URL | Override the protected official source location for mirrors or test fixtures |
| `CJ_APP_REPO_TIMEOUT_MS` | `120000` | Timeout for a remote git operation |
| `CJ_APP_POLL_INTERVAL_MS` | `5000` | Guest-agent polling interval while an install is running |
| `CJ_APP_INSTALL_TIMEOUT_MS` | `1800000` | Give up after this long (a deployment is marked failed) |
| `CJ_APP_LOG_LIMIT_BYTES` | `131072` | Bound on the retained installer log tail |
