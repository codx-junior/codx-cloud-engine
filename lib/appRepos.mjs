// App repositories: load versioned app folders from a local directory or a git
// repository. The format is documented in codx-cloud-engine-apps and is
// deliberately data-only: the engine reads app.json plus shell files and never
// executes repository code while loading a source.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from './db.mjs'

export const APP_FORMAT = 1
export const APP_REPO_DEFAULT = 'https://github.com/codx-junior/codx-cloud-engine-apps.git'
export const APP_SCRIPT_LIMIT = 256 * 1024
const MANIFEST_LIMIT = 64 * 1024
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const ENV_FIELDS = ['description', 'default', 'required', 'secret']
export const RESERVED_AI_ENV = ['CODX_JUNIOR_AI_URL', 'CODX_JUNIOR_AI_KEY', 'CODX_JUNIOR_AI_MODEL']
const FOLDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const FOLDER_PATH_RE = /^\/[A-Za-z0-9._/-]+$/
const FOLDER_RESERVED_ROOTS = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/root', '/var', '/home']
const FOLDER_FIELDS = ['id', 'path', 'description']

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function remoteLocation(value) {
  return /^(?:https?|ssh|git|file):\/\//i.test(value) || /^[^/\s]+@[^/\s]+:.+/.test(value)
}

function cleanSubpath(value) {
  const raw = text(value).replace(/\\/g, '/').replace(/^\/+/, '')
  if (!raw) return ''
  const normal = path.posix.normalize(raw).replace(/\/+$/, '')
  if (!normal || normal === '.') return ''
  if (normal === '..' || normal.startsWith('../') || normal.startsWith('/')) {
    throw new Error('the app repository subpath must stay inside the repository')
  }
  return normal
}

// Source syntax:
//   /srv/apps                         local directory
//   /srv/apps/apps/dsh                local directory for one app
//   https://host/repo.git              remote repository (default branch)
//   https://host/repo.git#v1.2.0       remote branch, tag or commit
//   https://host/repo.git::apps/dsh    folder inside a remote repository
//   https://host/repo.git#main::apps/dsh
export function parseAppSource(value) {
  const raw = text(value)
  if (!raw) throw new Error('app repository source is empty')
  let head = raw
  let subpath = ''
  const separator = head.indexOf('::')
  if (separator >= 0) {
    subpath = head.slice(separator + 2)
    head = head.slice(0, separator).trim()
  }
  if (!head) throw new Error('app repository source has no location')
  let ref = ''
  if (remoteLocation(head)) {
    const fragment = head.indexOf('#')
    if (fragment >= 0) {
      ref = head.slice(fragment + 1).trim()
      head = head.slice(0, fragment).trim()
    }
  }
  if (!head) throw new Error('app repository source has no location')
  subpath = cleanSubpath(subpath)
  const remote = remoteLocation(head)
  const cacheKey = createHash('sha256').update(`${head}\n${ref}`).digest('hex').slice(0, 24)
  return { raw, location: head, ref, subpath, remote, cacheKey }
}

function git(args, { cwd = null } = {}) {
  const result = spawnSync(
    'git',
    [...(cwd ? ['-C', cwd] : []), '-c', 'core.hooksPath=/dev/null', ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeout: Math.max(5000, Number(process.env.CJ_APP_REPO_TIMEOUT_MS) || 120000),
      maxBuffer: 4 * 1024 * 1024,
    }
  )
  if (result.error) throw new Error(`git ${args[0]} could not run: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = text(result.stderr) || text(result.stdout) || `exit ${result.status}`
    throw new Error(`git ${args[0]} failed: ${detail}`)
  }
  return result
}

function ensureInside(base, candidate) {
  const realBase = fs.realpathSync(base)
  const realCandidate = fs.realpathSync(candidate)
  if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${path.sep}`)) {
    throw new Error(`${candidate} resolves outside ${base}`)
  }
  return realCandidate
}

function resolveLocalSource(source) {
  const base = path.resolve(source.location)
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
    throw new Error(`app repository directory not found: ${base}`)
  }
  const root = source.subpath ? path.resolve(base, source.subpath) : base
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`app repository folder not found: ${root}`)
  }
  return { root: ensureInside(base, root), warning: '' }
}

function resolveRemoteSource(source, { refresh = true, cacheRoot }) {
  const cacheDir = path.join(cacheRoot, source.cacheKey)
  const repoDir = path.join(cacheDir, 'repo')
  const cloned = fs.existsSync(path.join(repoDir, '.git'))
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 })
  if (!cloned) {
    if (fs.existsSync(cacheDir)) fs.rmSync(cacheDir, { recursive: true, force: true })
    git(['clone', '--depth', '1', '--no-tags', '--', source.location, repoDir])
    if (source.ref) {
      git(['fetch', '--depth', '1', '--no-tags', 'origin', source.ref], { cwd: repoDir })
      git(['checkout', '--detach', 'FETCH_HEAD'], { cwd: repoDir })
    }
  } else if (refresh) {
    try {
      git(['fetch', '--depth', '1', '--no-tags', 'origin'], { cwd: repoDir })
      if (source.ref) {
        git(['fetch', '--depth', '1', '--no-tags', 'origin', source.ref], { cwd: repoDir })
        git(['checkout', '--detach', 'FETCH_HEAD'], { cwd: repoDir })
      } else {
        git(['reset', '--hard', 'FETCH_HEAD'], { cwd: repoDir })
      }
      git(['clean', '-fdx'], { cwd: repoDir })
    } catch (error) {
      // A cached checkout is more useful than no catalog when the network is
      // down. Callers surface the warning in the sync report.
      const root = source.subpath ? path.resolve(repoDir, source.subpath) : repoDir
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw error
      return { root: ensureInside(repoDir, root), warning: error.message }
    }
  }
  const root = source.subpath ? path.resolve(repoDir, source.subpath) : repoDir
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`app repository folder not found in ${source.raw}: ${source.subpath}`)
  }
  return { root: ensureInside(repoDir, root), warning: '' }
}

export function resolveAppSource(value, { refresh = true, cacheRoot = path.join(DATA_DIR, 'app-repos') } = {}) {
  const source = typeof value === 'string' ? parseAppSource(value) : value
  const resolved = source.remote
    ? resolveRemoteSource(source, { refresh, cacheRoot })
    : resolveLocalSource(source)
  return { source, ...resolved }
}

function isDirectory(value) {
  try {
    return fs.lstatSync(value).isDirectory()
  } catch {
    return false
  }
}

function hasManifest(dir) {
  try {
    return fs.lstatSync(path.join(dir, 'app.json')).isFile()
  } catch {
    return false
  }
}

function childDirectories(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => !name.startsWith('.') && name !== 'node_modules')
    .sort()
    .map((name) => path.join(dir, name))
    .filter(isDirectory)
}

// Discovery rules, in order:
//   1. the source itself is an app folder (it has app.json);
//   2. <source>/apps/<id> is an app folder;
//   3. <source>/<id> is an app folder.
// A multi-app repository therefore uses apps/<id>/ while a standalone app
// repository can keep app.json at its root or in any immediate subfolder.
export function discoverAppFolders(root) {
  if (hasManifest(root)) return [root]
  const appsDir = path.join(root, 'apps')
  const candidates = isDirectory(appsDir) ? appsDir : root
  return childDirectories(candidates).filter(hasManifest)
}

function readManifest(folder) {
  const manifestPath = path.join(folder, 'app.json')
  const stat = fs.statSync(manifestPath)
  if (stat.size > MANIFEST_LIMIT) throw new Error(`app.json is larger than ${MANIFEST_LIMIT} bytes`)
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`could not parse app.json: ${error.message}`)
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('app.json must contain a JSON object')
  }
  return manifest
}

function stringField(manifest, key, { required = false, max = 500 } = {}) {
  const value = manifest[key]
  if (value === undefined || value === null) {
    if (required) throw new Error(`${key} is required`)
    return ''
  }
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  const clean = value.trim()
  if (required && !clean) throw new Error(`${key} is required`)
  if (clean.length > max) throw new Error(`${key} is limited to ${max} characters`)
  return clean
}

// Persistent folders an app declares in `app.json` `folders`. Each entry names
// a guest directory that a server volume or host share can be mapped onto. The
// identifiers are stable references for the API; paths are normalized so the
// engine, console and portal all see the same destination.
export function normaliseFolders(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('folders must be an array of folder definitions')
  if (value.length > 32) throw new Error('folders can declare at most 32 folders')
  const folders = []
  const ids = new Set()
  const paths = new Set()
  for (const [index, entry] of value.entries()) {
    const label = `folders[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label} must be an object`)
    }
    for (const key of Object.keys(entry)) {
      if (!FOLDER_FIELDS.includes(key)) throw new Error(`${label} has unknown field ${key}`)
    }
    const id = stringField(entry, 'id', { required: true, max: 40 }).toLowerCase()
    if (!FOLDER_ID_RE.test(id)) throw new Error(`${label}.id must match [a-z0-9][a-z0-9-]{0,39}`)
    if (ids.has(id)) throw new Error(`${label}.id repeats folder ${id}`)
    const rawPath = stringField(entry, 'path', { required: true, max: 128 })
    if (!rawPath.startsWith('/') || FOLDER_PATH_RE.test(rawPath) === false) {
      throw new Error(`${label}.path must be an absolute folder path with letters, numbers, dots, dashes and slashes`)
    }
    const parts = rawPath.split('/').filter(Boolean)
    if (parts.some((part) => part === '.' || part === '..')) {
      throw new Error(`${label}.path must not contain . or .. segments`)
    }
    const folderPath = `/${parts.join('/')}`
    if (folderPath === '/' || folderPath.length > 128) {
      throw new Error(`${label}.path must be an absolute folder path other than /, at most 128 characters`)
    }
    if (FOLDER_RESERVED_ROOTS.includes(folderPath)) {
      throw new Error(`${label}.path cannot be a system directory root (${folderPath})`)
    }
    if (paths.has(folderPath)) throw new Error(`${label}.path repeats folder ${folderPath}`)
    const description = stringField(entry, 'description', { max: 500 })
    ids.add(id)
    paths.add(folderPath)
    folders.push({ id, path: folderPath, description })
  }
  return folders
}

// Environment variables an app declares in `app.json` `env`. The definitions
// are normalized so the catalog, admin API and deployment form all see the
// same shape: description, default, required and secret, with the reserved AI
// keys always required and the AI key always secret.
export function normaliseEnv(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('env must be an object of variable definitions')
  }
  const names = Object.keys(value)
  if (names.length > 64) throw new Error('env can declare at most 64 variables')
  const env = {}
  for (const name of names) {
    if (!ENV_NAME_RE.test(name)) throw new Error(`env.${name} is not a valid variable name`)
    const entry = value[name]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`env.${name} must be an object`)
    }
    for (const key of Object.keys(entry)) {
      if (!ENV_FIELDS.includes(key)) throw new Error(`env.${name} has unknown field ${key}`)
    }
    const description = stringField(entry, 'description', { max: 500 })
    if (entry.default !== undefined && typeof entry.default !== 'string') {
      throw new Error(`env.${name}.default must be a string`)
    }
    const defaultValue = entry.default ?? ''
    if (defaultValue.length > 4096) {
      throw new Error(`env.${name}.default is limited to 4096 characters`)
    }
    if (RESERVED_AI_ENV.includes(name) && entry.default !== undefined) {
      throw new Error(`env.${name}.default is not allowed on a reserved AI variable`)
    }
    for (const field of ['required', 'secret']) {
      if (entry[field] !== undefined && typeof entry[field] !== 'boolean') {
        throw new Error(`env.${name}.${field} must be a boolean`)
      }
    }
    env[name] = {
      description,
      default: defaultValue,
      required: Boolean(entry.required) || RESERVED_AI_ENV.includes(name),
      secret: Boolean(entry.secret) || name === 'CODX_JUNIOR_AI_KEY',
    }
  }
  const declared = RESERVED_AI_ENV.filter((name) => Object.prototype.hasOwnProperty.call(env, name))
  if (declared.length > 0 && declared.length < RESERVED_AI_ENV.length) {
    throw new Error(
      'env must declare all three reserved AI variables (CODX_JUNIOR_AI_URL, CODX_JUNIOR_AI_KEY, CODX_JUNIOR_AI_MODEL) or none'
    )
  }
  return env
}

function positiveInteger(value, key, { min = 1, max = 10240, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== null) return fallback
    throw new Error(`${key} is required`)
  }
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`)
  }
  return number
}

function safeRelativeFile(base, relative, key) {
  const raw = text(relative)
  if (!raw) throw new Error(`${key} is required`)
  if (path.isAbsolute(raw)) throw new Error(`${key} must be a relative path`)
  const target = path.resolve(base, raw)
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${key} must stay inside the app folder`)
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`${key} file not found: ${raw}`)
  }
  return ensureInside(base, target)
}

function checkBashSyntax(file, key) {
  const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
  if (result.error) {
    if (result.error.code === 'ENOENT') return
    throw new Error(`${key} could not be checked: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`${key} is not valid bash: ${(result.stderr || result.stdout || '').trim()}`)
  }
}

function readScript(folder, manifest, key, fallback) {
  const relative = manifest[key] === undefined ? fallback : manifest[key]
  if (typeof relative !== 'string') throw new Error(`${key} must be a path string`)
  const file = safeRelativeFile(folder, relative, key)
  const stat = fs.statSync(file)
  if (stat.size > APP_SCRIPT_LIMIT) throw new Error(`${key} is larger than ${APP_SCRIPT_LIMIT} bytes`)
  checkBashSyntax(file, key)
  return { path: relative, file, script: fs.readFileSync(file, 'utf8') }
}

function readMigrations(folder, manifest) {
  if (manifest.migrations === undefined) return []
  if (!Array.isArray(manifest.migrations)) throw new Error('migrations must be an array')
  const migrations = []
  const seen = new Set()
  for (const [index, entry] of manifest.migrations.entries()) {
    const label = `migrations[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label} must be an object`)
    }
    const from = stringField(entry, 'from', { required: true, max: 80 })
    const to = stringField(entry, 'to', { required: true, max: 80 })
    if (!VERSION_RE.test(from)) throw new Error(`${label}.from must be a semantic version`)
    if (!VERSION_RE.test(to)) throw new Error(`${label}.to must be a semantic version`)
    if (from === to) throw new Error(`${label} cannot migrate a version to itself`)
    const key = `${from}->${to}`
    if (seen.has(key)) throw new Error(`${label} repeats migration ${key}`)
    seen.add(key)
    const script = readScript(folder, entry, 'script')
    const description = stringField(entry, 'description', { max: 500 })
    migrations.push({ from, to, script: script.script, path: script.path, description })
  }
  return migrations
}

export function readAppFolder(folder, { source = '', repositoryRoot = folder } = {}) {
  const manifest = readManifest(folder)
  const format = manifest.format === undefined ? 1 : manifest.format
  if (format !== APP_FORMAT) throw new Error(`unsupported format ${JSON.stringify(format)} (expected ${APP_FORMAT})`)
  const id = stringField(manifest, 'id', { required: true, max: 40 }).toLowerCase()
  if (!ID_RE.test(id)) throw new Error('id must match [a-z0-9][a-z0-9-]{0,39}')
  const version = stringField(manifest, 'version', { required: true, max: 80 })
  if (!VERSION_RE.test(version)) throw new Error('version must be a semantic version such as 1.0.0')
  const name = stringField(manifest, 'name', { required: true, max: 80 })
  if (!NAME_RE.test(name)) {
    throw new Error('name must be 1-80 characters: letters, numbers, spaces, dots, dashes, underscores, parentheses or plus')
  }
  const category = stringField(manifest, 'category', { max: 40 }) || 'Application'
  const description = stringField(manifest, 'description', { max: 500 })
  const image = stringField(manifest, 'image', { required: true, max: 120 })
  const port =
    manifest.port === undefined || manifest.port === null || manifest.port === ''
      ? null
      : positiveInteger(manifest.port, 'port', { min: 1, max: 65535 })
  const defaultsIn =
    manifest.defaults && typeof manifest.defaults === 'object' && !Array.isArray(manifest.defaults)
      ? manifest.defaults
      : {}
  const defaults = {
    cpus: positiveInteger(defaultsIn.cpus, 'defaults.cpus', { min: 1, max: 128, fallback: 2 }),
    memory: positiveInteger(defaultsIn.memory, 'defaults.memory', { min: 1, max: 1024, fallback: 4 }),
    disk: positiveInteger(defaultsIn.disk, 'defaults.disk', { min: 10, max: 10240, fallback: 40 }),
  }
  const website = stringField(manifest, 'website', { max: 500 })
  const documentation = stringField(manifest, 'documentation', { max: 500 })
  const tags = []
  if (manifest.tags !== undefined) {
    if (!Array.isArray(manifest.tags)) throw new Error('tags must be an array of strings')
    for (const tag of manifest.tags) {
      if (typeof tag !== 'string') throw new Error('tags must be an array of strings')
      tags.push(tag)
    }
  }
  const logo_url = stringField(manifest, 'logo_url', { max: 500 })
  if (logo_url && !/^(?:https?:\/\/|\/)/i.test(logo_url)) {
    throw new Error('logo_url must be an http(s) URL or an absolute path')
  }
  const env = normaliseEnv(manifest.env)
  const folders = normaliseFolders(manifest.folders)
  const install = readScript(folder, manifest, 'install', 'install.sh')
  const migrations = readMigrations(folder, manifest)
  const relative = path.relative(repositoryRoot, folder).split(path.sep).join('/')
  return {
    id,
    name,
    category,
    description,
    image,
    port,
    defaults,
    website,
    documentation,
    tags,
    logo_url,
    env,
    folders,
    script: install.script,
    version,
    source,
    source_path: relative || '.',
    migrations,
  }
}

// Load every app in a source. Source-level failures throw; a malformed app is
// returned in `errors` so one bad folder does not hide the rest of the repo.
export function loadAppRepository(value, options = {}) {
  const resolved = resolveAppSource(value, options)
  const folders = discoverAppFolders(resolved.root)
  if (!folders.length) throw new Error(`no app.json found in ${resolved.source.raw}`)
  const apps = []
  const errors = []
  for (const folder of folders) {
    try {
      apps.push(
        readAppFolder(folder, {
          source: resolved.source.raw,
          repositoryRoot: resolved.root,
        })
      )
    } catch (error) {
      errors.push({ path: path.relative(resolved.root, folder) || '.', error: error.message })
    }
  }
  return {
    source: resolved.source,
    root: resolved.root,
    warning: resolved.warning,
    apps,
    errors,
  }
}
