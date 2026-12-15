// Threat taxonomy, per-server edge security rules and the reports behind the
// Security screen.
//
// Three layers live here:
//
//   1. Classification. Every traffic event is matched against a small,
//      reviewed catalog. The result is stored on the event (`threat`,
//      `threat_category`, `severity`, `effective`) so the Analytics report can
//      group without rescanning regexes and so history stays explainable.
//   2. Rule storage. A rule belongs to one server and is either a baseline
//      catalog entry or an operator-authored matcher. Rules are data; the
//      controller compiles the enabled ones into Traefik guard routers.
//   3. Reporting. Aggregates for the Threats panel and the Security screen,
//      plus a 90-day hourly hit history that outlives the 7-day raw traffic.
//
// Raw user agents, query strings and cookies are never stored: the classifier
// sees them in memory and persists only the category/flags. The client IP is
// stored by traffic_events for the traffic retention window (see lib/traffic),
// which is what makes source-IP filtering possible; the hourly security
// aggregates here do not carry an address.

import { isIP } from 'node:net'
import { normalizeIp } from './geo.mjs'
import { compileFilter } from './filter.mjs'
import { db, now, transaction } from './db.mjs'
import { rangeWindow } from './ranges.mjs'

// ---------------------------------------------------------------------------
// Response classification
// ---------------------------------------------------------------------------

// What the response *is*, not just its status. A 200 text/html for `/.env` is
// usually an SPA fallback; a 200 text/plain is a leak. The distinction is
// stored so the dashboard can say "observed" vs "effective".
export function responseKind(contentType = '') {
  const type = String(contentType).toLowerCase().split(';')[0].trim()
  if (!type) return 'none'
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html'
  if (type === 'application/json' || type.endsWith('+json') || type.includes('xml')) return 'json'
  if (type.startsWith('text/')) return 'text'
  if (type.startsWith('image/') || type.startsWith('font/') || type.includes('css') || type.includes('javascript')) return 'asset'
  return 'other'
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const rule = (definition) => {
  const regex = definition.matcherType === 'path_regex' ? new RegExp(definition.matcher, 'i') : null
  const uaRegex = definition.uaRegex ? new RegExp(definition.uaRegex, 'i') : null
  const methodRegex = definition.methodRegex ? new RegExp(definition.methodRegex, 'i') : null
  return {
    ...definition,
    defaultAction: 'observe',
    regex,
    test(input) {
      if (uaRegex) return uaRegex.test(String(input.userAgent || ''))
      if (methodRegex) return methodRegex.test(String(input.method || ''))
      const value = definition.pathAndQuery ? `${input.path || ''} ? ${input.query || ''}` : String(input.path || '')
      return regex ? regex.test(value) : false
    },
    effective(input, kind) {
      if (!(Number(input.status) >= 200 && Number(input.status) < 300)) return false
      if (definition.category === 'cms' || definition.category === 'scanner' || definition.category === 'injection') return false
      if (definition.category === 'method_abuse') return false
      // A 2xx that is still HTML is almost always the app's catch-all. Do not
      // call it an exposure; let an operator review the sample.
      return kind !== 'html' && kind !== 'none'
    },
  }
}

export const THREAT_RULES = [
  rule({
    id: 'traversal',
    name: 'Path traversal',
    category: 'traversal',
    severity: 'high',
    matcherType: 'path_regex',
    matcher: String.raw`(\.\.[/\\]|%2e%2e|%252e%252e|(^|/)(etc/passwd|etc/shadow|windows/win\.ini|boot\.ini)$)`,
    description: 'Directory traversal and sensitive system-file probes.',
    pathAndQuery: true,
  }),
  rule({
    id: 'injection',
    name: 'Injection probe',
    category: 'injection',
    severity: 'high',
    matcherType: 'path_regex',
    matcher: String.raw`(jndi:|union(\s|\+|%20)+select|<script|%3cscript|eval\(|base64_decode|(^|&)(cmd|shell|exec|system)=)`,
    description: 'Request path or query carries a common exploit signature.',
    pathAndQuery: true,
  }),
  rule({
    id: 'dotfiles',
    name: 'Dotfiles and environment files',
    category: 'sensitive_file',
    severity: 'high',
    matcherType: 'path_regex',
    matcher: String.raw`(^|/)(\.env(\..*)?|\.git(/.*)?|\.svn(/.*)?|\.hg(/.*)?|\.aws(/.*)?|\.ssh(/.*)?|\.docker(/.*)?|\.npmrc|\.htpasswd|\.htaccess)$`,
    description: 'Environment files, VCS metadata, cloud credentials and shell/SSH material.',
  }),
  rule({
    id: 'debug',
    name: 'Debug and profiler endpoints',
    category: 'debug_exposure',
    severity: 'high',
    matcherType: 'path_regex',
    matcher: String.raw`(^|/)(_environment|_profiler(/.*)?|_wdt(/.*)?|phpinfo(\.php)?|_phpinfo\.php|info\.php|server-status|server-info|actuator(/.*)?|env\.php|\.pam_environment)$`,
    description: 'Symfony profiler/environment, PHP info, Spring actuator and status pages.',
  }),
  rule({
    id: 'backups',
    name: 'Backup and editor artifacts',
    category: 'sensitive_file',
    severity: 'medium',
    matcherType: 'path_regex',
    matcher: String.raw`(^|/)[^/]*(\.bak|\.old|\.backup|\.orig|\.swp|\.swo|\.tmp|\.sql|\.zip|\.tar|\.tar\.gz|\.tgz|\.rar|\.7z)$`,
    description: 'Backup archives, database dumps and editor swap files under a web root.',
  }),
  rule({
    id: 'cms',
    name: 'CMS and admin probes',
    category: 'cms_probe',
    severity: 'medium',
    matcherType: 'path_regex',
    matcher: String.raw`(^|/)(wp-login\.php|wp-admin(/.*)?|wp-content(/.*)?|wp-includes(/.*)?|xmlrpc\.php|administrator(/.*)?|joomla(/.*)?|setup-config\.php|phpmyadmin(/.*)?|pma(/.*)?|typo3(/.*)?)$`,
    description: 'WordPress, Joomla, phpMyAdmin and generic administrator probes.',
  }),
  rule({
    id: 'scanner',
    name: 'Known scanner user agent',
    category: 'scanner_ua',
    severity: 'low',
    matcherType: 'ua_regex',
    matcher: String.raw`sqlmap|nikto|nuclei|zgrab|masscan|censys|acunetix|nessus|openvas|wpscan|dirbuster|gobuster|feroxbuster|ffuf|nmap`,
    description: 'User-Agent of a known vulnerability scanner.',
    uaRegex: String.raw`sqlmap|nikto|nuclei|zgrab|masscan|censys|acunetix|nessus|openvas|wpscan|dirbuster|gobuster|feroxbuster|ffuf|nmap`,
  }),
  rule({
    id: 'dangerous-methods',
    name: 'Dangerous HTTP methods',
    category: 'method_abuse',
    severity: 'medium',
    matcherType: 'method_regex',
    matcher: 'TRACE|TRACK|CONNECT',
    description: 'Trace/debug and tunnel verbs that a web app should not accept.',
    methodRegex: '^(TRACE|TRACK|CONNECT)$',
  }),
]

export const THREAT_BY_ID = new Map(THREAT_RULES.map((entry) => [entry.id, entry]))
export const BASELINE_RULES = THREAT_RULES

export const CATEGORY_LABELS = {
  sensitive_file: 'Sensitive file',
  debug_exposure: 'Debug exposure',
  cms_probe: 'CMS probe',
  traversal: 'Traversal',
  injection: 'Injection',
  scanner_ua: 'Scanner',
  method_abuse: 'Method abuse',
  custom: 'Custom',
}

// The classifier returns the first catalog match. Order matters: a path such
// as `/administrator/.env` is primarily a sensitive-file probe, not a generic
// CMS probe, so dotfiles is deliberately before cms.
export function classifyRequest(input = {}) {
  const kind = responseKind(input.contentType)
  for (const entry of THREAT_RULES) {
    if (!entry.test(input)) continue
    return {
      threat: entry.id,
      category: entry.category,
      severity: entry.severity,
      effective: entry.effective(input, kind),
      response_kind: kind,
      rule: entry,
    }
  }
  return { threat: '', category: '', severity: '', effective: false, response_kind: kind, rule: null }
}

// ---------------------------------------------------------------------------
// Rule compilation (Traefik file provider)
// ---------------------------------------------------------------------------

export const MATCHER_TYPES = ['path_exact', 'path_prefix', 'path_regex', 'ua_regex', 'ip_cidr', 'method_regex']

const escapeRuleValue = (value) => String(value)
const escapeHost = (value) => String(value).trim().toLowerCase().replace(/[^a-z0-9.*-]/g, '')

export function validateRegex(value, { path = false } = {}) {
  const text = String(value || '').trim()
  if (!text || text.length > 512) throw new Error('matcher must be 1-512 characters')
  if (text.includes('`')) throw new Error('matcher must not contain a backtick')
  if (path && !text.startsWith('/')) throw new Error('path matchers must start with /')
  // Traefik uses Go RE2. Reject constructs RE2 does not support instead of
  // letting Traefik log a router error later.
  if (/\(\?<|\(\?=|\(\?!|\\[1-9]/.test(text)) {
    throw new Error('regex uses a look-around or backreference, which RE2 does not support')
  }
  try {
    new RegExp(text)
  } catch {
    throw new Error('matcher is not a valid regular expression')
  }
  return text
}

export function validateCidr(value) {
  const [address, prefix] = String(value || '').split('/')
  if (!isIP(address)) throw new Error('ip_cidr must be an IP address, optionally with a CIDR prefix')
  if (prefix !== undefined) {
    const bits = Number(prefix)
    const max = isIP(address) === 4 ? 32 : 128
    if (!Number.isInteger(bits) || bits < 0 || bits > max) throw new Error('ip_cidr has an invalid prefix length')
  }
  return String(value)
}

export function traefikMatcher(matcherType, matcher) {
  const value = String(matcher ?? '').trim()
  switch (matcherType) {
    case 'path_exact':
      return `Path(\`${escapeRuleValue(value)}\`)`
    case 'path_prefix':
      return `PathPrefix(\`${escapeRuleValue(value)}\`)`
    case 'path_regex':
      return `PathRegexp(\`${escapeRuleValue(value)}\`)`
    case 'ua_regex':
      return `HeaderRegexp(\`User-Agent\`, \`${escapeRuleValue(value)}\`)`
    case 'ip_cidr':
      return `ClientIP(\`${escapeRuleValue(value)}\`)`
    case 'method_regex': {
      const methods = value
        .split('|')
        .map((method) => method.trim().toUpperCase())
        .filter(Boolean)
      if (!methods.length || methods.some((method) => !/^[A-Z]+$/.test(method))) {
        throw new Error('method_regex must be one or more HTTP methods separated by |')
      }
      return `(${methods.map((method) => `Method(\`${method}\`)`).join(' || ')})`
    }
    default:
      throw new Error(`unsupported matcher type: ${matcherType}`)
  }
}

export function hostsForServer(serverId) {
  const server = db.prepare('select id, hostname from servers where id = ? and deleted_at is null').get(Number(serverId))
  if (!server) return null
  const hosts = new Set([escapeHost(server.hostname)])
  for (const row of db.prepare('select hostname from server_routes where server_id = ? and enabled = 1').all(Number(serverId))) {
    hosts.add(escapeHost(row.hostname))
  }
  hosts.delete('')
  return [...hosts]
}

export function guardExpression(hosts, matcher) {
  if (!hosts.length) return null
  const hostExpr =
    hosts.length === 1
      ? `Host(\`${hosts[0]}\`)`
      : `(${hosts.map((host) => `Host(\`${host}\`)`).join(' || ')})`
  return `${hostExpr} && (${matcher}) && !Path(\`/api/health\`) && !PathPrefix(\`/.well-known/acme-challenge/\`)`
}

// ---------------------------------------------------------------------------
// Settings and rules
// ---------------------------------------------------------------------------

export const SECURITY_MODES = ['off', 'observe', 'block']
export const DEFAULT_RATE_LIMIT = { average: 50, burst: 100, period: '1s' }

function parseRateLimit(value) {
  if (!value) return null
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  return parsed
}

function validRateLimit(input) {
  if (input === null || input === undefined || input === '') return null
  if (typeof input !== 'object') throw new Error('rate_limit must be an object or null')
  const average = Number(input.average)
  const burst = Number(input.burst)
  const period = String(input.period || '1s')
  if (!Number.isInteger(average) || average < 1 || average > 100000) throw new Error('rate limit average must be 1-100000')
  if (!Number.isInteger(burst) || burst < average || burst > 1000000) throw new Error('rate limit burst must be >= average')
  if (!/^\d+(ms|s|m|h)$/.test(period)) throw new Error('rate limit period must look like 1s, 10s, 1m')
  return { average, burst, period }
}

export function getSettings(serverId) {
  const id = Number(serverId)
  let row = db.prepare('select * from server_security_settings where server_id = ?').get(id)
  if (!row) {
    db.prepare(
      "insert into server_security_settings (server_id, mode, rate_limit, updated, updated_by) values (?, 'observe', '', ?, 'admin')"
    ).run(id, now())
    row = db.prepare('select * from server_security_settings where server_id = ?').get(id)
  }
  return { ...row, rate_limit: parseRateLimit(row.rate_limit), rate_limit_json: row.rate_limit || '' }
}

export function updateSettings(serverId, input = {}, actor = 'admin') {
  const id = Number(serverId)
  const server = db.prepare('select id from servers where id = ? and deleted_at is null').get(id)
  if (!server) throw new Error('server not found')
  const current = getSettings(id)
  const mode = input.mode === undefined ? current.mode : String(input.mode)
  if (!SECURITY_MODES.includes(mode)) throw new Error(`mode must be one of ${SECURITY_MODES.join(', ')}`)
  const rateLimit =
    input.rate_limit === undefined ? parseRateLimit(current.rate_limit_json) : validRateLimit(input.rate_limit)
  db.prepare(
    'update server_security_settings set mode = ?, rate_limit = ?, updated = ?, updated_by = ? where server_id = ?'
  ).run(mode, rateLimit ? JSON.stringify(rateLimit) : '', now(), actor, id)
  recordAudit({
    actor,
    action: 'settings.update',
    serverId: id,
    before: { mode: current.mode, rate_limit: current.rate_limit },
    after: { mode, rate_limit: rateLimit },
  })
  return getSettings(id)
}

export function ensureBaselineRules(serverId) {
  const id = Number(serverId)
  const rows = db.prepare('select baseline_id from server_security_rules where server_id = ? and baseline_id is not null').all(id)
  const existing = new Set(rows.map((row) => row.baseline_id))
  const at = now()
  for (const entry of BASELINE_RULES) {
    if (existing.has(entry.id)) continue
    db.prepare(
      `insert into server_security_rules
         (server_id, name, source, baseline_id, category, matcher_type, matcher, action, deny_status, priority, enabled, note, created, updated, created_by)
       values (?, ?, 'baseline', ?, ?, ?, ?, 'observe', 403, 100, 1, ?, ?, ?, 'system')`
    ).run(id, entry.name, entry.id, entry.category, entry.matcherType, entry.matcher, entry.description, at, at)
  }
}

function ruleStats(serverId) {
  const days = Number(process.env.CJ_SECURITY_RETENTION_DAYS) || 90
  const cutoff = Math.floor(Date.now() / 3600000) * 3600000 - days * 24 * 3600000
  const rows = db
    .prepare(
      `select rule_id, sum(requests) as requests, sum(blocked) as blocked, sum(effective) as effective, max(last_at) as last_at
         from security_hits_hourly where server_id = ? and hour >= ? group by rule_id`
    )
    .all(Number(serverId), cutoff)
  return new Map(rows.map((row) => [row.rule_id, row]))
}

export function serializeRule(row, stats) {
  const key = row.source === 'baseline' && row.baseline_id ? row.baseline_id : `guard:${row.id}`
  const hit = stats.get(key)
  let compiled = ''
  try {
    compiled = traefikMatcher(row.matcher_type, row.matcher)
  } catch (error) {
    compiled = `invalid: ${error.message}`
  }
  return {
    id: row.id,
    server_id: row.server_id,
    name: row.name,
    source: row.source,
    baseline_id: row.baseline_id,
    category: row.category,
    matcher_type: row.matcher_type,
    matcher: row.matcher,
    action: row.action,
    deny_status: row.deny_status,
    priority: row.priority,
    enabled: Boolean(row.enabled),
    note: row.note,
    created: row.created,
    updated: row.updated,
    created_by: row.created_by,
    compiled,
    hits: Number(hit?.requests) || 0,
    blocked: Number(hit?.blocked) || 0,
    effective: Number(hit?.effective) || 0,
    last_hit_at: hit?.last_at ? new Date(Number(hit.last_at)).toISOString() : null,
  }
}

export function listRules(serverId) {
  ensureBaselineRules(serverId)
  const stats = ruleStats(serverId)
  const rows = db
    .prepare('select * from server_security_rules where server_id = ? order by source asc, priority asc, id asc')
    .all(Number(serverId))
  return rows.map((row) => serializeRule(row, stats))
}

export function findRule(id) {
  return db.prepare('select * from server_security_rules where id = ?').get(Number(id))
}

export function validateRuleInput(input = {}, { baseline = false } = {}) {
  const name = String(input.name || '').trim()
  if (!baseline && (!name || name.length > 80)) throw new Error('name must be 1-80 characters')
  const matcherType = baseline ? 'path_regex' : String(input.matcher_type || '')
  if (!MATCHER_TYPES.includes(matcherType)) throw new Error(`matcher_type must be one of ${MATCHER_TYPES.join(', ')}`)
  let matcher = String(input.matcher || '').trim()
  if (!baseline) {
    if (matcherType === 'ip_cidr') matcher = validateCidr(matcher)
    else if (matcherType === 'method_regex') {
      matcher = matcher
        .split('|')
        .map((method) => method.trim().toUpperCase())
        .filter(Boolean)
        .join('|')
      if (!/^[A-Z]+(\|[A-Z]+)*$/.test(matcher)) throw new Error('method_regex must be HTTP methods separated by |')
    } else if (matcherType === 'ua_regex') validateRegex(matcher)
    else if (matcherType === 'path_regex') {
      validateRegex(matcher)
    } else {
      if (!matcher.startsWith('/')) throw new Error('path matchers must start with /')
      if (matcher.length > 512 || matcher.includes('`')) throw new Error('invalid path matcher')
    }
    traefikMatcher(matcherType, matcher)
  }
  const action = String(input.action || 'observe')
  if (!['observe', 'block'].includes(action)) throw new Error('action must be observe or block')
  const denyStatus = Number(input.deny_status || 403)
  if (![403, 404].includes(denyStatus)) throw new Error('deny_status must be 403 or 404')
  const priority = Number(input.priority || 100)
  if (!Number.isInteger(priority) || priority < 1 || priority > 1000) throw new Error('priority must be 1-1000')
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled)
  const category = String(input.category || 'custom').slice(0, 40)
  const note = String(input.note || '').slice(0, 500)
  return { name, matcherType, matcher, action, denyStatus, priority, enabled, category, note }
}

export function createRule(serverId, input = {}, actor = 'admin') {
  const id = Number(serverId)
  const server = db.prepare('select id from servers where id = ? and deleted_at is null').get(id)
  if (!server) throw new Error('server not found')
  const value = validateRuleInput(input)
  const at = now()
  const info = db
    .prepare(
      `insert into server_security_rules
         (server_id, name, source, baseline_id, category, matcher_type, matcher, action, deny_status, priority, enabled, note, created, updated, created_by)
       values (?, ?, 'custom', null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      value.name,
      value.category,
      value.matcherType,
      value.matcher,
      value.action,
      value.denyStatus,
      value.priority,
      value.enabled ? 1 : 0,
      value.note,
      at,
      at,
      actor
    )
  const row = findRule(Number(info.lastInsertRowid))
  recordAudit({ actor, action: 'rule.create', serverId: id, ruleId: row.id, after: row })
  return row
}

export function updateRule(id, input = {}, actor = 'admin') {
  const row = findRule(id)
  if (!row) throw new Error('rule not found')
  if (row.source === 'baseline') {
    // Baseline matchers are reviewed in code; per server, only the response
    // (observe/block/off) can be changed.
    const value = validateRuleInput(
      {
        name: row.name,
        matcher_type: row.matcher_type,
        matcher: row.matcher,
        action: input.action === undefined ? row.action : input.action,
        deny_status: input.deny_status === undefined ? row.deny_status : input.deny_status,
        priority: input.priority === undefined ? row.priority : input.priority,
        enabled: input.enabled === undefined ? Boolean(row.enabled) : input.enabled,
        category: row.category,
        note: input.note === undefined ? row.note : input.note,
      },
      { baseline: true }
    )
    const at = now()
    db.prepare(
      'update server_security_rules set action = ?, deny_status = ?, priority = ?, enabled = ?, note = ?, updated = ? where id = ?'
    ).run(value.action, value.denyStatus, value.priority, value.enabled ? 1 : 0, value.note, at, row.id)
    recordAudit({ actor, action: 'rule.update', serverId: row.server_id, ruleId: row.id, before: row, after: findRule(row.id) })
    return findRule(row.id)
  }
  const value = validateRuleInput({ ...row, ...input, matcher_type: input.matcher_type ?? row.matcher_type, matcher: input.matcher ?? row.matcher })
  const at = now()
  db.prepare(
    `update server_security_rules
        set name = ?, category = ?, matcher_type = ?, matcher = ?, action = ?, deny_status = ?, priority = ?, enabled = ?, note = ?, updated = ?
      where id = ?`
  ).run(
    value.name,
    value.category,
    value.matcherType,
    value.matcher,
    value.action,
    value.denyStatus,
    value.priority,
    value.enabled ? 1 : 0,
    value.note,
    at,
    row.id
  )
  recordAudit({ actor, action: 'rule.update', serverId: row.server_id, ruleId: row.id, before: row, after: findRule(row.id) })
  return findRule(row.id)
}

export function deleteRule(id, actor = 'admin') {
  const row = findRule(id)
  if (!row) throw new Error('rule not found')
  if (row.source === 'baseline') throw new Error('baseline rules are disabled, not deleted')
  db.prepare('delete from server_security_rules where id = ?').run(row.id)
  recordAudit({ actor, action: 'rule.delete', serverId: row.server_id, ruleId: row.id, before: row })
  return row
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export function recordAudit({ actor = 'admin', action, serverId = null, ruleId = null, before = null, after = null, reason = '' }) {
  db.prepare(
    'insert into security_audit (at, actor, action, server_id, rule_id, before_json, after_json, reason) values (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(now(), actor, action, serverId, ruleId, JSON.stringify(before || {}), JSON.stringify(after || {}), String(reason || ''))
}

export function listAudit({ serverId = null, limit = 50 } = {}) {
  const rows =
    serverId === null || serverId === ''
      ? db.prepare('select * from security_audit order by id desc limit ?').all(Number(limit) || 50)
      : db.prepare('select * from security_audit where server_id = ? order by id desc limit ?').all(Number(serverId), Number(limit) || 50)
  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    server_id: row.server_id,
    rule_id: row.rule_id,
    reason: row.reason,
    before: safeJson(row.before_json),
    after: safeJson(row.after_json),
  }))
}

function safeJson(value) {
  try {
    return JSON.parse(value || '{}')
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------------------
// Enforcement view
// ---------------------------------------------------------------------------

// Everything buildRoutes() needs: servers in block mode, their enabled rules,
// the compiled matcher and the hostnames it applies to.
export function guardRules() {
  const rows = db
    .prepare(
      `select r.*, s.hostname, s.deleted_at
         from server_security_rules r
         join servers s on s.id = r.server_id
         join server_security_settings t on t.server_id = r.server_id
        where s.deleted_at is null and t.mode = 'block' and r.enabled = 1 and r.action = 'block'
        order by r.server_id, r.priority desc, r.id`
    )
    .all()
  const hostsCache = new Map()
  const guards = []
  for (const row of rows) {
    if (!hostsCache.has(row.server_id)) hostsCache.set(row.server_id, hostsForServer(row.server_id) || [])
    const hosts = hostsCache.get(row.server_id)
    let matcher
    try {
      matcher = traefikMatcher(row.matcher_type, row.matcher)
    } catch (error) {
      console.error(`[security] rule ${row.id} cannot compile: ${error.message}`)
      continue
    }
    const expression = guardExpression(hosts, matcher)
    if (!expression || expression.length > 3800) {
      console.error(`[security] rule ${row.id} skipped: expression too long or no hosts`)
      continue
    }
    guards.push({ row, hosts, expression })
  }
  return guards
}

export function rateLimitedServers() {
  const rows = db
    .prepare(
      `select t.server_id, t.rate_limit from server_security_settings t join servers s on s.id = t.server_id
        where s.deleted_at is null and t.mode = 'block' and t.rate_limit != ''`
    )
    .all()
  const out = new Map()
  for (const row of rows) {
    const value = parseRateLimit(row.rate_limit)
    if (value) out.set(Number(row.server_id), value)
  }
  return out
}

// ---------------------------------------------------------------------------
// Hourly history
// ---------------------------------------------------------------------------

const hitStatement = db.prepare(`
  insert into security_hits_hourly (hour, server_id, rule_id, requests, blocked, effective, first_at, last_at)
  values (?, ?, ?, 1, ?, ?, ?, ?)
  on conflict(hour, server_id, rule_id) do update set
    requests = requests + 1,
    blocked = blocked + excluded.blocked,
    effective = effective + excluded.effective,
    first_at = min(first_at, excluded.first_at),
    last_at = max(last_at, excluded.last_at)
`)

// Called inside the traffic ingest transaction (no nested transaction here).
export function recordHit({ at, serverId, ruleId, blocked = false, effective = false }) {
  if (!ruleId) return
  const time = Number(at) || Date.now()
  const hour = Math.floor(time / 3600000) * 3600000
  hitStatement.run(hour, Number(serverId) || 0, String(ruleId), blocked ? 1 : 0, effective ? 1 : 0, time, time)
}

export function pruneHits(days = 90, nowMs = Date.now()) {
  const cutoff = Math.floor(nowMs / 3600000) * 3600000 - days * 86400 * 1000
  const info = db.prepare('delete from security_hits_hourly where hour < ?').run(cutoff)
  return Number(info.changes || 0)
}

// ---------------------------------------------------------------------------
// Rule preview
// ---------------------------------------------------------------------------

// Compile a matcher and count what it would have matched in a window. Only
// path matchers can be replayed here: the traffic store deliberately keeps no
// raw user agent or IP, so UA/CIDR previews return an explicit note instead of
// pretending the history is complete.
export function previewRule({ server = '', matcherType = 'path_exact', matcher = '', range = '7d', now: nowMs = Date.now() } = {}) {
  const value = validateRuleInput({
    name: 'preview',
    matcher_type: matcherType,
    matcher,
    action: 'observe',
    deny_status: 403,
    priority: 100,
    enabled: true,
  })
  const compiled = traefikMatcher(value.matcherType, value.matcher)
  const { spec, from, to } = rangeWindow(range, nowMs)
  const scope = scopeFor(server)
  const base = {
    matcher_type: value.matcherType,
    matcher: value.matcher,
    compiled,
    range: { key: spec.key, from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    browsers_only: true,
    note: '',
  }
  if (!['path_exact', 'path_prefix', 'path_regex'].includes(value.matcherType)) {
    return {
      ...base,
      matched_requests: 0,
      matched_visitors: 0,
      paths: [],
      note: 'User-agent and CIDR rule previews are not replayed; the edge evaluates them live.',
    }
  }
  const rows = db
    .prepare(
      `select path, count(*) as requests, count(distinct visitor) as visitors
         from traffic_events
        where at >= ? and at < ? and threat_scanned = 1${scope.sql}
        group by path`
    )
    .all(from, to, ...scope.params)
  let regex = null
  if (value.matcherType === 'path_regex') regex = new RegExp(value.matcher, 'i')
  const matches = []
  let requests = 0
  let visitors = 0
  for (const row of rows) {
    const path = String(row.path)
    const hit =
      value.matcherType === 'path_exact'
        ? path === value.matcher
        : value.matcherType === 'path_prefix'
          ? path.startsWith(value.matcher)
          : regex.test(path)
    if (!hit) continue
    matches.push({ path, requests: Number(row.requests) || 0, visitors: Number(row.visitors) || 0 })
    requests += Number(row.requests) || 0
    visitors += Number(row.visitors) || 0
  }
  matches.sort((a, b) => b.requests - a.requests)
  return {
    ...base,
    matched_requests: requests,
    matched_visitors: visitors,
    paths: matches.slice(0, 20),
    note: visitors ? 'Visitor counts are summed per path, so a visitor hitting two paths is counted twice.' : '',
  }
}

// ---------------------------------------------------------------------------
// Threat report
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
  const address = normalizeIp(ip)
  if (address && isIP(address)) {
    clauses.push('client_ip = ?')
    params.push(address)
  }
  if (filter) {
    clauses.push(`(${filter.sql})`)
    params.push(...filter.params)
  }
  return { sql: clauses.length ? ` and ${clauses.join(' and ')}` : '', params, mode, id }
}

function serverNames() {
  return new Map(db.prepare('select id, name, hostname from servers').all().map((row) => [Number(row.id), row]))
}

export function threatReport({ range = '24h', server = '', country = '', ip = '', query = '', now: nowMs = Date.now() } = {}) {
  const { spec, from, to, bucket } = rangeWindow(range, nowMs)
  const filter = query ? compileFilter(query) : null
  const scope = scopeFor(server, country, ip, filter)
  const names = serverNames()
  const where = `at >= ? and at < ? and threat != ''${scope.sql}`
  const params = [from, to, ...scope.params]

  const totalsRow = db
    .prepare(
      `select count(*) as requests,
              count(distinct path) as paths,
              count(distinct visitor) as visitors,
              coalesce(sum(blocked), 0) as blocked,
              coalesce(sum(effective), 0) as effective
         from traffic_events where ${where}`
    )
    .get(...params)

  const categories = db
    .prepare(
      `select threat, threat_category as category, severity,
              count(*) as requests, count(distinct visitor) as visitors,
              coalesce(sum(blocked), 0) as blocked, coalesce(sum(effective), 0) as effective,
              max(at) as last_at
         from traffic_events where ${where}
        group by threat, threat_category, severity
        order by requests desc`
    )
    .all(...params)
    .map((row) => ({
      threat: row.threat,
      category: row.category,
      label: CATEGORY_LABELS[row.category] || row.category,
      severity: row.severity,
      requests: Number(row.requests) || 0,
      visitors: Number(row.visitors) || 0,
      blocked: Number(row.blocked) || 0,
      effective: Number(row.effective) || 0,
      last_at: isoFromMs(row.last_at),
    }))

  const paths = db
    .prepare(
      `select path, threat, threat_category as category, severity,
              count(*) as requests, count(distinct visitor) as visitors,
              count(distinct server_id) as servers,
              group_concat(distinct server_id) as server_ids,
              coalesce(sum(blocked), 0) as blocked, coalesce(sum(effective), 0) as effective,
              min(at) as first_at, max(at) as last_at
         from traffic_events where ${where}
        group by path, threat, threat_category, severity
        order by requests desc, last_at desc
        limit 50`
    )
    .all(...params)
    .map((row) => ({
      path: row.path,
      threat: row.threat,
      category: row.category,
      label: CATEGORY_LABELS[row.category] || row.category,
      severity: row.severity,
      requests: Number(row.requests) || 0,
      visitors: Number(row.visitors) || 0,
      servers: Number(row.servers) || 0,
      server_ids: String(row.server_ids || '')
        .split(',')
        .map(Number)
        .filter((id) => Number.isInteger(id) && id > 0),
      blocked: Number(row.blocked) || 0,
      effective: Number(row.effective) || 0,
      first_at: isoFromMs(row.first_at),
      last_at: isoFromMs(row.last_at),
    }))

  const servers = db
    .prepare(
      `select server_id, count(*) as requests, coalesce(sum(blocked), 0) as blocked,
              coalesce(sum(effective), 0) as effective, max(at) as last_at
         from traffic_events where ${where}
        group by server_id order by requests desc`
    )
    .all(...params)
    .map((row) => ({
      id: row.server_id,
      name: row.server_id === null ? 'Unattributed hosts' : names.get(Number(row.server_id))?.name || `server #${row.server_id}`,
      requests: Number(row.requests) || 0,
      blocked: Number(row.blocked) || 0,
      effective: Number(row.effective) || 0,
      last_at: isoFromMs(row.last_at),
    }))

  const seriesRows = db
    .prepare(
      `select cast((at - ?) / ? as integer) as bucket,
              count(*) as requests, coalesce(sum(blocked), 0) as blocked, coalesce(sum(effective), 0) as effective
         from traffic_events where ${where}
        group by bucket order by bucket`
    )
    .all(from, bucket, ...params)
  const byBucket = new Map(seriesRows.map((row) => [Number(row.bucket), row]))
  const series = []
  for (let index = 0; from + index * bucket < to; index += 1) {
    const row = byBucket.get(index)
    series.push({
      at: from + index * bucket,
      requests: Number(row?.requests) || 0,
      blocked: Number(row?.blocked) || 0,
      effective: Number(row?.effective) || 0,
    })
  }

  return {
    range: {
      key: spec.key,
      seconds: spec.seconds,
      bucket_seconds: spec.bucket,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    },
    totals: {
      requests: Number(totalsRow?.requests) || 0,
      paths: Number(totalsRow?.paths) || 0,
      visitors: Number(totalsRow?.visitors) || 0,
      blocked: Number(totalsRow?.blocked) || 0,
      effective: Number(totalsRow?.effective) || 0,
    },
    categories,
    paths,
    servers,
    series,
  }
}

function isoFromMs(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? new Date(number).toISOString() : null
}

// ---------------------------------------------------------------------------
// Backfill (threat columns arrived after the first traffic release)
// ---------------------------------------------------------------------------

export async function backfillThreats({ batchSize = 2000 } = {}) {
  let total = 0
  for (;;) {
    const rows = db
      .prepare('select id, at, server_id, path, method, status, pageview, bot, response_kind from traffic_events where threat_scanned = 0 limit ?')
      .all(batchSize)
    if (!rows.length) break
    transaction(() => {
      const update = db.prepare(
        'update traffic_events set response_kind = ?, threat = ?, threat_category = ?, severity = ?, effective = ?, threat_scanned = 1 where id = ?'
      )
      for (const row of rows) {
        const contentType = row.pageview ? 'text/html' : ''
        const result = classifyRequest({
          path: row.path,
          method: row.method,
          status: row.status,
          bot: Boolean(row.bot),
          contentType,
        })
        update.run(result.response_kind, result.threat, result.category, result.severity, result.effective ? 1 : 0, row.id)
        if (result.threat) {
          recordHit({ at: row.at, serverId: row.server_id, ruleId: result.threat, blocked: false, effective: result.effective })
        }
      }
    })
    total += rows.length
    // Yield so the API and the traffic collector keep running.
    await new Promise((resolve) => setImmediate(resolve))
    if (rows.length < batchSize) break
  }
  return total
}

export function securitySummary(nowMs = Date.now()) {
  const servers = db.prepare('select id, name, hostname, status from servers where deleted_at is null order by id').all()
  const since = nowMs - 24 * 3600 * 1000
  const counts = db
    .prepare(
      `select server_id, count(*) as requests, coalesce(sum(blocked), 0) as blocked
         from traffic_events where at >= ? and threat != '' group by server_id`
    )
    .all(since)
  const byServer = new Map(counts.map((row) => [Number(row.server_id), row]))
  for (const server of servers) ensureBaselineRules(server.id)
  const ruleCounts = db
    .prepare('select server_id, count(*) as rules, sum(case when action = \'block\' and enabled = 1 then 1 else 0 end) as blocking from server_security_rules group by server_id')
    .all()
  const rulesByServer = new Map(ruleCounts.map((row) => [Number(row.server_id), row]))
  return servers.map((server) => {
    const settings = getSettings(server.id)
    const rule = rulesByServer.get(Number(server.id))
    const hit = byServer.get(Number(server.id))
    return {
      id: server.id,
      name: server.name,
      hostname: server.hostname,
      status: server.status,
      mode: settings.mode,
      rate_limit: settings.rate_limit,
      rules: Number(rule?.rules) || 0,
      blocking: Number(rule?.blocking) || 0,
      threats_24h: Number(hit?.requests) || 0,
      blocked_24h: Number(hit?.blocked) || 0,
    }
  })
}
