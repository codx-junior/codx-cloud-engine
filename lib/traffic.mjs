// Edge traffic analytics for the operator console.
//
// Every tenant request terminates at Traefik, so its access log is the one
// place that sees all of them. This module turns that JSON log into a small,
// queryable history (table `traffic_events`) and the report behind
// `/dashboard/analytics`, which is filterable by virtual server.
//
// Why not Google Analytics? A GA4 property measures one site; this console
// hosts many servers, each with its own hostname and its own workspace, and it
// must be able to attribute a request to the server that served it without
// asking every tenant to install a tag. The router name in the access log
// (`cj-server-14@file`, `cj-route-5@file`) already carries that attribution.
//
// Privacy: the client IP is stored in traffic_events for the traffic retention
// window so the console can show and filter sources (CJ_TRAFFIC_STORE_IP=0
// disables that). User agents and cookies are never stored. `visitor` is a
// salted, truncated hash, and `dedupe` is the SHA-256 of the log line (used to
// make a re-read idempotent). Query strings are used for source classification
// and then dropped, because they can carry tokens.
//
// Sources, in order of preference:
//   CJ_TRAEFIK_ACCESS_LOG=/path/access.log  read the Traefik JSON log file
//   docker logs <CJ_TRAEFIK_CONTAINER>      the usual single-host setup
// The Docker path needs no extra configuration: the access log already goes to
// the container's stdout (`accessLog.format: json` in traefik.yaml).

import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { compileFilter } from './filter.mjs'
import { db, transaction } from './db.mjs'
import { TRAFFIC_RANGES, parseTrafficRange } from './ranges.mjs'
import { trapForResponse } from './canaryCatalog.mjs'
import * as security from './security.mjs'
import * as geo from './geo.mjs'

export { TRAFFIC_RANGES, parseTrafficRange }

function envInt(name, fallback, min, max) {
  const value = Number(process.env[name])
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function collectorConfig() {
  const retentionDays = envInt('CJ_TRAFFIC_RETENTION_DAYS', 7, 1, 30)
  return {
    enabled: String(process.env.CJ_TRAFFIC_COLLECT ?? '1') !== '0',
    path: String(process.env.CJ_TRAEFIK_ACCESS_LOG || '').trim() || null,
    container: String(process.env.CJ_TRAEFIK_CONTAINER || 'traefik').trim() || 'traefik',
    intervalMs: envInt('CJ_TRAFFIC_INTERVAL_MS', 30000, 5000, 300000),
    // Raw client addresses are stored for the traffic retention window so the
    // console can show and filter sources. Set CJ_TRAFFIC_STORE_IP=0 to keep
    // only the country and visitor hash.
    storeIp: String(process.env.CJ_TRAFFIC_STORE_IP ?? '1') !== '0',
    retentionDays,
    // Default to the whole retention window: the 7-day tab would otherwise be
    // empty until the collector had run for a week. The first read is chunked.
    backfillHours: envInt('CJ_TRAFFIC_BACKFILL_HOURS', retentionDays * 24, 1, retentionDays * 24),
  }
}

function isoOrNull(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const BOT_RE =
  /bot|crawl|spider|slurp|scrap|headless|phantom|selenium|censys|masscan|nmap|zgrab|curl\/|wget\/|python-requests|go-http-client|java\/|libwww|httpclient|okhttp|axios|node-fetch|undici|facebookexternalhit|whatsapp|telegrambot|discordbot|bingpreview/i
const TABLET_RE = /ipad|tablet|playbook|silk/i
const MOBILE_RE = /mobile|android|iphone|ipod|windows phone|opera mini|iemobile/i

const SEARCH_HOSTS = [
  'bing.com',
  'duckduckgo.com',
  'search.yahoo.com',
  'yahoo.com',
  'yandex.com',
  'yandex.ru',
  'ecosia.org',
  'search.brave.com',
  'qwant.com',
  'baidu.com',
  'ask.com',
  'aol.com',
  'startpage.com',
]
const SOCIAL_HOSTS = [
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'reddit.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'pinterest.com',
  'pinterest.es',
  't.co',
  'whatsapp.com',
  'telegram.org',
  'discord.com',
  'threads.net',
  'bsky.app',
  'mastodon.social',
  'github.com',
  'news.ycombinator.com',
]

const hash = (value) => createHash('sha256').update(String(value)).digest('hex')
let ephemeralVisitorSalt = null
const visitorSalt = () => {
  const explicit = String(process.env.CJ_TRAFFIC_SALT || '').trim()
  if (explicit) return explicit
  const secret = String(process.env.CJ_SESSION_SECRET || '')
  if (secret) return createHmac('sha256', secret).update('codx-cloud-engine/visitor/v1').digest('hex')
  // The HTTP process refuses to start without CJ_SESSION_SECRET. Library
  // callers (tests, scripts) get a non-deterministic salt instead of a known
  // default, so visitor identifiers cannot be guessed from public source.
  ephemeralVisitorSalt ??= randomBytes(32).toString('hex')
  return ephemeralVisitorSalt
}

function toInt(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback
}

function hostOf(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  try {
    return new URL(text).host.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '')
}

function matchesHost(host, suffixes) {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

function isSearchHost(host) {
  return /(^|\.)google\.[a-z.]+$/.test(host) || matchesHost(host, SEARCH_HOSTS)
}

function isSocialHost(host) {
  return matchesHost(host, SOCIAL_HOSTS)
}

export function classifySource(referrer, host, query = '') {
  let params
  try {
    params = new URLSearchParams(query)
  } catch {
    params = new URLSearchParams()
  }
  const medium = String(params.get('utm_medium') || '').toLowerCase()
  if (medium.includes('email') || medium.includes('newsletter')) return 'email'
  if (params.has('utm_source') || params.has('utm_campaign') || medium) return 'campaign'
  const origin = hostOf(referrer)
  if (!origin) return 'direct'
  if (origin === normalizeHost(host)) return 'internal'
  if (isSearchHost(origin)) return 'search'
  if (isSocialHost(origin)) return 'social'
  return 'referral'
}

function deviceOf(ua, bot) {
  if (bot) return 'bot'
  if (TABLET_RE.test(ua)) return 'tablet'
  if (MOBILE_RE.test(ua)) return 'mobile'
  return 'desktop'
}

// One line of the Traefik JSON access log -> the row shape stored in SQLite.
// Unknown shapes return null: a container restart message or a stray stderr
// line must never abort the ingest of the other 60 000 lines.
export function parseAccessLine(line) {
  let raw
  try {
    raw = JSON.parse(String(line || '').trim())
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null

  const method = String(raw.RequestMethod || '').toUpperCase()
  const at = Date.parse(raw.StartUTC || raw.StartLocal || '')
  const rawPath = String(raw.RequestPath || '')
  const host = String(raw.RequestHost || raw.RequestAddr || '').trim().toLowerCase().replace(/:\d+$/, '')
  if (!method || !Number.isFinite(at) || !rawPath || !host) return null

  const question = rawPath.indexOf('?')
  const path = (question >= 0 ? rawPath.slice(0, question) : rawPath).slice(0, 512)
  const query = question >= 0 ? rawPath.slice(question + 1, question + 2048) : ''
  const status = toInt(raw.DownstreamStatus ?? raw.OriginStatus, 0)
  const originStatus =
    raw.OriginStatus === undefined || raw.OriginStatus === null || raw.OriginStatus === ''
      ? null
      : toInt(raw.OriginStatus, 0)
  const router = String(raw.RouterName || '')
  const ua = String(raw['request_User-Agent'] || '')
  const referrer = String(raw['request_Referer'] || raw['request_Referrer'] || '')
  const cookie = String(raw['request_Cookie'] || '')
  const client = geo.normalizeIp(String(raw.ClientHost || raw.ClientAddr || ''))
  const storeIp = String(process.env.CJ_TRAFFIC_STORE_IP ?? '1') !== '0'
  const contentType = String(raw['downstream_Content-Type'] || raw['origin_Content-Type'] || '')
  const bot = BOT_RE.test(ua)
  const cookieId = cookie.match(/(?:^|;\s*)(?:cxj|codx_junior)_analytics=([A-Za-z0-9_-]{8,64})/)?.[1] || ''
  const day = new Date(at).toISOString().slice(0, 10)
  const visitor = cookieId
    ? `c${hash(`${visitorSalt()}|${cookieId}`).slice(0, 16)}`
    : `a${hash(`${visitorSalt()}|${client}|${ua}|${day}`).slice(0, 16)}`
  const canary = trapForResponse({ path, status, originStatus, router })
  const pageview =
    method === 'GET' &&
    status >= 200 &&
    status < 300 &&
    !canary &&
    !path.startsWith('/.') &&
    /text\/html|application\/xhtml\+xml/i.test(contentType)
  const country = geo.countryForIp(client)
  const classified = security.classifyRequest({
    path,
    query,
    method,
    status,
    contentType,
    userAgent: ua,
    bot,
  })

  return {
    at,
    host: normalizeHost(host),
    path: path || '/',
    method,
    status,
    bytes: Math.max(0, toInt(raw.DownstreamContentSize, 0)),
    duration_ms: Math.max(0, Math.round(Number(raw.Duration || 0) / 1e6)),
    visitor,
    device: deviceOf(ua, bot),
    bot,
    pageview,
    source: classifySource(referrer, host, query),
    referrer_host: hostOf(referrer),
    router,
    dedupe: hash(String(line || '').trim()).slice(0, 32),
    server_id: null,
    blocked: false,
    guard_rule_id: null,
    response_kind: classified.response_kind,
    threat: classified.threat,
    threat_category: classified.category,
    severity: classified.severity,
    effective: canary ? false : classified.effective,
    threat_scanned: 1,
    country,
    country_scanned: country || geo.geoAvailable() ? 1 : 0,
    client_ip: storeIp ? client : '',
    client_ip_scanned: storeIp ? 1 : 0,
    origin_status: originStatus ?? 0,
    canary: canary?.name || '',
  }
}

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

const mappingCache = { at: 0, byHost: null, routeServer: null, guardServer: null }

function mapping() {
  if (mappingCache.byHost && Date.now() - mappingCache.at < 30000) return mappingCache
  const byHost = new Map()
  const servers = db
    .prepare('select id, hostname from servers order by case when deleted_at is null then 0 else 1 end, id')
    .all()
  for (const row of servers) {
    const host = String(row.hostname || '').toLowerCase().replace(/^www\./, '')
    if (host && !byHost.has(host)) byHost.set(host, row.id)
  }
  for (const row of db.prepare('select server_id, hostname from server_routes').all()) {
    const host = String(row.hostname || '').toLowerCase().replace(/^www\./, '')
    if (host) byHost.set(host, row.server_id)
  }
  const routeServer = new Map(
    db.prepare('select id, server_id from server_routes').all().map((row) => [Number(row.id), row.server_id])
  )
  const guardServer = new Map(
    db.prepare('select id, server_id from server_security_rules').all().map((row) => [Number(row.id), row.server_id])
  )
  mappingCache.at = Date.now()
  mappingCache.byHost = byHost
  mappingCache.routeServer = routeServer
  mappingCache.guardServer = guardServer
  return mappingCache
}

function attributionFor(event, map) {
  // The router name is the authoritative attribution: the API writes it from
  // the server/route/rule id, so a hostname change cannot mis-attribute
  // history. A guard router means the edge denied the request before the VM.
  const guard = /^cj-guard-(\d+)@/.exec(event.router)
  if (guard) {
    const ruleId = Number(guard[1])
    return {
      serverId: map.guardServer.get(ruleId) ?? map.byHost.get(event.host) ?? null,
      guardRuleId: ruleId,
      blocked: true,
    }
  }
  const direct = /^cj-server-(\d+)@/.exec(event.router)
  if (direct) return { serverId: Number(direct[1]), guardRuleId: null, blocked: false }
  const custom = /^cj-route-(\d+)@/.exec(event.router)
  if (custom) return { serverId: map.routeServer.get(Number(custom[1])) ?? null, guardRuleId: null, blocked: false }
  return { serverId: map.byHost.get(event.host) ?? null, guardRuleId: null, blocked: false }
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

const insertEvent = db.prepare(`
  insert or ignore into traffic_events
    (at, host, path, method, status, bytes, duration_ms, visitor, device, bot, pageview, source, referrer_host, server_id,
     response_kind, threat, threat_category, severity, effective, blocked, guard_rule_id, threat_scanned,
     country, country_scanned, client_ip, client_ip_scanned, dedupe, origin_status, canary)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

let sessionIngested = 0
let lastIngestAt = 0
let lastRunAt = 0
let lastSuccessAt = 0
let lastError = ''
let lastErrorLog = 0
let lastPrune = 0
let busy = false
let timer = null
let started = false
const fileCursor = { path: '', offset: 0, remainder: '' }

export function resetTrafficCaches() {
  mappingCache.byHost = null
  mappingCache.at = 0
  mappingCache.routeServer = null
  mappingCache.guardServer = null
  fileCursor.path = ''
  fileCursor.offset = 0
  fileCursor.remainder = ''
  lastPrune = 0
}

export function ingestLines(lines, { now = Date.now() } = {}) {
  const config = collectorConfig()
  const minAt = now - config.retentionDays * 86400 * 1000 - 3600 * 1000
  const maxAt = now + 300 * 1000
  const map = mapping()
  let parsed = 0
  let inserted = 0
  let skipped = 0
  let batch = []

  const flush = () => {
    if (!batch.length) return
    const rows = batch
    batch = []
    transaction(() => {
      for (const event of rows) {
        const info = insertEvent.run(
          event.at,
          event.host,
          event.path,
          event.method,
          event.status,
          event.bytes,
          event.duration_ms,
          event.visitor,
          event.device,
          event.bot ? 1 : 0,
          event.pageview ? 1 : 0,
          event.source,
          event.referrer_host,
          event.server_id,
          event.response_kind,
          event.threat,
          event.threat_category,
          event.severity,
          event.effective ? 1 : 0,
          event.blocked ? 1 : 0,
          event.guard_rule_id,
          event.threat_scanned,
          event.country,
          event.country_scanned,
          event.client_ip,
          event.client_ip_scanned,
          event.dedupe,
          event.origin_status,
          event.canary
        )
        inserted += Number(info.changes || 0)
        if (Number(info.changes || 0) > 0 && event.threat) {
          security.recordHit({
            at: event.at,
            serverId: event.server_id,
            ruleId: event.threat,
            blocked: event.blocked,
            effective: event.effective,
          })
        }
        if (Number(info.changes || 0) > 0 && event.blocked && event.guard_rule_id) {
          security.recordHit({
            at: event.at,
            serverId: event.server_id,
            ruleId: `guard:${event.guard_rule_id}`,
            blocked: true,
            effective: event.effective,
          })
        }
      }
    })
  }

  const list = Array.isArray(lines) ? lines : []
  for (const line of list) {
    const text = typeof line === 'string' ? line.trim() : ''
    if (!text) continue
    const event = parseAccessLine(text)
    if (!event) {
      skipped += 1
      continue
    }
    if (event.at < minAt || event.at > maxAt) {
      skipped += 1
      continue
    }
    const attribution = attributionFor(event, map)
    event.server_id = attribution.serverId
    event.blocked = attribution.blocked
    event.guard_rule_id = attribution.guardRuleId
    parsed += 1
    batch.push(event)
    if (batch.length >= 2000) flush()
  }
  flush()

  if (inserted) {
    sessionIngested += inserted
    lastIngestAt = Date.now()
  }
  return { parsed, inserted, skipped, considered: list.length }
}

// ---------------------------------------------------------------------------
// Log sources
// ---------------------------------------------------------------------------

function readNewLines(file) {
  let stat
  try {
    stat = statSync(file)
  } catch (error) {
    throw new Error(`cannot read the Traefik access log ${file}: ${error.code || error.message}`)
  }
  if (!stat.isFile()) throw new Error(`the Traefik access log ${file} is not a regular file`)
  if (fileCursor.path !== file || stat.size < fileCursor.offset) {
    fileCursor.path = file
    fileCursor.offset = 0
    fileCursor.remainder = ''
  }
  if (stat.size === fileCursor.offset) return []
  const fd = openSync(file, 'r')
  try {
    const length = Math.min(stat.size - fileCursor.offset, 128 * 1024 * 1024)
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, fileCursor.offset)
    fileCursor.offset += read
    const text = fileCursor.remainder + buffer.subarray(0, read).toString('utf8')
    const parts = text.split('\n')
    fileCursor.remainder = parts.pop() || ''
    // A file without newlines would grow this forever; drop an implausibly
    // long partial line instead of buffering the whole log in memory.
    if (fileCursor.remainder.length > 4 * 1024 * 1024) fileCursor.remainder = ''
    return parts
  } finally {
    closeSync(fd)
  }
}

function dockerLogs({ since, until, tail, container }) {
  const args = ['logs']
  if (tail) {
    // `docker logs --since` scans the whole json-file log (~3.5 s on a busy
    // edge). A tail is much cheaper and the gap check below falls back to
    // --since only when the tail no longer reaches the last ingested line.
    args.push('--tail', String(tail))
  } else {
    if (since) args.push('--since', new Date(since).toISOString())
    if (until) args.push('--until', new Date(until).toISOString())
  }
  args.push(container)
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      args,
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(String(stdout || ''))
          return
        }
        const detail = String(stderr || '').trim() || error.message
        if (/no such container|not found/i.test(detail)) {
          reject(new Error(`docker container "${container}" was not found — set CJ_TRAEFIK_CONTAINER`))
        } else if (error.code === 'ENOENT') {
          reject(new Error('the docker CLI is not available; set CJ_TRAEFIK_ACCESS_LOG to a JSON access log file'))
        } else {
          reject(new Error(`docker logs failed: ${detail}`))
        }
      }
    )
  })
}

function lastEventAt() {
  const row = db.prepare('select max(at) as at from traffic_events').get()
  return Number(row?.at) || 0
}

function firstEventAt(lines) {
  for (const line of lines) {
    const event = parseAccessLine(line)
    if (event) return event.at
  }
  return 0
}

async function incrementalSource(now, config) {
  if (config.path) {
    return { source: 'file', target: config.path, ...ingestLines(readNewLines(config.path), { now }) }
  }
  const retentionStart = now - config.retentionDays * 86400 * 1000
  const stored = lastEventAt()
  if (!stored) {
    const text = await dockerLogs({
      since: Math.max(retentionStart, now - config.backfillHours * 3600 * 1000),
      until: now,
      container: config.container,
    })
    return { source: 'docker', target: config.container, ...ingestLines(text.split('\n'), { now }) }
  }
  // Routine polls read the container's tail: a stream of 60 000 requests a day
  // is a handful of lines per 30 s, and --since would rescan the whole file
  // every time. The overlap is de-duplicated by the line hash.
  const tail = envInt('CJ_TRAFFIC_TAIL', 5000, 1000, 200000)
  const text = await dockerLogs({ tail, container: config.container })
  const lines = text.split('\n')
  const oldest = firstEventAt(lines)
  if (oldest && oldest > stored + 5000) {
    // The tail starts after the last row we have: more than CJ_TRAFFIC_TAIL
    // lines arrived between two polls (or the container was recreated). Read
    // the exact window once instead of silently leaving a hole.
    const catchUp = await dockerLogs({
      since: Math.max(retentionStart, stored - 15000),
      until: now,
      container: config.container,
    })
    return { source: 'docker', target: config.container, ...ingestLines(catchUp.split('\n'), { now }) }
  }
  return { source: 'docker', target: config.container, ...ingestLines(lines, { now }) }
}

async function backfillSource(now, config) {
  if (config.path) {
    // Ingest file chunks as they are read instead of collecting the whole log
    // in memory: an edge that logs a week of traffic can have a very large
    // file, and the API must stay responsive while it is backfilled.
    let parsed = 0
    let inserted = 0
    let skipped = 0
    for (;;) {
      const part = readNewLines(config.path)
      if (!part.length) break
      const result = ingestLines(part, { now })
      parsed += result.parsed
      inserted += result.inserted
      skipped += result.skipped
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return { source: 'file', target: config.path, parsed, inserted, skipped }
  }
  const retentionStart = now - config.retentionDays * 86400 * 1000
  const stored = lastEventAt()
  const from = Math.max(retentionStart, stored ? stored - 15000 : now - config.backfillHours * 3600 * 1000)
  let parsed = 0
  let inserted = 0
  let skipped = 0

  // Seed the newest lines first so opening the Analytics tab after a restart
  // is useful within a second, even when the history backfill below has hours
  // of file to scan. The overlap is deduplicated by the line hash.
  const seed = ingestLines(
    (await dockerLogs({ tail: envInt('CJ_TRAFFIC_TAIL', 5000, 1000, 200000), container: config.container })).split('\n'),
    { now }
  )
  parsed += seed.parsed
  inserted += seed.inserted
  skipped += seed.skipped

  // Walk the history backwards: each `docker logs --since/--until` scans the
  // container's log file, so the recent 24h becomes complete after the first
  // chunk instead of after the whole week.
  const chunk = 6 * 3600 * 1000
  for (let end = now; end > from + 60000; end -= chunk) {
    const start = Math.max(from, end - chunk)
    const text = await dockerLogs({ since: start, until: end, container: config.container })
    const result = ingestLines(text.split('\n'), { now })
    parsed += result.parsed
    inserted += result.inserted
    skipped += result.skipped
    // Let the event loop breathe between chunks: a week of logs is ~400 000
    // lines and the API must keep answering while it is read.
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const tail = await incrementalSource(now, config)
  return {
    source: 'docker',
    target: config.container,
    parsed: parsed + (tail.parsed || 0),
    inserted: inserted + (tail.inserted || 0),
    skipped: skipped + (tail.skipped || 0),
  }
}

function prune(config, now) {
  const cutoff = now - config.retentionDays * 86400 * 1000
  const info = db.prepare('delete from traffic_events where at < ?').run(cutoff)
  if (Number(info.changes || 0) > 0) {
    console.log(`[traffic] pruned ${Number(info.changes)} event(s) older than ${config.retentionDays}d`)
  }
  const securityDays = Number(process.env.CJ_SECURITY_RETENTION_DAYS) || 90
  const pruned = security.pruneHits(securityDays, now)
  if (pruned > 0) console.log(`[security] pruned ${pruned} hourly hit row(s) older than ${securityDays}d`)
}

export async function collectNow({ backfill = false, now = Date.now() } = {}) {
  const config = collectorConfig()
  if (!config.enabled) return { skipped: 'disabled', ingest: ingestState() }
  if (busy) return { skipped: 'busy', ingest: ingestState() }
  busy = true
  lastRunAt = Date.now()
  try {
    const result = backfill ? await backfillSource(now, config) : await incrementalSource(now, config)
    lastSuccessAt = Date.now()
    lastError = ''
    if (Date.now() - lastPrune > 3600 * 1000) {
      lastPrune = Date.now()
      prune(config, now)
    }
    return { ok: true, ...result, ingested: Number(result.inserted) || 0, ingest: ingestState() }
  } catch (error) {
    lastError = error.message
    if (Date.now() - lastErrorLog > 60000) {
      lastErrorLog = Date.now()
      console.error(`[traffic] ${error.message}`)
    }
    return { ok: false, error: error.message, ingest: ingestState() }
  } finally {
    busy = false
    lastRunAt = Date.now()
  }
}

export function startCollector() {
  if (timer || started) return timer
  const config = collectorConfig()
  if (!config.enabled) {
    console.log('[traffic] collector disabled (CJ_TRAFFIC_COLLECT=0)')
    return null
  }
  started = true
  console.log(
    `[traffic] reading ${config.path ? config.path : `docker logs ${config.container}`} every ${Math.round(config.intervalMs / 1000)}s; retention ${config.retentionDays}d`
  )
  const initial = setTimeout(() => { void collectNow({ backfill: true }) }, 800)
  initial.unref?.()
  timer = setInterval(() => { void collectNow() }, config.intervalMs)
  timer.unref?.()
  return timer
}

export function stopCollector() {
  if (timer) clearInterval(timer)
  timer = null
  started = false
}

export function ingestState() {
  const config = collectorConfig()
  const row = db.prepare('select count(*) as stored, max(at) as last from traffic_events').get()
  return {
    enabled: config.enabled,
    source: config.path ? 'file' : 'docker',
    target: config.path || config.container,
    interval_seconds: Math.round(config.intervalMs / 1000),
    retention_days: config.retentionDays,
    backfill_hours: config.backfillHours,
    collecting: Boolean(timer) || started,
    stored: Number(row?.stored) || 0,
    last_event_at: isoOrNull(Number(row?.last) || 0),
    last_run_at: isoOrNull(lastRunAt),
    last_success_at: isoOrNull(lastSuccessAt),
    last_ingest_at: isoOrNull(lastIngestAt),
    last_error: lastError || null,
    ingested: sessionIngested,
  }
}

// ---------------------------------------------------------------------------
// Country backfill
// ---------------------------------------------------------------------------

// The country and client-IP columns arrived after the first traffic release.
// The country is derived from the IP during ingest and the raw address is kept
// for the traffic window; existing rows are classified by replaying the access
// log and matching the line hash. `country_scanned` and `client_ip_scanned`
// make each pass idempotent, and a missing source (GeoIP database or IP
// storage disabled) is left unmarked so it can be backfilled later.
export async function backfillCountries({ now = Date.now() } = {}) {
  const config = collectorConfig()
  const geoReady = geo.geoAvailable()
  const storeIp = config.storeIp
  if (!geoReady && !storeIp) {
    return { scanned: 0, updated: 0, reason: geo.geoStatus().error || 'geo database unavailable' }
  }
  const pendingClauses = []
  if (geoReady) pendingClauses.push('country_scanned = 0')
  if (storeIp) pendingClauses.push('client_ip_scanned = 0')
  const pending = db.prepare(`select count(*) as n from traffic_events where ${pendingClauses.join(' or ')}`).get()
  if (!Number(pending?.n)) return { scanned: 0, updated: 0 }
  const updateCountry = geoReady
    ? db.prepare('update traffic_events set country = ?, country_scanned = 1 where dedupe = ? and country_scanned = 0')
    : null
  const updateIp = storeIp
    ? db.prepare('update traffic_events set client_ip = ?, client_ip_scanned = 1 where dedupe = ? and client_ip_scanned = 0')
    : null
  let scanned = 0
  let updated = 0
  let ipUpdated = 0
  let countryUpdated = 0
  let batch = []
  const flush = () => {
    if (!batch.length) return
    const rows = batch
    batch = []
    transaction(() => {
      for (const event of rows) {
        if (updateCountry) {
          const info = updateCountry.run(event.country || '', event.dedupe)
          countryUpdated += Number(info.changes || 0)
        }
        if (updateIp) {
          const info = updateIp.run(event.client_ip || '', event.dedupe)
          ipUpdated += Number(info.changes || 0)
        }
      }
    })
  }
  const processLines = (lines) => {
    for (const line of lines) {
      if (!line || !line.trim()) continue
      const event = parseAccessLine(line)
      if (!event) continue
      scanned += 1
      batch.push(event)
      if (batch.length >= 2000) flush()
    }
    flush()
  }
  if (config.path) {
    try {
      processLines(readFileSync(config.path, 'utf8').split('\n'))
    } catch (error) {
      return { scanned, updated, ipUpdated, countryUpdated, error: `cannot read ${config.path}: ${error.message}` }
    }
  } else {
    // `docker logs` over the whole retention window can exceed execFile's
    // maxBuffer on a busy edge. Walk it in six-hour windows, the same way the
    // initial traffic backfill does, so the memory ceiling stays bounded.
    const chunk = 6 * 3600 * 1000
    const retentionStart = now - config.retentionDays * 86400 * 1000
    try {
      for (let end = now; end > retentionStart + 60000; end -= chunk) {
        const start = Math.max(retentionStart, end - chunk)
        const text = await dockerLogs({ since: start, until: end, container: config.container })
        processLines(text.split('\n'))
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    } catch (error) {
      return { scanned, updated, ipUpdated, countryUpdated, error: error.message }
    }
  }
  // Rows whose log line has already rotated out can never be classified; mark
  // them so the next start does not repeat the whole scan. A field whose
  // source (GeoIP database or IP storage) is disabled is deliberately left
  // unmarked so it can be backfilled once that source is enabled.
  let unclassified = 0
  if (geoReady) {
    unclassified += Number(
      db.prepare('update traffic_events set country_scanned = 1 where country_scanned = 0').run().changes || 0
    )
  }
  if (storeIp) {
    unclassified += Number(
      db.prepare('update traffic_events set client_ip_scanned = 1 where client_ip_scanned = 0').run().changes || 0
    )
  }
  updated = ipUpdated + countryUpdated
  return { scanned, updated, ipUpdated, countryUpdated, unclassified }
}

// ---------------------------------------------------------------------------
// Report// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function scopeFor(server, country = '', ip = '', filter = null) {
  const text = String(server ?? '').trim()
  const clauses = []
  const params = []
  let mode = 'all'
  let id = null
  if (text === 'unattributed') {
    mode = 'unattributed'
    clauses.push('server_id is null')
  } else {
    const parsed = Number(text)
    if (Number.isInteger(parsed) && parsed > 0) {
      mode = 'server'
      id = parsed
      clauses.push('server_id = ?')
      params.push(parsed)
    }
  }
  const code = String(country || '').trim().toUpperCase()
  if (/^[A-Z]{2}$/.test(code)) {
    clauses.push('country = ?')
    params.push(code)
  }
  const address = geo.normalizeIp(ip)
  if (address && isIP(address)) {
    clauses.push('client_ip = ?')
    params.push(address)
  }
  if (filter) {
    clauses.push(`(${filter.sql})`)
    params.push(...filter.params)
  }
  return { mode, id, sql: clauses.join(' and '), params }
}

const andScope = (scope) => (scope.sql ? ` and ${scope.sql}` : '')

function totalsBetween(from, to, scope) {
  const row = db
    .prepare(
      `select count(*) as requests,
              coalesce(sum(pageview), 0) as pageviews,
              count(distinct visitor) as visitors,
              coalesce(sum(case when status >= 400 and blocked = 0 then 1 else 0 end), 0) as errors,
              coalesce(sum(case when status >= 500 and blocked = 0 then 1 else 0 end), 0) as server_errors,
              coalesce(sum(bytes), 0) as bytes,
              coalesce(avg(duration_ms), 0) as avg_ms
         from traffic_events
        where at >= ? and at < ? and bot = 0${andScope(scope)}`
    )
    .get(from, to, ...scope.params)
  return {
    requests: Number(row?.requests) || 0,
    pageviews: Number(row?.pageviews) || 0,
    visitors: Number(row?.visitors) || 0,
    errors: Number(row?.errors) || 0,
    server_errors: Number(row?.server_errors) || 0,
    bytes: Number(row?.bytes) || 0,
    avg_ms: Number(row?.avg_ms) || 0,
  }
}

function botCountBetween(from, to, scope) {
  const row = db
    .prepare(`select count(*) as n from traffic_events where at >= ? and at < ? and bot = 1${andScope(scope)}`)
    .get(from, to, ...scope.params)
  return Number(row?.n) || 0
}

function seriesBetween(from, to, bucket, scope) {
  // Buckets are offset from the report start, not from the epoch: a 24h view
  // then always has exactly 24 points, and the first one lines up with
  // `range.from` instead of sitting half a bucket to the left of the chart.
  const rows = db
    .prepare(
      `select cast((at - ?) / ? as integer) as bucket,
              count(*) as requests,
              coalesce(sum(pageview), 0) as pageviews,
              count(distinct visitor) as visitors,
              coalesce(sum(case when status >= 400 and blocked = 0 then 1 else 0 end), 0) as errors
         from traffic_events
        where at >= ? and at < ? and bot = 0${andScope(scope)}
        group by bucket
        order by bucket`
    )
    .all(from, bucket, from, to, ...scope.params)
  const botRows = db
    .prepare(
      `select cast((at - ?) / ? as integer) as bucket, count(*) as requests
         from traffic_events
        where at >= ? and at < ? and bot = 1${andScope(scope)}
        group by bucket`
    )
    .all(from, bucket, from, to, ...scope.params)
  const byBucket = new Map(rows.map((row) => [Number(row.bucket), row]))
  const botsByBucket = new Map(botRows.map((row) => [Number(row.bucket), Number(row.requests) || 0]))
  const series = []
  for (let index = 0; from + index * bucket < to; index += 1) {
    const row = byBucket.get(index)
    series.push({
      at: from + index * bucket,
      requests: Number(row?.requests) || 0,
      bot_requests: botsByBucket.get(index) || 0,
      pageviews: Number(row?.pageviews) || 0,
      visitors: Number(row?.visitors) || 0,
      errors: Number(row?.errors) || 0,
    })
  }
  return series
}

function serverRowsBetween(from, to, scope) {
  return db
    .prepare(
      `select server_id,
              count(*) as requests,
              coalesce(sum(pageview), 0) as pageviews,
              count(distinct visitor) as visitors,
              coalesce(sum(case when status >= 400 and blocked = 0 then 1 else 0 end), 0) as errors,
              coalesce(sum(bytes), 0) as bytes,
              coalesce(avg(duration_ms), 0) as avg_ms
         from traffic_events
        where at >= ? and at < ? and bot = 0${andScope(scope)}
        group by server_id`
    )
    .all(from, to, ...scope.params)
}

function hostRowsBetween(from, to, scope) {
  return db
    .prepare(
      `select host, server_id,
              count(*) as requests,
              coalesce(sum(pageview), 0) as pageviews,
              count(distinct visitor) as visitors,
              coalesce(sum(case when status >= 400 and blocked = 0 then 1 else 0 end), 0) as errors
         from traffic_events
        where at >= ? and at < ? and bot = 0${andScope(scope)}
        group by host, server_id
        order by requests desc`
    )
    .all(from, to, ...scope.params)
}

function serverDirectory() {
  return new Map(db.prepare('select id, name, hostname from servers').all().map((row) => [Number(row.id), row]))
}

function serverLabel(id, directory) {
  if (id === null || id === undefined) return 'Unattributed hosts'
  const row = directory.get(Number(id))
  return row?.name || `server #${id}`
}

function mergeServers(rowsById, hostRows, scope, directory) {
  const active = db
    .prepare('select id, name, hostname from servers where deleted_at is null order by id')
    .all()
  const entries = new Map()
  const blank = (id) => ({
    id,
    name: serverLabel(id, directory),
    hostname: directory.get(Number(id))?.hostname || '',
    hosts: [],
    requests: 0,
    pageviews: 0,
    visitors: 0,
    errors: 0,
    bytes: 0,
    avg_ms: 0,
  })
  const ensure = (id) => {
    const key = id === null || id === undefined ? 'null' : String(id)
    if (!entries.has(key)) entries.set(key, blank(id))
    return entries.get(key)
  }

  if (scope.mode === 'server') ensure(scope.id)
  else if (scope.mode === 'unattributed') {
    if (rowsById.some((row) => row.server_id === null)) ensure(null)
  } else {
    for (const row of active) ensure(Number(row.id))
    for (const row of rowsById) ensure(row.server_id === null ? null : Number(row.server_id))
  }

  for (const row of rowsById) {
    const entry = ensure(row.server_id === null ? null : Number(row.server_id))
    entry.requests = Number(row.requests) || 0
    entry.pageviews = Number(row.pageviews) || 0
    entry.visitors = Number(row.visitors) || 0
    entry.errors = Number(row.errors) || 0
    entry.bytes = Number(row.bytes) || 0
    entry.avg_ms = Number(row.avg_ms) || 0
  }

  const hostsByServer = new Map()
  for (const row of hostRows) {
    const key = row.server_id === null ? 'null' : String(row.server_id)
    if (!hostsByServer.has(key)) hostsByServer.set(key, [])
    hostsByServer.get(key).push(row.host)
  }
  for (const entry of entries.values()) {
    const key = entry.id === null ? 'null' : String(entry.id)
    entry.hosts = (hostsByServer.get(key) || []).slice(0, 6)
  }

  return [...entries.values()].sort((a, b) => {
    if (b.requests !== a.requests) return b.requests - a.requests
    if (a.id === null) return 1
    if (b.id === null) return -1
    return String(a.name).localeCompare(String(b.name))
  })
}

function topPages(from, to, scope) {
  return db
    .prepare(
      `select path, count(*) as pageviews, count(distinct visitor) as visitors
         from traffic_events
        where at >= ? and at < ? and bot = 0 and pageview = 1${andScope(scope)}
        group by path
        order by pageviews desc, path asc
        limit 12`
    )
    .all(from, to, ...scope.params)
    .map((row) => ({
      path: row.path,
      pageviews: Number(row.pageviews) || 0,
      visitors: Number(row.visitors) || 0,
    }))
}

function topPaths(from, to, scope) {
  return db
    .prepare(
      `select path, count(*) as requests, count(distinct visitor) as visitors
         from traffic_events
        where at >= ? and at < ? and bot = 0${andScope(scope)}
        group by path
        order by requests desc, path asc
        limit 12`
    )
    .all(from, to, ...scope.params)
    .map((row) => ({
      path: row.path,
      requests: Number(row.requests) || 0,
      visitors: Number(row.visitors) || 0,
    }))
}

function breakdown(from, to, scope, column, { limit = 12, exclude = '' } = {}) {
  const where = exclude ? ` and ${exclude}` : ''
  return db
    .prepare(
      `select ${column} as key, count(*) as requests, count(distinct visitor) as visitors
         from traffic_events
        where at >= ? and at < ? and bot = 0${where}${andScope(scope)}
        group by ${column}
        order by requests desc
        limit ?`
    )
    .all(from, to, ...scope.params, limit)
    .map((row) => ({
      key: row.key,
      requests: Number(row.requests) || 0,
      visitors: Number(row.visitors) || 0,
    }))
}

export function report({ range = '24h', server = '', country = '', ip = '', query = '', now = Date.now() } = {}) {
  const spec = parseTrafficRange(range)
  const config = collectorConfig()
  const to = Math.round(Number(now) || Date.now())
  const from = to - spec.seconds * 1000
  const previousFrom = from - spec.seconds * 1000
  const filter = query ? compileFilter(query) : null
  const scope = scopeFor(server, country, ip, filter)
  // The map keeps the country distribution for the current IP/server context
  // even while the country filter is active; the IP list is scoped to the
  // country but not to the selected IP, so another source can be chosen. The
  // custom filter expression applies to both, because it may describe the very
  // population the map or the IP table is meant to show.
  const mapScope = scopeFor(server, '', ip, filter)
  const ipScope = scopeFor(server, country, null, filter)
  const totals = totalsBetween(from, to, scope)
  const previous = totalsBetween(previousFrom, from, scope)
  const botRequests = botCountBetween(from, to, scope)
  const totalRequests = totals.requests + botRequests
  const directory = serverDirectory()
  const countries = db
    .prepare(
      `select country, count(*) as requests, coalesce(sum(pageview), 0) as pageviews,
              count(distinct visitor) as visitors
         from traffic_events
        where at >= ? and at < ? and bot = 0 and country != ''${andScope(mapScope)}
        group by country order by requests desc limit 250`
    )
    .all(from, to, ...mapScope.params)
    .map((row) => ({
      code: row.country,
      requests: Number(row.requests) || 0,
      pageviews: Number(row.pageviews) || 0,
      visitors: Number(row.visitors) || 0,
    }))
  const unknownCountry = db
    .prepare(
      `select count(*) as n from traffic_events
        where at >= ? and at < ? and bot = 0 and country = ''${andScope(mapScope)}`
    )
    .get(from, to, ...mapScope.params)
  const ips = db
    .prepare(
      `select client_ip as ip, max(country) as country,
              count(*) as requests,
              coalesce(sum(case when bot = 1 then 1 else 0 end), 0) as bot_requests,
              coalesce(sum(case when bot = 0 and pageview = 1 then 1 else 0 end), 0) as pageviews,
              coalesce(sum(case when bot = 0 and status >= 400 and blocked = 0 then 1 else 0 end), 0) as errors,
              coalesce(sum(case when threat != '' then 1 else 0 end), 0) as threats,
              coalesce(sum(blocked), 0) as blocked,
              count(distinct host) as hosts,
              max(at) as last_at
         from traffic_events
        where at >= ? and at < ? and client_ip != ''${andScope(ipScope)}
        group by client_ip
        order by requests desc
        limit 100`
    )
    .all(from, to, ...ipScope.params)
    .map((row) => ({
      ip: row.ip,
      country: row.country || '',
      requests: Number(row.requests) || 0,
      bot_requests: Number(row.bot_requests) || 0,
      pageviews: Number(row.pageviews) || 0,
      errors: Number(row.errors) || 0,
      threats: Number(row.threats) || 0,
      blocked: Number(row.blocked) || 0,
      hosts: Number(row.hosts) || 0,
      last_at: isoOrNull(Number(row.last_at)),
    }))

  return {
    range: {
      key: spec.key,
      seconds: spec.seconds,
      bucket_seconds: spec.bucket,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      retention_days: config.retentionDays,
    },
    totals: {
      ...totals,
      bot_requests: botRequests,
      total_requests: totalRequests,
      real_rate: totalRequests ? totals.requests / totalRequests : 0,
      bot_rate: totalRequests ? botRequests / totalRequests : 0,
      error_rate: totals.requests ? totals.errors / totals.requests : 0,
      views_per_visitor: totals.visitors ? totals.pageviews / totals.visitors : 0,
    },
    previous,
    series: seriesBetween(from, to, spec.bucket * 1000, scope),
    servers: mergeServers(serverRowsBetween(from, to, scope), hostRowsBetween(from, to, scope), scope, directory),
    hosts: hostRowsBetween(from, to, scope)
      .slice(0, 20)
      .map((row) => ({
        host: row.host,
        server_id: row.server_id,
        server: serverLabel(row.server_id, directory),
        requests: Number(row.requests) || 0,
        pageviews: Number(row.pageviews) || 0,
        visitors: Number(row.visitors) || 0,
        errors: Number(row.errors) || 0,
      })),
    pages: topPages(from, to, scope),
    paths: topPaths(from, to, scope),
    sources: breakdown(from, to, scope, 'source'),
    referrers: breakdown(from, to, scope, 'referrer_host', {
      exclude: "referrer_host != '' and source not in ('direct', 'internal')",
      limit: 10,
    }),
    devices: breakdown(from, to, scope, 'device'),
    statuses: breakdown(from, to, scope, 'status', { limit: 20 }),
    countries,
    country_unknown: Number(unknownCountry?.n) || 0,
    ips,
    ip_storage: config.storeIp,
    geo: geo.geoStatus(),
    threats: security.threatReport({ range: spec.key, server, country, ip, query, now: to }),
    ingest: ingestState(),
    generated_at: new Date(to).toISOString(),
  }
}
