// State: one SQLite database, one project, one API token.
//
// The schema is deliberately small: this deployment is a single-host MVP. The
// shapes it serializes are Hetzner's; the storage is ours.

import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
export const DATA_DIR = path.resolve(process.env.CJ_CLOUD_DATA || path.join(ROOT, 'var'))
export const IMAGE_DIR = path.join(DATA_DIR, 'images')
export const SERVER_DIR = path.join(DATA_DIR, 'servers')
export const VOLUME_DIR = path.join(DATA_DIR, 'volumes')

// Runtime state contains request traffic, SSH material and machine state.
// Keep files created by this process private to the service user; the API
// still binds the explicitly configured private bridge address.
process.umask(0o077)
for (const dir of [DATA_DIR, IMAGE_DIR, SERVER_DIR, VOLUME_DIR]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch {}
}

const databasePath = path.join(DATA_DIR, 'cloud.db')
export const db = new DatabaseSync(databasePath)
// SQLite may need scratch space for a large sort or index build. Keep it in
// memory: the API runs under a sandbox that does not always have a writable
// temp directory, and a failed index build must not brick startup.
db.exec('pragma temp_store = memory')
db.exec(`
  pragma journal_mode = wal;
  pragma foreign_keys = on;
  pragma busy_timeout = 5000;

  create table if not exists projects (
    id integer primary key autoincrement,
    name text not null unique,
    token_hash text not null,
    token_prefix text not null,
    created text not null
  );

  -- The single admin account. .env provides the bootstrap username/password;
  -- the first login must replace the password and enroll TOTP, and both live
  -- here afterwards. bootstrap_fingerprint is a scrypt hash of the .env pair:
  -- changing either value resets the account to the first-login state.
  create table if not exists admin_account (
    id integer primary key check (id = 1),
    username text not null,
    password_hash text not null,
    bootstrap_fingerprint text not null,
    password_changed integer not null default 0,
    totp_secret text,
    totp_enabled integer not null default 0,
    created text not null,
    updated text not null
  );

  -- Single-use admin password-reset links. Only the SHA-256 hash of the token
  -- is stored; expires_at is a Unix epoch in milliseconds. A new request
  -- replaces any earlier link, and using a link deletes every row.
  create table if not exists admin_password_resets (
    token_hash text primary key,
    expires_at integer not null,
    created text not null,
    requested_ip text not null default ''
  );
  create index if not exists admin_password_resets_expires on admin_password_resets(expires_at);

  -- Service credentials. The install-time project token stays the operator's
  -- full-access token; these are additional, named, revocable keys for other
  -- services. Only the SHA-256 hash is stored; the token is shown once.
  create table if not exists api_keys (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    name text not null,
    token_hash text not null unique,
    token_prefix text not null,
    scope text not null default 'write',
    created text not null,
    last_used_at text,
    revoked_at text
  );
  create unique index if not exists api_keys_name on api_keys(project_id, lower(name)) where revoked_at is null;

  -- Instance templates: admin-defined launch presets. They are exposed as
  -- server types (id 1000 + template id) so the same API that creates a cs1
  -- can create a "web-small" template. Server rows snapshot the specs, so
  -- deleting a template never invalidates an existing server.
  create table if not exists templates (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    name text not null,
    description text not null default '',
    cpus integer not null,
    memory integer not null,
    disk integer not null,
    image_id integer not null,
    image_name text not null,
    location_id integer not null,
    user_data text not null default '',
    labels text not null default '{}',
    created text not null,
    updated text not null,
    deleted_at text
  );
  create unique index if not exists templates_name on templates(project_id, lower(name)) where deleted_at is null;

  -- App catalog: deployment presets (WordPress, codx-junior, DSH, ...). Built-in
  -- apps are seeded once from lib/apps.mjs; afterwards the operator owns the
  -- rows through the Apps page/admin API. The script is the shell body wrapped
  -- by the control plane with the server hostname at create time. Soft delete
  -- keeps the script available for servers already launched from the app.
  create table if not exists apps (
    id text primary key,
    name text not null,
    category text not null default 'Custom',
    description text not null default '',
    image_name text not null default 'ubuntu-24.04',
    port integer,
    cpus integer not null default 2,
    memory integer not null default 4,
    disk integer not null default 40,
    website text not null default '',
    documentation text not null default '',
    tags text not null default '[]',
    logo_url text not null default '',
    env text not null default '{}',
    folders text not null default '[]',
    script text not null default '',
    version text not null default '',
    source text not null default '',
    source_path text not null default '',
    migrations text not null default '[]',
    source_hash text not null default '',
    builtin integer not null default 0,
    created text not null,
    updated text not null,
    deleted_at text
  );
  create unique index if not exists apps_name on apps(lower(name)) where deleted_at is null;

  -- App repositories are versioned folders or git repositories that follow the
  -- codx-cloud-engine-apps format. They feed the apps table. The official
  -- source is always present and protected; custom sources are added here,
  -- through CJ_APP_REPOS or from the Apps page.
  create table if not exists app_repos (
    id integer primary key autoincrement,
    spec text not null unique,
    origin text not null default 'admin',
    label text not null default '',
    created text not null,
    updated text not null,
    last_sync text,
    last_error text not null default '',
    apps_count integer not null default 0
  );

  create table if not exists servers (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    owner_key_id integer not null default 0,
    name text not null,
    hostname text not null,
    status text not null default 'initializing',
    server_type_id integer not null,
    image_id integer,
    image_name text not null,
    location_id integer not null,
    datacenter_id integer not null,
    cpus integer not null,
    memory integer not null,
    disk integer not null,
    http_port integer not null unique,
    ssh_port integer not null unique,
    root_password text,
    labels text not null default '{}',
    protection_delete integer not null default 0,
    protection_rebuild integer not null default 0,
    app_id text,
    app_name text,
    app_source text,
    app_definition text,
    app_env text,
    created text not null,
    updated text not null,
    deleted_at text
  );
  create unique index if not exists servers_name on servers(project_id, lower(name)) where deleted_at is null;

  -- Fine-grained server access for user-role API keys. Membership is explicit:
  -- a key reaches only the servers linked here, and each link carries the four
  -- operations the key may perform. Admin-role keys and the project token stay
  -- operator credentials and do not use links.
  create table if not exists api_key_servers (
    api_key_id integer not null references api_keys(id) on delete cascade,
    server_id integer not null references servers(id) on delete cascade,
    can_read integer not null default 0,
    can_restart integer not null default 0,
    can_shutdown integer not null default 0,
    can_delete integer not null default 0,
    created text not null,
    updated text not null,
    primary key (api_key_id, server_id)
  );
  create index if not exists api_key_servers_server on api_key_servers(server_id);

  -- App deployment output. One row per (re)deploy of a built-in app on a
  -- server. output is the installer log tail captured over qemu-guest-agent;
  -- usage is the app's connection instructions. Rows outlive a soft-deleted
  -- server so an operator can still read what an app printed.
  create table if not exists server_app_deployments (
    id integer primary key autoincrement,
    server_id integer not null references servers(id) on delete cascade,
    app_id text not null,
    app_name text not null,
    status text not null default 'pending',
    usage text not null default '',
    output text not null default '',
    created text not null,
    updated text not null,
    finished text
  );
  create index if not exists server_app_deployments_server on server_app_deployments(server_id, id desc);
  create index if not exists server_app_deployments_status on server_app_deployments(status);

  create table if not exists volumes (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    owner_key_id integer not null default 0,
    name text not null,
    size integer not null,
    server_id integer references servers(id),
    format text,
    location_id integer not null,
    path text not null,
    labels text not null default '{}',
    created text not null,
    deleted_at text
  );
  create unique index if not exists volumes_name on volumes(project_id, lower(name)) where deleted_at is null;

  create table if not exists ssh_keys (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    name text not null,
    fingerprint text not null,
    public_key text not null,
    labels text not null default '{}',
    created text not null,
    deleted_at text
  );
  create unique index if not exists ssh_keys_name on ssh_keys(project_id, lower(name)) where deleted_at is null;

  create table if not exists actions (
    id integer primary key autoincrement,
    project_id integer not null references projects(id),
    command text not null,
    status text not null default 'running',
    progress integer not null default 0,
    resource_type text not null,
    resource_id integer not null,
    error_code text,
    error_message text,
    started text,
    finished text,
    created text not null,
    payload text not null default '{}'
  );
  create index if not exists actions_resource on actions(resource_type, resource_id, id desc);
  create index if not exists actions_status on actions(status, id);

  create table if not exists host_shares (
    id integer primary key autoincrement,
    server_id integer not null references servers(id) on delete cascade,
    host_path text not null,
    mount_tag text not null,
    readonly integer not null default 1,
    created text not null,
    unique (server_id, mount_tag),
    unique (server_id, host_path)
  );

  -- Per-instance samples. The host graphs come from netdata; a QEMU process is
  -- not a cgroup netdata charts separately, so the console keeps this small
  -- history for the instance views. One row per server per sample interval.
  create table if not exists server_metrics (
    server_id integer not null references servers(id) on delete cascade,
    at text not null,
    cpu_percent real,
    cpu_cores real,
    memory_mb real,
    read_bps real,
    write_bps real,
    threads integer,
    uptime_seconds integer,
    primary key (server_id, at)
  );
  create index if not exists server_metrics_at on server_metrics(at);

  create table if not exists shares (
    id integer primary key autoincrement,
    name text not null unique,
    host_path text not null unique,
    description text not null default '',
    created text not null
  );

  create table if not exists share_mounts (
    id integer primary key autoincrement,
    server_id integer not null references servers(id),
    share_id integer not null references shares(id),
    subpath text not null default '',
    mount_point text not null,
    readonly integer not null default 1,
    mount_tag text not null,
    app_folder text not null default '',
    created text not null,
    unique (server_id, mount_point),
    unique (server_id, mount_tag)
  );
  
  -- A block volume attaches to a server as a virtio disk; this mapping tells
  -- the guest mount service which app folder it backs. The volume must be
  -- attached to the same server and can be mapped to one folder at a time.
  create table if not exists volume_mounts (
    id integer primary key autoincrement,
    server_id integer not null references servers(id),
    volume_id integer not null references volumes(id),
    app_folder text not null default '',
    mount_point text not null,
    readonly integer not null default 0,
    created text not null,
    unique (server_id, mount_point),
    unique (volume_id)
  );

  create table if not exists server_routes (
    id integer primary key autoincrement,
    server_id integer not null references servers(id),
    hostname text not null,
    path_prefix text not null default '/',
    target_port integer not null default 80,
    host_port integer not null,
    priority integer not null default 1000,
    enabled integer not null default 1,
    created text not null,
    updated text not null,
    unique (hostname, path_prefix)
  );

  create table if not exists server_type_overrides (
    type_id integer primary key,
    data text not null,
    updated text not null
  );

  -- Edge web traffic, one row per request the Traefik access log reported.
  -- server_id is resolved from the router name (cj-server-14) at ingest,
  -- which is what makes the Analytics tab filterable by virtual server. No raw
  -- IP, user agent or cookie is stored: visitor is a salted hash and the
  -- line itself is only kept as its SHA-256, for idempotent re-reads.
  create table if not exists traffic_events (
    id integer primary key autoincrement,
    at integer not null,
    host text not null,
    path text not null,
    method text not null,
    status integer not null default 0,
    bytes integer not null default 0,
    duration_ms integer not null default 0,
    visitor text not null,
    device text not null default 'desktop',
    bot integer not null default 0,
    pageview integer not null default 0,
    source text not null default 'direct',
    referrer_host text not null default '',
    server_id integer,
    response_kind text not null default '',
    threat text not null default '',
    threat_category text not null default '',
    severity text not null default '',
    effective integer not null default 0,
    blocked integer not null default 0,
    guard_rule_id integer,
    threat_scanned integer not null default 0,
    country text not null default '',
    country_scanned integer not null default 0,
    client_ip text not null default '',
    client_ip_scanned integer not null default 0,
    dedupe text not null unique
  );
  create index if not exists traffic_events_at on traffic_events(at);
  create index if not exists traffic_events_server_at on traffic_events(server_id, at);
  create index if not exists traffic_events_host_at on traffic_events(host, at);

  -- Per-server security posture. mode=off means classify only (the Analytics
  -- threat view still works); observe means count what would be blocked;
  -- block means build guard routers for the enabled rules.
  create table if not exists server_security_settings (
    server_id integer primary key references servers(id) on delete cascade,
    mode text not null default 'observe',
    rate_limit text not null default '',
    updated text not null,
    updated_by text not null default 'admin'
  );

  -- Rules are data, compiled into Traefik routers by the controller. Baseline
  -- rows are seeded lazily per server; custom rows are operator-authored.
  create table if not exists server_security_rules (
    id integer primary key autoincrement,
    server_id integer not null references servers(id) on delete cascade,
    name text not null,
    source text not null default 'custom',
    baseline_id text,
    category text not null default 'custom',
    matcher_type text not null,
    matcher text not null,
    action text not null default 'observe',
    deny_status integer not null default 403,
    priority integer not null default 100,
    enabled integer not null default 1,
    note text not null default '',
    created text not null,
    updated text not null,
    created_by text not null default 'admin'
  );
  create unique index if not exists server_security_rules_baseline
    on server_security_rules(server_id, baseline_id) where baseline_id is not null;
  create index if not exists server_security_rules_server on server_security_rules(server_id, enabled);

  create table if not exists security_audit (
    id integer primary key autoincrement,
    at text not null,
    actor text not null default 'admin',
    action text not null,
    server_id integer,
    rule_id integer,
    before_json text not null default '{}',
    after_json text not null default '{}',
    reason text not null default ''
  );
  create index if not exists security_audit_at on security_audit(at);
  create index if not exists security_audit_server on security_audit(server_id, at);

  -- Security history outlives the 7-day traffic window. One row per hour,
  -- server and rule id (classifier id, or guard:<rule id> for a compiled
  -- guard), so counts survive even after raw traffic rows are pruned.
  create table if not exists security_hits_hourly (
    hour integer not null,
    server_id integer not null default 0,
    rule_id text not null,
    requests integer not null default 0,
    blocked integer not null default 0,
    effective integer not null default 0,
    first_at integer not null,
    last_at integer not null,
    primary key (hour, server_id, rule_id)
  );
  create index if not exists security_hits_hourly_hour on security_hits_hourly(hour);

  -- Edge honeypot. The plugin itself is stateless; the controller persists the
  -- settings needed to generate its middleware/callback routes and the
  -- callback events it reads from the collector's private admin endpoint.
  create table if not exists canary_settings (
    id integer primary key check (id = 1),
    enabled integer,
    mode text,
    callback_host text,
    collector_url text,
    token_ttl_seconds integer,
    updated text not null,
    updated_by text not null default 'admin'
  );

  create table if not exists canary_callbacks (
    id integer primary key autoincrement,
    received_at integer not null,
    trap text not null,
    request_id text not null,
    suspected_ai integer not null default 0,
    token_expires_at integer,
    token_expired integer not null default 0,
    source_ip text not null default '',
    forwarded_for text not null default '',
    user_agent text not null default '',
    referer text not null default '',
    accept text not null default '',
    accept_language text not null default '',
    dedupe text not null unique
  );
  create index if not exists canary_callbacks_received_at on canary_callbacks(received_at);
  create index if not exists canary_callbacks_trap on canary_callbacks(trap, received_at);

  -- Operator-edited trap response templates. Rows override the defaults from
  -- lib/canaryBuiltinDefaults.json and lib/canaryCatalog.mjs.
  create table if not exists canary_responses (
    trap text primary key,
    body text not null,
    agent_hint text not null default '',
    content_type text not null,
    updated text not null,
    updated_by text not null default 'admin'
  );

  -- Saved analytics filter queries. The context keeps the server/country/IP/
  -- range the query was written against so it can be reapplied as one view.
  create table if not exists saved_queries (
    id integer primary key autoincrement,
    name text not null unique,
    query text not null,
    context text not null default '{}',
    created text not null,
    updated text not null,
    created_by text not null default 'admin'
  );

  create table if not exists meta (
    key text primary key,
    value text not null
  );
`)
for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
  try { if (existsSync(file)) chmodSync(file, 0o600) } catch {}
}

const apiKeyColumns = db.prepare('pragma table_info(api_keys)').all().map((column) => column.name)
if (!apiKeyColumns.includes('role')) {
  db.exec("alter table api_keys add column role text not null default 'user'")
}

// The threat columns were added after the first analytics release. Existing
// databases get them without losing history; the classifier backfills the rows
// in the background on the next start.
const trafficColumns = db.prepare('pragma table_info(traffic_events)').all().map((column) => column.name)
for (const [name, definition] of [
  ['response_kind', "text not null default ''"],
  ['threat', "text not null default ''"],
  ['threat_category', "text not null default ''"],
  ['severity', "text not null default ''"],
  ['effective', 'integer not null default 0'],
  ['blocked', 'integer not null default 0'],
  ['guard_rule_id', 'integer'],
  ['threat_scanned', 'integer not null default 0'],
  ['country', "text not null default ''"],
  ['country_scanned', 'integer not null default 0'],
  ['client_ip', "text not null default ''"],
  ['client_ip_scanned', 'integer not null default 0'],
  ['origin_status', 'integer not null default 0'],
  ['canary', "text not null default ''"],
]) {
  if (!trafficColumns.includes(name)) db.exec(`alter table traffic_events add column ${name} ${definition}`)
}
db.exec('create index if not exists traffic_events_threat_at on traffic_events(threat, at)')
db.exec('create index if not exists traffic_events_country_at on traffic_events(country, at)')
db.exec('create index if not exists traffic_events_client_ip_at on traffic_events(client_ip, at)')
db.exec('create index if not exists traffic_events_canary_at on traffic_events(canary, at)')

const shareMountColumns = db.prepare('pragma table_info(share_mounts)').all().map((column) => column.name)
if (!shareMountColumns.includes('app_folder')) {
  db.exec("alter table share_mounts add column app_folder text not null default ''")
}

const serverColumns = db.prepare('pragma table_info(servers)').all().map((column) => column.name)
if (!serverColumns.includes('ssh_public')) {
  db.exec('alter table servers add column ssh_public integer not null default 0')
}
// owner_key_id records which user-role API key created a resource (creator
// attribution and the legacy ownership backfill). Server authorization now
// uses the api_key_servers links below; volumes keep creator ownership. The
// installation token (id 0) and admin keys keep the operator view.
if (!serverColumns.includes('owner_key_id')) {
  db.exec('alter table servers add column owner_key_id integer not null default 0')
}
db.exec('create index if not exists servers_owner on servers(owner_key_id)')

const volumeColumns = db.prepare('pragma table_info(volumes)').all().map((column) => column.name)
if (!volumeColumns.includes('owner_key_id')) {
  db.exec('alter table volumes add column owner_key_id integer not null default 0')
}
db.exec('create index if not exists volumes_owner on volumes(owner_key_id)')

// Existing databases predate ownership. Before the boundary existed, every API
// key could see every resource, so the only key that managed them is the one
// user-role key left active by the upgrade. Claim pre-existing owner-less rows
// for it instead of making them disappear from that client. A deployment with
// several user keys can choose the owner with CJ_LEGACY_OWNER_KEY (id or name).
// The marker keeps resources an operator creates later operator-owned.
const ownerBackfill = db.prepare("select value from meta where key = 'owner_backfill_v1'").get()
if (!ownerBackfill) {
  const userKeys = db
    .prepare("select id, name from api_keys where revoked_at is null and role = 'user' order by id")
    .all()
  const requested = String(process.env.CJ_LEGACY_OWNER_KEY || '').trim()
  let legacyOwner = null
  const legacyResources =
    db.prepare('select count(*) as n from servers where owner_key_id = 0').get().n +
    db.prepare('select count(*) as n from volumes where owner_key_id = 0').get().n
  if (requested) {
    legacyOwner = userKeys.find((key) => String(key.id) === requested || key.name === requested) || null
    if (!legacyOwner) {
      console.warn(`[owner] CJ_LEGACY_OWNER_KEY=${requested} does not match an active user-role API key`)
    }
  } else if (userKeys.length === 1) {
    legacyOwner = userKeys[0]
  } else if (userKeys.length > 1) {
    console.warn('[owner] several active user-role API keys exist; set CJ_LEGACY_OWNER_KEY to claim pre-existing resources')
  }
  if (legacyOwner) {
    const serverChanges = db
      .prepare('update servers set owner_key_id = ? where owner_key_id = 0')
      .run(legacyOwner.id).changes
    const volumeChanges = db
      .prepare('update volumes set owner_key_id = ? where owner_key_id = 0')
      .run(legacyOwner.id).changes
    console.log(
      `[owner] assigned pre-existing resources to API key ${legacyOwner.id} (${legacyOwner.name}): ${serverChanges} server(s), ${volumeChanges} volume(s)`
    )
    // Those resources need links even if an earlier start wrote the link
    // migration marker before the owner was known.
    db.prepare("delete from meta where key = 'api_key_servers_v1'").run()
  }
  // With several user keys and no explicit choice the claim is unresolved:
  // leave the marker out so a later start with CJ_LEGACY_OWNER_KEY can claim
  // the legacy rows instead of silently locking them to the operator.
  if (!(userKeys.length > 1 && !requested && legacyResources > 0)) {
    db.prepare(
      "insert into meta (key, value) values ('owner_backfill_v1', '1') on conflict(key) do update set value = excluded.value"
    ).run()
  }
}

// The link table is newer than ownership. A user key that owned pre-existing
// servers keeps reaching them through one link per server; write keys keep the
// broad set they had, read-only keys get read. The marker keeps a later
// operator unlink from being undone by the next start. If the ownership claim
// is still unresolved (several keys and no CJ_LEGACY_OWNER_KEY), wait for it:
// the links must follow the owner the operator eventually selects.
const ownerBackfillResolved = Boolean(
  db.prepare("select value from meta where key = 'owner_backfill_v1'").get()
)
const linkBackfill = db.prepare("select value from meta where key = 'api_key_servers_v1'").get()
if (!linkBackfill && ownerBackfillResolved) {
  // now() is declared below; this migration runs while the module initializes.
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const owned = db
    .prepare(
      `select s.id as server_id, k.id as key_id, k.scope as scope
         from servers s
         join api_keys k on k.id = s.owner_key_id
        where s.owner_key_id > 0`
    )
    .all()
  const insertLink = db.prepare(
    `insert or ignore into api_key_servers
       (api_key_id, server_id, can_read, can_restart, can_shutdown, can_delete, created, updated)
     values (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const row of owned) {
    const read = 1
    const write = String(row.scope) === 'read' ? 0 : 1
    insertLink.run(row.key_id, row.server_id, read, write, write, write, at, at)
  }
  db.prepare(
    "insert into meta (key, value) values ('api_key_servers_v1', '1') on conflict(key) do update set value = excluded.value"
  ).run()
}

// SSH keys gained labels after the first release; the console and the
// Hetzner-compatible API both expose them.
const sshKeyColumns = db.prepare('pragma table_info(ssh_keys)').all().map((column) => column.name)
if (!sshKeyColumns.includes('labels')) {
  db.exec("alter table ssh_keys add column labels text not null default '{}'")
}
for (const [name, definition] of [
  ['app_id', 'text'],
  ['app_name', 'text'],
  ['app_source', 'text'],
  ['app_definition', 'text'],
  ['app_env', 'text'],
]) {
  if (!serverColumns.includes(name)) db.exec(`alter table servers add column ${name} ${definition}`)
}

// App metadata and repository provenance were added after the first catalog
// release. Existing databases get the columns without touching their
// operator-owned rows.
const appColumns = db.prepare('pragma table_info(apps)').all().map((column) => column.name)
for (const [name, definition] of [
  ['tags', "text not null default '[]'"],
  ['logo_url', "text not null default ''"],
  ['env', "text not null default '{}'"],
  ['folders', "text not null default '[]'"],
  ['version', "text not null default ''"],
  ['source', "text not null default ''"],
  ['source_path', "text not null default ''"],
  ['migrations', "text not null default '[]'"],
  ['source_hash', "text not null default ''"],
]) {
  if (!appColumns.includes(name)) db.exec(`alter table apps add column ${name} ${definition}`)
}

// Guest memory is measured inside the VM (qemu-guest-agent), not on the host:
// QEMU's resident size includes page cache and looks like "100% used" even when
// the guest has gigabytes available. The columns are nullable on purpose: an
// old sample, or a machine whose agent is down, must stay `null`, never zero.
const metricColumns = db.prepare('pragma table_info(server_metrics)').all().map((column) => column.name)
for (const [name, type] of [
  ['guest_memory_used_mb', 'real'],
  ['guest_memory_free_mb', 'real'],
  ['guest_memory_available_mb', 'real'],
  ['guest_memory_total_mb', 'real'],
  ['guest_memory_cache_mb', 'real'],
  ['guest_memory_percent', 'real'],
  ['guest_memory_available_percent', 'real'],
  ['guest_cpu_percent', 'real'],
  ['guest_cpu_user_percent', 'real'],
  ['guest_cpu_system_percent', 'real'],
  ['guest_cpu_irq_percent', 'real'],
  ['guest_cpu_iowait_percent', 'real'],
  ['guest_cpu_steal_percent', 'real'],
  ['guest_cpu_idle_percent', 'real'],
]) {
  if (!metricColumns.includes(name)) db.exec(`alter table server_metrics add column ${name} ${type}`)
}

export const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
export const iso = (date = new Date()) => date.toISOString().replace(/\.\d{3}Z$/, 'Z')
export const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function readTokenFile() {
  const file = path.join(DATA_DIR, 'token')
  if (!existsSync(file)) return null
  const token = readFileSync(file, 'utf8').trim()
  return token || null
}

function writeTokenFile(token) {
  writeFileSync(path.join(DATA_DIR, 'token'), `${token}\n`, { mode: 0o600 })
}

function newToken() {
  return `cj_${randomBytes(32).toString('base64url')}`
}

export const TOKEN = (() => {
  const fromEnv = String(process.env.CJ_CLOUD_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  const existing = readTokenFile()
  if (existing) return existing
  const token = newToken()
  writeTokenFile(token)
  return token
})()

const project = db.prepare('select * from projects where id = 1').get()
if (!project) {
  db.prepare('insert into projects (id, name, token_hash, token_prefix, created) values (1, ?, ?, ?, ?)').run(
    'default',
    sha256(TOKEN),
    TOKEN.slice(0, 10),
    now()
  )
} else if (project.token_hash !== sha256(TOKEN)) {
  // CJ_CLOUD_TOKEN was changed: rotate the stored hash, keep the project.
  db.prepare('update projects set token_hash = ?, token_prefix = ? where id = 1').run(
    sha256(TOKEN),
    TOKEN.slice(0, 10)
  )
}

export const PROJECT_ID = 1

export function authenticateRequest(header) {
  if (!header || !header.startsWith('Bearer ')) return null
  const token = header.slice('Bearer '.length).trim()
  if (!token.startsWith('cj_')) return null
  const hash = sha256(token)
  const project = db.prepare('select token_hash from projects where id = 1').get()
  if (project && project.token_hash === hash) {
    return { kind: 'project', id: 0, name: 'project token', scope: 'write', role: 'admin' }
  }
  const row = db.prepare('select * from api_keys where token_hash = ? and revoked_at is null').get(hash)
  if (!row) return null
  // `last_used_at` is for operators: one write per minute is
  // enough to answer "is this key still in use?" without a write per request.
  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0
  if (!Number.isFinite(lastUsed) || Date.now() - lastUsed > 60 * 1000) {
    db.prepare('update api_keys set last_used_at = ? where id = ?').run(now(), row.id)
  }
  return {
    kind: 'api_key',
    id: row.id,
    name: row.name,
    scope: row.scope === 'read' ? 'read' : 'write',
    role: row.role === 'admin' ? 'admin' : 'user',
  }
}

// Kept for callers that only need a yes/no answer (and for scripts importing
// the old helper). New code should use authenticateRequest to see the scope.
export function authenticate(header) {
  return Boolean(authenticateRequest(header))
}

export function apiKeyScope(value) {
  return String(value || '').toLowerCase() === 'read' ? 'read' : 'write'
}

export function apiKeyRole(value) {
  return String(value || '').toLowerCase() === 'admin' ? 'admin' : 'user'
}

export function createApiKey({ name, scope = 'write', role = 'user', projectId = PROJECT_ID } = {}) {
  const token = newToken()
  const at = now()
  const info = db
    .prepare(
      `insert into api_keys (project_id, name, token_hash, token_prefix, scope, role, created)
       values (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(projectId, String(name), sha256(token), token.slice(0, 12), apiKeyScope(scope), apiKeyRole(role), at)
  const row = db.prepare('select * from api_keys where id = ?').get(Number(info.lastInsertRowid))
  return { row, token }
}

export function listApiKeys(projectId = PROJECT_ID) {
  return db.prepare('select * from api_keys where project_id = ? order by id desc').all(projectId)
}

export function revokeApiKey(id, projectId = PROJECT_ID) {
  const row = db.prepare('select * from api_keys where id = ? and project_id = ?').get(Number(id), projectId)
  if (!row) return null
  if (!row.revoked_at) {
    db.prepare('update api_keys set revoked_at = ? where id = ?').run(now(), row.id)
  }
  return db.prepare('select * from api_keys where id = ?').get(row.id)
}

export function transaction(fn) {
  db.exec('begin immediate')
  try {
    const result = fn()
    db.exec('commit')
    return result
  } catch (error) {
    db.exec('rollback')
    throw error
  }
}

export function getMeta(key) {
  return db.prepare('select value from meta where key = ?').get(key)?.value
}

export function setMeta(key, value) {
  db.prepare('insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(
    key,
    String(value)
  )
}
