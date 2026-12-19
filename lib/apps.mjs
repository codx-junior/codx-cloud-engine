// Application catalog.
//
// An "app" is the Hetzner-Cloud-style deployment preset: it names a service the
// server should run (WordPress, codx-junior, DeepSeek Harness, ...) and carries
// the cloud-init installer that turns a fresh image into that service.
//
// Apps are not templates. A template picks the machine (CPU/RAM/disk/image),
// an app picks what runs on it. A server may use both: the template supplies
// the server type, the app supplies the workload and the usage output.
//
// App definitions live in repositories that follow the codx-cloud-engine-apps
// format (app.json + install script + optional migrations). The apps table is
// the runtime cache/operator catalog: built-in rows are synchronised from the
// configured repositories, while operators can still edit, add and delete the
// rows in the console. A source hash detects local edits so a sync never
// silently overwrites them.
//
// The installer is shipped inside the NoCloud vendor-data, separate from the
// tenant's user-data, so it does not need to be requested by the caller and the
// 32 KiB user-data limit never truncates it. The script writes:
//
//   /var/lib/cj-app/state   running | done | failed
//   /var/lib/cj-app/usage   human-readable connection details
//   /var/lib/cj-app/install.log
//
// The control plane reads those files over qemu-guest-agent and keeps them in
// the server_app_deployments table, so the output survives reboots, restarts
// and even deletion of the server row.

import { createHash } from 'node:crypto'
import * as catalog from './catalog.mjs'
import { db, now } from './db.mjs'
import * as appRepos from './appRepos.mjs'

// Tags are lowercase identifiers: short, stable and safe to render as-is.
export function normaliseTags(value) {
  const source = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : []
  const seen = new Set()
  const tags = []
  for (const raw of source) {
    const tag = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9+#._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
    if (tags.length >= 8) break
  }
  return tags
}

function storedTags(value) {
  if (Array.isArray(value)) return normaliseTags(value)
  if (!value) return []
  try {
    return normaliseTags(JSON.parse(value))
  } catch {
    return normaliseTags(value)
  }
}

function storedMigrations(value) {
  if (Array.isArray(value)) return value
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function storedEnv(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (!value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function storedFolders(value) {
  if (Array.isArray(value)) {
    try {
      return appRepos.normaliseFolders(value)
    } catch {
      return []
    }
  }
  if (!value) return []
  try {
    return appRepos.normaliseFolders(JSON.parse(value))
  } catch {
    return []
  }
}

function appEnvDeclarations(app) {
  const value = app?.env
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const env = {}
  for (const [name, definition] of Object.entries(value)) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) continue
    env[name] = {
      description: String(definition.description || ''),
      default: String(definition.default ?? ''),
      required: Boolean(definition.required),
      secret: Boolean(definition.secret),
    }
  }
  return env
}

function envForHash(app) {
  const env = appEnvDeclarations(app)
  return Object.fromEntries(Object.keys(env).sort().map((name) => [name, env[name]]))
}

function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`
}

export const AI_ENV_NAMES = appRepos.RESERVED_AI_ENV
export const normaliseEnv = appRepos.normaliseEnv
export const normaliseFolders = appRepos.normaliseFolders

// Resolve the values a deployment receives from its app declaration and the
// values supplied by the caller. The search order is the contract documented in
// docs/ENV.md: deployment value, manifest default, empty string. Platform AI
// values are supplied by the caller as deployment values.
export function resolveAppEnv(app, supplied = {}) {
  const declarations = appEnvDeclarations(app)
  const input = storedEnv(supplied)
  const values = {}
  const missing = []
  for (const [name, definition] of Object.entries(declarations)) {
    const provided = typeof input[name] === 'string' ? input[name].trim() : ''
    const fallback = typeof definition.default === 'string' ? definition.default : ''
    const value = provided || fallback
    if ((definition.required || AI_ENV_NAMES.includes(name)) && !value) missing.push(name)
    values[name] = value
  }
  return { values, missing }
}

function appEnvValues(app, server = {}) {
  const stored = storedEnv(server?.app_env)
  return resolveAppEnv(app, stored).values
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// Every installer gets this preamble. It makes the log the single source of
// truth, records failures instead of silently leaving a half-installed app and
// frees port 80 from the landing page when the app owns the web front door.
function shellScript(app, server, body) {
  const prelude = app.port === 80
    ? 'systemctl disable --now cj-landing.service >/dev/null 2>&1 || true'
    : ': # this app does not take over port 80'
  const envLines = Object.entries(appEnvValues(app, server))
    .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
    .join('\n')
  return `#!/bin/bash
# cj-cloud app installer: ${app.id}
set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
APP_DIR=/var/lib/cj-app
STATE_FILE=$APP_DIR/state
USAGE_FILE=$APP_DIR/usage
LOG_FILE=$APP_DIR/install.log
CJ_HOSTNAME=${JSON.stringify(server.hostname || 'localhost')}
export CJ_APP_ID=${JSON.stringify(app.id)}
export CJ_APP_VERSION=${JSON.stringify(app.version || '')}
${envLines}
mkdir -p "$APP_DIR"
exec >>"$LOG_FILE" 2>&1
finish() {
  rc=$?
  if [ "$rc" -eq 0 ]; then
    printf 'done\\n' > "$STATE_FILE"
  else
    printf 'failed\\n' > "$STATE_FILE"
    echo "[cj-app] ${app.id} failed with exit code $rc"
  fi
}
trap finish EXIT
printf 'running\\n' > "$STATE_FILE"
echo "[cj-app] ${app.id} starting $(date -u +%FT%TZ)"
${prelude}
${body}
echo "[cj-app] ${app.id} finished $(date -u +%FT%TZ)"
`
}

function rowToApp(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description || '',
    image: row.image_name,
    port: row.port === null || row.port === undefined ? null : Number(row.port),
    defaults: { cpus: row.cpus, memory: row.memory, disk: row.disk },
    website: row.website || '',
    documentation: row.documentation || '',
    tags: storedTags(row.tags),
    logo_url: row.logo_url || '',
    env: storedEnv(row.env),
    folders: storedFolders(row.folders),
    script: row.script || '',
    version: row.version || '',
    source: row.source || '',
    source_path: row.source_path || '',
    migrations: storedMigrations(row.migrations),
    source_hash: row.source_hash || '',
    builtin: Boolean(row.builtin),
    created: row.created,
    updated: row.updated,
    deleted_at: row.deleted_at || null,
    deleted: Boolean(row.deleted_at),
  }
}

export function appJson(app) {
  return {
    id: app.id,
    name: app.name,
    category: app.category,
    description: app.description,
    image: { name: app.image },
    image_name: app.image,
    port: app.port ?? null,
    ports: app.port ? [app.port] : [],
    defaults: { ...app.defaults },
    recommended: { ...app.defaults },
    website: app.website || null,
    documentation: app.documentation || null,
    tags: Array.isArray(app.tags) ? [...app.tags] : [],
    logo_url: app.logo_url || null,
    env: appEnvDeclarations(app),
    folders: storedFolders(app.folders),
    version: app.version || null,
    builtin: Boolean(app.builtin),
    created: app.created || null,
    updated: app.updated || null,
    deleted: Boolean(app.deleted),
  }
}

// Admin detail projection: the installer script is what the editor loads. The
// public list deliberately omits it so every server response stays small.
export function appDetailJson(app) {
  return {
    ...appJson(app),
    script: app.script || '',
    source: app.source || null,
    source_path: app.source_path || null,
    source_hash: app.source_hash || null,
    migrations: Array.isArray(app.migrations) ? app.migrations : [],
  }
}

export function listApps({ includeDeleted = false } = {}) {
  const rows = db
    .prepare(`select * from apps ${includeDeleted ? '' : 'where deleted_at is null'} order by rowid`)
    .all()
  return rows.map(rowToApp)
}

// Find by id, exact name, or a name slug. Deleted apps are still found by
// default: servers, seed rewrites and deployment history must keep resolving
// them after an operator removes the app from the catalog.
export function findApp(value, { includeDeleted = true } = {}) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim().toLowerCase()
  const rows = db
    .prepare('select * from apps')
    .all()
    .filter((row) => includeDeleted || !row.deleted_at)
  const row =
    rows.find((item) => item.id.toLowerCase() === text) ||
    rows.find((item) => item.name.toLowerCase() === text) ||
    rows.find((item) => slugify(item.name) === text) ||
    null
  return rowToApp(row)
}

export function findActiveApp(value) {
  return findApp(value, { includeDeleted: false })
}

// The app definition a server was created with. Servers built from a git
// repository keep their own snapshot, so they never depend on a later catalog
// change, a deleted catalog row or the repository still being reachable.
export function appForServer(server) {
  if (!server) return null
  if (server.app_definition) {
    try {
      const parsed = JSON.parse(server.app_definition)
      if (parsed && typeof parsed === 'object' && parsed.id) return parsed
    } catch {
      // A malformed snapshot falls back to the catalog row.
    }
  }
  return server.app_id ? findApp(server.app_id) : null
}

export function appSnapshot(app) {
  if (!app) return null
  return JSON.stringify({
    id: app.id,
    name: app.name,
    category: app.category || 'Application',
    description: app.description || '',
    image: app.image,
    port: app.port ?? null,
    defaults: { ...(app.defaults || {}) },
    website: app.website || '',
    documentation: app.documentation || '',
    tags: normaliseTags(app.tags),
    logo_url: app.logo_url || '',
    env: appEnvDeclarations(app),
    folders: storedFolders(app.folders),
    script: app.script || '',
    version: app.version || '',
    source: app.source || '',
    source_path: app.source_path || '.',
    migrations: Array.isArray(app.migrations) ? app.migrations : [],
  })
}

export function appIdExists(id) {
  return Boolean(db.prepare('select 1 from apps where lower(id) = lower(?)').get(String(id || '')))
}

export function appNameConflict(name, excludeId = null) {
  const rows = db
    .prepare('select id from apps where lower(name) = lower(?) and deleted_at is null')
    .all(String(name || ''))
  return rows.some((row) => String(row.id) !== String(excludeId))
}

export function appUsage(id) {
  return (
    db
      .prepare('select count(*) as n from servers where app_id = ? and deleted_at is null')
      .get(String(id))?.n || 0
  )
}

export function createApp({
  id,
  name,
  category = 'Custom',
  description = '',
  image,
  port = null,
  defaults = {},
  website = '',
  documentation = '',
  tags = [],
  logo_url = '',
  env = {},
  folders = [],
  script = '',
  version = '',
  source = '',
  source_path = '',
  migrations = [],
  source_hash = '',
  builtin = false,
}) {
  const at = now()
  db.prepare(
    `insert into apps
       (id, name, category, description, image_name, port, cpus, memory, disk, website, documentation, tags, logo_url, env, folders, script,
        version, source, source_path, migrations, source_hash, builtin, created, updated)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(id),
    String(name),
    String(category || 'Custom'),
    String(description || ''),
    String(image),
    port === null || port === undefined || port === '' ? null : Number(port),
    Number(defaults.cpus),
    Number(defaults.memory),
    Number(defaults.disk),
    String(website || ''),
    String(documentation || ''),
    JSON.stringify(normaliseTags(tags)),
    String(logo_url || ''),
    JSON.stringify(appEnvDeclarations({ env })),
    JSON.stringify(normaliseFolders(folders)),
    String(script || ''),
    String(version || ''),
    String(source || ''),
    String(source_path || ''),
    JSON.stringify(Array.isArray(migrations) ? migrations : []),
    String(source_hash || ''),
    builtin ? 1 : 0,
    at,
    at
  )
  return findApp(id, { includeDeleted: true })
}

export function updateApp(
  id,
  {
    name,
    category = 'Custom',
    description = '',
    image,
    port = null,
    defaults = {},
    website = '',
    documentation = '',
    tags = [],
    logo_url = '',
    env = {},
    folders = [],
    script = '',
  }
) {
  const at = now()
  const info = db
    .prepare(
      `update apps
          set name = ?, category = ?, description = ?, image_name = ?, port = ?, cpus = ?, memory = ?, disk = ?,
              website = ?, documentation = ?, tags = ?, logo_url = ?, env = ?, folders = ?, script = ?, updated = ?
        where id = ? and deleted_at is null`
    )
    .run(
      String(name),
      String(category || 'Custom'),
      String(description || ''),
      String(image),
      port === null || port === undefined || port === '' ? null : Number(port),
      Number(defaults.cpus),
      Number(defaults.memory),
      Number(defaults.disk),
      String(website || ''),
      String(documentation || ''),
      JSON.stringify(normaliseTags(tags)),
      String(logo_url || ''),
      JSON.stringify(appEnvDeclarations({ env })),
      JSON.stringify(normaliseFolders(folders)),
      String(script || ''),
      at,
      String(id)
    )
  if (!info.changes) return null
  return findApp(id, { includeDeleted: true })
}

export function deleteApp(id) {
  const at = now()
  const info = db
    .prepare('update apps set deleted_at = ?, updated = ? where id = ? and deleted_at is null')
    .run(at, at, String(id))
  if (!info.changes) return null
  return findApp(id, { includeDeleted: true })
}

export function installScript(app, server = {}) {
  return shellScript(app, server, app.script)
}

// The entries appended to the NoCloud vendor-data. Keeping this as data (not a
// rendered YAML string) lets the seed writer stay the only YAML emitter.
export function appCloudInit(app, server = {}) {
  const script = installScript(app, server)
  return {
    file: {
      path: '/usr/local/sbin/cj-app-install',
      permissions: '0755',
      encoding: 'b64',
      content: Buffer.from(script).toString('base64'),
    },
    run: ['/usr/local/sbin/cj-app-install'],
    script,
  }
}

// A stable fingerprint of the app's installable definition. It includes the
// version and migrations, so a repository release changes it, while local
// operator edits also change it (which is how sync detects drift).
export function appContentHash(app) {
  const defaults = app.defaults || {}
  const migrations = (Array.isArray(app.migrations) ? app.migrations : []).map((entry) => ({
    from: String(entry.from || ''),
    to: String(entry.to || ''),
    path: String(entry.path || entry.script_path || ''),
    script: String(entry.script || '').replace(/\s+$/, ''),
    description: String(entry.description || ''),
  }))
  const payload = {
    id: app.id,
    version: app.version || '',
    name: app.name,
    category: app.category || '',
    description: app.description || '',
    image: app.image,
    port: app.port ?? null,
    defaults: {
      cpus: Number(defaults.cpus),
      memory: Number(defaults.memory),
      disk: Number(defaults.disk),
    },
    website: app.website || '',
    documentation: app.documentation || '',
    tags: normaliseTags(app.tags),
    logo_url: app.logo_url || '',
    folders: storedFolders(app.folders),
    script: String(app.script || '').replace(/\s+$/, ''),
    migrations,
  }
  const env = envForHash(app)
  if (Object.keys(env).length) payload.env = env
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function remoteGitLocation(location) {
  return /^(?:https?|ssh|git):\/\//i.test(location) || /^[^/\s]+@[^/\s]+:.+/.test(location)
}

// Resolve one app definition from an app repository without writing to the
// catalog. Operators can create a catalog app from it (importRepoApp) and the
// public API can deploy a server from a repository URL (POST /v1/servers with
// app_source). `app` selects an entry when the repository contains several.
export function resolveRepoApp(spec, { app = '', refresh = true, remoteOnly = false } = {}) {
  const raw = String(spec || '').trim()
  if (!raw) throw new Error('app repository source is required')
  if (remoteOnly) {
    const parsed = appRepos.parseAppSource(raw)
    if (!parsed.remote || !remoteGitLocation(parsed.location)) {
      throw new Error('app_source must be a git repository URL (https://, ssh:// or git@…)')
    }
  }
  const loaded = appRepos.loadAppRepository(raw, { refresh })
  const apps = loaded.apps.map((item) => ({
    ...item,
    category: item.category || 'Application',
    tags: normaliseTags(item.tags),
    source: loaded.source.raw,
    source_path: item.source_path || '.',
    migrations: Array.isArray(item.migrations) ? item.migrations : [],
    builtin: true,
  }))
  if (!apps.length) {
    const problem = loaded.errors[0]?.error
    throw new Error(problem ? `no valid app in ${raw}: ${problem}` : `no app.json found in ${raw}`)
  }
  const wanted = String(app || '').trim().toLowerCase()
  let selected = null
  if (wanted) {
    selected =
      apps.find((item) => item.id.toLowerCase() === wanted) ||
      apps.find((item) => item.name.toLowerCase() === wanted) ||
      apps.find((item) => slugify(item.name) === wanted) ||
      null
    if (!selected) {
      throw new Error(
        `app "${app}" is not in ${raw}; available: ${apps.map((item) => item.id).join(', ')}`
      )
    }
  } else if (apps.length === 1) {
    selected = apps[0]
  } else {
    throw new Error(
      `${raw} contains several apps (${apps.map((item) => item.id).join(', ')}); choose one with app`
    )
  }
  selected.source_hash = appContentHash(selected)
  return { app: selected, source: loaded.source, warning: loaded.warning, errors: loaded.errors }
}

// Create a catalog app from a repository source. The definition is a snapshot:
// the repository is not registered as a sync source, so future repository
// updates do not overwrite operator edits. Use the App repositories surface
// when the catalog should follow a repository over time.
export function importRepoApp(spec, { app = '', refresh = true } = {}) {
  const resolved = resolveRepoApp(spec, { app, refresh })
  const incoming = resolved.app
  if (!catalog.findImage(incoming.image)) {
    throw new Error(`unknown image "${incoming.image}"; use one from /v1/images`)
  }
  if (appIdExists(incoming.id)) {
    throw new Error(`an app with id "${incoming.id}" already exists; choose another app or id`)
  }
  if (appNameConflict(incoming.name)) {
    throw new Error(`an app named "${incoming.name}" already exists`)
  }
  const created = createApp({
    ...incoming,
    builtin: true,
    source: resolved.source.raw,
    source_path: incoming.source_path || '.',
    source_hash: incoming.source_hash || appContentHash(incoming),
  })
  return { app: created, source: resolved.source, warning: resolved.warning }
}

function saveRepoApp(id, app) {
  const at = now()
  db.prepare(
    `update apps
        set name = ?, category = ?, description = ?, image_name = ?, port = ?, cpus = ?, memory = ?, disk = ?,
            website = ?, documentation = ?, tags = ?, logo_url = ?, env = ?, folders = ?, script = ?, version = ?, source = ?,
            source_path = ?, migrations = ?, source_hash = ?, builtin = 1, updated = ?
      where id = ?`
  ).run(
    String(app.name),
    String(app.category || 'Application'),
    String(app.description || ''),
    String(app.image),
    app.port === null || app.port === undefined || app.port === '' ? null : Number(app.port),
    Number(app.defaults.cpus),
    Number(app.defaults.memory),
    Number(app.defaults.disk),
    String(app.website || ''),
    String(app.documentation || ''),
    JSON.stringify(normaliseTags(app.tags)),
    String(app.logo_url || ''),
    JSON.stringify(appEnvDeclarations(app)),
    JSON.stringify(storedFolders(app.folders)),
    String(app.script || ''),
    String(app.version || ''),
    String(app.source || ''),
    String(app.source_path || ''),
    JSON.stringify(Array.isArray(app.migrations) ? app.migrations : []),
    String(app.source_hash || ''),
    at,
    String(id)
  )
  return findApp(id, { includeDeleted: true })
}

const OFFICIAL_REPO_LABEL = 'Official apps'

function officialRepoSpec() {
  const override = String(process.env.CJ_APP_OFFICIAL_REPO || '').trim()
  return override || appRepos.APP_REPO_DEFAULT
}

function envRepoSpecs() {
  const raw = process.env.CJ_APP_REPOS
  if (raw === undefined) return []
  const value = String(raw).trim()
  if (!value || /^(off|none|false|0)$/i.test(value)) return []
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function ensureEnvRepoRows() {
  const at = now()
  const official = officialRepoSpec()

  // The official repository is always installed and has exactly one protected
  // row. Changing CJ_APP_OFFICIAL_REPO (mirrors/tests) replaces the old
  // official location instead of keeping both.
  for (const row of db.prepare("select id, spec from app_repos where origin = 'official'").all()) {
    if (row.spec !== official) db.prepare('delete from app_repos where id = ?').run(row.id)
  }
  const existingOfficial = db.prepare('select * from app_repos where spec = ?').get(official)
  if (existingOfficial) {
    db.prepare(
      `update app_repos
          set origin = 'official', label = case when label = '' then ? else label end, updated = ?
        where id = ?`
    ).run(OFFICIAL_REPO_LABEL, at, existingOfficial.id)
  } else {
    db.prepare(
      "insert into app_repos (spec, origin, label, created, updated) values (?, 'official', ?, ?, ?)"
    ).run(official, OFFICIAL_REPO_LABEL, at, at)
  }

  // CJ_APP_REPOS only adds custom sources. Listing the official URL there is
  // harmless and never creates a second copy of it.
  const wanted = envRepoSpecs().filter((spec) => spec !== official)
  const wantedSet = new Set(wanted)
  for (const row of db.prepare("select id, spec from app_repos where origin = 'env'").all()) {
    if (!wantedSet.has(row.spec)) db.prepare('delete from app_repos where id = ?').run(row.id)
  }
  const insert = db.prepare(
    "insert or ignore into app_repos (spec, origin, label, created, updated) values (?, 'env', '', ?, ?)"
  )
  for (const spec of wanted) insert.run(spec, at, at)
}

export function listAppRepos() {
  const official = officialRepoSpec()
  return db
    .prepare(
      "select * from app_repos order by case when origin = 'official' then 0 else 1 end, id"
    )
    .all()
    .map((row) => {
      let parsed = null
      let parseError = ''
      try {
        parsed = appRepos.parseAppSource(row.spec)
      } catch (error) {
        parseError = error.message
      }
      return {
        id: row.id,
        spec: row.spec,
        origin: row.origin,
        label: row.label || '',
        location: parsed?.location || null,
        remote: parsed?.remote ?? null,
        ref: parsed?.ref || null,
        subpath: parsed?.subpath || null,
        last_sync: row.last_sync || null,
        last_error: row.last_error || '',
        apps_count: row.apps_count || 0,
        created: row.created,
        updated: row.updated,
        parse_error: parseError || null,
        protected: row.origin === 'official' || row.spec === official,
      }
    })
}

export function addAppRepo({ spec, label = '' } = {}) {
  const value = String(spec || '').trim()
  if (!value) throw new Error('source is required')
  appRepos.parseAppSource(value)
  const existing = db.prepare('select * from app_repos where spec = ?').get(value)
  if (existing) {
    if (label && label !== existing.label) {
      db.prepare('update app_repos set label = ?, updated = ? where id = ?').run(
        String(label).trim(),
        now(),
        existing.id
      )
    }
    return db.prepare('select * from app_repos where id = ?').get(existing.id)
  }
  const at = now()
  const info = db
    .prepare("insert into app_repos (spec, origin, label, created, updated) values (?, 'admin', ?, ?, ?)")
    .run(value, String(label || '').trim(), at, at)
  return db.prepare('select * from app_repos where id = ?').get(Number(info.lastInsertRowid))
}

export function removeAppRepo(id) {
  const row = db.prepare('select * from app_repos where id = ?').get(Number(id))
  if (!row) return null
  if (row.origin === 'official' || row.spec === officialRepoSpec()) {
    const error = new Error('the official app repository cannot be removed')
    error.code = 'protected'
    throw error
  }
  db.prepare('delete from app_repos where id = ?').run(Number(id))
  return row
}

function upsertRepoApp(sourceRow, incoming, { update, force }) {
  const existing = findApp(incoming.id, { includeDeleted: true })
  if (!existing) {
    if (appNameConflict(incoming.name)) {
      throw new Error(`name "${incoming.name}" is already used by another app`)
    }
    createApp({ ...incoming, builtin: true })
    return { status: 'created' }
  }
  if (existing.deleted) return { status: 'skipped', reason: 'deleted in the local catalog' }
  if (existing.source && existing.source !== sourceRow.spec) {
    throw new Error(`app id belongs to repository ${existing.source}`)
  }
  const existingHash = appContentHash(existing)
  if (existing.source === sourceRow.spec) {
    if (existingHash === incoming.source_hash) return { status: 'unchanged' }
    if (existingHash !== existing.source_hash && !force) {
      return { status: 'skipped', reason: 'local edits; use force to overwrite' }
    }
    if (!update && !force) return { status: 'skipped', reason: 'update disabled' }
    if (appNameConflict(incoming.name, existing.id)) {
      throw new Error(`name "${incoming.name}" is already used by another app`)
    }
    saveRepoApp(existing.id, incoming)
    return { status: 'updated' }
  }
  // A row seeded before repositories existed (or an operator-created row).
  // Adopt it silently only when its installable definition is identical.
  const comparable = existing.version ? existing : { ...existing, version: incoming.version }
  if (appContentHash(comparable) === incoming.source_hash) {
    if (appNameConflict(incoming.name, existing.id)) {
      throw new Error(`name "${incoming.name}" is already used by another app`)
    }
    saveRepoApp(existing.id, incoming)
    return { status: 'adopted' }
  }
  if (!force) return { status: 'skipped', reason: 'local definition differs; use force to overwrite' }
  if (appNameConflict(incoming.name, existing.id)) {
    throw new Error(`name "${incoming.name}" is already used by another app`)
  }
  saveRepoApp(existing.id, incoming)
  return { status: 'updated' }
}

// Synchronise every configured repository into the apps table. A repository
// app with no local edits follows its source automatically; local edits are
// preserved unless the caller passes force. Deleted rows stay deleted.
export function syncAppRepos({ refresh = true, update = true, force = false } = {}) {
  ensureEnvRepoRows()
  const rows = db
    .prepare("select * from app_repos order by case when origin = 'official' then 0 else 1 end, id")
    .all()
  const report = {
    at: now(),
    sources: [],
    totals: { created: 0, updated: 0, adopted: 0, unchanged: 0, skipped: 0, errors: 0 },
  }
  const seen = new Map()
  for (const row of rows) {
    const sourceReport = {
      id: row.id,
      spec: row.spec,
      label: row.label || '',
      warning: '',
      created: [],
      updated: [],
      adopted: [],
      unchanged: [],
      skipped: [],
      errors: [],
    }
    let loaded
    try {
      loaded = appRepos.loadAppRepository(row.spec, { refresh })
    } catch (error) {
      sourceReport.errors.push({ app: '*', error: error.message })
      db.prepare('update app_repos set last_sync = ?, last_error = ?, updated = ? where id = ?').run(
        now(),
        error.message.slice(0, 4000),
        now(),
        row.id
      )
      report.totals.errors += 1
      report.sources.push(sourceReport)
      continue
    }
    sourceReport.warning = loaded.warning || ''
    for (const problem of loaded.errors) {
      sourceReport.errors.push({ app: problem.path, error: problem.error })
    }
    for (const app of loaded.apps) {
      try {
        if (!catalog.IMAGES.some((image) => image.name === app.image)) {
          throw new Error(`unknown image "${app.image}"; use one from /v1/images`)
        }
        const incoming = {
          ...app,
          category: app.category || 'Application',
          tags: normaliseTags(app.tags),
          builtin: true,
          source: row.spec,
          source_path: app.source_path || '.',
          migrations: Array.isArray(app.migrations) ? app.migrations : [],
        }
        incoming.source_hash = appContentHash(incoming)
        if (seen.has(incoming.id)) {
          throw new Error(
            seen.get(incoming.id) === row.spec
              ? 'duplicate app id in this repository'
              : `app id conflicts with repository ${seen.get(incoming.id)}`
          )
        }
        seen.set(incoming.id, row.spec)
        const outcome = upsertRepoApp(row, incoming, { update, force })
        if (outcome.status === 'skipped') {
          sourceReport.skipped.push({ app: incoming.id, reason: outcome.reason })
        } else {
          sourceReport[outcome.status].push(incoming.id)
        }
      } catch (error) {
        sourceReport.errors.push({ app: app.id || '?', error: error.message })
      }
    }
    const errorsText = sourceReport.errors
      .map((entry) => `${entry.app}: ${entry.error}`)
      .join('; ')
    db.prepare(
      'update app_repos set last_sync = ?, last_error = ?, apps_count = ?, updated = ? where id = ?'
    ).run(now(), errorsText.slice(0, 4000), loaded.apps.length, now(), row.id)
    for (const key of ['created', 'updated', 'adopted', 'unchanged']) {
      report.totals[key] += sourceReport[key].length
    }
    report.totals.skipped += sourceReport.skipped.length
    report.totals.errors += sourceReport.errors.length
    report.sources.push(sourceReport)
  }
  return report
}

// The DSH built-in moved from the hostname root to /dsh/. Databases seeded
// before that change still hold the old generated installer, and built-ins are
// operator-owned after seeding. Upgrade only the old unmodified shape (the
// root public URL plus the root nginx proxy): a customised installer is left
// alone so operator edits still win.
const LEGACY_DSH_DESCRIPTION =
  'DeepSeek Harness web UI behind nginx on port 80. DSH authenticates with its own process token and the usage output carries the tokenized launch URL.'
const MOUNTED_DSH_DESCRIPTION =
  'DeepSeek Harness web UI at /dsh behind nginx on port 80. DSH authenticates with its own process token and the usage output carries the tokenized launch URL.'

function dshAtMountPath(script) {
  let next = String(script || '')
  const publicUrl = /--public-url https:\/\/\$CJ_HOSTNAME\/(?!dsh\/)/
  const site = /  location \/ \{\n    proxy_pass http:\/\/127\.0\.0\.1:3080;\n([\s\S]*?)\n  \}\n/
  if (!publicUrl.test(next) || !site.test(next)) return null
  next = next.replace(publicUrl, '--public-url https://$CJ_HOSTNAME/dsh/')
  next = next.replace(site, (block, body) => {
    let mountedBody = body
    if (!/proxy_cookie_path/.test(mountedBody)) {
      const cookies =
        '    # DSH serves from the listener root; this mount is its /dsh/ prefix.\n    proxy_cookie_path / /dsh/;\n    proxy_cookie_flags ~.* secure;\n'
      const header = '    proxy_set_header Connection "upgrade";\n'
      mountedBody = mountedBody.includes(header)
        ? mountedBody.replace(header, `${header}${cookies}`)
        : `${mountedBody}\n${cookies.replace(/\n$/, '')}`
    }
    return `  location = /dsh {
    return 301 /dsh/$is_args$args;
  }
  location = / {
    return 302 /dsh/;
  }
  location /dsh/ {
    proxy_pass http://127.0.0.1:3080/;
${mountedBody}
  }
`
  })
  next = next.replace(
    /(cat > "\$USAGE_FILE" <<EOF\n)URL: https:\/\/\$CJ_HOSTNAME\/\n/,
    '$1URL: https://$CJ_HOSTNAME/dsh/\n'
  )
  return next === script ? null : next
}

function migrateDshMountPath() {
  const done = db.prepare("select value from meta where key = 'apps_dsh_mount_v1'").get()
  if (done) return
  const row = db
    .prepare("select description, script from apps where id = 'dsh' and builtin = 1 and deleted_at is null")
    .get()
  if (row) {
    const script = dshAtMountPath(row.script)
    if (script) {
      const description = row.description === LEGACY_DSH_DESCRIPTION ? MOUNTED_DSH_DESCRIPTION : row.description
      db.prepare('update apps set description = ?, script = ?, updated = ? where id = ?').run(
        description,
        script,
        now(),
        'dsh'
      )
    }
  }
  db.prepare("insert or replace into meta (key, value) values ('apps_dsh_mount_v1', '1')").run()
}

migrateDshMountPath()
