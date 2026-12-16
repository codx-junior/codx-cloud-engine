// Agent Canary integration for the edge.
//
// The Traefik plugin (codx-junior-traefik-ai-bot-honeypot) is stateless. This
// module:
//   - manages the global canary settings (enabled, mode, callback host,
//     collector URL, token TTL) and renders the plugin middleware config;
//   - tells buildRoutes() how to attach the middleware and callback route;
//   - polls the collector's private admin endpoint and stores callback events;
//   - reports trap hits and callbacks for the console.
//
// Signing material is deliberately not stored in SQLite. It is read from
// CJ_CANARY_SIGNING_SECRET(_FILE) / CJ_CANARY_ADMIN_TOKEN(_FILE), with default
// paths under /var/lib/agent-canary created by the deployment kit.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { db, now, transaction } from './db.mjs'
import { hostWithinDomain, normalizeHostname } from './domains.mjs'
import { parseTrafficRange, TRAFFIC_RANGES } from './ranges.mjs'
import {
  catalogForApi,
  TRAPS,
  trapLabel,
} from './canaryCatalog.mjs'

export const PLUGIN_NAME = 'agent-canary'
export const MIDDLEWARE_NAME = 'cj-canary'
export const CALLBACK_ROUTER_NAME = 'cj-canary-callback'
export const COLLECTOR_SERVICE_NAME = 'cj-canary-collector'
export const RATE_LIMIT_NAME = 'cj-canary-rate-limit'

const DEFAULT_SIGNING_SECRET_FILE = '/var/lib/agent-canary/signing.secret'
const DEFAULT_ADMIN_TOKEN_FILE = '/var/lib/agent-canary/admin.token'
const DEFAULT_COLLECTOR_PORT = 18790
const DEFAULT_TOKEN_TTL_SECONDS = 86400
const MIN_TOKEN_TTL_SECONDS = 60
const MAX_TOKEN_TTL_SECONDS = 604800

function envText(name) {
  return String(process.env[name] || '').trim()
}

function envBool(name, fallback) {
  const value = envText(name).toLowerCase()
  if (!value) return fallback
  if (['1', 'true', 'yes', 'on'].includes(value)) return true
  if (['0', 'false', 'no', 'off'].includes(value)) return false
  return fallback
}

function envInt(name, fallback, min, max) {
  const value = Number(process.env[name])
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function segment(value, max = 512) {
  return value === null || value === undefined ? '' : String(value).slice(0, max)
}

function readSecret(envName, fileEnvName, defaultFile) {
  const fromEnv = envText(envName)
  if (fromEnv) return { value: fromEnv, source: 'env', path: null }
  const file = envText(fileEnvName) || defaultFile
  if (file && existsSync(file)) {
    try {
      const value = readFileSync(file, 'utf8').trim()
      if (value) return { value, source: 'file', path: file }
    } catch {}
  }
  return { value: '', source: null, path: file || null }
}

function signingSecret() {
  return readSecret('CJ_CANARY_SIGNING_SECRET', 'CJ_CANARY_SIGNING_SECRET_FILE', DEFAULT_SIGNING_SECRET_FILE)
}

function adminToken() {
  return readSecret('CJ_CANARY_ADMIN_TOKEN', 'CJ_CANARY_ADMIN_TOKEN_FILE', DEFAULT_ADMIN_TOKEN_FILE)
}

function currentRow() {
  return db.prepare('select * from canary_settings where id = 1').get() || null
}

const TRAP_BY_NAME = new Map(TRAPS.map((entry) => [entry.name, entry]))
const MAX_RESPONSE_BODY = 64 * 1024
const MAX_AGENT_HINT = 16 * 1024

function responseOverrides() {
  return new Map(
    db.prepare('select trap, body, agent_hint, content_type, updated, updated_by from canary_responses').all()
      .map((row) => [row.trap, row])
  )
}

// The plugin receives the complete catalog from the engine so every response
// is editable and the stats catalog cannot drift from the served catalog.
function effectiveTrapConfigs() {
  const overrides = responseOverrides()
  return TRAPS.map((entry) => {
    const override = overrides.get(entry.name)
    return {
      name: entry.name,
      pathRegexp: entry.pattern,
      contentType: override?.content_type || entry.contentType,
      body: override?.body || entry.body,
      agentHint: override?.agent_hint ?? entry.agentHint,
    }
  })
}

function sortedTraps() {
  const order = new Map(catalogForApi().map((entry, index) => [entry.name, index]))
  return TRAPS.slice().sort((left, right) => (order.get(left.name) ?? 0) - (order.get(right.name) ?? 0))
}

export function listResponses() {
  const overrides = responseOverrides()
  return {
    responses: sortedTraps().map((entry) => {
      const override = overrides.get(entry.name)
      return {
        name: entry.name,
        label: entry.label,
        source: entry.source,
        path_regexp: entry.pattern,
        body: override?.body || entry.body,
        agent_hint: override?.agent_hint ?? entry.agentHint,
        content_type: override?.content_type || entry.contentType,
        default_body: entry.body,
        default_agent_hint: entry.agentHint,
        default_content_type: entry.contentType,
        overridden: Boolean(override),
        updated: override?.updated || null,
        updated_by: override?.updated_by || null,
      }
    }),
  }
}

export function updateResponse(name, input = {}, actor = 'admin') {
  const definition = TRAP_BY_NAME.get(String(name))
  if (!definition) throw new Error(`unknown trap ${JSON.stringify(name)}`)
  const current = responseOverrides().get(definition.name)
  const body =
    input.body === undefined ? current?.body ?? definition.body : String(input.body)
  const agentHint =
    input.agent_hint === undefined ? current?.agent_hint ?? definition.agentHint : String(input.agent_hint)
  const contentType =
    input.content_type === undefined
      ? current?.content_type ?? definition.contentType
      : String(input.content_type).trim()

  if (!body || !body.trim()) throw new Error('response body must not be empty')
  if (body.length > MAX_RESPONSE_BODY) throw new Error(`response body exceeds ${MAX_RESPONSE_BODY} bytes`)
  if (agentHint.length > MAX_AGENT_HINT) throw new Error(`agent hint exceeds ${MAX_AGENT_HINT} bytes`)
  if (!contentType) throw new Error('content_type is required')
  if (contentType.length > 255 || /[\r\n]/.test(contentType)) {
    throw new Error('content_type must be a single line under 256 characters')
  }

  db.prepare(
    `insert into canary_responses (trap, body, agent_hint, content_type, updated, updated_by)
     values (?, ?, ?, ?, ?, ?)
     on conflict(trap) do update set
       body = excluded.body,
       agent_hint = excluded.agent_hint,
       content_type = excluded.content_type,
       updated = excluded.updated,
       updated_by = excluded.updated_by`
  ).run(definition.name, body, agentHint, contentType, now(), String(actor || 'admin'))

  return listResponses().responses.find((entry) => entry.name === definition.name)
}

export function resetResponse(name) {
  const definition = TRAP_BY_NAME.get(String(name))
  if (!definition) throw new Error(`unknown trap ${JSON.stringify(name)}`)
  db.prepare('delete from canary_responses where trap = ?').run(definition.name)
  return true
}

function normalizedCollectorUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) throw new Error('collector URL is required')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('collector URL must be a valid http(s) URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('collector URL must use http or https')
  }
  if (url.username || url.password) {
    throw new Error('collector URL must not contain credentials')
  }
  if (url.search || url.hash) {
    throw new Error('collector URL must not contain a query or fragment')
  }
  if (!url.hostname) throw new Error('collector URL must include a host')
  url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  return url.toString().replace(/\/+$/, '')
}

function contextValue(context = {}) {
  let edgeZone = context.edgeZone || ''
  if (!edgeZone) {
    try {
      edgeZone = normalizeHostname(process.env.CJ_CLOUD_EDGE_ZONE || '')
    } catch {
      edgeZone = ''
    }
  }
  const bind = context.bind || envText('CJ_CLOUD_BIND') || '10.201.0.1'
  return { edgeZone, bind }
}

function buildPluginConfig(config) {
  const plugin = {
    mode: config.mode,
    // The engine now sends the complete trap list, including editable
    // templates, so the plugin's hard-coded catalog is not also loaded.
    disableDefaultTraps: true,
    traps: effectiveTrapConfigs(),
  }
  if (config.mode === 'canary') {
    plugin.callbackBaseURL = config.callbackBaseURL
    plugin.signingSecret = config.signingSecret
    plugin.tokenTTLSeconds = config.tokenTtlSeconds
  }
  return plugin
}

function resolveSettings(context = {}, row = currentRow(), { includeSecrets = true } = {}) {
  const { edgeZone, bind } = contextValue(context)
  const stored = row || {}

  const mode = String(stored.mode ?? (envText('CJ_CANARY_MODE') || 'canary')).trim().toLowerCase()
  const modeValid = mode === 'decoy' || mode === 'canary'

  const callbackRaw =
    stored.callback_host ??
    (envText('CJ_CANARY_CALLBACK_HOST') || (edgeZone ? `canary.${edgeZone}` : ''))
  let callbackHost = ''
  try {
    callbackHost = normalizeHostname(callbackRaw)
  } catch {}

  const collectorRaw =
    stored.collector_url ??
    (envText('CJ_CANARY_COLLECTOR_URL') ||
      (bind ? `http://${bind}:${envInt('CJ_CANARY_COLLECTOR_PORT', DEFAULT_COLLECTOR_PORT, 1, 65535)}` : ''))
  let collectorUrl = ''
  try {
    collectorUrl = normalizedCollectorUrl(collectorRaw)
  } catch {}

  const ttlValue = Number(
    stored.token_ttl_seconds ?? envInt('CJ_CANARY_TOKEN_TTL_SECONDS', DEFAULT_TOKEN_TTL_SECONDS, MIN_TOKEN_TTL_SECONDS, MAX_TOKEN_TTL_SECONDS)
  )
  const tokenTtlSeconds =
    Number.isInteger(ttlValue) && ttlValue >= MIN_TOKEN_TTL_SECONDS && ttlValue <= MAX_TOKEN_TTL_SECONDS
      ? ttlValue
      : DEFAULT_TOKEN_TTL_SECONDS

  const enabled =
    stored.enabled === null || stored.enabled === undefined
      ? envBool('CJ_CANARY_ENABLED', false)
      : Boolean(stored.enabled)

  const signing = includeSecrets ? signingSecret() : { value: '', source: null, path: null }
  const admin = includeSecrets ? adminToken() : { value: '', source: null, path: null }
  const signingConfigured = includeSecrets && Buffer.byteLength(signing.value, 'utf8') >= 16
  const adminConfigured = includeSecrets && Boolean(admin.value)

  let reason = ''
  if (!modeValid) reason = `unsupported mode ${JSON.stringify(mode)}`
  else if (!enabled) reason = 'canary is disabled'
  else if (!callbackHost) reason = 'callback hostname is missing or invalid'
  else if (!collectorUrl) reason = 'collector URL is missing or invalid'
  else if (mode === 'canary' && !signingConfigured) {
    reason = 'signing secret is missing or shorter than 16 bytes'
  }

  const active = !reason
  const callbackBaseURL = callbackHost ? `https://${callbackHost}/hit` : ''
  const config = {
    enabled,
    mode,
    modeValid,
    callbackHost,
    callbackBaseURL,
    collectorUrl,
    tokenTtlSeconds,
    signingSecret: signing.value,
    adminToken: admin.value,
    signingSource: signing.source,
    signingPath: signing.path,
    adminSource: admin.source,
    adminPath: admin.path,
    signingConfigured,
    adminConfigured,
    active,
    reason,
  }
  if (active) config.pluginConfig = buildPluginConfig(config)
  return config
}

export function routeConfig(context = {}) {
  const base = resolveSettings(context, currentRow(), { includeSecrets: false })
  if (!base.enabled) return { active: false, reason: base.reason }
  const config = resolveSettings(context)
  if (!config.active) return { active: false, reason: config.reason }
  return {
    active: true,
    middlewareName: MIDDLEWARE_NAME,
    pluginName: PLUGIN_NAME,
    pluginConfig: config.pluginConfig,
    callbackRouterName: CALLBACK_ROUTER_NAME,
    collectorServiceName: COLLECTOR_SERVICE_NAME,
    rateLimitName: RATE_LIMIT_NAME,
    callbackHost: config.callbackHost,
    callbackBaseURL: config.callbackBaseURL,
    collectorUrl: config.collectorUrl,
  }
}

// Used by server/route creation to keep the callback hostname dedicated.
export function reservedCallbackHost(context = {}) {
  const config = resolveSettings(context, currentRow(), { includeSecrets: false })
  return config.callbackHost || ''
}

function secretView(info) {
  return {
    configured: Boolean(info.value),
    source: info.source,
    path: info.path,
  }
}

export function describe(context = {}) {
  const row = currentRow()
  const config = resolveSettings(context, row)
  return {
    active: config.active,
    reason: config.reason,
    settings: {
      enabled: config.enabled,
      mode: config.mode,
      callback_host: config.callbackHost,
      callback_base_url: config.callbackBaseURL,
      collector_url: config.collectorUrl,
      token_ttl_seconds: config.tokenTtlSeconds,
      overrides: {
        enabled: row?.enabled ?? null,
        mode: row?.mode ?? null,
        callback_host: row?.callback_host ?? null,
        collector_url: row?.collector_url ?? null,
        token_ttl_seconds: row?.token_ttl_seconds ?? null,
      },
      updated: row?.updated || null,
      updated_by: row?.updated_by || null,
    },
    secrets: {
      signing: {
        configured: config.signingConfigured,
        source: config.signingSource,
        path: config.signingPath,
      },
      admin_token: {
        configured: config.adminConfigured,
        source: config.adminSource,
        path: config.adminPath,
      },
    },
    routes: {
      middleware: MIDDLEWARE_NAME,
      plugin: PLUGIN_NAME,
      callback_router: CALLBACK_ROUTER_NAME,
      collector_service: COLLECTOR_SERVICE_NAME,
      rate_limit: RATE_LIMIT_NAME,
    },
    catalog: catalogForApi(),
    ranges: Object.keys(TRAFFIC_RANGES),
    collector: ingestState(),
  }
}

export function updateSettings(input = {}, context = {}, actor = 'admin') {
  const current = currentRow() || {}
  const next = {
    enabled: current.enabled ?? null,
    mode: current.mode ?? null,
    callback_host: current.callback_host ?? null,
    collector_url: current.collector_url ?? null,
    token_ttl_seconds: current.token_ttl_seconds ?? null,
  }

  if (Object.prototype.hasOwnProperty.call(input, 'enabled')) {
    if (input.enabled === null) next.enabled = null
    else if (typeof input.enabled === 'boolean') next.enabled = input.enabled ? 1 : 0
    else throw new Error('enabled must be a boolean')
  }
  if (Object.prototype.hasOwnProperty.call(input, 'mode')) {
    if (input.mode === null || input.mode === '') next.mode = null
    else {
      const mode = String(input.mode).trim().toLowerCase()
      if (!['decoy', 'canary'].includes(mode)) throw new Error('mode must be decoy or canary')
      next.mode = mode
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'callback_host')) {
    const raw = String(input.callback_host ?? '').trim()
    if (!raw) next.callback_host = null
    else {
      let host
      try {
        host = normalizeHostname(raw)
      } catch {
        throw new Error('callback_host must be a valid DNS hostname')
      }
      if (context.host && host === context.host) {
        throw new Error('callback_host must not be the admin console host')
      }
      if (context.traefikHost && host === context.traefikHost) {
        throw new Error('callback_host must not be the Traefik dashboard host')
      }
      if (context.cookieDomain && hostWithinDomain(host, context.cookieDomain)) {
        throw new Error('callback_host must be outside the admin cookie domain')
      }
      if (db.prepare('select 1 from servers where hostname = ? and deleted_at is null').get(host)) {
        throw new Error('callback_host is already used by a server')
      }
      if (db.prepare('select 1 from server_routes where hostname = ?').get(host)) {
        throw new Error('callback_host is already used by a custom route')
      }
      next.callback_host = host
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, 'collector_url')) {
    const raw = String(input.collector_url ?? '').trim()
    if (!raw) next.collector_url = null
    else next.collector_url = normalizedCollectorUrl(raw)
  }
  if (Object.prototype.hasOwnProperty.call(input, 'token_ttl_seconds')) {
    if (input.token_ttl_seconds === null || input.token_ttl_seconds === '') next.token_ttl_seconds = null
    else {
      const ttl = Number(input.token_ttl_seconds)
      if (!Number.isInteger(ttl) || ttl < MIN_TOKEN_TTL_SECONDS || ttl > MAX_TOKEN_TTL_SECONDS) {
        throw new Error(
          `token_ttl_seconds must be an integer between ${MIN_TOKEN_TTL_SECONDS} and ${MAX_TOKEN_TTL_SECONDS}`
        )
      }
      next.token_ttl_seconds = ttl
    }
  }

  const config = resolveSettings(context, next)
  if (config.enabled && !config.active) throw new Error(config.reason || 'canary setup is incomplete')

  db.prepare(
    `insert into canary_settings (id, enabled, mode, callback_host, collector_url, token_ttl_seconds, updated, updated_by)
     values (1, ?, ?, ?, ?, ?, ?, ?)
     on conflict(id) do update set
       enabled = excluded.enabled,
       mode = excluded.mode,
       callback_host = excluded.callback_host,
       collector_url = excluded.collector_url,
       token_ttl_seconds = excluded.token_ttl_seconds,
       updated = excluded.updated,
       updated_by = excluded.updated_by`
  ).run(
    next.enabled,
    next.mode,
    next.callback_host,
    next.collector_url,
    next.token_ttl_seconds,
    now(),
    String(actor || 'admin')
  )

  return describe(context)
}

// ---------------------------------------------------------------------------
// Collector events
// ---------------------------------------------------------------------------

function collectorEnabled() {
  return envBool('CJ_CANARY_COLLECT', true)
}

function retentionDays() {
  return envInt('CJ_CANARY_RETENTION_DAYS', 30, 1, 365)
}

function collectorIntervalMs() {
  return envInt('CJ_CANARY_POLL_MS', 60000, 5000, 600000)
}

function collectorTimeoutMs() {
  return envInt('CJ_CANARY_TIMEOUT_MS', 5000, 1000, 60000)
}

let timer = null
let started = false
let busy = false
let sessionIngested = 0
let lastRunAt = 0
let lastSuccessAt = 0
let lastError = ''
let lastErrorLog = 0
let lastPrune = 0
let lastEventAt = 0

export function resetCollectorState() {
  timer = null
  started = false
  busy = false
  sessionIngested = 0
  lastRunAt = 0
  lastSuccessAt = 0
  lastError = ''
  lastErrorLog = 0
  lastPrune = 0
  lastEventAt = 0
}

export function ingestEvents(events, { nowMs = Date.now() } = {}) {
  const list = Array.isArray(events) ? events : []
  const insert = db.prepare(
    `insert or ignore into canary_callbacks
       (received_at, trap, request_id, suspected_ai, token_expires_at, token_expired,
        source_ip, forwarded_for, user_agent, referer, accept, accept_language, dedupe)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  let inserted = 0
  let considered = 0
  transaction(() => {
    for (const event of list) {
      if (!event || typeof event !== 'object' || Array.isArray(event)) continue
      const received = Date.parse(event.receivedAt)
      const trap = String(event.trap || '').trim()
      const requestId = String(event.requestId || '').trim()
      if (!Number.isFinite(received) || !trap || !requestId) continue
      const expires = Date.parse(event.tokenExpiresAt)
      const row = {
        received_at: Math.round(received),
        trap: segment(trap, 128),
        request_id: segment(requestId, 128),
        suspected_ai: event.suspectedAI ? 1 : 0,
        token_expires_at: Number.isFinite(expires) ? Math.round(expires) : null,
        token_expired: event.tokenExpired ? 1 : 0,
        source_ip: segment(event.sourceIp, 128),
        forwarded_for: segment(event.forwardedFor, 512),
        user_agent: segment(event.userAgent, 512),
        referer: segment(event.referer, 512),
        accept: segment(event.accept, 512),
        accept_language: segment(event.acceptLanguage, 256),
        dedupe: sha256(JSON.stringify(event)),
      }
      considered += 1
      const info = insert.run(
        row.received_at,
        row.trap,
        row.request_id,
        row.suspected_ai,
        row.token_expires_at,
        row.token_expired,
        row.source_ip,
        row.forwarded_for,
        row.user_agent,
        row.referer,
        row.accept,
        row.accept_language,
        row.dedupe
      )
      inserted += Number(info.changes || 0)
    }
  })
  if (inserted) {
    sessionIngested += inserted
    lastEventAt = nowMs
  }
  return { considered, inserted }
}

function pruneCallbacks(nowMs) {
  const cutoff = nowMs - retentionDays() * 86400 * 1000
  const info = db.prepare('delete from canary_callbacks where received_at < ?').run(cutoff)
  if (Number(info.changes || 0) > 0) {
    console.log(`[canary] pruned ${Number(info.changes)} callback(s) older than ${retentionDays()}d`)
  }
}

async function fetchCollectorEvents(config) {
  if (!config.collectorUrl) throw new Error('collector URL is not configured')
  if (!config.adminToken) throw new Error('collector admin token is not configured')
  const endpoint = `${config.collectorUrl.replace(/\/+$/, '')}/admin/events`
  const response = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${config.adminToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(collectorTimeoutMs()),
  })
  if (!response.ok) throw new Error(`collector admin endpoint returned HTTP ${response.status}`)
  const payload = await response.json()
  if (!payload || !Array.isArray(payload.events)) {
    throw new Error('collector admin endpoint returned an unexpected payload')
  }
  return payload.events
}

export async function collectNow({ evenIfDisabled = false, nowMs = Date.now(), context = {} } = {}) {
  if (!collectorEnabled()) return { ok: false, skipped: 'disabled', ingest: ingestState() }
  if (busy) return { ok: false, skipped: 'busy', ingest: ingestState() }
  busy = true
  lastRunAt = Date.now()
  try {
    const base = resolveSettings(context, currentRow(), { includeSecrets: false })
    if (!base.enabled && !evenIfDisabled) {
      return { ok: true, skipped: 'canary is disabled', ingest: ingestState() }
    }
    const config = resolveSettings(context)
    if (!config.active && !evenIfDisabled) {
      return { ok: true, skipped: config.reason || 'canary is disabled', ingest: ingestState() }
    }
    const events = await fetchCollectorEvents(config)
    const result = ingestEvents(events, { nowMs })
    lastSuccessAt = Date.now()
    lastError = ''
    if (Date.now() - lastPrune > 3600 * 1000) {
      lastPrune = Date.now()
      pruneCallbacks(nowMs)
    }
    return {
      ok: true,
      fetched: events.length,
      inserted: result.inserted,
      considered: result.considered,
      ingest: ingestState(),
    }
  } catch (error) {
    lastError = error.message
    if (Date.now() - lastErrorLog > 60000) {
      lastErrorLog = Date.now()
      console.error(`[canary] collector poll failed: ${error.message}`)
    }
    return { ok: false, error: error.message, ingest: ingestState() }
  } finally {
    busy = false
  }
}

export function startCollector() {
  if (timer || started) return timer
  if (!collectorEnabled()) {
    console.log('[canary] collector polling disabled (CJ_CANARY_COLLECT=0)')
    return null
  }
  started = true
  const interval = collectorIntervalMs()
  console.log(`[canary] polling the collector every ${Math.round(interval / 1000)}s`)
  const initial = setTimeout(() => { void collectNow() }, 1500)
  initial.unref?.()
  timer = setInterval(() => { void collectNow() }, interval)
  timer.unref?.()
  return timer
}

export function stopCollector() {
  if (timer) clearInterval(timer)
  timer = null
  started = false
}

export function ingestState() {
  const row = db.prepare('select count(*) as stored, max(received_at) as last from canary_callbacks').get()
  return {
    enabled: collectorEnabled(),
    running: Boolean(timer) || started,
    interval_seconds: Math.round(collectorIntervalMs() / 1000),
    retention_days: retentionDays(),
    stored: Number(row?.stored) || 0,
    last_event_at: lastEventAt ? new Date(lastEventAt).toISOString() : null,
    last_stored_at: row?.last ? new Date(Number(row.last)).toISOString() : null,
    last_run_at: lastRunAt ? new Date(lastRunAt).toISOString() : null,
    last_success_at: lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null,
    last_error: lastError || null,
    ingested: sessionIngested,
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function countMap(rows, nameKey = 'name', valueKey = 'count') {
  return new Map(rows.map((row) => [String(row[nameKey] || ''), Number(row[valueKey]) || 0]))
}

export function report({ range = '24h', nowMs = Date.now() } = {}) {
  const spec = parseTrafficRange(range)
  const to = Math.round(Number(nowMs) || Date.now())
  const from = to - spec.seconds * 1000

  const hitTotals = db
    .prepare(
      `select count(*) as hits,
              coalesce(sum(case when bot = 1 then 1 else 0 end), 0) as bot_hits,
              count(distinct host) as hosts,
              count(distinct canary) as traps_hit
         from traffic_events
        where canary != '' and at >= ? and at < ?`
    )
    .get(from, to)
  const callbackTotals = db
    .prepare(
      `select count(*) as callbacks,
              count(distinct request_id) as unique_requests,
              coalesce(sum(case when suspected_ai = 1 then 1 else 0 end), 0) as suspected_ai,
              coalesce(sum(case when token_expired = 1 then 1 else 0 end), 0) as late,
              count(distinct coalesce(nullif(forwarded_for, ''), source_ip)) as sources
         from canary_callbacks
        where received_at >= ? and received_at < ?`
    )
    .get(from, to)

  const hitByTrap = countMap(
    db
      .prepare(
        `select canary as name, count(*) as count
           from traffic_events
          where canary != '' and at >= ? and at < ?
          group by canary`
      )
      .all(from, to)
  )
  const callbackByTrap = new Map(
    db
      .prepare(
        `select trap as name, count(*) as callbacks,
                max(received_at) as last_at,
                coalesce(sum(case when suspected_ai = 1 then 1 else 0 end), 0) as suspected_ai,
                coalesce(sum(case when token_expired = 1 then 1 else 0 end), 0) as late
           from canary_callbacks
          where received_at >= ? and received_at < ?
          group by trap`
      )
      .all(from, to)
      .map((row) => [String(row.name || ''), row])
  )
  const lastHitByTrap = new Map(
    db
      .prepare(
        `select canary as name, max(at) as last_at
           from traffic_events
          where canary != '' and at >= ? and at < ?
          group by canary`
      )
      .all(from, to)
      .map((row) => [String(row.name || ''), Number(row.last_at) || null])
  )
  const trapNames = new Set([...hitByTrap.keys(), ...callbackByTrap.keys()])
  const trapRows = [...trapNames]
    .filter(Boolean)
    .map((name) => {
      const hits = hitByTrap.get(name) || 0
      const callbacks = callbackByTrap.get(name)
      const cbCount = Number(callbacks?.callbacks) || 0
      return {
        name,
        label: trapLabel(name),
        hits,
        callbacks: cbCount,
        // A callback can belong to a token issued before the selected range
        // (or before the engine took over), so do not render an impossible
        // >100% rate when the counts do not line up.
        conversion: hits > 0 && cbCount <= hits ? cbCount / hits : null,
        suspected_ai: Number(callbacks?.suspected_ai) || 0,
        late: Number(callbacks?.late) || 0,
        last_hit_at: lastHitByTrap.get(name) ? new Date(lastHitByTrap.get(name)).toISOString() : null,
        last_callback_at: callbacks?.last_at ? new Date(Number(callbacks.last_at)).toISOString() : null,
      }
    })
    .sort((a, b) => b.hits - a.hits || b.callbacks - a.callbacks || a.name.localeCompare(b.name))

  const serverRows = db
    .prepare(
      `select t.server_id, s.name as server_name, t.host, t.country,
              count(*) as hits, max(t.at) as last_at
         from traffic_events t
         left join servers s on s.id = t.server_id
        where t.canary != '' and t.at >= ? and t.at < ?
        group by t.server_id, t.host
        order by hits desc
        limit 50`
    )
    .all(from, to)
    .map((row) => ({
      server_id: row.server_id,
      server: row.server_name || 'Unattributed host',
      host: row.host,
      country: row.country || '',
      hits: Number(row.hits) || 0,
      last_hit_at: row.last_at ? new Date(Number(row.last_at)).toISOString() : null,
    }))

  const recentHits = db
    .prepare(
      `select t.at, t.host, t.server_id, s.name as server_name, t.path, t.method,
              t.status, t.client_ip, t.country, t.bot, t.canary
         from traffic_events t
         left join servers s on s.id = t.server_id
        where t.canary != '' and t.at >= ? and t.at < ?
        order by t.at desc
        limit 30`
    )
    .all(from, to)
    .map((row) => ({
      at: new Date(Number(row.at)).toISOString(),
      host: row.host,
      server_id: row.server_id,
      server: row.server_name || 'Unattributed host',
      path: row.path,
      method: row.method,
      status: Number(row.status) || 0,
      client_ip: row.client_ip || '',
      country: row.country || '',
      bot: Boolean(row.bot),
      trap: row.canary,
      trap_label: trapLabel(row.canary),
    }))

  const recentCallbacks = db
    .prepare(
      `select received_at, trap, request_id, suspected_ai, token_expired, token_expires_at,
              source_ip, forwarded_for, user_agent
         from canary_callbacks
        where received_at >= ? and received_at < ?
        order by received_at desc
        limit 30`
    )
    .all(from, to)
    .map((row) => ({
      received_at: new Date(Number(row.received_at)).toISOString(),
      trap: row.trap,
      trap_label: trapLabel(row.trap),
      request_id: row.request_id,
      suspected_ai: Boolean(row.suspected_ai),
      token_expired: Boolean(row.token_expired),
      token_expires_at: row.token_expires_at ? new Date(Number(row.token_expires_at)).toISOString() : null,
      source_ip: row.source_ip || '',
      forwarded_for: row.forwarded_for || '',
      user_agent: row.user_agent || '',
    }))

  const bucketMs = spec.bucket * 1000
  const hitBuckets = new Map(
    db
      .prepare(
        `select cast((at - ?) / ? as integer) as bucket, count(*) as hits
           from traffic_events
          where canary != '' and at >= ? and at < ?
          group by bucket`
      )
      .all(from, bucketMs, from, to)
      .map((row) => [Number(row.bucket), Number(row.hits) || 0])
  )
  const callbackBuckets = new Map(
    db
      .prepare(
        `select cast((received_at - ?) / ? as integer) as bucket, count(*) as callbacks
           from canary_callbacks
          where received_at >= ? and received_at < ?
          group by bucket`
      )
      .all(from, bucketMs, from, to)
      .map((row) => [Number(row.bucket), Number(row.callbacks) || 0])
  )
  const series = []
  for (let index = 0; from + index * bucketMs < to; index += 1) {
    series.push({
      at: from + index * bucketMs,
      hits: hitBuckets.get(index) || 0,
      callbacks: callbackBuckets.get(index) || 0,
    })
  }

  const hits = Number(hitTotals?.hits) || 0
  const callbacks = Number(callbackTotals?.callbacks) || 0
  return {
    range: {
      key: spec.key,
      seconds: spec.seconds,
      bucket_seconds: spec.bucket,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    },
    totals: {
      trap_hits: hits,
      bot_hits: Number(hitTotals?.bot_hits) || 0,
      hosts: Number(hitTotals?.hosts) || 0,
      traps_hit: Number(hitTotals?.traps_hit) || 0,
      callbacks,
      unique_callback_requests: Number(callbackTotals?.unique_requests) || 0,
      suspected_ai: Number(callbackTotals?.suspected_ai) || 0,
      late_callbacks: Number(callbackTotals?.late) || 0,
      callback_sources: Number(callbackTotals?.sources) || 0,
      conversion: hits > 0 && callbacks <= hits ? callbacks / hits : null,
    },
    traps: trapRows,
    servers: serverRows,
    recent_hits: recentHits,
    recent_callbacks: recentCallbacks,
    series,
    ingest: ingestState(),
    generated_at: new Date(to).toISOString(),
  }
}

export { TRAPS }
