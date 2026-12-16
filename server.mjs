// codx-cloud-engine — Hetzner-compatible API for one host.
//
// Public API:  /v1/*          (Bearer project token)
// Admin UI:    /dashboard     (admin password session)
// Traefik UI:  admin-host subdomain (forwardAuth to this process)
// Health:      /healthz
//
// The engine is QEMU (lib/qemu.mjs). State is SQLite (lib/db.mjs). Traefik is
// the only public entry point; this process listens only on the private bridge
// address and loopback.

import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { isIP } from 'node:net'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { WebSocketServer } from 'ws'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {
  db,
  PROJECT_ID,
  TOKEN,
  apiKeyScope,
  authenticateRequest,
  createApiKey,
  listApiKeys,
  now,
  revokeApiKey,
  transaction,
} from './lib/db.mjs'
import * as catalog from './lib/catalog.mjs'
import * as engine from './lib/qemu.mjs'
import * as templates from './lib/templates.mjs'
import * as apps from './lib/apps.mjs'
import * as appDeployments from './lib/appDeployments.mjs'
import * as monitor from './lib/monitor.mjs'
import * as traffic from './lib/traffic.mjs'
import * as canary from './lib/canary.mjs'
import * as security from './lib/security.mjs'
import * as savedQueries from './lib/queries.mjs'
import { memoryCapacityProblem, resizeProblem } from './lib/resize.mjs'
import * as access from './lib/access.mjs'
import { attachSshTerminal } from './lib/terminal.mjs'
import { isDashboardPath, safeNext } from './lib/routing.mjs'
import { hostWithinDomain, normalizeDomain, normalizeHostname } from './lib/domains.mjs'

const packageInfo = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const PRODUCT_NAME = packageInfo.name
const VERSION = packageInfo.version

function configFail(message) {
  console.error(`[config] ${message}`)
  process.exit(1)
}

function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === null || String(value).length === 0) {
    configFail(`${name} is required; see .env.example`)
  }
  return String(value)
}

function envHostname(name) {
  try {
    return normalizeHostname(requiredEnv(name))
  } catch (error) {
    configFail(`${name}: ${error.message}`)
  }
}

function envDomain(name) {
  try {
    return normalizeDomain(requiredEnv(name))
  } catch (error) {
    configFail(`${name}: ${error.message}`)
  }
}

function secretEnv(name, minBytes) {
  const value = requiredEnv(name)
  if (Buffer.byteLength(value, 'utf8') < minBytes) {
    configFail(`${name} must be at least ${minBytes} bytes of random data`)
  }
  return value
}

const PORT = Number(process.env.CJ_CLOUD_PORT || 8787)
const BIND = process.env.CJ_CLOUD_BIND || '10.201.0.1'
const LOCAL_PORT = Number(process.env.CJ_CLOUD_LOCAL_PORT || 8788)
const PUBLIC_IP = String(requiredEnv('CJ_CLOUD_PUBLIC_IP')).trim()
if (!isIP(PUBLIC_IP)) configFail('CJ_CLOUD_PUBLIC_IP must be an IPv4 or IPv6 address')
const EDGE_ZONE = envHostname('CJ_CLOUD_EDGE_ZONE')
const HOST = envHostname('CJ_CLOUD_HOST')
const TRAEFIK_HOST = envHostname('CJ_TRAEFIK_HOST')
if (HOST === TRAEFIK_HOST) configFail('CJ_CLOUD_HOST and CJ_TRAEFIK_HOST must be different hostnames')
if (hostWithinDomain(EDGE_ZONE, HOST)) {
  configFail('CJ_CLOUD_EDGE_ZONE must not be inside CJ_CLOUD_HOST; tenant hostnames must stay outside the admin host')
}
const ADMIN_PASSWORD = secretEnv('CJ_ADMIN_PASSWORD', 12)
const SESSION_SECRET = secretEnv('CJ_SESSION_SECRET', 32)
if (ADMIN_PASSWORD === SESSION_SECRET) {
  configFail('CJ_SESSION_SECRET must be different from CJ_ADMIN_PASSWORD')
}

// The admin cookie is shared with the Traefik dashboard only. It must never be
// scoped to a parent domain that also contains tenant hosts. If an older
// deployment still has a broader value, fail closed on that value: use the
// admin host and clear the old parent-domain cookie. The operator can move the
// Traefik host under the admin host and set CJ_COOKIE_DOMAIN explicitly.
const configuredCookieDomain = process.env.CJ_COOKIE_DOMAIN?.trim()
  ? envDomain('CJ_COOKIE_DOMAIN')
  : null
if (configuredCookieDomain && !hostWithinDomain(HOST, configuredCookieDomain)) {
  configFail('CJ_COOKIE_DOMAIN must be CJ_CLOUD_HOST or one of its parent domains')
}
let COOKIE_DOMAIN = configuredCookieDomain || HOST
if (hostWithinDomain(EDGE_ZONE, COOKIE_DOMAIN)) {
  console.warn(
    `[security] CJ_COOKIE_DOMAIN covers the tenant zone (${EDGE_ZONE}); using the admin host (${HOST}) so admin cookies are never sent to tenant servers. Set CJ_COOKIE_DOMAIN to the admin subtree after moving the Traefik host under it.`
  )
  COOKIE_DOMAIN = HOST
}
const LEGACY_COOKIE_DOMAIN =
  configuredCookieDomain && configuredCookieDomain !== COOKIE_DOMAIN ? configuredCookieDomain : null
if (!hostWithinDomain(TRAEFIK_HOST, COOKIE_DOMAIN)) {
  console.warn(
    `[security] CJ_TRAEFIK_HOST (${TRAEFIK_HOST}) is outside the admin cookie domain (${COOKIE_DOMAIN}); Traefik dashboard SSO will not work until it is moved under that host.`
  )
}
const TRAEFIK_SSO = hostWithinDomain(TRAEFIK_HOST, COOKIE_DOMAIN)
const TRAEFIK_DASHBOARD_URL =
  process.env.CJ_TRAEFIK_DASHBOARD_URL || `https://${TRAEFIK_HOST}/dashboard/`
const SESSION_COOKIE = 'cj_admin'
const SESSION_TTL = 12 * 60 * 60
const HOST_SHARES_ROOTS = String(process.env.CJ_HOST_SHARES_ROOTS || '/home/share,/tmp/cj-shares,/srv/cj-shares')
  .split(',')
  .map((value) => path.resolve(value.trim()))
  .filter(Boolean)
const HOST_SHARES_ROOT = HOST_SHARES_ROOTS[0] || '/tmp/cj-shares'
const TRAEFIK_ROUTES = String(requiredEnv('CJ_CLOUD_TRAEFIK_ROUTES')).trim()
const TRAEFIK_CERT_RESOLVER = String(process.env.CJ_TRAEFIK_CERT_RESOLVER || 'myresolver').trim() || 'myresolver'
const CONSOLE_FILE = path.join(import.meta.dirname, 'console', 'index.html')
const DOCS_FILE = path.join(import.meta.dirname, 'console', 'docs.html')
const VENDOR_DIR = path.join(import.meta.dirname, 'node_modules')
// Public assets: /docs and /login show the logo and favicon without a session,
// and a social crawler fetches the Open Graph card with no cookie. Everything
// else under /console/ still needs the admin session.
const PUBLIC_CONSOLE_ASSETS = new Set([
  '/console/logo.svg',
  '/console/favicon.svg',
  '/console/favicon-32.png',
  '/console/social-card.png',
  '/console/social_card_2.jpeg',
])
const CONSOLE_ASSETS = new Map([
  ['/console/style.css', { file: path.join(import.meta.dirname, 'console', 'style.css'), type: 'text/css; charset=utf-8' }],
  ['/console/logo.svg', { file: path.join(import.meta.dirname, 'console', 'logo.svg'), type: 'image/svg+xml' }],
  ['/console/favicon.svg', { file: path.join(import.meta.dirname, 'console', 'favicon.svg'), type: 'image/svg+xml' }],
  ['/console/favicon-32.png', { file: path.join(import.meta.dirname, 'console', 'favicon-32.png'), type: 'image/png' }],
  ['/console/social-card.png', { file: path.join(import.meta.dirname, 'console', 'social-card.png'), type: 'image/png' }],
  ['/console/social_card_2.jpeg', { file: path.join(import.meta.dirname, 'console', 'social_card_2.jpeg'), type: 'image/jpeg' }],
  ['/console/charts.js', { file: path.join(import.meta.dirname, 'console', 'charts.js'), type: 'text/javascript; charset=utf-8' }],
  ['/console/app.js', { file: path.join(import.meta.dirname, 'console', 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/console/world-map.js', { file: path.join(import.meta.dirname, 'console', 'world-map.js'), type: 'text/javascript; charset=utf-8' }],
  // xterm.js is served from the installed package, behind the same admin
  // session. Keeping it out of console/ avoids vendoring a 340 KiB blob.
  ['/console/vendor/xterm.mjs', { file: path.join(VENDOR_DIR, '@xterm', 'xterm', 'lib', 'xterm.mjs'), type: 'text/javascript; charset=utf-8' }],
  ['/console/vendor/xterm.css', { file: path.join(VENDOR_DIR, '@xterm', 'xterm', 'css', 'xterm.css'), type: 'text/css; charset=utf-8' }],
  ['/console/vendor/addon-fit.mjs', { file: path.join(VENDOR_DIR, '@xterm', 'addon-fit', 'lib', 'addon-fit.mjs'), type: 'text/javascript; charset=utf-8' }],
])

const DENY_PORT = Number(process.env.CJ_CLOUD_DENY_PORT || 8790)

// Existing tenant rows must already obey the new cookie boundary. Refuse to
// start rather than serve an admin session to an existing tenant hostname.
for (const row of db.prepare('select id, hostname from servers where deleted_at is null').all()) {
  if (hostWithinDomain(row.hostname, COOKIE_DOMAIN)) {
    configFail(`server #${row.id} (${row.hostname}) is inside the admin cookie domain (${COOKIE_DOMAIN}); rename it before starting`)
  }
}
for (const row of db.prepare('select id, hostname from server_routes').all()) {
  if (hostWithinDomain(row.hostname, COOKIE_DOMAIN)) {
    configFail(`custom route #${row.id} (${row.hostname}) is inside the admin cookie domain (${COOKIE_DOMAIN}); move it before starting`)
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

const table = []

function route(method, pattern, handler) {
  const keys = []
  const source = pattern.replace(/:([a-zA-Z]+)/g, (_, key) => {
    keys.push(key)
    return '([^/]+)'
  })
  table.push({ method, re: new RegExp(`^${source}$`), keys, handler })
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Expose-Headers', 'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Request-Id')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
}

function send(res, status, payload) {
  if (status === 204) {
    res.writeHead(204)
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res, status, code, message, details = null) {
  send(res, status, { error: { code, message, details } })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new ApiError(413, 'invalid_input', 'request body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'invalid_input', 'request body is not valid JSON')
  }
}

async function readForm(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new ApiError(413, 'invalid_input', 'form body too large')
    chunks.push(chunk)
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
}

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))

function parseCookies(header = '') {
  const out = {}
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return out
}

// Bind sessions to both server-side secrets. Rotating either the session
// secret or the admin password invalidates every existing cookie.
const sessionKey = createHmac('sha256', SESSION_SECRET).update(ADMIN_PASSWORD).digest()
const hmac = (value) => createHmac('sha256', sessionKey).update(value).digest('base64url')

function sessionValue() {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL
  return `${exp}.${hmac(String(exp))}`
}

function verifySession(cookieHeader) {
  const token = parseCookies(cookieHeader)[SESSION_COOKIE]
  if (!token) return false
  const [exp, sig] = token.split('.')
  if (!exp || !sig || Number(exp) < Math.floor(Date.now() / 1000)) return false
  const expected = hmac(exp)
  const left = Buffer.from(sig)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

const isHttps = (req) =>
  req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted)

function sessionCookie(req) {
  const parts = [
    `${SESSION_COOKIE}=${sessionValue()}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL}`,
  ]
  if (COOKIE_DOMAIN) parts.push(`Domain=${COOKIE_DOMAIN}`)
  if (isHttps(req)) parts.push('Secure')
  return parts.join('; ')
}

function clearSessionCookie(req) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  if (COOKIE_DOMAIN) parts.push(`Domain=${COOKIE_DOMAIN}`)
  if (isHttps(req)) parts.push('Secure')
  return parts.join('; ')
}

// Older deployments shared cj_admin with the whole registrable domain. During
// an upgrade, remove that parent-domain cookie so it cannot keep being sent to
// tenant hosts. The new host cookie is still set by the same response.
function clearLegacyCookie(req) {
  if (!LEGACY_COOKIE_DOMAIN) return null
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    `Domain=${LEGACY_COOKIE_DOMAIN}`,
  ]
  if (isHttps(req)) parts.push('Secure')
  return parts.join('; ')
}

function sendCookies(res, cookies) {
  const list = cookies.filter(Boolean)
  if (!list.length) return
  res.setHeader('Set-Cookie', list.length === 1 ? list[0] : list)
}

function passwordOk(input) {
  if (!ADMIN_PASSWORD) return false
  const left = createHash('sha256').update(String(input || '')).digest()
  const right = createHash('sha256').update(ADMIN_PASSWORD).digest()
  return timingSafeEqual(left, right)
}

const loginAttempts = new Map()
function loginAllowed(ip) {
  const at = Date.now()
  if (loginAttempts.size > 10_000) {
    for (const [key, entry] of loginAttempts) {
      if (entry.reset < at) loginAttempts.delete(key)
    }
  }
  const record = loginAttempts.get(ip)
  if (!record || record.reset < at) {
    loginAttempts.set(ip, { count: 1, reset: at + 5 * 60 * 1000 })
    return true
  }
  record.count += 1
  return record.count <= 10
}

function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
}

function loginPage(error = '', next = '/dashboard') {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(PRODUCT_NAME)} · sign in</title>
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0e0e12">
<link rel="icon" href="/console/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/console/favicon-32.png" sizes="32x32" type="image/png">
<style>
:root{--bg:#0e0e12;--panel:#16161d;--line:#2a2a36;--text:#ececf1;--muted:#9a9aa8;--accent:#dc28aa;--accent2:#8f008f}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(900px 500px at 20% 0%,#2a1024,#0e0e12 60%);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.card{width:min(420px,92vw);background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:1.5rem}
.brand{display:flex;align-items:center;gap:.7rem;margin-bottom:1rem}.logo{width:36px;height:36px;display:block;flex:none}
h1{font-size:16px;margin:0}.sub{color:var(--muted);font-size:12px}
label{display:block;color:var(--muted);font-size:12px;margin:.8rem 0 .3rem}
input{width:100%;background:#0b0b0f;border:1px solid var(--line);color:var(--text);border-radius:10px;padding:.65rem .7rem;font:inherit}
button{width:100%;margin-top:1rem;background:linear-gradient(135deg,var(--accent),var(--accent2));border:0;color:#fff;font-weight:650;padding:.65rem .8rem;border-radius:10px;cursor:pointer}
.err{margin-top:.8rem;color:#ffb3ba;background:#2a1015;border:1px solid #5a1f29;border-radius:9px;padding:.55rem .65rem;font-size:12px}
.hint{color:var(--muted);font-size:12px;margin-top:1rem;line-height:1.5}
</style></head><body>
<div class="card">
  <div class="brand"><img class="logo" src="/console/logo.svg" width="36" height="36" alt=""><div><h1>${escapeHtml(PRODUCT_NAME)}</h1><div class="sub">admin console</div></div></div>
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${escapeHtml(safeNext(next))}">
    <label for="password">Admin password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
    <button type="submit">Sign in</button>
  </form>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <p class="hint">The password comes from <code>CJ_ADMIN_PASSWORD</code> in the service environment. The session cookie is scoped to this admin host.</p>
  <p class="hint"><a href="/docs">API documentation</a></p>
</div></body></html>`
}

async function proxyAdmin(req, res, url, body) {
  const targetPath = url.pathname.replace(/^\/admin\/api/, '/v1')
  const target = `http://127.0.0.1:${LOCAL_PORT}${targetPath}${url.search}`
  const headers = { Authorization: `Bearer ${TOKEN}` }
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type']
  const init = { method: req.method, headers }
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = JSON.stringify(body || {})
  let response
  try {
    response = await fetch(target, init)
  } catch (error) {
    fail(res, 502, 'service_error', `admin proxy failed: ${error.message}`)
    return
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  res.writeHead(response.status, {
    'Content-Type': response.headers.get('content-type') || 'application/json',
    'Content-Length': buffer.length,
  })
  res.end(buffer)
}

function templateHtml(file, values) {
  let body = readFileSync(file, 'utf8')
  for (const [name, value] of Object.entries(values)) {
    body = body.replaceAll(name, escapeHtml(value))
  }
  return body
}

const PUBLIC_URL = `https://${HOST}`

function dashboardHtml() {
  return templateHtml(CONSOLE_FILE, {
    __PRODUCT_NAME__: PRODUCT_NAME,
    __CLOUD_HOST__: HOST,
    __EDGE_ZONE__: EDGE_ZONE,
    __TRAEFIK_DASHBOARD_URL__: TRAEFIK_DASHBOARD_URL,
    __TRAEFIK_SSO__: String(TRAEFIK_SSO),
  })
}

function serveDashboard(req, res, url) {
  if (!verifySession(req.headers.cookie)) {
    const next = encodeURIComponent(`${url.pathname}${url.search}`)
    res.writeHead(302, { Location: `/login?next=${next}` })
    res.end()
    return
  }
  const body = dashboardHtml()
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'SAMEORIGIN',
  })
  res.end(body)
}

function serveDocs(res) {
  let body
  try {
    body = templateHtml(DOCS_FILE, {
      __PRODUCT_NAME__: PRODUCT_NAME,
      __CLOUD_HOST__: HOST,
      __EDGE_ZONE__: EDGE_ZONE,
      __API_BASE__: `${PUBLIC_URL}/v1`,
      __ADMIN_BASE__: PUBLIC_URL,
      __DOCS_URL__: `${PUBLIC_URL}/docs`,
      __SOCIAL_IMAGE__: `${PUBLIC_URL}/console/social_card_2.jpeg`,
      __DEFAULT_LOCATION__: catalog.DEFAULT_LOCATION?.name || '',
      __DEFAULT_SERVER_TYPE__: catalog.SERVER_TYPES[0]?.name || '',
    })
  } catch {
    fail(res, 500, 'service_error', 'API documentation is missing')
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'public, max-age=60',
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function serveConsoleAsset(req, res, url) {
  const asset = CONSOLE_ASSETS.get(url.pathname)
  if (!asset) {
    fail(res, 404, 'not_found', 'not found')
    return
  }
  // The API docs, the sign-in page and the social crawler have no session; the
  // logo, favicon and Open Graph card are the only assets they may fetch.
  if (!PUBLIC_CONSOLE_ASSETS.has(url.pathname) && !verifySession(req.headers.cookie)) {
    fail(res, 401, 'unauthorized', 'admin session required')
    return
  }
  let body
  try {
    body = readFileSync(asset.file)
  } catch {
    fail(res, 500, 'service_error', `console asset missing: ${path.basename(asset.file)}`)
    return
  }
  res.writeHead(200, {
    'Content-Type': asset.type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function pagination(url, total) {
  const page = Math.max(1, Number(url.searchParams.get('page') || 1) || 1)
  const perPage = Math.min(50, Math.max(1, Number(url.searchParams.get('per_page') || 25) || 25))
  const lastPage = Math.max(1, Math.ceil(total / perPage))
  return {
    page,
    perPage,
    lastPage,
    meta: {
      pagination: {
        page,
        per_page: perPage,
        previous_page: page > 1 ? page - 1 : null,
        next_page: page < lastPage ? page + 1 : null,
        last_page: lastPage,
        total_entries: total,
      },
    },
  }
}

function labelFilter(url) {
  const selector = String(url.searchParams.get('label_selector') || '').trim()
  if (!selector) return () => true
  const terms = selector.split(',').map((term) => {
    const match = term.match(/^([^!=]+)(!=|=)(.*)$/)
    if (!match) throw new ApiError(400, 'invalid_input', `invalid label selector: ${selector}`)
    return { key: match[1].trim(), op: match[2], value: match[3].trim() }
  })
  return (row) => {
    let labels = {}
    try {
      labels = typeof row.labels === 'string' ? JSON.parse(row.labels) : row.labels || {}
    } catch {}
    return terms.every(({ key, op, value }) => {
      const present = Object.prototype.hasOwnProperty.call(labels, key)
      if (op === '=') return present && String(labels[key]) === value
      return !present || String(labels[key]) !== value
    })
  }
}

// ---------------------------------------------------------------------------
// Serializers (Hetzner shapes)
// ---------------------------------------------------------------------------

const parseLabels = (value) => {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value || {}
  } catch {
    return {}
  }
}

function typeJson(type) {
  return { ...type, prices: type.prices, available: catalog.typeAvailable(type) }
}

function locationJson(location) {
  return { ...location }
}

function datacenterJson(dc) {
  const types = templates.allServerTypes()
  return {
    ...dc,
    server_types: {
      supported: types.map((type) => type.id),
      available: types.filter(catalog.typeAvailable).map((type) => type.id),
    },
  }
}

function imageJson(image) {
  return {
    id: image.id,
    name: image.name,
    description: image.description,
    type: image.type,
    status: image.status,
    architecture: image.architecture,
    created: image.created,
    bound_to: null,
    created_from: null,
    deleted: false,
    deprecated: false,
    labels: {},
    os_flavor: image.os_flavor,
    os_version: image.os_version,
    protection: { delete: false },
    rapid_deploy: image.rapid_deploy,
  }
}

function sshKeyJson(row) {
  return {
    id: row.id,
    name: row.name,
    fingerprint: row.fingerprint,
    public_key: row.public_key,
    labels: parseLabels(row.labels),
    created: row.created,
  }
}

function volumeJson(row) {
  const location = catalog.LOCATIONS.find((l) => l.id === row.location_id) || catalog.LOCATIONS[0]
  return {
    id: row.id,
    name: row.name,
    server: row.server_id,
    location: locationJson(location),
    size: row.size,
    format: row.format || null,
    status: 'available',
    protection: { delete: false },
    labels: parseLabels(row.labels),
    created: row.created,
    linux_device: row.server_id ? `/dev/disk/by-id/virtio-vol${row.id}` : null,
  }
}

function actionJson(row) {
  return {
    id: row.id,
    command: row.command,
    status: row.status,
    progress: row.progress,
    started: row.started,
    finished: row.finished,
    resources: [{ id: row.resource_id, type: row.resource_type }],
    error:
      row.status === 'error'
        ? { code: row.error_code || 'action_failed', message: row.error_message || 'action failed' }
        : null,
  }
}

function serverJson(row, { detail = false } = {}) {
  const type = templates.typeForServer(row)
  const location = catalog.LOCATIONS.find((l) => l.id === row.location_id) || catalog.LOCATIONS[0]
  const dc = catalog.DATACENTERS.find((d) => d.id === row.datacenter_id) || catalog.DATACENTERS[0]
  const image = catalog.IMAGES.find((i) => i.id === row.image_id) || null
  const volumes = db
    .prepare('select id from volumes where server_id = ? and deleted_at is null')
    .all(row.id)
    .map((v) => v.id)
  const out = {
    id: row.id,
    name: row.name,
    status: row.status,
    created: row.created,
    public_net: {
      ipv4: {
        ip: PUBLIC_IP,
        blocked: false,
        dns_ptr: row.hostname,
      },
      ipv6: null,
      floating_ips: [],
      firewalls: [],
    },
    private_net: [],
    server_type: type ? typeJson(type) : null,
    location: locationJson(location),
    image: image ? imageJson(image) : null,
    iso: null,
    rescue_enabled: false,
    locked: false,
    backup_window: null,
    outgoing_traffic: 0,
    ingoing_traffic: 0,
    included_traffic: type?.prices?.[0]?.included_traffic || 0,
    protection: {
      delete: Boolean(row.protection_delete),
      rebuild: Boolean(row.protection_rebuild),
    },
    labels: parseLabels(row.labels),
    // App metadata plus the latest deployment. The installer output is part of
    // the detail projection only; list responses stay small.
    app: appDeployments.serverAppJson(row.id, { includeLog: detail }),
    volumes,
    load_balancers: [],
    primary_disk_size: row.disk,
    placement_group: null,
    // Admin-only projection used by the console; stripped from public lists.
    hostname: row.hostname,
    ssh_port: row.ssh_port,
    ssh_public: Boolean(row.ssh_public),
    http_port: row.http_port,
  }
  if (detail) out.datacenter = datacenterJson(dc)
  return out
}

function publicServerJson(row, options) {
  const { hostname, ssh_port, ssh_public, http_port, ...rest } = serverJson(row, options)
  return rest
}

function serverRow(id) {
  const row = db.prepare('select * from servers where id = ? and deleted_at is null').get(id)
  if (!row) throw new ApiError(404, 'not_found', 'server not found')
  return row
}

function volumeRow(id) {
  const row = db.prepare('select * from volumes where id = ? and deleted_at is null').get(id)
  if (!row) throw new ApiError(404, 'not_found', 'volume not found')
  return row
}


function volumesFor(serverId) {
  return db.prepare('select * from volumes where server_id = ? and deleted_at is null order by id').all(serverId)
}

function sharesFor(serverId) {
  return db.prepare('select * from host_shares where server_id = ? order by id').all(serverId)
}

function shareJson(row) {
  const server = db.prepare('select id, name, hostname from servers where id = ?').get(row.server_id)
  const tag = row.mount_tag
  return {
    id: row.id,
    server: row.server_id,
    server_name: server?.name || null,
    host_path: row.host_path,
    mount_tag: tag,
    readonly: Boolean(row.readonly),
    created: row.created,
    mount_command: `mkdir -p /mnt/host/${tag} && mount -t 9p -o trans=virtio,version=9p2000.L ${tag} /mnt/host/${tag}`,
    fstab: `${tag} /mnt/host/${tag} 9p trans=virtio,version=9p2000.L,_netdev 0 0`,
  }
}

function shareDefJson(row) {
  const mounts = db.prepare('select count(*) as n from share_mounts where share_id = ?').get(row.id).n
  return {
    id: row.id,
    name: row.name,
    host_path: row.host_path,
    description: row.description,
    mounts,
    created: row.created,
  }
}

function mountsFor(serverId) {
  return db
    .prepare(
      `select m.*, s.name as share_name, s.host_path as share_root
       from share_mounts m join shares s on s.id = m.share_id
       where m.server_id = ? order by m.id`
    )
    .all(serverId)
    .map((row) => ({ ...row, host_path: path.join(row.share_root, row.subpath || '') }))
}

function mountJson(row) {
  const server = db.prepare('select id, name from servers where id = ?').get(row.server_id)
  const share = db.prepare('select name, host_path from shares where id = ?').get(row.share_id)
  return {
    id: row.id,
    server: row.server_id,
    server_name: server?.name || null,
    share: row.share_id,
    share_name: share?.name || row.share_name || null,
    subpath: row.subpath || '',
    mount_point: row.mount_point,
    readonly: Boolean(row.readonly),
    mount_tag: row.mount_tag,
    host_path: row.host_path || (share ? path.join(share.host_path, row.subpath || '') : null),
    created: row.created,
    mount_command: `mkdir -p ${row.mount_point} && mount -t 9p -o trans=virtio,version=9p2000.L,cache=none${row.readonly ? ',ro' : ''} ${row.mount_tag} ${row.mount_point}`,
  }
}

function routesFor(serverId) {
  return db
    .prepare('select * from server_routes where server_id = ? and enabled = 1 order by id')
    .all(serverId)
}

function routeJson(row) {
  const server = db.prepare('select id, name, hostname from servers where id = ?').get(row.server_id)
  return {
    id: row.id,
    server: row.server_id,
    server_name: server?.name || null,
    server_hostname: server?.hostname || null,
    hostname: row.hostname,
    path_prefix: row.path_prefix,
    target_port: row.target_port,
    host_port: row.host_port,
    priority: row.priority,
    enabled: Boolean(row.enabled),
    created: row.created,
    updated: row.updated,
    rule: row.path_prefix === '/'
      ? `Host(\`${row.hostname}\`)`
      : `Host(\`${row.hostname}\`) && PathPrefix(\`${row.path_prefix}\`)`,
    url: `https://${row.hostname}${row.path_prefix === '/' ? '' : row.path_prefix}`,
  }
}

function validateRouteHostname(value) {
  const hostname = String(value || '').trim().toLowerCase()
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(hostname) || hostname.includes('..') || hostname.split('.').some((part) => !part || part.length > 63)) {
    throw new ApiError(400, 'invalid_input', 'hostname must be a valid DNS name')
  }
  return hostname
}

function validateRoutePath(value) {
  const raw = String(value || '/').trim() || '/'
  if (!raw.startsWith('/') || raw.includes('..') || raw.includes('?') || raw.includes('#') || /\s/.test(raw) || raw.length > 200) {
    throw new ApiError(400, 'invalid_input', 'path_prefix must be an absolute path without whitespace, .., ? or #')
  }
  const normalized = `/${raw.split('/').filter(Boolean).join('/')}` || '/'
  return normalized === '' ? '/' : normalized
}

function allocateRouteHostPort(server, targetPort, excludeId = null) {
  if (Number(targetPort) === 80) return server.http_port
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const port = 20000 + Math.floor(Math.random() * 5000)
    const serverConflict = db
      .prepare('select 1 from servers where (http_port = ? or ssh_port = ?) and deleted_at is null')
      .get(port, port)
    const routeConflict = db
      .prepare('select 1 from server_routes where host_port = ? and id <> ?')
      .get(port, Number(excludeId) || -1)
    if (!serverConflict && !routeConflict) return port
  }
  throw new ApiError(409, 'resource_unavailable', 'no free host port for the route')
}

function restartForRoutes(server, command, payload = {}) {
  const action = createAction(command, 'server', server.id, payload)
  runAction(action.id, async (report) => {
    report(10)
    if (!engine.isRunning(server.id)) {
      report(100)
      return
    }
    await engine.stop(server.id, 'shutdown')
    setStatus(server.id, 'off')
    report(40)
    await engine.start(serverRow(server.id), volumesFor(server.id), mountsFor(server.id), routesFor(server.id))
    const ready = await engine.waitSshBanner(server.ssh_port, '127.0.0.1', 120000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not come back after the route change')
    setStatus(server.id, 'running')
    report(100)
  })
  return action
}

function isAllowedHostPath(resolved) {
  return HOST_SHARES_ROOTS.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))
}

function validateMountPoint(value) {
  const point = path.posix.normalize(String(value || '').trim())
  if (!point.startsWith('/') || point === '/' || point.includes('..') || point.length > 128) {
    throw new ApiError(400, 'invalid_input', 'mount_point must be an absolute path under a data location')
  }
  const reserved = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/var', '/run', '/root', '/home']
  if (reserved.some((prefix) => point === prefix || point.startsWith(`${prefix}/`))) {
    throw new ApiError(400, 'invalid_input', `mount_point ${point} would hide a system directory`)
  }
  return point
}

function validateSubpath(value) {
  const subpath = String(value || '').trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (subpath.split('/').includes('..') || subpath.includes('\0')) {
    throw new ApiError(400, 'invalid_input', 'subpath must stay inside the share')
  }
  return subpath
}

function defaultMountTag(share, subpath) {
  const base = `${share.name}${subpath ? `-${subpath}` : ''}`
  const tag = base
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return tag || `share-${share.id}`
}

function restartForMounts(server, command, payload = {}) {
  const action = createAction(command, 'server', server.id, payload)
  runAction(action.id, async (report) => {
    report(10)
    engine.writeMountConfig(server.id, mountsFor(server.id))
    if (!engine.isRunning(server.id)) {
      report(100)
      return
    }
    await engine.stop(server.id, 'shutdown')
    setStatus(server.id, 'off')
    report(40)
    await engine.start(serverRow(server.id), volumesFor(server.id), mountsFor(server.id), routesFor(server.id))
    const ready = await engine.waitSshBanner(server.ssh_port, '127.0.0.1', 120000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not come back after the mount changed')
    setStatus(server.id, 'running')
    report(100)
  })
  return action
}

function applyServerTypeOverrides() {
  for (const row of db.prepare('select * from server_type_overrides').all()) {
    const type = catalog.SERVER_TYPES.find((entry) => entry.id === row.type_id)
    if (!type) continue
    try {
      Object.assign(type, JSON.parse(row.data))
    } catch (error) {
      console.error('[server-types] could not apply override', row.type_id, error.message)
    }
  }
}

function saveServerTypeOverride(type) {
  const data = JSON.stringify(type)
  db.prepare(
    'insert into server_type_overrides (type_id, data, updated) values (?, ?, ?) on conflict(type_id) do update set data = excluded.data, updated = excluded.updated'
  ).run(type.id, data, now())
}

function serverTypeUsage(typeId) {
  return db
    .prepare('select count(*) as n from servers where server_type_id = ? and deleted_at is null')
    .get(typeId)?.n || 0
}

function serverTypeAdminJson(type) {
  return {
    ...type,
    usage: serverTypeUsage(type.id),
    overridden: Boolean(db.prepare('select 1 from server_type_overrides where type_id = ?').get(type.id)),
    deleted: Boolean(type.deleted),
  }
}

function migrateLegacyShares() {
  const count = db.prepare('select count(*) as n from share_mounts').get().n
  if (count > 0) return
  const legacy = db.prepare('select * from host_shares order by id').all()
  for (const row of legacy) {
    let share = db.prepare('select * from shares where host_path = ?').get(row.host_path)
    if (!share) {
      let base = path.basename(row.host_path).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 32) || 'share'
      let name = base
      let suffix = 2
      while (db.prepare('select 1 from shares where name = ?').get(name)) name = `${base}-${suffix++}`
      const info = db
        .prepare('insert into shares (name, host_path, description, created) values (?, ?, ?, ?)')
        .run(name, row.host_path, 'migrated from a per-server share', now())
      share = db.prepare('select * from shares where id = ?').get(Number(info.lastInsertRowid))
    }
    try {
      db.prepare(
        'insert into share_mounts (server_id, share_id, subpath, mount_point, readonly, mount_tag, created) values (?, ?, ?, ?, ?, ?, ?)'
      ).run(row.server_id, share.id, '', `/mnt/host/${row.mount_tag}`, row.readonly, row.mount_tag, now())
    } catch (error) {
      console.error('[shares] could not migrate legacy share', row.id, error.message)
    }
  }
}

function apiKeyJson(row) {
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    scope: row.scope === 'read' ? 'read' : 'write',
    role: row.role === 'admin' ? 'admin' : 'user',
    created: row.created,
    last_used_at: row.last_used_at || null,
    revoked_at: row.revoked_at || null,
    active: !row.revoked_at,
  }
}


// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function runningAction(resourceType, resourceId) {
  return db
    .prepare(
      "select * from actions where resource_type = ? and resource_id = ? and status = 'running' order by id desc limit 1"
    )
    .get(resourceType, resourceId)
}

function assertFree(resourceType, resourceId) {
  const running = runningAction(resourceType, resourceId)
  if (running) {
    throw new ApiError(409, 'conflict', `an action is already running for this resource`, {
      conflicting_action: actionJson(running),
    })
  }
}

function createAction(command, resourceType, resourceId, payload = {}) {
  const at = now()
  const info = db
    .prepare(
      'insert into actions (project_id, command, status, progress, resource_type, resource_id, started, created, payload) values (?, ?, ?, 0, ?, ?, ?, ?, ?)'
    )
    .run(PROJECT_ID, command, 'running', resourceType, resourceId, at, at, JSON.stringify(payload))
  return db.prepare('select * from actions where id = ?').get(Number(info.lastInsertRowid))
}

function progress(actionId, value) {
  db.prepare('update actions set progress = ? where id = ?').run(Math.max(0, Math.min(99, value)), actionId)
}

function finishAction(actionId, error = null) {
  const at = now()
  if (error) {
    db.prepare(
      "update actions set status = 'error', error_code = ?, error_message = ?, finished = ?, progress = 100 where id = ?"
    ).run(error.code || 'action_failed', String(error.message || 'action failed'), at, actionId)
  } else {
    db.prepare("update actions set status = 'success', finished = ?, progress = 100 where id = ?").run(at, actionId)
  }
}

function runAction(actionId, fn) {
  setImmediate(async () => {
    db.prepare("update actions set status = 'running', started = ? where id = ?").run(now(), actionId)
    try {
      await fn((value) => progress(actionId, value))
      finishAction(actionId)
    } catch (error) {
      console.error(`[action ${actionId}]`, error.message)
      finishAction(actionId, error)
    } finally {
      syncRoutes()
    }
  })
}

function setStatus(serverId, status) {
  db.prepare('update servers set status = ?, updated = ? where id = ?').run(status, now(), serverId)
}

// ---------------------------------------------------------------------------
// Traefik (the edge)
// ---------------------------------------------------------------------------

function yamlString(value) {
  return JSON.stringify(String(value))
}

function buildRoutes() {
  const servers = db.prepare('select * from servers where deleted_at is null order by id').all()
  const routers = {}
  const services = {}
  const middlewares = {
    'cj-admin-auth': {
      forwardAuth: {
        address: `http://${BIND}:${PORT}/admin/verify`,
        trustForwardHeader: true,
      },
    },
  }
  // Security is generated from the database on every sync: guard routers for
  // enabled blocking rules and an optional rate limit per server. Both are
  // ordinary Traefik file-provider resources, so a rule change is atomic.
  const guards = security.guardRules()
  const rateLimits = security.rateLimitedServers()
  const canaryRoute = canary.routeConfig({ edgeZone: EDGE_ZONE, bind: BIND })
  const canaryMiddleware = canaryRoute.active ? canaryRoute.middlewareName : null
  if (guards.length) {
    services['cj-deny'] = {
      loadBalancer: { passHostHeader: true, servers: [{ url: `http://${BIND}:${DENY_PORT}` }] },
    }
  }
  for (const guard of guards) {
    const name = `cj-guard-${guard.row.id}`
    routers[name] = {
      rule: guard.expression,
      entryPoints: ['websecure'],
      service: 'cj-deny',
      tls: { certResolver: TRAEFIK_CERT_RESOLVER },
      priority: 9000 + Math.min(1000, Number(guard.row.priority) || 100),
    }
    if (Number(guard.row.deny_status) === 404) {
      const middleware = `cj-guard-status-${guard.row.id}`
      middlewares[middleware] = { headers: { customRequestHeaders: { 'X-Cj-Deny-Status': '404' } } }
      routers[name].middlewares = [middleware]
    }
  }
  for (const [serverId, limit] of rateLimits) {
    middlewares[`cj-rate-${serverId}`] = {
      rateLimit: {
        average: Number(limit.average),
        burst: Number(limit.burst),
        period: String(limit.period || '1s'),
        sourceCriterion: { ipStrategy: { depth: 1 } },
      },
    }
  }
  if (canaryRoute.active) {
    middlewares[canaryRoute.middlewareName] = {
      plugin: { [canaryRoute.pluginName]: canaryRoute.pluginConfig },
    }
    middlewares[canaryRoute.rateLimitName] = {
      rateLimit: {
        average: 20,
        burst: 40,
        period: '1s',
        sourceCriterion: { ipStrategy: { depth: 1 } },
      },
    }
    services[canaryRoute.collectorServiceName] = {
      loadBalancer: { servers: [{ url: canaryRoute.collectorUrl }] },
    }
    routers[canaryRoute.callbackRouterName] = {
      rule: `Host(\`${canaryRoute.callbackHost}\`) && PathPrefix(\`/hit/\`)`,
      entryPoints: ['websecure'],
      service: canaryRoute.collectorServiceName,
      middlewares: [canaryRoute.rateLimitName],
      priority: 5000,
      tls: { certResolver: TRAEFIK_CERT_RESOLVER },
    }
  }

  // One hostname owns the API and the admin UI. The old cloud `/dashboard`
  // basic-auth route and `/api` route from the Traefik container labels are
  // shadowed by this higher-priority router, and removed from compose.
  routers['cj-cloud'] = {
    rule: `Host(\`${HOST}\`)`,
    entryPoints: ['websecure'],
    service: 'cj-cloud',
    tls: { certResolver: TRAEFIK_CERT_RESOLVER },
    priority: 2000,
  }
  if (canaryMiddleware) routers['cj-cloud'].middlewares = [canaryMiddleware]
  services['cj-cloud'] = {
    loadBalancer: { passHostHeader: true, servers: [{ url: `http://${BIND}:${PORT}` }] },
  }

  // Traefik's own dashboard. No basic auth: forwardAuth asks this process
  // whether the admin session cookie is valid.
  routers['cj-traefik-dashboard'] = {
    rule: `Host(\`${TRAEFIK_HOST}\`)`,
    entryPoints: ['websecure'],
    service: 'api@internal',
    middlewares: canaryMiddleware ? [canaryMiddleware, 'cj-admin-auth'] : ['cj-admin-auth'],
    tls: { certResolver: TRAEFIK_CERT_RESOLVER },
    priority: 2000,
  }

  for (const server of servers) {
    const name = `cj-server-${server.id}`
    const rate = rateLimits.has(Number(server.id)) ? [`cj-rate-${server.id}`] : undefined
    const routerMiddlewares = [...(rate || []), ...(canaryMiddleware ? [canaryMiddleware] : [])]
    routers[name] = {
      rule: `Host(\`${server.hostname}\`)`,
      entryPoints: ['websecure'],
      service: name,
      tls: { certResolver: TRAEFIK_CERT_RESOLVER },
      priority: 100,
      ...(routerMiddlewares.length ? { middlewares: routerMiddlewares } : {}),
    }
    services[name] = {
      loadBalancer: {
        passHostHeader: true,
        servers: [{ url: `http://${BIND}:${server.http_port}` }],
      },
    }
  }

  const customRoutes = db
    .prepare(
      `select r.* from server_routes r join servers s on s.id = r.server_id
       where r.enabled = 1 and s.deleted_at is null order by r.id`
    )
    .all()
  for (const route of customRoutes) {
    const name = `cj-route-${route.id}`
    const rule =
      route.path_prefix === '/'
        ? `Host(\`${route.hostname}\`)`
        : `Host(\`${route.hostname}\`) && PathPrefix(\`${route.path_prefix}\`)`
    const rate = rateLimits.has(Number(route.server_id)) ? [`cj-rate-${route.server_id}`] : undefined
    const routerMiddlewares = [...(rate || []), ...(canaryMiddleware ? [canaryMiddleware] : [])]
    routers[name] = {
      rule,
      entryPoints: ['websecure'],
      service: name,
      tls: { certResolver: TRAEFIK_CERT_RESOLVER },
      priority: Number(route.priority) || 1000,
      ...(routerMiddlewares.length ? { middlewares: routerMiddlewares } : {}),
    }
    services[name] = {
      loadBalancer: {
        passHostHeader: true,
        servers: [{ url: `http://${BIND}:${route.host_port}` }],
      },
    }
  }

  return { http: { routers, services, middlewares } }
}
// The file provider accepts JSON as valid YAML; emitting JSON avoids a
// hand-written YAML emitter and cannot mis-indent a nested service list.
function toYaml(value) {
  // The file provider also renders route files as Go templates. Canary trap
  // bodies legitimately contain {{AGENT_HINT}} / {{CANARY_URL}} sentinels;
  // escape the first brace of each pair in the JSON text so the template
  // parser leaves it alone. JSON decoding restores the literal placeholder.
  const json = JSON.stringify(value, null, 2).replaceAll('{{', '\\u007b{')
  return `${json}\n`
}

let lastRouteHash = ''
function syncRoutes() {
  try {
    const document = buildRoutes()
    const yaml = `${toYaml(document)}\n`
    const hash = createHash('sha256').update(yaml).digest('hex')
    if (hash === lastRouteHash && existsSync(TRAEFIK_ROUTES)) return
    const temp = `${TRAEFIK_ROUTES}.tmp`
    // The generated document can contain the canary signing secret when the
    // plugin middleware is active. Keep it private to the service/Traefik
    // (both run as root on this host).
    writeFileSync(temp, yaml, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, TRAEFIK_ROUTES)
    lastRouteHash = hash
    console.log(`[edge] wrote ${TRAEFIK_ROUTES} (${Object.keys(document.http.routers).length} routers)`)
  } catch (error) {
    console.error('[edge] could not write Traefik routes:', error.message)
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const NAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/

function validateServerName(name) {
  if (typeof name !== 'string' || !name || name.length > 253 || !NAME_RE.test(name)) {
    throw new ApiError(400, 'invalid_input', 'name must be a valid hostname (RFC 1123)')
  }
  if (name.includes('..') || name.split('.').some((part) => !part || part.length > 63)) {
    throw new ApiError(400, 'invalid_input', 'name must be a valid hostname (RFC 1123)')
  }
  if (name.endsWith('.')) throw new ApiError(400, 'invalid_input', 'name must not end with a dot')
  return name
}

function qualify(name) {
  return (name.includes('.') ? name : `${name}.${EDGE_ZONE}`).toLowerCase()
}

function assertTenantHostname(hostname) {
  if (hostWithinDomain(hostname, COOKIE_DOMAIN)) {
    throw new ApiError(400, 'invalid_input', 'that hostname is reserved for the admin edge; choose a hostname outside it')
  }
  const callbackHost = canary.reservedCallbackHost({ edgeZone: EDGE_ZONE, bind: BIND })
  if (callbackHost && String(hostname).toLowerCase() === callbackHost) {
    throw new ApiError(400, 'invalid_input', 'that hostname is reserved for the canary callback; choose another')
  }
}

function allocatePort(start, end) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const port = start + Math.floor(Math.random() * (end - start + 1))
    const used =
      db.prepare('select 1 from servers where (http_port = ? or ssh_port = ?) and deleted_at is null').get(port, port)
    if (!used) return port
  }
  throw new ApiError(409, 'resource_unavailable', 'no free ports on the edge')
}

function resolveSshKeys(input) {
  if (!Array.isArray(input) || input.length === 0) return []
  const keys = []
  for (const value of input) {
    const row = db
      .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
      .get(Number(value) || 0, String(value))
    if (!row) throw new ApiError(400, 'invalid_input', `unknown ssh key: ${value}`)
    keys.push(row)
  }
  return keys
}

function parseServerId(value) {
  const row = db
    .prepare('select * from servers where (id = ? or lower(name) = lower(?)) and deleted_at is null')
    .get(Number(value) || 0, String(value))
  if (!row) throw new ApiError(404, 'not_found', 'server not found')
  return row
}

function templateInput(body, { excludeId = null } = {}) {
  const name = String(body.name || '').trim()
  if (!name || name.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name)) {
    throw new ApiError(400, 'invalid_input', 'name must be 1-64 characters: letters, numbers, spaces, dots, dashes or underscores')
  }
  if (catalog.findType(name)) {
    throw new ApiError(409, 'uniqueness_error', 'this name is already a built-in server type (or its alias)')
  }
  if (templates.templateNameConflict(name, excludeId)) {
    throw new ApiError(409, 'uniqueness_error', 'a template with this name already exists')
  }
  const cpus = Number(body.cpus)
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > 128) {
    throw new ApiError(400, 'invalid_input', 'cpus must be an integer between 1 and 128')
  }
  const memory = Number(body.memory)
  if (!Number.isInteger(memory) || memory < 1 || memory > 1024) {
    throw new ApiError(400, 'invalid_input', 'memory must be an integer between 1 and 1024 GB')
  }
  const disk = Number(body.disk)
  if (!Number.isInteger(disk) || disk < 10 || disk > 10240) {
    throw new ApiError(400, 'invalid_input', 'disk must be an integer between 10 and 10240 GB')
  }
  const image = catalog.findImage(body.image)
  if (!image) throw new ApiError(400, 'invalid_input', 'unknown image; use one from /v1/images')
  const location = catalog.findLocation(body.location || catalog.DEFAULT_LOCATION?.name)
  if (!location) throw new ApiError(400, 'invalid_input', 'unknown location')
  const userData = String(body.user_data || '')
  if (Buffer.byteLength(userData) > 32 * 1024) {
    throw new ApiError(400, 'invalid_input', 'user_data is limited to 32 KiB')
  }
  const description = String(body.description || '').trim().slice(0, 500)
  const labels = body.labels && typeof body.labels === 'object' && !Array.isArray(body.labels) ? body.labels : {}
  if (Buffer.byteLength(JSON.stringify(labels)) > 4096) {
    throw new ApiError(400, 'invalid_input', 'labels are limited to 4 KiB')
  }
  return { name, description, cpus, memory, disk, image, location, user_data: userData, labels }
}

function uniqueTemplateError(error) {
  if (String(error?.message || '').includes('UNIQUE')) {
    return new ApiError(409, 'uniqueness_error', 'a template with this name already exists')
  }
  return error
}

function appSlug(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// Normalize an admin create/update payload. Update is a merge: a missing field
// keeps the stored value, so a client can rename an app without resending its
// installer script. The id is immutable once created because server rows and
// labels record it.
function appInput(body, { existing = null, creating = false } = {}) {
  const name = String(body.name ?? existing?.name ?? '').trim()
  if (!name || name.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/.test(name)) {
    throw new ApiError(
      400,
      'invalid_input',
      'name must be 1-80 characters: letters, numbers, spaces, dots, dashes, underscores, parentheses or plus'
    )
  }
  let id
  if (creating) {
    const provided = body.id === undefined || body.id === null ? '' : String(body.id).trim().toLowerCase()
    id = provided || appSlug(name)
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) {
      throw new ApiError(400, 'invalid_input', 'id must match [a-z0-9][a-z0-9-]{0,39} (or be derivable from name)')
    }
  } else {
    id = existing.id
  }
  const category = String(body.category ?? existing?.category ?? 'Custom').trim() || 'Custom'
  if (category.length > 40) throw new ApiError(400, 'invalid_input', 'category is limited to 40 characters')
  const description = String(body.description ?? existing?.description ?? '').trim()
  if (description.length > 500) throw new ApiError(400, 'invalid_input', 'description is limited to 500 characters')
  const image = catalog.findImage(body.image ?? existing?.image ?? catalog.IMAGES[0]?.name)
  if (!image) throw new ApiError(400, 'invalid_input', 'unknown image; use one from /v1/images')
  const rawPort =
    body.port !== undefined ? body.port : creating ? 80 : existing?.port ?? null
  const port = rawPort === null || rawPort === undefined || rawPort === '' ? null : Number(rawPort)
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new ApiError(400, 'invalid_input', 'port must be null or an integer between 1 and 65535')
  }
  const defaultsIn =
    body.defaults && typeof body.defaults === 'object' && !Array.isArray(body.defaults) ? body.defaults : {}
  const cpus = Number(body.cpus ?? defaultsIn.cpus ?? existing?.defaults?.cpus ?? 2)
  const memory = Number(body.memory ?? defaultsIn.memory ?? existing?.defaults?.memory ?? 4)
  const disk = Number(body.disk ?? defaultsIn.disk ?? existing?.defaults?.disk ?? 40)
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > 128) {
    throw new ApiError(400, 'invalid_input', 'cpus must be an integer between 1 and 128')
  }
  if (!Number.isInteger(memory) || memory < 1 || memory > 1024) {
    throw new ApiError(400, 'invalid_input', 'memory must be an integer between 1 and 1024 GB')
  }
  if (!Number.isInteger(disk) || disk < 10 || disk > 10240) {
    throw new ApiError(400, 'invalid_input', 'disk must be an integer between 10 and 10240 GB')
  }
  const website = String(body.website ?? existing?.website ?? '').trim()
  const documentation = String(body.documentation ?? existing?.documentation ?? '').trim()
  if (website.length > 500) throw new ApiError(400, 'invalid_input', 'website is limited to 500 characters')
  if (documentation.length > 500) throw new ApiError(400, 'invalid_input', 'documentation is limited to 500 characters')
  const tags = apps.normaliseTags(body.tags !== undefined ? body.tags : existing?.tags ?? [])
  const logoUrl = String(
    body.logo_url !== undefined ? body.logo_url : body.logo !== undefined ? body.logo : existing?.logo_url ?? ''
  ).trim()
  if (logoUrl.length > 500) throw new ApiError(400, 'invalid_input', 'logo_url is limited to 500 characters')
  if (logoUrl && !/^(https?:\/\/|\/)/i.test(logoUrl)) {
    throw new ApiError(400, 'invalid_input', 'logo_url must be an http(s) URL or an absolute path')
  }
  const rawScript =
    body.script !== undefined ? body.script : body.install_script !== undefined ? body.install_script : existing?.script
  const script = String(rawScript ?? '')
  if (creating && !script.trim()) {
    throw new ApiError(400, 'invalid_input', 'script is required: provide the shell body that installs the app')
  }
  if (Buffer.byteLength(script) > 256 * 1024) {
    throw new ApiError(400, 'invalid_input', 'script is limited to 256 KiB')
  }
  let env
  try {
    env = apps.normaliseEnv(body.env !== undefined ? body.env : existing?.env)
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
  return {
    id,
    name,
    category,
    description,
    image: image.name,
    port,
    defaults: { cpus, memory, disk },
    website,
    documentation,
    tags,
    logo_url: logoUrl,
    env,
    script,
  }
}

// Values a caller supplies for an app deployment: variable name → string.
// The declarations come from the app definition; unknown names are ignored by
// resolveAppEnv, while malformed values are refused here.
function appEnvInput(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_input', 'env must be an object of string values')
  }
  const out = {}
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
      throw new ApiError(400, 'invalid_input', `env.${name} is not a valid variable name`)
    }
    if (typeof raw !== 'string') {
      throw new ApiError(400, 'invalid_input', `env.${name} must be a string`)
    }
    if (raw.length > 4096) {
      throw new ApiError(400, 'invalid_input', `env.${name} is limited to 4096 characters`)
    }
    out[name] = raw
  }
  return out
}

function uniqueAppError(error) {
  if (String(error?.message || '').includes('UNIQUE')) {
    return new ApiError(409, 'uniqueness_error', 'an app with this id or name already exists')
  }
  return error
}

function repoSourceFromBody(body = {}) {
  return String(
    body.source ?? body.spec ?? body.repo ?? body.repository ?? body.git_url ?? body.url ?? ''
  ).trim()
}

// Create a catalog app from a git repository (or local folder) that follows the
// app format. One repository entry is selected by `app`; a single-app
// repository needs no selector.
function createAppFromRepo(body = {}) {
  const spec = repoSourceFromBody(body)
  if (!spec) throw new ApiError(400, 'invalid_input', 'source is required')
  let result
  try {
    result = apps.importRepoApp(spec, { app: body.app ?? body.app_id ?? '' })
  } catch (error) {
    const message = String(error?.message || 'could not import the app')
    if (/already exists/.test(message)) {
      throw new ApiError(409, 'uniqueness_error', message)
    }
    throw new ApiError(400, 'invalid_input', message)
  }
  return {
    app: apps.appDetailJson(result.app),
    source: {
      spec: result.source.raw,
      location: result.source.location,
      ref: result.source.ref,
      subpath: result.source.subpath,
      remote: result.source.remote,
    },
  }
}

// ---------------------------------------------------------------------------
// Server handlers
// ---------------------------------------------------------------------------

route('GET', '/v1/apps', ({ res, url }) => {
  const category = String(url.searchParams.get('category') || '').trim().toLowerCase()
  const items = apps.listApps().filter((app) => !category || app.category.toLowerCase() === category)
  const { page, perPage, meta } = pagination(url, items.length)
  send(res, 200, {
    apps: items.slice((page - 1) * perPage, page * perPage).map(apps.appJson),
    meta,
  })
})

// Public read-only catalog for the website's Micro projects page: no bearer
// token, no installer scripts, only the public fields (including tags and the
// real logo URL). Caching is short so operator edits appear quickly.
route('GET', '/v1/public/apps', ({ res, url }) => {
  const category = String(url.searchParams.get('category') || '').trim().toLowerCase()
  const tag = String(url.searchParams.get('tag') || '').trim().toLowerCase()
  const query = String(url.searchParams.get('q') || '').trim().toLowerCase()
  const items = apps.listApps().filter((app) => {
    if (category && app.category.toLowerCase() !== category) return false
    if (tag && !(app.tags || []).includes(tag)) return false
    if (query) {
      const haystack = [app.id, app.name, app.category, app.description, ...(app.tags || [])]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
  const { page, perPage, meta } = pagination(url, items.length)
  res.setHeader('Cache-Control', 'public, max-age=30')
  send(res, 200, {
    apps: items.slice((page - 1) * perPage, page * perPage).map(apps.appJson),
    meta,
  })
})

route('GET', '/v1/public/apps/:id', ({ res, params }) => {
  const app = apps.findActiveApp(params.id)
  if (!app) throw new ApiError(404, 'not_found', 'app not found')
  res.setHeader('Cache-Control', 'public, max-age=30')
  send(res, 200, { app: apps.appJson(app) })
})

route('GET', '/v1/apps/:id', ({ res, params }) => {
  const app = apps.findActiveApp(params.id)
  if (!app) throw new ApiError(404, 'not_found', 'app not found')
  send(res, 200, { app: apps.appJson(app) })
})

// Resolve an app definition from a git repository URL without adding it to the
// catalog. The website uses this to preview a customer-supplied repository
// before it is attached to a server; POST /v1/servers accepts the same source
// as `app_source` and installs the selected app.
route('GET', '/v1/app-sources/resolve', ({ res, url }) => {
  const spec = String(
    url.searchParams.get('source') ||
      url.searchParams.get('url') ||
      url.searchParams.get('spec') ||
      ''
  ).trim()
  if (!spec) throw new ApiError(400, 'invalid_input', 'source is required')
  let resolved
  try {
    resolved = apps.resolveRepoApp(spec, {
      app: url.searchParams.get('app') || url.searchParams.get('id') || '',
      refresh: true,
      remoteOnly: true,
    })
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
  send(res, 200, {
    app: apps.appJson(resolved.app),
    source: {
      spec: resolved.source.raw,
      location: resolved.source.location,
      ref: resolved.source.ref,
      subpath: resolved.source.subpath,
      remote: resolved.source.remote,
    },
  })
})

route('GET', '/v1/server_types', ({ res, url }) => {
  const items = templates.allServerTypes().filter((type) => {
    const name = url.searchParams.get('name')
    return !name || type.name === name
  })
  const { page, perPage, meta } = pagination(url, items.length)
  send(res, 200, {
    server_types: items.slice((page - 1) * perPage, page * perPage).map(typeJson),
    meta,
  })
})

route('GET', '/v1/server_types/:id', ({ res, params }) => {
  const type = templates.findServerType(params.id)
  if (!type) throw new ApiError(404, 'not_found', 'server type not found')
  send(res, 200, { server_type: typeJson(type) })
})

route('GET', '/v1/locations', ({ res }) => {
  send(res, 200, { locations: catalog.LOCATIONS.map(locationJson), meta: { pagination: null } })
})

route('GET', '/v1/locations/:id', ({ res, params }) => {
  const location = catalog.findLocation(params.id)
  if (!location) throw new ApiError(404, 'not_found', 'location not found')
  send(res, 200, { location: locationJson(location) })
})

route('GET', '/v1/datacenters', ({ res }) => {
  send(res, 200, { datacenters: catalog.DATACENTERS.map(datacenterJson), meta: { pagination: null } })
})

route('GET', '/v1/datacenters/:id', ({ res, params }) => {
  const dc = catalog.DATACENTERS.find((d) => String(d.id) === params.id || d.name === params.id)
  if (!dc) throw new ApiError(404, 'not_found', 'datacenter not found')
  send(res, 200, { datacenter: datacenterJson(dc) })
})

route('GET', '/v1/images', ({ res, url }) => {
  const type = url.searchParams.get('type')
  const items = catalog.IMAGES.filter((image) => !type || image.type === type)
  const { page, perPage, meta } = pagination(url, items.length)
  send(res, 200, {
    images: items.slice((page - 1) * perPage, page * perPage).map(imageJson),
    meta,
  })
})

route('GET', '/v1/images/:id', ({ res, params }) => {
  const image = catalog.IMAGES.find((i) => String(i.id) === params.id || i.name === params.id)
  if (!image) throw new ApiError(404, 'not_found', 'image not found')
  send(res, 200, { image: imageJson(image) })
})

route('GET', '/v1/pricing', ({ res }) => {
  send(res, 200, { pricing: catalog.pricing() })
})

route('GET', '/v1/ssh_keys', ({ res, url }) => {
  const rows = db.prepare('select * from ssh_keys where deleted_at is null order by id').all()
  const filtered = rows.filter(labelFilter(url))
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, {
    ssh_keys: filtered.slice((page - 1) * perPage, page * perPage).map(sshKeyJson),
    meta,
  })
})

route('POST', '/v1/ssh_keys', ({ res, body }) => {
  const name = String(body.name || '').trim()
  const publicKey = String(body.public_key || '').trim()
  if (!name) throw new ApiError(400, 'invalid_input', 'name is required')
  if (!publicKey.startsWith('ssh-')) throw new ApiError(400, 'invalid_input', 'public_key must be an SSH public key')
  const duplicate = db
    .prepare('select 1 from ssh_keys where lower(name) = lower(?) and deleted_at is null')
    .get(name)
  if (duplicate) throw new ApiError(409, 'uniqueness_error', 'an ssh key with this name already exists')
  const parts = publicKey.split(/\s+/)
  const blob = Buffer.from(parts[1] || '', 'base64')
  const fingerprint = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
  const info = db
    .prepare('insert into ssh_keys (project_id, name, fingerprint, public_key, created) values (?, ?, ?, ?, ?)')
    .run(PROJECT_ID, name, fingerprint, publicKey, now())
  const row = db.prepare('select * from ssh_keys where id = ?').get(Number(info.lastInsertRowid))
  send(res, 201, { ssh_key: sshKeyJson(row) })
})

route('GET', '/v1/ssh_keys/:id', ({ res, params }) => {
  const row = db
    .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
    .get(Number(params.id), params.id)
  if (!row) throw new ApiError(404, 'not_found', 'ssh key not found')
  send(res, 200, { ssh_key: sshKeyJson(row) })
})

route('DELETE', '/v1/ssh_keys/:id', ({ res, params }) => {
  const row = db
    .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
    .get(Number(params.id), params.id)
  if (!row) throw new ApiError(404, 'not_found', 'ssh key not found')
  db.prepare('update ssh_keys set deleted_at = ? where id = ?').run(now(), row.id)
  send(res, 204, {})
})

route('GET', '/v1/servers', ({ res, url }) => {
  const rows = db.prepare('select * from servers where deleted_at is null order by id').all()
  const status = url.searchParams.getAll('status')
  const name = url.searchParams.get('name')
  const filterLabels = labelFilter(url)
  let filtered = rows.filter(
    (row) =>
      (!status.length || status.includes(row.status)) &&
      (!name || row.name === name) &&
      filterLabels(row)
  )
  const sort = String(url.searchParams.get('sort') || 'id:asc')
  const [field, direction = 'asc'] = sort.split(':')
  filtered = filtered.sort((a, b) => {
    const left = field === 'name' ? a.name : field === 'created' ? a.created : a.id
    const right = field === 'name' ? b.name : field === 'created' ? b.created : b.id
    return (left < right ? -1 : left > right ? 1 : 0) * (direction === 'desc' ? -1 : 1)
  })
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, {
    servers: filtered.slice((page - 1) * perPage, page * perPage).map((row) => publicServerJson(row)),
    meta,
  })
})

route('POST', '/v1/servers', async ({ res, body }) => {
  const name = validateServerName(String(body.name || '').trim())
  // `app_source` points at a git repository that follows the
  // codx-cloud-engine-apps format. The app definition is resolved here and
  // snapshotted on the server row, so a customer-supplied repository can be
  // installed without becoming part of the shared catalog.
  const appSource = String(
    body.app_source ?? body.app_repo ?? body.app_url ?? ''
  ).trim()
  let app = null
  if (appSource) {
    try {
      const resolved = apps.resolveRepoApp(appSource, {
        app: body.app ?? body.app_id ?? '',
        refresh: true,
        remoteOnly: true,
      })
      app = resolved.app
    } catch (error) {
      throw new ApiError(400, 'invalid_input', error.message)
    }
  } else {
    app =
      body.app === undefined || body.app === null || String(body.app).trim() === ''
        ? null
        : apps.findActiveApp(body.app)
    if (body.app !== undefined && body.app !== null && String(body.app).trim() !== '' && !app) {
      throw new ApiError(400, 'invalid_input', 'unknown app; use one from /v1/apps')
    }
  }
  // A template is a server type with a stored image/location/user_data. An
  // explicit body value still wins, so a service can override the template's
  // OS without inventing another template. An app supplies an image default
  // too; the request may still override it.
  const template = templates.templateForServerType(body.server_type)
  const builtIn = template ? null : catalog.findType(body.server_type)
  const type = template ? templates.templateType(template) : builtIn && !builtIn.deleted ? builtIn : null
  const image = catalog.findImage(
    body.image || (template ? template.image_name : '') || (app ? app.image : '')
  )
  const location = catalog.findLocation(body.location || body.datacenter || template?.location_name || catalog.DEFAULT_LOCATION?.name)
  if (!type) throw new ApiError(400, 'invalid_input', 'unknown server_type')
  if (!catalog.typeAvailable(type)) {
    throw new ApiError(
      409,
      'resource_unavailable',
      `${type.name} is an ${type.architecture} server type; this node is ${catalog.HOST_ARCH}`
    )
  }
  if (!image) throw new ApiError(400, 'invalid_input', 'unknown image')
  if (!location) throw new ApiError(400, 'invalid_input', 'unknown location')
  const userData = body.user_data === undefined ? String(template?.user_data || '') : String(body.user_data || '')
  if (userData && Buffer.byteLength(userData) > 32 * 1024) {
    throw new ApiError(400, 'invalid_input', 'user_data is limited to 32 KiB')
  }
  if (db.prepare('select 1 from servers where lower(name) = lower(?) and deleted_at is null').get(name)) {
    throw new ApiError(409, 'uniqueness_error', 'a server with this name already exists')
  }
  const suppliedEnv = appEnvInput(body.env !== undefined ? body.env : body.app_env)
  const resolvedEnv = app
    ? apps.resolveAppEnv(app, suppliedEnv)
    : { values: {}, missing: [] }
  if (resolvedEnv.missing.length) {
    throw new ApiError(
      400,
      'invalid_input',
      `missing required app environment variables: ${resolvedEnv.missing.join(', ')}`
    )
  }
  const appEnv = app ? JSON.stringify(resolvedEnv.values) : null
  const hostname = qualify(name)
  assertTenantHostname(hostname)
  if (db.prepare('select 1 from servers where hostname = ? and deleted_at is null').get(hostname)) {
    throw new ApiError(409, 'uniqueness_error', 'a server with this hostname already exists')
  }
  const sshKeys = resolveSshKeys(body.ssh_keys)
  if (!existsSync(engine.baseImageFor(image.name))) {
    throw new ApiError(409, 'resource_unavailable', `base image ${image.name} is not present on this node`)
  }
  const dc = catalog.datacenterFor(location.name)
  const httpPort = allocatePort(20000, 24999)
  const sshPort = allocatePort(25000, 29999)
  const rootPassword = randomBytes(18).toString('base64url')
  const labels = { ...(body.labels || {}) }
  if (template) labels['cj.io/template'] = template.name
  if (app) labels['cj.io/app'] = app.id
  if (sshKeys.length) labels['cj.io/ssh-port'] = String(sshPort)
  const at = now()
  const startAfterCreate = body.start_after_create !== false

  let server
  try {
    ;[server] = transaction(() => {
      const info = db
        .prepare(
          `insert into servers
            (project_id, name, hostname, status, server_type_id, image_id, image_name, location_id, datacenter_id,
             cpus, memory, disk, http_port, ssh_port, root_password, labels, ssh_public, app_id, app_name,
             app_source, app_definition, app_env, created, updated)
           values (?, ?, ?, 'initializing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          PROJECT_ID,
          name,
          hostname,
          type.id,
          image.id,
          image.name,
          location.id,
          dc.id,
          type.cores,
          type.memory,
          type.disk,
          httpPort,
          sshPort,
          null,
          JSON.stringify(labels),
          sshKeys.length ? 1 : 0,
          app ? app.id : null,
          app ? app.name : null,
          appSource || null,
          appSource ? apps.appSnapshot(app) : null,
          appEnv,
          at,
          at
        )
      const row = db.prepare('select * from servers where id = ?').get(Number(info.lastInsertRowid))
      return [row]
    })
    await engine.writeSeed({ ...server, root_password: rootPassword, user_data: userData }, sshKeys, access.managementPublicKey())
  } catch (error) {
    if (server) db.prepare('delete from servers where id = ?').run(server.id)
    throw new ApiError(500, 'service_error', `could not prepare the server: ${error.message}`)
  }

  // The deployment row exists before the API answers so the logs and usage
  // have a stable place to land while the installer runs on the guest.
  const appDeployment = app ? appDeployments.createDeployment({ serverId: server.id, app }) : null
  const action = createAction('create_server', 'server', server.id, { start_after_create: startAfterCreate })
  syncRoutes()
  runAction(action.id, async (report) => {
    report(10)
    await engine.createOverlay(engine.baseImageFor(image.name), engine.diskPath(server.id), type.disk)
    engine.writeMountConfig(server.id, [])
    report(35)
    if (!startAfterCreate) {
      setStatus(server.id, 'off')
      report(100)
      return
    }
    setStatus(server.id, 'starting')
    await engine.start(server, [], [])
    report(70)
    const sshReady = await engine.waitSshBanner(server.ssh_port, '127.0.0.1', 120000)
    if (!sshReady) {
      setStatus(server.id, 'unknown')
      throw new ApiError(500, 'action_failed', 'the server did not become reachable over SSH in time')
    }
    await engine.waitHttp(server.http_port, 30000)
    setStatus(server.id, 'running')
    if (appDeployment) appDeployments.run(appDeployment.id)
    report(100)
  })

  const fresh = db.prepare('select * from servers where id = ?').get(server.id)
  const payload = {
    server: publicServerJson(fresh),
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    next_actions: [],
    app_deployment: appDeployment ? appDeployments.deploymentJson(appDeployment, { includeOutput: false }) : null,
    root_password: sshKeys.length ? null : rootPassword,
  }
  send(res, 201, payload)
})

route('GET', '/v1/servers/:id', ({ res, params }) => {
  const row = serverRow(params.id)
  send(res, 200, { server: publicServerJson(row, { detail: true }) })
})

route('GET', '/v1/servers/:id/app', ({ res, params }) => {
  const row = serverRow(params.id)
  send(res, 200, {
    app: appDeployments.serverAppJson(row.id, { includeLog: true, includeHistory: true }),
    deployments: appDeployments.listDeployments(row.id).map((item) => appDeployments.deploymentJson(item)),
  })
})

// The small status check for a server's app: no installer log or usage text,
// just the state machine and the ready flag. Clients polling for an install
// use this instead of downloading the retained log on every request.
route('GET', '/v1/servers/:id/app/status', ({ res, params }) => {
  const row = serverRow(params.id)
  if (!row.app_id) throw new ApiError(404, 'not_found', 'server has no app')
  const deployment = appDeployments.latestDeployment(row.id)
  const status = deployment?.status || 'pending'
  send(res, 200, {
    app: { id: row.app_id, name: row.app_name || row.app_id },
    deployment_id: deployment?.id || null,
    status,
    ready: status === 'succeeded',
    done: status === 'succeeded' || status === 'failed',
    finished: deployment?.finished || null,
    updated: deployment?.updated || null,
  })
})

route('PUT', '/v1/servers/:id', ({ res, params, body }) => {
  const row = serverRow(params.id)
  let name = row.name
  if (body.name !== undefined) name = validateServerName(String(body.name).trim())
  const hostname = qualify(name)
  assertTenantHostname(hostname)
  const conflict = db
    .prepare('select 1 from servers where hostname = ? and deleted_at is null and id <> ?')
    .get(hostname, row.id)
  if (conflict) throw new ApiError(409, 'uniqueness_error', 'a server with this hostname already exists')
  const labels = body.labels === undefined ? row.labels : JSON.stringify(body.labels)
  db.prepare('update servers set name = ?, hostname = ?, labels = ?, updated = ? where id = ?').run(
    name,
    hostname,
    labels,
    now(),
    row.id
  )
  syncRoutes()
  send(res, 200, { server: publicServerJson(serverRow(row.id), { detail: true }) })
})

route('DELETE', '/v1/servers/:id', ({ res, params }) => {
  const row = serverRow(params.id)
  if (row.protection_delete) throw new ApiError(409, 'locked', 'server protection prevents deletion')
  assertFree('server', row.id)
  setStatus(row.id, 'deleting')
  syncRoutes()
  const action = createAction('delete_server', 'server', row.id)
  runAction(action.id, async (report) => {
    report(20)
    await engine.stop(row.id, 'shutdown')
    report(50)
    const attached = db.prepare('select * from volumes where server_id = ? and deleted_at is null').all(row.id)
    for (const volume of attached) {
      db.prepare('update volumes set server_id = null where id = ?').run(volume.id)
    }
    db.prepare('delete from share_mounts where server_id = ?').run(row.id)
    db.prepare('delete from server_routes where server_id = ?').run(row.id)
    db.prepare('delete from host_shares where server_id = ?').run(row.id)
    report(70)
    engine.removeServerFiles(row.id)
    db.prepare('update servers set deleted_at = ?, status = ?, updated = ? where id = ?').run(now(), 'deleting', now(), row.id)
    syncRoutes()
    report(100)
  })
  send(res, 200, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
})

function serverAction(req, res, params, command, fn) {
  const row = serverRow(params.id)
  assertFree('server', row.id)
  const action = createAction(command, 'server', row.id)
  runAction(action.id, fn.bind(null, row))
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
}

route('POST', '/v1/servers/:id/actions/poweron', ({ req, res, params }) => {
  serverAction(req, res, params, 'start_server', async (row, report) => {
    report(20)
    setStatus(row.id, 'starting')
    engine.writeMountConfig(row.id, mountsFor(row.id))
    await engine.start(row, volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
    const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 90000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not become reachable in time')
    setStatus(row.id, 'running')
    appDeployments.resumeForServer(row.id)
    report(100)
  })
})

route('POST', '/v1/servers/:id/actions/poweroff', ({ req, res, params }) => {
  serverAction(req, res, params, 'stop_server', async (row, report) => {
    report(30)
    await engine.stop(row.id, 'poweroff')
    setStatus(row.id, 'off')
    report(100)
  })
})

route('POST', '/v1/servers/:id/actions/shutdown', ({ req, res, params }) => {
  serverAction(req, res, params, 'shutdown_server', async (row, report) => {
    report(30)
    await engine.stop(row.id, 'shutdown')
    setStatus(row.id, 'off')
    report(100)
  })
})

// A reboot and a reset are the same QEMU operation, so they share one body:
// reset the guest, then wait for SSH to answer again. Resetting is only half the
// action — waiting for the guest is what tells a successful reboot apart from a
// machine that hung on boot. The QEMU process (and QEMU uptime) keeps running.
async function resetGuest(row, report) {
  if (!engine.isRunning(row.id)) throw new ApiError(409, 'conflict', 'the server is not running')
  report(20)
  await engine.qmp(row, [{ execute: 'system_reset' }])
  report(50)
  const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
  if (!ready) throw new ApiError(500, 'action_failed', 'the server did not come back after the reset')
  report(100)
}

route('POST', '/v1/servers/:id/actions/reboot', ({ req, res, params }) => {
  serverAction(req, res, params, 'reboot_server', resetGuest)
})

// A cold restart of the QEMU process itself: graceful shutdown, then a start
// from the current launch arguments. Unlike a reboot it picks up changed host
// settings (and re-creates a qemu-guest-agent socket that a running process
// started without one never had).
route('POST', '/v1/servers/:id/actions/power_cycle', ({ req, res, params }) => {
  serverAction(req, res, params, 'power_cycle_server', async (row, report) => {
    if (!engine.isRunning(row.id)) throw new ApiError(409, 'conflict', 'the server is not running')
    report(15)
    await engine.stop(row.id, 'shutdown')
    report(40)
    setStatus(row.id, 'starting')
    engine.writeMountConfig(row.id, mountsFor(row.id))
    await engine.start(row, volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
    const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not become reachable in time')
    setStatus(row.id, 'running')
    report(100)
  })
})

route('POST', '/v1/servers/:id/actions/reset', ({ req, res, params }) => {
  serverAction(req, res, params, 'reset_server', resetGuest)
})

route('POST', '/v1/servers/:id/actions/rebuild', ({ res, params, body }) => {
  const row = serverRow(params.id)
  if (row.protection_rebuild) throw new ApiError(409, 'locked', 'server protection prevents rebuild')
  const image = catalog.findImage(body.image || row.image_name)
  if (!image) throw new ApiError(400, 'invalid_input', 'unknown image')
  assertFree('server', row.id)
  const action = createAction('rebuild_server', 'server', row.id, { image: image.name })
  runAction(action.id, async (report) => {
    report(20)
    await engine.stop(row.id, 'poweroff')
    setStatus(row.id, 'rebuilding')
    report(40)
    await engine.createOverlay(engine.baseImageFor(image.name), engine.diskPath(row.id), row.disk)
    db.prepare('update servers set image_id = ?, image_name = ? where id = ?').run(image.id, image.name, row.id)
    // Pick up the current app definition (and keep the existing root password,
    // tenant keys and user-data) before the fresh overlay's first boot.
    await engine.refreshSeedApp(serverRow(row.id), access.managementPublicKey())
    report(60)
    engine.writeMountConfig(row.id, mountsFor(row.id))
    await engine.start(serverRow(row.id), volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
    const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the rebuilt server did not become reachable')
    setStatus(row.id, 'running')
    // A rebuild starts from a fresh overlay, so cloud-init runs the app
    // installer again. Keep the previous record and append the new one.
    const app = row.app_id ? apps.appForServer(row) : null
    if (app) {
      const deployment = appDeployments.createDeployment({ serverId: row.id, app })
      appDeployments.run(deployment.id)
    } else {
      appDeployments.resumeForServer(row.id)
    }
    report(100)
  })
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
})

route('POST', '/v1/servers/:id/actions/change_protection', ({ res, params, body }) => {
  const row = serverRow(params.id)
  const action = createAction('change_protection', 'server', row.id)
  const del = body.delete === true
  const rebuild = body.rebuild === true
  db.prepare('update servers set protection_delete = ?, protection_rebuild = ? where id = ?').run(
    del ? 1 : 0,
    rebuild ? 1 : 0,
    row.id
  )
  finishAction(action.id)
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
})

route('POST', '/v1/servers/:id/actions/resize', ({ res, params, body }) => {
  const row = serverRow(params.id)
  const target = templates.findServerType(body.server_type)
  if (!target) throw new ApiError(400, 'invalid_input', 'unknown server_type')
  if (!catalog.typeAvailable(target)) {
    throw new ApiError(409, 'resource_unavailable', `${target.name} is not available on this node`)
  }
  const problem = resizeProblem(row, target)
  if (problem) throw new ApiError(400, 'invalid_input', problem)

  // A vertical resize is a stop/start, so the host must be able to commit the
  // new RAM next to every other machine. The disk is deliberately kept: shrinking
  // it is a filesystem operation, and growing it here would need a guest
  // growpart/resize2fs pass that this action does not promise.
  const totalMb = Math.round(os.totalmem() / 1024 / 1024)
  const reserveMb = Math.max(0, Number(process.env.CJ_CLOUD_MEMORY_RESERVE_MB) || 2048)
  const otherMb =
    Number(
      db
        .prepare('select coalesce(sum(memory), 0) as memory from servers where deleted_at is null and id <> ?')
        .get(row.id).memory || 0
    ) * 1024
  const capacity = memoryCapacityProblem(row, target, { totalMb, otherMb, reserveMb })
  if (capacity) throw new ApiError(409, 'resource_unavailable', capacity)

  assertFree('server', row.id)
  const previous = {
    server_type_id: row.server_type_id,
    cpus: row.cpus,
    memory: row.memory,
    status: row.status,
  }
  const keepRunning = ['running', 'starting', 'rebuilding'].includes(row.status)
  const action = createAction('resize_server', 'server', row.id, {
    from: {
      server_type_id: row.server_type_id,
      name: templates.typeForServer(row)?.name || null,
      cpus: row.cpus,
      memory: row.memory,
      disk: row.disk,
    },
    to: {
      server_type_id: target.id,
      name: target.name,
      cpus: target.cores,
      memory: target.memory,
      disk: row.disk,
    },
    disk_kept: row.disk,
    restart: keepRunning,
  })
  runAction(action.id, async (report) => {
    report(10)
    setStatus(row.id, 'resizing')
    report(20)
    if (engine.isRunning(row.id)) {
      await engine.stop(row.id, 'shutdown')
    }
    report(45)
    db.prepare('update servers set server_type_id = ?, cpus = ?, memory = ?, updated = ? where id = ?').run(
      target.id,
      target.cores,
      target.memory,
      now(),
      row.id
    )
    report(60)
    if (!keepRunning) {
      setStatus(row.id, 'off')
      report(100)
      return
    }
    try {
      engine.writeMountConfig(row.id, mountsFor(row.id))
      const fresh = serverRow(row.id)
      await engine.start(fresh, volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
      report(80)
      const ready = await engine.waitSshBanner(fresh.ssh_port, '127.0.0.1', 120000)
      if (!ready) throw new Error('the resized server did not become reachable over SSH')
      setStatus(row.id, 'running')
      report(100)
    } catch (error) {
      // A failed resize must never leave a tenant with a machine that
      // cannot boot: put the old specs back, stop whatever QEMU was left
      // behind, and start the old size again.
      db.prepare('update servers set server_type_id = ?, cpus = ?, memory = ?, updated = ? where id = ?').run(
        previous.server_type_id,
        previous.cpus,
        previous.memory,
        now(),
        row.id
      )
      try {
        await engine.stop(row.id, 'poweroff')
        await engine.start(serverRow(row.id), volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
        const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
        setStatus(row.id, ready ? 'running' : 'unknown')
      } catch {
        setStatus(row.id, 'unknown')
      }
      throw error
    }
  })
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
})

route('GET', '/v1/servers/:id/actions', ({ res, params, url }) => {
  const row = serverRow(params.id)
  const rows = db.prepare('select * from actions where resource_type = ? and resource_id = ? order by id desc').all(
    'server',
    row.id
  )
  const { page, perPage, meta } = pagination(url, rows.length)
  send(res, 200, { actions: rows.slice((page - 1) * perPage, page * perPage).map(actionJson), meta })
})

route('GET', '/v1/servers/:id/metrics', ({ res, params, url }) => {
  const row = serverRow(params.id)
  const types = url.searchParams.getAll('type').flatMap((value) => String(value).split(',')).filter(Boolean)
  const payload = monitor.hetznerMetrics(row, {
    types: types.length ? types : ['cpu', 'disk', 'network'],
    start: url.searchParams.get('start') || undefined,
    end: url.searchParams.get('end') || undefined,
    step: Number(url.searchParams.get('step') || 60),
  })
  send(res, 200, {
    metrics: {
      start: payload.start,
      end: payload.end,
      step: payload.step,
      time_series: payload.time_series,
    },
  })
})

route('GET', '/v1/actions', ({ res, url }) => {
  const status = url.searchParams.getAll('status')
  const rows = db.prepare('select * from actions order by id desc').all()
  const filtered = rows.filter((row) => !status.length || status.includes(row.status))
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, { actions: filtered.slice((page - 1) * perPage, page * perPage).map(actionJson), meta })
})

route('GET', '/v1/actions/:id', ({ res, params }) => {
  const row = db.prepare('select * from actions where id = ?').get(Number(params.id))
  if (!row) throw new ApiError(404, 'not_found', 'action not found')
  send(res, 200, { action: actionJson(row) })
})

// ---------------------------------------------------------------------------
// Volumes
// ---------------------------------------------------------------------------

route('GET', '/v1/volumes', ({ res, url }) => {
  const rows = db.prepare('select * from volumes where deleted_at is null order by id').all()
  const filtered = rows.filter(labelFilter(url))
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, {
    volumes: filtered.slice((page - 1) * perPage, page * perPage).map(volumeJson),
    meta,
  })
})

route('POST', '/v1/volumes', ({ res, body }) => {
  const name = String(body.name || '').trim()
  if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_input', 'name must be a valid hostname label')
  const size = Number(body.size)
  if (!Number.isFinite(size) || size < 10 || size > 10240) {
    throw new ApiError(400, 'invalid_input', 'size must be between 10 and 10240 GB')
  }
  const location = catalog.findLocation(body.location || catalog.DEFAULT_LOCATION?.name)
  if (!location) throw new ApiError(400, 'invalid_input', 'unknown location')
  if (db.prepare('select 1 from volumes where lower(name) = lower(?) and deleted_at is null').get(name)) {
    throw new ApiError(409, 'uniqueness_error', 'a volume with this name already exists')
  }
  let server = null
  if (body.server) server = parseServerId(body.server)
  const at = now()
  const info = db
    .prepare(
      'insert into volumes (project_id, name, size, server_id, format, location_id, path, labels, created) values (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(PROJECT_ID, name, size, server?.id || null, body.format || null, location.id, '', JSON.stringify(body.labels || {}), at)
  const id = Number(info.lastInsertRowid)
  const file = engine.volumePath(id)
  db.prepare('update volumes set path = ? where id = ?').run(file, id)
  try {
    engine.createBlankDisk(file, size)
  } catch (error) {
    db.prepare('delete from volumes where id = ?').run(id)
    throw new ApiError(500, 'service_error', `could not create the volume: ${error.message}`)
  }
  const action = createAction(server ? 'attach_volume' : 'create_volume', 'volume', id)
  if (server) {
    runAction(action.id, async () => {
      if (engine.isRunning(server.id)) await engine.attachVolume(server, { id, path: file })
    })
  } else {
    finishAction(action.id)
  }
  send(res, 201, {
    volume: volumeJson(db.prepare('select * from volumes where id = ?').get(id)),
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
  })
})

route('GET', '/v1/volumes/:id', ({ res, params }) => {
  send(res, 200, { volume: volumeJson(volumeRow(params.id)) })
})

route('DELETE', '/v1/volumes/:id', ({ res, params }) => {
  const row = volumeRow(params.id)
  if (row.server_id) throw new ApiError(409, 'conflict', 'volume is attached to a server')
  engine.removeVolumeFile(row.id)
  db.prepare('update volumes set deleted_at = ? where id = ?').run(now(), row.id)
  send(res, 204, {})
})

function volumeAction(res, params, command, fn) {
  const row = volumeRow(params.id)
  assertFree('volume', row.id)
  const action = createAction(command, 'volume', row.id)
  runAction(action.id, fn.bind(null, row))
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
}

route('POST', '/v1/volumes/:id/actions/attach', ({ res, params, body }) => {
  const server = parseServerId(body.server)
  const volume = volumeRow(params.id)
  if (volume.server_id) throw new ApiError(409, 'conflict', 'volume is already attached')
  volumeAction(res, params, 'attach_volume', async (row, report) => {
    db.prepare('update volumes set server_id = ? where id = ?').run(server.id, row.id)
    report(50)
    if (engine.isRunning(server.id)) {
      await engine.attachVolume(server, { id: row.id, path: row.path })
    }
    report(100)
  })
})

route('POST', '/v1/volumes/:id/actions/detach', ({ res, params }) => {
  const volume = volumeRow(params.id)
  if (!volume.server_id) throw new ApiError(409, 'conflict', 'volume is not attached')
  volumeAction(res, params, 'detach_volume', async (row, report) => {
    const server = db.prepare('select * from servers where id = ?').get(row.server_id)
    report(30)
    if (server && engine.isRunning(server.id)) {
      await engine.detachVolume(server, { id: row.id })
    }
    db.prepare('update volumes set server_id = null where id = ?').run(row.id)
    report(100)
  })
})

route('POST', '/v1/volumes/:id/actions/resize', ({ res, params, body }) => {
  const size = Number(body.size)
  if (!Number.isFinite(size) || size < 10 || size > 10240) {
    throw new ApiError(400, 'invalid_input', 'size must be between 10 and 10240 GB')
  }
  const volume = volumeRow(params.id)
  if (size <= volume.size) throw new ApiError(400, 'invalid_input', 'volume can only grow')
  volumeAction(res, params, 'resize_volume', async (row, report) => {
    report(30)
    await engine.resizeDisk(row.path, size)
    db.prepare('update volumes set size = ? where id = ?').run(size, row.id)
    report(100)
  })
})

// ---------------------------------------------------------------------------
// Monitoring
//
// The host series comes from netdata on loopback; the instance series comes
// from the collector in lib/monitor.mjs. Both are admin-only and never proxied
// straight through: the browser asks for a shape it can chart, not for netdata.
// ---------------------------------------------------------------------------

function monitoringFilters(url) {
  return {
    q: url.searchParams.get('q') || '',
    status: url.searchParams.getAll('status'),
    type: url.searchParams.get('type') || '',
    image: url.searchParams.get('image') || '',
    location: url.searchParams.get('location') || '',
    sort: url.searchParams.get('sort') || 'id',
    direction: url.searchParams.get('dir') || 'asc',
  }
}

route('GET', '/admin/monitoring/host', async ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, await monitor.hostMetrics(url.searchParams.get('range') || '15m'))
})

route('GET', '/admin/monitoring/servers', ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(
    res,
    200,
    monitor.listServers(url.searchParams.get('range') || '15m', monitoringFilters(url))
  )
})

route('GET', '/admin/monitoring/servers/:id', ({ res, params, url }) => {
  const value = monitor.findServer(params.id, url.searchParams.get('range') || '15m')
  if (!value) throw new ApiError(404, 'not_found', 'server not found')
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, value)
})

route('GET', '/admin/monitoring/overview', async ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(
    res,
    200,
    await monitor.overview(url.searchParams.get('range') || '15m', monitoringFilters(url))
  )
})

// ---------------------------------------------------------------------------
// Edge traffic analytics
//
// The console's Analytics tab. It reads its own SQLite history (lib/traffic.mjs)
// rather than calling Google: the edge access-log router name already says
// which virtual server served a request, so the same view works for every
// tenant without a tag or a third-party credential.
// ---------------------------------------------------------------------------

route('GET', '/admin/analytics/traffic', ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(
    res,
    200,
    analyticsCall(() =>
      traffic.report({
        range: url.searchParams.get('range') || '24h',
        server: url.searchParams.get('server') || '',
        country: url.searchParams.get('country') || '',
        ip: url.searchParams.get('ip') || '',
        query: url.searchParams.get('query') || '',
      })
    )
  )
})

route('POST', '/admin/analytics/refresh', async ({ res }) => {
  const result = await traffic.collectNow({ backfill: true })
  send(res, 200, result)
})

route('GET', '/admin/analytics/queries', ({ res }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, { queries: savedQueries.listSavedQueries() })
})

route('POST', '/admin/analytics/queries', ({ res, body }) => {
  const query = securityCall(() => savedQueries.saveSavedQuery(body))
  send(res, 200, { query })
})

route('DELETE', '/admin/analytics/queries/:id', ({ res, params }) => {
  const removed = savedQueries.deleteSavedQuery(params.id)
  if (!removed) throw new ApiError(404, 'not_found', 'saved query not found')
  send(res, 200, { deleted: true, query: removed })
})

// ---------------------------------------------------------------------------
// Security rules and threat analysis
//
// Rules are stored as data and compiled into Traefik guard routers. The
// console never submits YAML; every matcher is validated and compiled here.
// Every mutation rewrites the edge config atomically through syncRoutes().
// ---------------------------------------------------------------------------

function securityCall(fn) {
  try {
    return fn()
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
}

function analyticsCall(fn) {
  try {
    return fn()
  } catch (error) {
    if (error?.code === 'invalid_filter' || error?.name === 'FilterError') {
      throw new ApiError(400, 'invalid_input', error.message)
    }
    throw error
  }
}

function serverByIdOr404(value) {
  const row = db.prepare('select id, name, hostname from servers where id = ? and deleted_at is null').get(Number(value))
  if (!row) throw new ApiError(404, 'not_found', 'server not found')
  return row
}

route('GET', '/admin/security', ({ res }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, {
    servers: security.securitySummary(),
    modes: security.SECURITY_MODES,
    matcher_types: security.MATCHER_TYPES,
    categories: security.CATEGORY_LABELS,
    default_rate_limit: security.DEFAULT_RATE_LIMIT,
  })
})

route('GET', '/admin/security/rules', ({ res, url }) => {
  const server = serverByIdOr404(url.searchParams.get('server'))
  const settings = security.getSettings(server.id)
  const rules = security.listRules(server.id)
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, {
    server: { id: server.id, name: server.name, hostname: server.hostname },
    settings,
    rules,
    hosts: security.hostsForServer(server.id),
    audit: security.listAudit({ serverId: server.id, limit: 30 }),
  })
})

route('PUT', '/admin/security/settings/:server', ({ res, params, body }) => {
  const server = serverByIdOr404(params.server)
  const settings = securityCall(() => security.updateSettings(server.id, body))
  syncRoutes()
  send(res, 200, { settings })
})

route('POST', '/admin/security/rules', ({ res, body }) => {
  const server = serverByIdOr404(body.server)
  const row = securityCall(() => security.createRule(server.id, body))
  syncRoutes()
  send(res, 201, { rule: security.serializeRule(row, new Map()) })
})

route('PUT', '/admin/security/rules/:id', ({ res, params, body }) => {
  const row = securityCall(() => security.updateRule(params.id, body))
  syncRoutes()
  send(res, 200, { rule: security.serializeRule(row, new Map()) })
})

route('DELETE', '/admin/security/rules/:id', ({ res, params }) => {
  securityCall(() => security.deleteRule(params.id))
  syncRoutes()
  send(res, 200, { deleted: true })
})

route('POST', '/admin/security/preview', ({ res, body }) => {
  const result = securityCall(() => security.previewRule(body))
  send(res, 200, result)
})

route('GET', '/admin/security/threats', ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(
    res,
    200,
    analyticsCall(() =>
      security.threatReport({
        range: url.searchParams.get('range') || '24h',
        server: url.searchParams.get('server') || '',
        country: url.searchParams.get('country') || '',
        ip: url.searchParams.get('ip') || '',
        query: url.searchParams.get('query') || '',
      })
    )
  )
})

route('GET', '/admin/security/audit', ({ res, url }) => {
  const server = url.searchParams.get('server')
  res.setHeader('Cache-Control', 'no-store')
  send(
    res,
    200,
    {
      audit: security.listAudit({
        serverId: server ? Number(server) : null,
        limit: Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50))),
      }),
    }
  )
})

// ---------------------------------------------------------------------------
// Agent Canary
//
// The plugin runs in Traefik and the collector receives callback hits. The
// controller owns the route wiring, the global setup and the stats view. A
// canary trap is attached to every server/custom/admin router automatically;
// enabling it does not require a per-host route overlay.
// ---------------------------------------------------------------------------

function canaryCall(fn) {
  try {
    return fn()
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
}

function canaryContext() {
  return {
    edgeZone: EDGE_ZONE,
    bind: BIND,
    host: HOST,
    traefikHost: TRAEFIK_HOST,
    cookieDomain: COOKIE_DOMAIN,
  }
}

function canaryCoverage() {
  const servers = db
    .prepare('select hostname from servers where deleted_at is null order by id')
    .all()
    .map((row) => row.hostname)
  const routes = db
    .prepare(
      `select distinct r.hostname
         from server_routes r join servers s on s.id = r.server_id
        where r.enabled = 1 and s.deleted_at is null
        order by r.hostname`
    )
    .all()
    .map((row) => row.hostname)
  const adminHosts = [...new Set([HOST, TRAEFIK_HOST])]
  return {
    servers,
    custom_routes: routes,
    admin_hosts: adminHosts,
    total: new Set([...servers, ...routes, ...adminHosts]).size,
  }
}

function canaryPayload() {
  return {
    ...canary.describe(canaryContext()),
    coverage: canaryCoverage(),
    traffic: traffic.ingestState(),
  }
}

route('GET', '/admin/canary', ({ res }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, canaryPayload())
})

route('GET', '/admin/canary/stats', ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, canary.report({ range: url.searchParams.get('range') || '24h' }))
})

route('PUT', '/admin/canary/settings', ({ res, body }) => {
  const payload = canaryCall(() => canary.updateSettings(body, canaryContext()))
  syncRoutes()
  if (payload.active) void canary.collectNow({ evenIfDisabled: true, context: canaryContext() })
  send(res, 200, {
    ...payload,
    coverage: canaryCoverage(),
    traffic: traffic.ingestState(),
  })
})

route('POST', '/admin/canary/refresh', async ({ res }) => {
  send(res, 200, await canary.collectNow({ evenIfDisabled: true, context: canaryContext() }))
})

route('GET', '/admin/canary/responses', ({ res }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, canary.listResponses())
})

route('PUT', '/admin/canary/responses/:name', ({ res, params, body }) => {
  const response = canaryCall(() => canary.updateResponse(params.name, body, 'admin'))
  syncRoutes()
  send(res, 200, { response })
})

route('DELETE', '/admin/canary/responses/:name', ({ res, params }) => {
  canaryCall(() => canary.resetResponse(params.name))
  syncRoutes()
  send(res, 200, { reset: true })
})

// ---------------------------------------------------------------------------
// Not implemented in the MVP: answer with the documented error shape.
// ---------------------------------------------------------------------------

for (const prefix of [
  'networks',
  'firewalls',
  'primary_ips',
  'floating_ips',
  'load_balancers',
  'load_balancer_types',
  'certificates',
  'zones',
  'placement_groups',
  'isos',
]) {
  route('GET', `/v1/${prefix}`, ({ res }) => {
    throw new ApiError(501, 'unsupported', `${prefix} are not available on this deployment`)
  })
  route('POST', `/v1/${prefix}`, ({ res }) => {
    throw new ApiError(501, 'unsupported', `${prefix} are not available on this deployment`)
  })
}

// ---------------------------------------------------------------------------
// Console and health
// ---------------------------------------------------------------------------

route('GET', '/healthz', ({ res }) => {
  send(res, 200, {
    ok: true,
    version: VERSION,
    engine: existsSync(engine.QEMU) ? 'qemu' : 'missing',
    servers: db.prepare('select count(*) as n from servers where deleted_at is null').get().n,
    actions_running: db.prepare("select count(*) as n from actions where status = 'running'").get().n,
  })
})

route('GET', '/login', ({ req, res, url }) => {
  const next = safeNext(url.searchParams.get('next'))
  sendCookies(res, [clearLegacyCookie(req)])
  if (verifySession(req.headers.cookie)) {
    res.writeHead(302, { Location: next })
    res.end()
    return
  }
  const message = url.searchParams.get('error') === '1' ? 'Invalid password.' : url.searchParams.get('expired') === '1' ? 'Session expired, sign in again.' : ''
  const body = loginPage(message, next)
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
})

route('POST', '/login', ({ req, res, body }) => {
  const next = safeNext(body.next)
  const ip = clientIp(req)
  if (!loginAllowed(ip)) {
    const message = loginPage('Too many attempts. Wait five minutes.', next)
    res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '300' })
    res.end(message)
    return
  }
  if (!passwordOk(body.password)) {
    res.writeHead(302, { Location: `/login?error=1&next=${encodeURIComponent(next)}` })
    res.end()
    return
  }
  loginAttempts.delete(ip)
  sendCookies(res, [sessionCookie(req), clearLegacyCookie(req)])
  res.writeHead(302, { Location: next })
  res.end()
})

route('GET', '/logout', ({ req, res }) => {
  sendCookies(res, [clearSessionCookie(req), clearLegacyCookie(req)])
  res.writeHead(302, { Location: '/login' })
  res.end()
})

route('GET', '/admin/host-shares', ({ req, res, url }) => {
  throw new ApiError(410, 'deprecated', 'use /admin/shares and /admin/share-mounts')
  const serverFilter = url.searchParams.get('server')
  let rows = db.prepare('select * from host_shares order by id').all()
  if (serverFilter) rows = rows.filter((row) => String(row.server_id) === String(serverFilter))
  send(res, 200, { host_shares: rows.map(shareJson), meta: { pagination: null } })
})

route('POST', '/admin/host-shares', ({ req, res, body }) => {
  throw new ApiError(410, 'deprecated', 'use /admin/shares and /admin/share-mounts')
  const server = parseServerId(body.server)
  if (server.status === 'deleting') throw new ApiError(409, 'conflict', 'server is being deleted')
  assertFree('server', server.id)
  const root = path.resolve(HOST_SHARES_ROOT)
  const raw = String(body.path || '').trim()
  if (!raw) throw new ApiError(400, 'invalid_input', 'path is required')
  let resolved
  try {
    const candidate = path.resolve(root, path.isAbsolute(raw) ? path.relative(root, raw) : raw)
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
      throw new ApiError(400, 'invalid_input', `host path must live under ${root}`)
    }
    if (body.create) mkdirSync(candidate, { recursive: true, mode: 0o755 })
    resolved = realpathSync(candidate)
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(400, 'invalid_input', `host path does not exist: ${error.message}`)
  }
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new ApiError(400, 'invalid_input', `host path must live under ${root}`)
  }
  if (resolved.includes(',') || resolved.includes('\n')) {
    throw new ApiError(400, 'invalid_input', 'host path contains characters QEMU cannot take')
  }
  if (!statSync(resolved).isDirectory()) throw new ApiError(400, 'invalid_input', 'host path must be a directory')
  const tag = String(body.tag || '').trim() || `share${randomBytes(3).toString('hex')}`
  if (!/^[A-Za-z0-9_.-]{1,32}$/.test(tag)) {
    throw new ApiError(400, 'invalid_input', 'mount tag must match [A-Za-z0-9_.-]{1,32}')
  }
  const readonly = body.readonly === false ? 0 : 1
  let info
  try {
    info = db
      .prepare('insert into host_shares (server_id, host_path, mount_tag, readonly, created) values (?, ?, ?, ?, ?)')
      .run(server.id, resolved, tag, readonly, now())
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', `host share already exists: ${error.message}`)
  }
  const share = db.prepare('select * from host_shares where id = ?').get(Number(info.lastInsertRowid))
  const running = engine.isRunning(server.id)
  const action = createAction('add_host_share', 'server', server.id, { host_share: share.id, restart: running })
  if (running) {
    runAction(action.id, async (report) => {
      report(10)
      await engine.stop(server.id, 'shutdown')
      setStatus(server.id, 'off')
      report(40)
      await engine.start(serverRow(server.id), volumesFor(server.id), sharesFor(server.id))
      const ready = await engine.waitSshBanner(server.ssh_port, '127.0.0.1', 120000)
      if (!ready) throw new ApiError(500, 'action_failed', 'the server did not come back after the share was added')
      setStatus(server.id, 'running')
      report(100)
    })
  } else {
    finishAction(action.id)
  }
  send(res, 201, {
    host_share: shareJson(share),
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    restart_required: !running,
  })
})

route('DELETE', '/admin/host-shares/:id', ({ res, params }) => {
  throw new ApiError(410, 'deprecated', 'use /admin/shares and /admin/share-mounts')
  const share = db.prepare('select * from host_shares where id = ?').get(Number(params.id))
  if (!share) throw new ApiError(404, 'not_found', 'host share not found')
  const server = db.prepare('select * from servers where id = ?').get(share.server_id)
  assertFree('server', share.server_id)
  db.prepare('delete from host_shares where id = ?').run(share.id)
  const running = Boolean(server) && engine.isRunning(server.id)
  if (!server) {
    res.writeHead(204)
    res.end()
    return
  }
  const action = createAction('remove_host_share', 'server', server.id, { host_share: share.id, restart: running })
  if (running) {
    runAction(action.id, async (report) => {
      report(10)
      await engine.stop(server.id, 'shutdown')
      setStatus(server.id, 'off')
      report(40)
      await engine.start(serverRow(server.id), volumesFor(server.id), sharesFor(server.id))
      const ready = await engine.waitSshBanner(server.ssh_port, '127.0.0.1', 120000)
      if (!ready) throw new ApiError(500, 'action_failed', 'the server did not come back after the share was removed')
      setStatus(server.id, 'running')
      report(100)
    })
    send(res, 200, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
  } else {
    finishAction(action.id)
    res.writeHead(204)
    res.end()
  }
})

// ---------------------------------------------------------------------------
// Server types (built-in catalog, admin-editable)
//
// The catalog is compiled in so a broken database still has a usable list.
// Edits and deletes are stored as overrides and applied in memory at boot;
// deleting a type hides it from /v1 and creation but existing servers keep
// resolving it through their stored specs.
// ---------------------------------------------------------------------------

route('GET', '/admin/server-types', ({ res }) => {
  send(res, 200, {
    server_types: catalog.SERVER_TYPES.map(serverTypeAdminJson),
    meta: { pagination: null },
  })
})

route('PUT', '/admin/server-types/:id', ({ res, params, body }) => {
  const type = catalog.SERVER_TYPES.find((entry) => String(entry.id) === String(params.id))
  if (!type) throw new ApiError(404, 'not_found', 'server type not found')
  const name = String(body.name ?? type.name).trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new ApiError(400, 'invalid_input', 'name must start with a letter or digit and contain letters, digits, dot, dash or underscore')
  }
  if (catalog.SERVER_TYPES.some((entry) => entry.id !== type.id && entry.name.toLowerCase() === name.toLowerCase())) {
    throw new ApiError(409, 'uniqueness_error', 'another server type already uses that name')
  }
  if (templates.templateNameConflict(name)) {
    throw new ApiError(409, 'uniqueness_error', 'a template already uses that name')
  }
  const cores = Number(body.cores ?? type.cores)
  const memory = Number(body.memory ?? type.memory)
  const disk = Number(body.disk ?? type.disk)
  if (!Number.isInteger(cores) || cores < 1 || cores > 128) throw new ApiError(400, 'invalid_input', 'cores must be 1..128')
  if (!Number.isFinite(memory) || memory < 1 || memory > 1024) throw new ApiError(400, 'invalid_input', 'memory must be 1..1024 GB')
  if (!Number.isInteger(disk) || disk < 10 || disk > 10240) throw new ApiError(400, 'invalid_input', 'disk must be 10..10240 GB')
  const storage = String(body.storage_type ?? type.storage_type)
  if (!['local', 'network'].includes(storage)) throw new ApiError(400, 'invalid_input', 'storage_type must be local or network')
  const cpu = String(body.cpu_type ?? type.cpu_type)
  if (!['shared', 'dedicated'].includes(cpu)) throw new ApiError(400, 'invalid_input', 'cpu_type must be shared or dedicated')
  const architecture = String(body.architecture ?? type.architecture)
  if (!['x86', 'arm'].includes(architecture)) throw new ApiError(400, 'invalid_input', 'architecture must be x86 or arm')
  const gross = Number(body.price_monthly_gross ?? type.prices?.[0]?.price_monthly?.gross ?? 0)
  if (!Number.isFinite(gross) || gross < 0) throw new ApiError(400, 'invalid_input', 'price_monthly_gross must be a positive number')
  const hourlyGross = gross / 730
  const included = type.prices?.[0]?.included_traffic || 0
  const prices = [{
    location: type.prices?.[0]?.location || catalog.DEFAULT_LOCATION?.name || '',
    price_hourly: { net: (hourlyGross / 1.21).toFixed(4), gross: hourlyGross.toFixed(4) },
    price_monthly: { net: (gross / 1.21).toFixed(4), gross: gross.toFixed(4) },
    included_traffic: included,
  }]
  const next = {
    ...type,
    name,
    description: String(body.description ?? type.description ?? '').slice(0, 200),
    cores,
    memory,
    disk,
    storage_type: storage,
    cpu_type: cpu,
    architecture,
    cpu_vendor: body.cpu_vendor === undefined ? type.cpu_vendor : String(body.cpu_vendor || '') || null,
    deprecated: body.deprecated === undefined ? Boolean(type.deprecated) : Boolean(body.deprecated),
    prices,
  }
  delete next.deleted
  if (type.deleted) next.deleted = true
  Object.assign(type, next)
  saveServerTypeOverride(type)
  send(res, 200, { server_type: serverTypeAdminJson(type) })
})

route('POST', '/admin/server-types/:id/restore', ({ res, params }) => {
  const type = catalog.SERVER_TYPES.find((entry) => String(entry.id) === String(params.id))
  if (!type) throw new ApiError(404, 'not_found', 'server type not found')
  delete type.deleted
  saveServerTypeOverride(type)
  send(res, 200, { server_type: serverTypeAdminJson(type) })
})

route('DELETE', '/admin/server-types/:id', ({ res, params }) => {
  const type = catalog.SERVER_TYPES.find((entry) => String(entry.id) === String(params.id))
  if (!type) throw new ApiError(404, 'not_found', 'server type not found')
  type.deleted = true
  saveServerTypeOverride(type)
  send(res, 200, { server_type: serverTypeAdminJson(type) })
})

// ---------------------------------------------------------------------------
// Instance templates
//
// Templates are the admin's presets; they appear as server types (1000 + id)
// and the console create form uses them too. Existing servers snapshot their
// specs, so a later edit or delete changes only future launches.
// ---------------------------------------------------------------------------

route('GET', '/admin/templates', ({ res, url }) => {
  const rows = templates.listTemplates({ includeDeleted: url.searchParams.get('include_deleted') === '1' })
  send(res, 200, {
    templates: rows.map(templates.templateJson),
    server_types: rows.filter((row) => !row.deleted_at).map(templates.templateType),
    meta: { pagination: null },
  })
})

route('POST', '/admin/templates', ({ res, body }) => {
  const input = templateInput(body)
  let row
  try {
    row = templates.createTemplate(input)
  } catch (error) {
    throw uniqueTemplateError(error)
  }
  send(res, 201, { template: templates.templateJson(row), server_type: templates.templateType(row) })
})

route('PUT', '/admin/templates/:id', ({ res, params, body }) => {
  const current = templates.templateById(params.id)
  if (!current) throw new ApiError(404, 'not_found', 'template not found')
  const input = templateInput(body, { excludeId: current.id })
  if (body.labels === undefined) {
    try {
      input.labels = JSON.parse(current.labels || '{}')
    } catch {
      input.labels = {}
    }
  }
  let row
  try {
    row = templates.updateTemplate(current.id, input)
  } catch (error) {
    throw uniqueTemplateError(error)
  }
  send(res, 200, { template: templates.templateJson(row), server_type: templates.templateType(row) })
})

route('DELETE', '/admin/templates/:id', ({ res, params }) => {
  const current = templates.templateById(params.id)
  if (!current) throw new ApiError(404, 'not_found', 'template not found')
  const inUse = templates.templateUsage(current.id)
  const row = templates.deleteTemplate(current.id)
  send(res, 200, {
    template: templates.templateJson(row),
    server_type: templates.templateType(row),
    in_use: inUse,
  })
})

// ---------------------------------------------------------------------------
// App catalog CRUD
//
// Repository apps are synchronised from app repositories into ordinary rows.
// An operator can edit or hide any of them from the console (or this API)
// without a deploy. Create derives an id from the name when one is not
// supplied; update merges omitted fields; delete is a soft delete so running
// servers keep the installer script they were built with.
// ---------------------------------------------------------------------------

route('GET', '/admin/app-repos', ({ res }) => {
  send(res, 200, { repos: apps.listAppRepos(), meta: { pagination: null } })
})

route('POST', '/admin/app-repos', ({ res, body }) => {
  let repo
  try {
    repo = apps.addAppRepo({ spec: body.spec, label: body.label })
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
  const sync = body.sync === false ? null : apps.syncAppRepos({ refresh: true, force: body.force === true })
  send(res, 201, { repo: apps.listAppRepos().find((item) => item.id === repo.id) || repo, sync })
})

route('DELETE', '/admin/app-repos/:id', ({ res, params }) => {
  let repo
  try {
    repo = apps.removeAppRepo(params.id)
  } catch (error) {
    if (error.code === 'protected') throw new ApiError(409, 'conflict', error.message)
    throw error
  }
  if (!repo) throw new ApiError(404, 'not_found', 'app repository not found')
  send(res, 200, { repo, deleted: true })
})

route('POST', '/admin/app-repos/sync', ({ res, body }) => {
  const sync = apps.syncAppRepos({
    refresh: body.refresh !== false,
    update: body.update !== false,
    force: body.force === true,
  })
  send(res, 200, { sync })
})

route('GET', '/admin/apps', ({ res, url }) => {
  const includeDeleted = url.searchParams.get('include_deleted') === '1'
  const rows = apps.listApps({ includeDeleted })
  send(res, 200, {
    apps: rows.map((app) => ({ ...apps.appJson(app), usage: apps.appUsage(app.id) })),
    meta: { pagination: null },
  })
})

route('GET', '/admin/apps/:id', ({ res, params }) => {
  const app = apps.findApp(params.id, { includeDeleted: true })
  if (!app) throw new ApiError(404, 'not_found', 'app not found')
  send(res, 200, { app: apps.appDetailJson(app), usage: apps.appUsage(app.id) })
})

route('POST', '/admin/apps', ({ res, body }) => {
  if (repoSourceFromBody(body)) {
    send(res, 201, createAppFromRepo(body))
    return
  }
  const input = appInput(body, { creating: true })
  if (apps.appIdExists(input.id)) {
    throw new ApiError(409, 'uniqueness_error', 'an app with this id already exists (including deleted apps); choose another id')
  }
  if (apps.appNameConflict(input.name)) {
    throw new ApiError(409, 'uniqueness_error', 'an app with this name already exists')
  }
  let app
  try {
    app = apps.createApp(input)
  } catch (error) {
    throw uniqueAppError(error)
  }
  send(res, 201, { app: apps.appDetailJson(app) })
})

// Create an app from a git repository URL (also reachable through POST
// /admin/apps with `source`). The definition is captured as a catalog row.
route('POST', '/admin/apps/from-repo', ({ res, body }) => {
  send(res, 201, createAppFromRepo(body))
})

route('PUT', '/admin/apps/:id', ({ res, params, body }) => {
  const current = apps.findApp(params.id, { includeDeleted: true })
  if (!current || current.deleted) throw new ApiError(404, 'not_found', 'app not found')
  const input = appInput(body, { existing: current })
  if (apps.appNameConflict(input.name, current.id)) {
    throw new ApiError(409, 'uniqueness_error', 'an app with this name already exists')
  }
  let app
  try {
    app = apps.updateApp(current.id, input)
  } catch (error) {
    throw uniqueAppError(error)
  }
  if (!app) throw new ApiError(404, 'not_found', 'app not found')
  send(res, 200, { app: apps.appDetailJson(app) })
})

route('DELETE', '/admin/apps/:id', ({ res, params }) => {
  const current = apps.findApp(params.id, { includeDeleted: true })
  if (!current || current.deleted) throw new ApiError(404, 'not_found', 'app not found')
  const inUse = apps.appUsage(current.id)
  const app = apps.deleteApp(current.id)
  send(res, 200, {
    app: apps.appJson(app),
    deleted: true,
    in_use: inUse,
  })
})

// ---------------------------------------------------------------------------
// App deployment logs
//
// The installer output is kept independently of the server row: soft-deleting
// a server leaves these rows readable, so an operator can always revisit what
// an app printed (usage credentials, failure output, installer log).
// ---------------------------------------------------------------------------

function appDeploymentsReport(url) {
  const limitRaw = Number(url.searchParams.get('limit') || url.searchParams.get('per_page') || 100)
  const rows = appDeployments.listAllDeployments({
    serverId: url.searchParams.get('server'),
    appId: url.searchParams.get('app'),
    status: url.searchParams.get('status'),
    limit: limitRaw,
  })
  const includeOutput = url.searchParams.get('include_output') !== '0'
  return {
    deployments: rows.map((row) => appDeployments.deploymentJson(row, { includeOutput })),
    meta: { pagination: null },
  }
}

route('GET', '/admin/app-deployments', ({ res, url }) => {
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, appDeploymentsReport(url))
})

route('GET', '/admin/app-deployments/:id', ({ res, params }) => {
  const row = appDeployments.deploymentById(params.id)
  if (!row) throw new ApiError(404, 'not_found', 'app deployment not found')
  const found = db.prepare('select id, name, hostname, deleted_at from servers where id = ?').get(row.server_id)
  const server = found
    ? { id: found.id, name: found.name, hostname: found.hostname, deleted: Boolean(found.deleted_at) }
    : null
  send(res, 200, {
    deployment: appDeployments.deploymentJson(row),
    server,
  })
})

route('GET', '/admin/servers/:id/app', ({ res, params }) => {
  const row = serverRow(params.id)
  send(res, 200, {
    app: appDeployments.serverAppJson(row.id, { includeLog: true, includeHistory: true }),
    deployments: appDeployments.listDeployments(row.id).map((item) => appDeployments.deploymentJson(item)),
  })
})

// ---------------------------------------------------------------------------
// Named host shares and per-server mounts
//
// A share is a named root on the host (for example `share` -> `/home/share`).
// A mount attaches that share, or a subdirectory of it, to one server at a
// guest path with a mode. The admin UI/API owns both; tenants never see them.
// ---------------------------------------------------------------------------

route('GET', '/admin/shares', ({ res }) => {
  const rows = db.prepare('select * from shares order by id').all()
  send(res, 200, { shares: rows.map(shareDefJson), meta: { pagination: null } })
})

route('POST', '/admin/shares', ({ res, body }) => {
  const name = String(body.name || '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)) {
    throw new ApiError(400, 'invalid_input', 'name must match [a-z0-9][a-z0-9._-]{0,31}')
  }
  const raw = String(body.host_path || '').trim()
  if (!raw || !path.isAbsolute(raw)) throw new ApiError(400, 'invalid_input', 'host_path must be absolute')
  const candidate = path.resolve(raw)
  if (!HOST_SHARES_ROOTS.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`))) {
    throw new ApiError(400, 'invalid_input', `host_path must live under one of: ${HOST_SHARES_ROOTS.join(', ')}`)
  }
  let resolved
  try {
    if (body.create) mkdirSync(candidate, { recursive: true, mode: 0o755 })
    resolved = realpathSync(candidate)
  } catch (error) {
    throw new ApiError(400, 'invalid_input', `host_path does not exist: ${error.message}`)
  }
  if (!isAllowedHostPath(resolved)) {
    throw new ApiError(400, 'invalid_input', `host_path resolves outside the allowed roots: ${HOST_SHARES_ROOTS.join(', ')}`)
  }
  if (resolved.includes(',') || resolved.includes('\n')) {
    throw new ApiError(400, 'invalid_input', 'host_path contains characters QEMU cannot take')
  }
  if (!statSync(resolved).isDirectory()) throw new ApiError(400, 'invalid_input', 'host_path must be a directory')
  let info
  try {
    info = db
      .prepare('insert into shares (name, host_path, description, created) values (?, ?, ?, ?)')
      .run(name, resolved, String(body.description || '').slice(0, 200), now())
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', 'a share with this name or host path already exists')
  }
  const share = db.prepare('select * from shares where id = ?').get(Number(info.lastInsertRowid))
  send(res, 201, { share: shareDefJson(share) })
})

route('DELETE', '/admin/shares/:id', ({ res, params }) => {
  const share = db.prepare('select * from shares where id = ?').get(Number(params.id))
  if (!share) throw new ApiError(404, 'not_found', 'share not found')
  const mounts = db.prepare('select count(*) as n from share_mounts where share_id = ?').get(share.id).n
  if (mounts > 0) throw new ApiError(409, 'conflict', `share is mounted on ${mounts} server(s); remove the mounts first`)
  db.prepare('delete from shares where id = ?').run(share.id)
  res.writeHead(204)
  res.end()
})

route('GET', '/admin/share-mounts', ({ res, url }) => {
  const serverFilter = url.searchParams.get('server')
  let rows = db.prepare('select * from share_mounts order by id').all()
  if (serverFilter) rows = rows.filter((row) => String(row.server_id) === String(serverFilter))
  send(res, 200, { mounts: rows.map(mountJson), meta: { pagination: null } })
})

route('POST', '/admin/share-mounts', ({ res, body }) => {
  const server = parseServerId(body.server)
  if (server.status === 'deleting') throw new ApiError(409, 'conflict', 'server is being deleted')
  assertFree('server', server.id)
  const shareValue = String(body.share ?? '').trim()
  const share = db
    .prepare('select * from shares where id = ? or lower(name) = lower(?)')
    .get(Number(shareValue) || 0, shareValue)
  if (!share) throw new ApiError(400, 'invalid_input', 'unknown share')
  const subpath = validateSubpath(body.subpath)
  const hostPath = path.resolve(share.host_path, subpath)
  if (hostPath !== share.host_path && !hostPath.startsWith(`${share.host_path}${path.sep}`)) {
    throw new ApiError(400, 'invalid_input', 'subpath must stay inside the share')
  }
  let resolved
  try {
    if (body.create) mkdirSync(hostPath, { recursive: true, mode: 0o755 })
    resolved = realpathSync(hostPath)
  } catch (error) {
    throw new ApiError(400, 'invalid_input', `subpath does not exist: ${error.message}`)
  }
  if (resolved !== share.host_path && !resolved.startsWith(`${share.host_path}${path.sep}`)) {
    throw new ApiError(400, 'invalid_input', 'subpath resolves outside the share')
  }
  if (!statSync(resolved).isDirectory()) throw new ApiError(400, 'invalid_input', 'subpath must be a directory')
  const mountPoint = validateMountPoint(body.mount_point)
  const tag = String(body.tag || defaultMountTag(share, subpath)).trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(tag) || tag === 'cjconfig') {
    throw new ApiError(400, 'invalid_input', 'mount tag must match [a-z0-9][a-z0-9_.-]{0,31} and not be cjconfig')
  }
  const readonly = body.readonly === false ? 0 : 1
  let info
  try {
    info = db
      .prepare(
        `insert into share_mounts (server_id, share_id, subpath, mount_point, readonly, mount_tag, created)
         values (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(server.id, share.id, subpath, mountPoint, readonly, tag, now())
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', 'this server already has that mount point or tag')
  }
  const mount = db.prepare('select * from share_mounts where id = ?').get(Number(info.lastInsertRowid))
  const wasRunning = engine.isRunning(server.id)
  const action = restartForMounts(server, 'add_share_mount', { mount: mount.id, restart: wasRunning })
  send(res, 201, {
    mount: mountJson(mount),
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    restart_required: !wasRunning,
  })
})

route('DELETE', '/admin/share-mounts/:id', ({ res, params }) => {
  const mount = db.prepare('select * from share_mounts where id = ?').get(Number(params.id))
  if (!mount) throw new ApiError(404, 'not_found', 'share mount not found')
  const server = db.prepare('select * from servers where id = ?').get(mount.server_id)
  assertFree('server', mount.server_id)
  db.prepare('delete from share_mounts where id = ?').run(mount.id)
  if (!server) {
    res.writeHead(204)
    res.end()
    return
  }
  const wasRunning = engine.isRunning(server.id)
  const action = restartForMounts(server, 'remove_share_mount', { mount: mount.id, restart: wasRunning })
  send(res, 200, {
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    restart_required: !wasRunning,
  })
})

// ---------------------------------------------------------------------------
// Edge routes (custom hostnames and path prefixes -> server)
//
// The automatic route is Host(<server hostname>) -> server.http_port (guest
// :80). Operators add extra hostname/path routes for the single public IP.
// A route targeting a port other than 80 needs a QEMU host-forward, so the
// server is restarted; routes to :80 apply live in Traefik.
// ---------------------------------------------------------------------------

route('GET', '/admin/routes', ({ res }) => {
  const rows = db.prepare('select * from server_routes order by id').all()
  const servers = db.prepare('select id, name, hostname, http_port from servers where deleted_at is null order by id').all()
  send(res, 200, {
    routes: rows.map(routeJson),
    automatic: servers.map((server) => ({
      server: server.id,
      server_name: server.name,
      hostname: server.hostname,
      path_prefix: '/',
      target_port: 80,
      host_port: server.http_port,
      priority: 100,
      automatic: true,
    })),
    meta: { pagination: null },
  })
})

route('GET', '/admin/traefik/config', ({ res }) => {
  send(res, 200, { config: buildRoutes() })
})

// Break-glass root access. The new password is returned once and is not
// persisted for new or reset servers; the management key is enrolled at the
// same time so the browser console works even on a key-only server. Older rows
// may still carry a legacy stored password for console fallback.
const passwordResets = new Set()

route('POST', '/admin/servers/:id/root-password', async ({ res, params, body }) => {
  const row = serverRow(params.id)
  if (passwordResets.has(row.id)) {
    throw new ApiError(409, 'conflict', 'a password reset is already running for this server')
  }
  assertFree('server', row.id)
  const provided = body.password
  const password =
    provided === undefined || provided === null || String(provided) === ''
      ? access.generateRootPassword()
      : String(provided)
  try {
    access.validateRootPassword(password)
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
  const allowPassword = body.allow_password_login !== false
  const reboot = body.restart !== false
  const action = createAction('reset_root_password', 'server', row.id, {
    allow_password_login: allowPassword,
    restart: reboot,
  })
  passwordResets.add(row.id)
  try {
    const result = await access.resetRootPassword(row, {
      password,
      allowPassword,
      reboot,
      restart: async () => {
        setStatus(row.id, 'starting')
        await engine.start(serverRow(row.id), volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
        const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
        if (!ready) {
          setStatus(row.id, 'unknown')
          throw new Error('the server did not become reachable over SSH after the reset')
        }
        setStatus(row.id, 'running')
      },
    })
    db.prepare('update servers set root_password = null, updated = ? where id = ?').run(now(), row.id)
    finishAction(action.id)
    send(res, 200, {
      server: serverJson(serverRow(row.id), { detail: true }),
      root_password: password,
      method: result.method,
      restarted: result.restarted,
      restart_required: Boolean(result.stopped),
      restart_error: result.restart_error || null,
      online_error: result.online_error || null,
      action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    })
  } catch (error) {
    finishAction(action.id, error)
    if (error instanceof ApiError) throw error
    throw new ApiError(500, 'action_failed', `the root password was not changed: ${error.message}`)
  } finally {
    passwordResets.delete(row.id)
  }
})

route('POST', '/admin/routes', ({ res, body }) => {
  const server = parseServerId(body.server)
  const hostname = validateRouteHostname(body.hostname)
  assertTenantHostname(hostname)
  const pathPrefix = validateRoutePath(body.path_prefix ?? body.path)
  const targetPort = Number(body.target_port ?? 80)
  const priority = Number(body.priority ?? 1000)
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new ApiError(400, 'invalid_input', 'target_port must be 1..65535')
  }
  if (!Number.isInteger(priority) || priority < 1 || priority > 10000) {
    throw new ApiError(400, 'invalid_input', 'priority must be 1..10000')
  }
  if (hostname === HOST || hostname === TRAEFIK_HOST) {
    throw new ApiError(409, 'conflict', 'that hostname belongs to the admin edge')
  }
  const automatic = db
    .prepare('select 1 from servers where hostname = ? and deleted_at is null')
    .get(hostname)
  if (automatic && pathPrefix === '/') {
    throw new ApiError(409, 'conflict', 'this server hostname already has an automatic route; use a path prefix for an extra route')
  }
  const hostPort = allocateRouteHostPort(server, targetPort)
  const enabled = body.enabled === false ? 0 : 1
  let info
  try {
    info = db
      .prepare(
        `insert into server_routes (server_id, hostname, path_prefix, target_port, host_port, priority, enabled, created, updated)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(server.id, hostname, pathPrefix, targetPort, hostPort, priority, enabled, now(), now())
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', 'a route with this hostname and path already exists')
  }
  const route = db.prepare('select * from server_routes where id = ?').get(Number(info.lastInsertRowid))
  syncRoutes()
  const needsRestart = targetPort !== 80 && engine.isRunning(server.id)
  const action = needsRestart ? restartForRoutes(server, 'add_route', { route: route.id }) : null
  send(res, 201, {
    route: routeJson(route),
    action: action ? actionJson(db.prepare('select * from actions where id = ?').get(action.id)) : null,
    restart_required: needsRestart,
  })
})

route('PUT', '/admin/routes/:id', ({ res, params, body }) => {
  const route = db.prepare('select * from server_routes where id = ?').get(Number(params.id))
  if (!route) throw new ApiError(404, 'not_found', 'route not found')
  const server = serverRow(route.server_id)
  const hostname = validateRouteHostname(body.hostname ?? route.hostname)
  assertTenantHostname(hostname)
  const pathPrefix = validateRoutePath(body.path_prefix ?? body.path ?? route.path_prefix)
  const targetPort = Number(body.target_port ?? route.target_port)
  const priority = Number(body.priority ?? route.priority)
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new ApiError(400, 'invalid_input', 'target_port must be 1..65535')
  }
  if (!Number.isInteger(priority) || priority < 1 || priority > 10000) {
    throw new ApiError(400, 'invalid_input', 'priority must be 1..10000')
  }
  if (hostname === HOST || hostname === TRAEFIK_HOST) {
    throw new ApiError(409, 'conflict', 'that hostname belongs to the admin edge')
  }
  const automatic = db
    .prepare('select 1 from servers where hostname = ? and deleted_at is null')
    .get(hostname)
  if (automatic && pathPrefix === '/') {
    throw new ApiError(409, 'conflict', 'this server hostname already has an automatic route; use a path prefix for an extra route')
  }
  let hostPort = route.host_port
  if (targetPort === 80) hostPort = server.http_port
  else if (route.target_port === 80) hostPort = allocateRouteHostPort(server, targetPort, route.id)
  const enabled = body.enabled === undefined ? route.enabled : body.enabled ? 1 : 0
  try {
    db.prepare(
      `update server_routes set hostname = ?, path_prefix = ?, target_port = ?, host_port = ?, priority = ?, enabled = ?, updated = ? where id = ?`
    ).run(hostname, pathPrefix, targetPort, hostPort, priority, enabled, now(), route.id)
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', 'a route with this hostname and path already exists')
  }
  const updated = db.prepare('select * from server_routes where id = ?').get(route.id)
  syncRoutes()
  const needsRestart = engine.isRunning(server.id) && (Number(route.target_port) !== 80 || targetPort !== 80)
  const action = needsRestart ? restartForRoutes(server, 'update_route', { route: route.id }) : null
  send(res, 200, {
    route: routeJson(updated),
    action: action ? actionJson(db.prepare('select * from actions where id = ?').get(action.id)) : null,
    restart_required: needsRestart,
  })
})

route('DELETE', '/admin/routes/:id', ({ res, params }) => {
  const route = db.prepare('select * from server_routes where id = ?').get(Number(params.id))
  if (!route) throw new ApiError(404, 'not_found', 'route not found')
  const server = db.prepare('select * from servers where id = ?').get(route.server_id)
  db.prepare('delete from server_routes where id = ?').run(route.id)
  syncRoutes()
  const needsRestart = Boolean(server) && Number(route.target_port) !== 80 && engine.isRunning(server.id)
  const action = needsRestart ? restartForRoutes(server, 'delete_route', { route: route.id }) : null
  send(res, 200, {
    deleted: true,
    action: action ? actionJson(db.prepare('select * from actions where id = ?').get(action.id)) : null,
    restart_required: needsRestart,
  })
})

// ---------------------------------------------------------------------------
// API keys (service credentials)
//
// The session cookie stays the operator's credential: a browser session can
// mint a key, but a key can never mint another key or reach /admin. The
// install-time project token in var/token remains full-access and is not
// repeated in this list.
// ---------------------------------------------------------------------------

route('GET', '/admin/api-keys', ({ res }) => {
  send(res, 200, {
    api_keys: listApiKeys().map(apiKeyJson),
    project_token: { kind: 'project', scope: 'write', location: 'var/token' },
    meta: { pagination: null },
  })
})

route('POST', '/admin/api-keys', ({ req, res, body }) => {
  if (!verifySession(req.headers.cookie)) {
    throw new ApiError(403, 'forbidden', 'API keys can only be minted from an admin browser session')
  }
  const name = String(body.name || '').trim()
  if (!name || name.length > 64) {
    throw new ApiError(400, 'invalid_input', 'name is required and must be at most 64 characters')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name)) {
    throw new ApiError(400, 'invalid_input', 'name may contain letters, numbers, spaces, dots, dashes and underscores')
  }
  const requestedScope = String(body.scope || 'write').toLowerCase()
  if (!['read', 'write'].includes(requestedScope)) {
    throw new ApiError(400, 'invalid_input', 'scope must be read or write')
  }
  const requestedRole = String(body.role || 'user').toLowerCase()
  if (!['user', 'admin'].includes(requestedRole)) {
    throw new ApiError(400, 'invalid_input', 'role must be user or admin')
  }
  const scope = apiKeyScope(requestedScope)
  let created
  try {
    created = createApiKey({ name, scope, role: requestedRole })
  } catch (error) {
    if (String(error.message || '').includes('UNIQUE')) {
      throw new ApiError(409, 'uniqueness_error', 'an active API key with this name already exists')
    }
    throw error
  }
  send(res, 201, {
    api_key: apiKeyJson(created.row),
    // The only time the plaintext token exists outside the client: store it now.
    token: created.token,
  })
})

route('DELETE', '/admin/api-keys/:id', ({ req, res, params }) => {
  if (!verifySession(req.headers.cookie)) {
    throw new ApiError(403, 'forbidden', 'API keys can only be revoked from an admin browser session')
  }
  const row = revokeApiKey(params.id)
  if (!row) throw new ApiError(404, 'not_found', 'api key not found')
  send(res, 200, { api_key: apiKeyJson(row) })
})

route('GET', '/admin/verify', ({ req, res }) => {
  // Traefik forwardAuth: 200 lets the request through, 401 is the login wall.
  if (!verifySession(req.headers.cookie)) {
    fail(res, 401, 'unauthorized', 'admin session required')
    return
  }
  send(res, 200, { ok: true })
})

route('GET', '/', ({ res }) => {
  res.writeHead(302, { Location: '/dashboard' })
  res.end()
})

route('GET', '/v1/meta', ({ res }) => {
  // Public on purpose: the docs page reads the live catalog from here. It
  // contains no secrets and no administration endpoints.
  res.setHeader('Cache-Control', 'no-store')
  send(res, 200, {
    version: VERSION,
    public_ip: PUBLIC_IP,
    edge_zone: EDGE_ZONE,
    host: HOST,
    dashboard: `https://${HOST}/dashboard`,
    traefik_dashboard: TRAEFIK_DASHBOARD_URL,
    auth: {
      schemes: ['bearer'],
      scopes: ['read', 'write'],
      api_keys: `https://${HOST}/dashboard/api-keys`,
    },
    docs: `https://${HOST}/docs`,
    apps: apps.listApps().map(apps.appJson),
    server_types: templates.allServerTypes().map((type) => ({
      id: type.id,
      name: type.name,
      description: type.description || '',
      cores: type.cores,
      memory: type.memory,
      disk: type.disk,
      template: Boolean(type.template),
      architecture: type.architecture || 'x86',
      cpu_vendor: type.cpu_vendor || null,
      cpu_type: type.cpu_type || null,
      available: catalog.typeAvailable(type),
      price_monthly_gross: type.prices?.[0]?.price_monthly?.gross || null,
      price_hourly_gross: type.prices?.[0]?.price_hourly?.gross || null,
      image: type.image_name || type.image?.name || null,
      location: type.location_name || type.location?.name || null,
    })),
  })
})

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function sameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === (req.headers.host || '')
  } catch {
    return false
  }
}

function adminIdentity(req) {
  if (verifySession(req.headers.cookie)) return { kind: 'session', role: 'admin', scope: 'write' }
  const auth = authenticateRequest(req.headers.authorization)
  if (!auth) return null
  return { kind: auth.kind, id: auth.id, name: auth.name, role: auth.role, scope: auth.scope }
}

async function handle(req, res) {
  setCors(res)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  if (url.pathname === '/dashboard/') url.pathname = '/dashboard'

  // Every dashboard section is the same SPA shell. The client reads the path
  // (`/dashboard/servers`, `/dashboard/servers/5`, ...) and renders that view,
  // so deep links survive a reload and can be shared.
  // Public API reference. No session and no secrets: it documents the same
  // Bearer contract a service gets when an operator mints an API key.
  if (req.method === 'GET' && ['/docs', '/docs/', '/api-docs'].includes(url.pathname)) {
    serveDocs(res)
    return
  }
  if (req.method === 'GET' && CONSOLE_ASSETS.has(url.pathname)) {
    serveConsoleAsset(req, res, url)
    return
  }
  if (req.method === 'GET' && isDashboardPath(url.pathname)) {
    serveDashboard(req, res, url)
    return
  }

  const isForm = String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')
  let body = {}
  if (req.method === 'POST' || req.method === 'PUT') {
    body = isForm ? await readForm(req) : await readBody(req)
  }

  // Everything under /admin except the forwardAuth probe needs an admin
  // identity: the browser session, or an API key with role=admin.
  if (url.pathname.startsWith('/admin/') && url.pathname !== '/admin/verify') {
    const identity = adminIdentity(req)
    if (!identity) {
      fail(res, 401, 'unauthorized', 'admin session or admin API key required')
      return
    }
    if (identity.role !== 'admin') {
      fail(res, 403, 'forbidden', 'this API key is not an admin key')
      return
    }
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && identity.kind !== 'session' && identity.scope !== 'write') {
      fail(res, 403, 'insufficient_scope', 'this admin API key is read-only')
      return
    }
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && !sameOrigin(req)) {
      fail(res, 403, 'forbidden', 'cross-origin admin request')
      return
    }
  }

  // Admin API: session cookie or admin key -> internal Hetzner API.
  if (url.pathname.startsWith('/admin/api/')) {
    const identity = adminIdentity(req)
    if (!identity || identity.role !== 'admin') {
      fail(res, 403, 'forbidden', 'admin identity required')
      return
    }
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && !sameOrigin(req)) {
      fail(res, 403, 'forbidden', 'cross-origin admin request')
      return
    }
    await proxyAdmin(req, res, url, body)
    return
  }

  if (
    url.pathname.startsWith('/v1/') &&
    url.pathname !== '/v1/meta' &&
    !url.pathname.startsWith('/v1/public/')
  ) {
    const auth = authenticateRequest(req.headers.authorization)
    if (!auth) {
      fail(res, 401, 'unauthorized', 'unable to authenticate')
      return
    }
    if (auth.scope === 'read' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      fail(res, 403, 'insufficient_scope', 'this API key is read-only; create a read-write key to mutate resources')
      return
    }
  }

  for (const entry of table) {
    if (entry.method !== req.method) continue
    const match = entry.re.exec(url.pathname)
    if (!match) continue
    const params = {}
    entry.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1])
    })
    await entry.handler({ req, res, params, url, body })
    return
  }

  if (url.pathname.startsWith('/v1/')) {
    fail(res, 404, 'not_found', 'unknown endpoint')
  } else {
    fail(res, 404, 'not_found', 'not found')
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof ApiError) {
      fail(res, error.status, error.code, error.message, error.details)
    } else {
      console.error('[api]', error)
      fail(res, 500, 'service_error', 'internal error')
    }
  })
})

const local = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof ApiError) fail(res, error.status, error.code, error.message, error.details)
    else fail(res, 500, 'service_error', 'internal error')
  })
})

// The guard routers point here. It is deliberately a tiny, separate listener
// on the private bridge: a blocked request must never reach the tenant, and a
// failure here can only affect traffic that a rule already decided to deny.
// The status comes from an X-Cj-Deny-Status request header set by the
// per-rule Traefik middleware (403 default, 404 for camouflage).
const denyServer = http.createServer((req, res) => {
  // Drain any body so a blocked POST cannot keep the socket busy.
  req.resume()
  const body = req.headers['x-cj-deny-status'] === '404' ? 'Not Found\n' : 'Forbidden\n'
  const status = req.headers['x-cj-deny-status'] === '404' ? 404 : 403
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Connection': 'close',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
})
denyServer.on('error', (error) => {
  console.error(`[security] deny listener cannot bind ${BIND}:${DENY_PORT}: ${error.message}`)
})

// ---------------------------------------------------------------------------
// Browser SSH console (WebSocket)
// ---------------------------------------------------------------------------
//
// The upgrade carries the admin session cookie. Browsers cannot set an
// Authorization header on WebSocket, so the cookie is the credential; the
// Origin check blocks a cross-site page from reusing it. No API-key path is
// offered here: a console session belongs to a human in the dashboard.

const terminalServer = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false,
})
const TERMINAL_PATH = /^\/admin\/ssh\/(\d+)\/?$/

function rejectUpgrade(socket, status, code, message) {
  const reason = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' }[status] || 'Error'
  const body = JSON.stringify({ error: { code, message } })
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  )
  socket.destroy()
}

function handleUpgrade(req, socket, head) {
  let url
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  } catch {
    rejectUpgrade(socket, 400, 'invalid_input', 'invalid WebSocket URL')
    return
  }
  const match = TERMINAL_PATH.exec(url.pathname)
  if (!match) {
    rejectUpgrade(socket, 404, 'not_found', 'unknown WebSocket endpoint')
    return
  }
  if (!verifySession(req.headers.cookie)) {
    rejectUpgrade(socket, 401, 'unauthorized', 'admin session required')
    return
  }
  if (req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host !== (req.headers.host || '')) {
        rejectUpgrade(socket, 403, 'forbidden', 'cross-origin console request')
        return
      }
    } catch {
      rejectUpgrade(socket, 403, 'forbidden', 'invalid Origin')
      return
    }
  }
  const id = Number(match[1])
  const server = db.prepare('select * from servers where id = ? and deleted_at is null').get(id)
  if (!server) {
    rejectUpgrade(socket, 404, 'not_found', 'server not found')
    return
  }
  if (server.status === 'off') {
    rejectUpgrade(socket, 409, 'conflict', 'the server is off; power it on before opening a console')
    return
  }
  terminalServer.handleUpgrade(req, socket, head, (ws) => {
    let keys
    try {
      keys = access.managementKeys()
    } catch (error) {
      console.error('[console] management key unavailable:', error.message)
      ws.close(1011, 'management key unavailable')
      return
    }
    attachSshTerminal({
      ws,
      server,
      key: keys.private,
      password: server.root_password || null,
      log: console.log,
    })
  })
}

server.on('upgrade', handleUpgrade)
local.on('upgrade', handleUpgrade)

// A dead browser tab must not keep a pty open forever.
const terminalHeartbeat = setInterval(() => {
  for (const ws of terminalServer.clients) {
    if (ws.isAlive === false) {
      ws.terminate()
      continue
    }
    ws.isAlive = false
    try {
      ws.ping()
    } catch {}
  }
}, 30000)
terminalServer.on('connection', (ws) => {
  ws.isAlive = true
  ws.on('pong', () => {
    ws.isAlive = true
  })
})
terminalServer.on('close', () => clearInterval(terminalHeartbeat))

// The control plane may have restarted with work in flight. Never leave an
// action "running" forever: mark it failed and let the caller retry.
const stale = db.prepare("select id from actions where status = 'running'").all()
for (const row of stale) {
  finishAction(
    row.id,
    new ApiError(500, 'controller_restarted', 'the controller restarted while the action was running')
  )
}

applyServerTypeOverrides()
migrateLegacyShares()

// Reconcile what the database believes with what is actually running. A
// controller restart must not leave a dead server marked "running", and a
// surviving QEMU process (KillMode=process) must keep its status.
for (const row of db
  .prepare("select id, status from servers where deleted_at is null and status in ('running','starting','rebuilding','stopping')")
  .all()) {
  if (!engine.isRunning(row.id)) {
    db.prepare('update servers set status = ?, updated = ? where id = ?').run('off', now(), row.id)
  } else if (row.status === 'starting' || row.status === 'rebuilding') {
    db.prepare('update servers set status = ?, updated = ? where id = ?').run('running', now(), row.id)
  }
}

syncRoutes()

// Keep a small per-instance history. The interval is deliberately slower than
// the console's poll: netdata owns the host's high-resolution history, and a
// VM's proc counters are cheap but do not need second-by-second resolution.
monitor.startCollector()

// Collectors for app installs that were still running when the controller
// stopped. The installer keeps running in the guest; only the polling loop is
// resumed here.
appDeployments.resume()

// Load the app repositories. A fresh database gets its catalog from here;
// existing databases keep local edits and follow repository versions that have
// not been customised. A repository failure is reported on the Apps page and
// does not stop the controller from starting.
try {
  const repoReport = apps.syncAppRepos()
  const totals = repoReport.totals
  console.log(
    `[apps] synced ${repoReport.sources.length} repository source(s): ${totals.created} created, ${totals.updated} updated, ${totals.adopted} adopted, ${totals.skipped} skipped, ${totals.errors} error(s)`
  )
} catch (error) {
  console.error('[apps] could not sync app repositories:', error.message)
}

// Edge web traffic for the Analytics tab. The access log is read from Docker
// (or CJ_TRAEFIK_ACCESS_LOG); the first run backfills the retention window in
// background chunks so opening the tab does not wait for a week of history.
traffic.startCollector()
canary.startCollector()

server.listen(PORT, BIND, () => {
  console.log(`[api] listening on http://${BIND}:${PORT} (edge) and http://127.0.0.1:${LOCAL_PORT} (local)`)
  console.log(`[api] public https://${HOST} (API /v1, dashboard /dashboard)`)
  console.log(`[api] traefik dashboard ${TRAEFIK_DASHBOARD_URL} (forwardAuth)`)
  console.log(`[api] monitoring: netdata ${process.env.CJ_NETDATA_URL || 'http://127.0.0.1:19999'} + per-VM /proc sampler`)
  try {
    access.managementPublicKey()
    console.log(`[console] management key ${access.managementKeyPath()}`)
  } catch (error) {
    console.error('[console] cannot load the management key:', error.message)
  }
})

server.on('error', (error) => {
  console.error(`[api] cannot listen on ${BIND}:${PORT}: ${error.message}`)
  console.error('[api] falling back to 127.0.0.1 only')
  server.close()
  http
    .createServer((req, res) => handle(req, res).catch(() => fail(res, 500, 'service_error', 'internal error')))
    .listen(PORT, '127.0.0.1')
})

local.listen(LOCAL_PORT, '127.0.0.1')
denyServer.listen(DENY_PORT, BIND, () => {
  console.log(`[security] deny service http://${BIND}:${DENY_PORT} (guard routers)`)
})

// Existing deployments predate the threat columns. Classify those rows once in
// the background; new rows are classified at ingest. This is idempotent via
// threat_scanned, so a restart does not rescan 100k requests.
setTimeout(() => {
  ;(async () => {
    try {
      const classified = await security.backfillThreats()
      if (classified > 0) console.log(`[security] classified ${classified} existing request(s)`)
      const countries = await traffic.backfillCountries()
      if (countries.error) console.error('[geo] client-info backfill failed:', countries.error)
      else if (countries.updated > 0) {
        console.log(
          `[geo] backfilled ${countries.countryUpdated || 0} country and ${countries.ipUpdated || 0} client-IP row(s)`
        )
      } else if (countries.reason) {
        console.warn(`[geo] ${countries.reason}; the origin map will stay empty until it is fixed`)
      }
    } catch (error) {
      console.error('[security] backfill failed:', error.message)
    }
  })()
}, 5000).unref?.()

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[api] ${signal}: closing listeners; virtual machines keep running`)
    server.close()
    local.close()
    denyServer.close()
    setTimeout(() => process.exit(0), 300)
  })
}

process.on('uncaughtException', (error) => console.error('[api] uncaught', error))
process.on('unhandledRejection', (error) => console.error('[api] unhandled', error))
