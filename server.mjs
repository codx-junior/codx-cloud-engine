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
import { normalizePublicKey, sameSshKey, sshFingerprint } from './lib/sshKeys.mjs'
import { attachedSshKeys, findAttachedSshKey, registeredSshKey } from './lib/serverKeys.mjs'
import { attachSshTerminal } from './lib/terminal.mjs'
import { isDashboardPath, safeNext } from './lib/routing.mjs'
import { hostWithinDomain, normalizeDomain, normalizeHostname } from './lib/domains.mjs'
import { handleMcpPayload } from './lib/mcp.mjs'
import * as adminAuth from './lib/adminAuth.mjs'
import * as mail from './lib/mail.mjs'
import { generateTotpSecret, otpauthUri, verifyTotp } from './lib/totp.mjs'
import { qrSvg } from './lib/qr.mjs'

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
let ADMIN_USER
try {
  ADMIN_USER = adminAuth.normalizeAdminUsername(requiredEnv('CJ_ADMIN_USER'))
} catch (error) {
  configFail(`CJ_ADMIN_USER: ${error.message}`)
}
// Optional recovery mailbox. Password-reset links are only sent to this
// address, and only when Gmail delivery is configured.
const ADMIN_EMAIL = (() => {
  const raw = String(process.env.CJ_ADMIN_EMAIL || '').trim().toLowerCase()
  if (!raw) return ''
  if (raw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    configFail('CJ_ADMIN_EMAIL must be a valid email address')
  }
  return raw
})()
if (ADMIN_EMAIL && !mail.mailConfigured()) {
  console.warn(
    '[auth] CJ_ADMIN_EMAIL is set but Gmail delivery is not configured (missing OAuth client/secret or refresh token); password-reset email is disabled. Run `npm run gmail:auth` or use `npm run admin:reset-password` on the host.'
  )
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
const SETUP_SESSION_TTL = 15 * 60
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

// Sessions are bound to CJ_SESSION_SECRET and the current stored credentials
// (password hash and TOTP state), so rotating the session secret, changing the
// password or resetting the account invalidates every existing cookie. A
// "setup" session only reaches the first-login password/2FA pages; "full" is
// the operator console session.
try {
  adminAuth.ensureAdminAccount({ username: ADMIN_USER, password: ADMIN_PASSWORD })
} catch (error) {
  configFail(`admin account: ${error.message}`)
}

function sessionHmac(account, value) {
  return createHmac('sha256', SESSION_SECRET)
    .update('cj-admin-session-v2\0')
    .update(account.username)
    .update('\0')
    .update(account.password_hash)
    .update('\0')
    .update(String(account.totp_enabled || 0))
    .update('\0')
    .update(String(account.password_changed || 0))
    .update('\0')
    .update(value)
    .digest('base64url')
}

function sessionValue(scope, account) {
  const ttl = scope === 'setup' ? SETUP_SESSION_TTL : SESSION_TTL
  const exp = Math.floor(Date.now() / 1000) + ttl
  const payload = `${scope}.${exp}`
  return `${payload}.${sessionHmac(account, payload)}`
}

function readSession(cookieHeader) {
  const token = parseCookies(cookieHeader)[SESSION_COOKIE]
  if (!token) return null
  const parts = String(token).split('.')
  if (parts.length !== 3) return null
  const [scope, exp, sig] = parts
  if (!['full', 'setup'].includes(scope) || !/^\d+$/.test(exp)) return null
  if (Number(exp) < Math.floor(Date.now() / 1000)) return null
  const account = adminAuth.getAdminAccount()
  if (!account) return null
  const expected = sessionHmac(account, `${scope}.${exp}`)
  const left = Buffer.from(sig)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  return { scope, exp: Number(exp), account }
}

function verifySession(cookieHeader, scope = 'full') {
  const session = readSession(cookieHeader)
  return Boolean(session && session.scope === scope && !adminAuth.adminNeedsSetup(session.account))
}

const isHttps = (req) =>
  req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted)

function sessionCookie(req, scope = 'full', account = adminAuth.getAdminAccount()) {
  if (!account) return ''
  const ttl = scope === 'setup' ? SETUP_SESSION_TTL : SESSION_TTL
  const parts = [
    `${SESSION_COOKIE}=${sessionValue(scope, account)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ttl}`,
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

const passwordResetRequests = new Map()
function passwordResetRequestAllowed(ip) {
  const at = Date.now()
  if (passwordResetRequests.size > 10_000) {
    for (const [key, entry] of passwordResetRequests) {
      if (entry.reset < at) passwordResetRequests.delete(key)
    }
  }
  const record = passwordResetRequests.get(ip)
  if (!record || record.reset < at) {
    passwordResetRequests.set(ip, { count: 1, reset: at + 15 * 60 * 1000 })
    return true
  }
  record.count += 1
  return record.count <= 5
}

let lastResetEmailAt = 0

function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
}

const AUTH_STYLES = `
:root{--bg:#0e0e12;--panel:#16161d;--line:#2a2a36;--text:#ececf1;--muted:#9a9aa8;--accent:#dc28aa;--accent2:#8f008f}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(900px 500px at 20% 0%,#2a1024,#0e0e12 60%);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.card{width:min(460px,92vw);background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:1.5rem}
.brand{display:flex;align-items:center;gap:.7rem;margin-bottom:1rem}.logo{width:36px;height:36px;display:block;flex:none}
h1{font-size:16px;margin:0}.sub{color:var(--muted);font-size:12px}
label{display:block;color:var(--muted);font-size:12px;margin:.8rem 0 .3rem}
input{width:100%;background:#0b0b0f;border:1px solid var(--line);color:var(--text);border-radius:10px;padding:.65rem .7rem;font:inherit}
button{width:100%;margin-top:1rem;background:linear-gradient(135deg,var(--accent),var(--accent2));border:0;color:#fff;font-weight:650;padding:.65rem .8rem;border-radius:10px;cursor:pointer}
.err{margin-top:.8rem;color:#ffb3ba;background:#2a1015;border:1px solid #5a1f29;border-radius:9px;padding:.55rem .65rem;font-size:12px}
.hint{color:var(--muted);font-size:12px;margin-top:1rem;line-height:1.5}
.hint a{color:#f3a5dd}
.qr{margin:1rem auto;width:min(260px,100%);background:#fff;border-radius:12px;padding:8px}
.qr svg{display:block;width:100%;height:auto}
.secret{display:block;word-break:break-all;background:#0b0b0f;border:1px solid var(--line);border-radius:9px;padding:.55rem .65rem;margin-top:.4rem;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.04em}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.steps{display:flex;gap:.5rem;margin:0 0 .9rem;font-size:12px;color:var(--muted)}
.steps span{padding:.2rem .5rem;border:1px solid var(--line);border-radius:999px}
.steps .on{color:#fff;border-color:var(--accent)}
`

function authPage({ title, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(PRODUCT_NAME)} · ${escapeHtml(title)}</title>
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0e0e12">
<link rel="icon" href="/console/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/console/favicon-32.png" sizes="32x32" type="image/png">
<style>${AUTH_STYLES}</style></head><body>
<div class="card">
  <div class="brand"><img class="logo" src="/console/logo.svg" width="36" height="36" alt=""><div><h1>${escapeHtml(PRODUCT_NAME)}</h1><div class="sub">admin console</div></div></div>
  ${body}
</div></body></html>`
}

function sendAuthHtml(res, status, html, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  })
  res.end(html)
}

function loginPage(error = '', next = '/dashboard') {
  const account = adminAuth.getAdminAccount()
  const needsSetup = adminAuth.adminNeedsSetup(account)
  const codeField = needsSetup
    ? ''
    : `    <label for="code">2FA code</label>
    <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6" placeholder="123456" required>
`
  return authPage({
    title: 'sign in',
    body: `<form method="post" action="/login">
    <input type="hidden" name="next" value="${escapeHtml(safeNext(next))}">
    <label for="username">Admin user${ADMIN_EMAIL ? ' or recovery email' : ''}</label>
    <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
${codeField}    <p class="hint" style="margin:.35rem 0 0">${needsSetup
      ? account && account.password_changed
        ? 'Sign in with your password to finish setting up two-factor authentication.'
        : 'First sign-in: enter the bootstrap user and password. You will be taken to the password change and 2FA setup page.'
      : 'Enter the current 6-digit code from your authenticator app.'}</p>
    <button type="submit">Sign in</button>
  </form>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <p class="hint">The admin user and first password come from <code>CJ_ADMIN_USER</code> and <code>CJ_ADMIN_PASSWORD</code>. On the first sign-in you must change the password and enroll an authenticator app. After that, sign in with the new password and your 2FA code.</p>
  <p class="hint"><a href="/forgot-password">Forgot password?</a></p>
  <p class="hint"><a href="/docs">API documentation</a></p>`,
  })
}

function passwordResetAvailable() {
  return Boolean(ADMIN_EMAIL && mail.mailConfigured())
}

function forgotPasswordPage({ message = '', error = '' } = {}) {
  const available = passwordResetAvailable()
  const content = available
    ? `<p class="hint" style="margin-top:0">Enter the recovery email configured for the admin account. We will send a single-use link that expires in 30 minutes.</p>
  <form method="post" action="/forgot-password">
    <label for="email">Recovery email</label>
    <input id="email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="none" spellcheck="false" required autofocus>
    <button type="submit">Send reset link</button>
  </form>`
    : `<p class="hint" style="margin-top:0">Password reset email is not configured on this server. Reset the admin password from the host with <code>npm run admin:reset-password</code>.</p>`
  return authPage({
    title: 'reset password',
    body: `${content}
  ${message ? `<div class="hint">${escapeHtml(message)}</div>` : ''}
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <p class="hint"><a href="/login">Back to sign in</a></p>`,
  })
}

function resetPasswordPage({ token = '', error = '' } = {}) {
  return authPage({
    title: 'choose a new password',
    body: `<p class="hint" style="margin-top:0">Choose a new password for the admin account. Resetting signs out existing sessions and clears the current authenticator, so the next sign-in enrolls a new one.</p>
  <form method="post" action="/reset-password">
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <label for="new_password">New password (at least 12 characters)</label>
    <input id="new_password" name="new_password" type="password" autocomplete="new-password" minlength="12" required autofocus>
    <label for="confirm_password">Confirm new password</label>
    <input id="confirm_password" name="confirm_password" type="password" autocomplete="new-password" minlength="12" required>
    <button type="submit">Reset password</button>
  </form>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <p class="hint"><a href="/forgot-password">Request a new link</a> · <a href="/login">Back to sign in</a></p>`,
  })
}

function setupPage({ step, account, secret = '', uri = '', error = '' }) {
  const steps = `<div class="steps"><span class="${step === 'password' ? 'on' : ''}">1 · Change password</span><span class="${step === 'totp' ? 'on' : ''}">2 · Authenticator 2FA</span></div>`
  if (step === 'password') {
    return authPage({
      title: 'first sign-in',
      body: `${steps}
  <form method="post" action="/setup/password">
    <p class="hint" style="margin-top:0">This is the first sign-in for <strong>${escapeHtml(account.username)}</strong>. Replace the bootstrap password from <code>.env</code> before continuing.</p>
    <label for="current_password">Current password</label>
    <input id="current_password" name="current_password" type="password" autocomplete="current-password" required autofocus>
    <label for="new_password">New password (at least 12 characters)</label>
    <input id="new_password" name="new_password" type="password" autocomplete="new-password" minlength="12" required>
    <label for="confirm_password">Confirm new password</label>
    <input id="confirm_password" name="confirm_password" type="password" autocomplete="new-password" minlength="12" required>
    <button type="submit">Change password and continue</button>
  </form>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}`,
    })
  }
  return authPage({
    title: 'set up 2FA',
    body: `${steps}
  <p class="hint" style="margin-top:0">Scan this QR code with an authenticator app for <strong>${escapeHtml(account.username)}</strong>, or enter the setup key manually. Then enter the current 6-digit code to test and save it. Nothing is enabled unless the code matches.</p>
  <div class="qr">${qrSvg(uri, { label: 'Authenticator setup QR code' })}</div>
  <label>Manual setup key</label>
  <code class="secret" id="totp-secret">${escapeHtml(secret)}</code>
  <form method="post" action="/setup/2fa">
    <label for="code">6-digit code from the app</label>
    <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6" placeholder="123456" autofocus required>
    <button type="submit">Test and save 2FA</button>
  </form>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <p class="hint">If you lose the authenticator, change <code>CJ_ADMIN_USER</code> or <code>CJ_ADMIN_PASSWORD</code> in <code>.env</code> and restart: that resets the account to this first-sign-in flow.</p>`,
  })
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

// The MCP server calls the public API over the loopback listener with the
// caller's own bearer token, so every tool is subject to the same token scope,
// validation and action semantics as a direct request.
async function callLocalApi(request, authorization) {
  const headers = { Accept: 'application/json' }
  if (authorization) headers.Authorization = authorization
  const init = { method: request.method, headers }
  if (request.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(request.body)
  }
  const query = request.query ? `?${request.query}` : ''
  const response = await fetch(`http://127.0.0.1:${LOCAL_PORT}${request.path}${query}`, init)
  const text = await response.text()
  let payload = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }
  return { status: response.status, payload }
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
  const session = readSession(req.headers.cookie)
  if (!session) {
    const next = encodeURIComponent(`${url.pathname}${url.search}`)
    res.writeHead(302, { Location: `/login?next=${next}` })
    res.end()
    return
  }
  if (session.scope !== 'full' || adminAuth.adminNeedsSetup(session.account)) {
    res.writeHead(302, { Location: '/setup' })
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

// A user-role API key only reaches the servers explicitly linked to it. Each
// link grants read, restart, shutdown and delete separately. The installation
// project token, admin-role keys and the browser console are operator
// credentials and keep the full view. Volumes keep their creator ownership.
const SERVER_LINK_PERMISSION_COLUMNS = {
  read: 'can_read',
  restart: 'can_restart',
  shutdown: 'can_shutdown',
  delete: 'can_delete',
}

function ownerScoped(auth) {
  return Boolean(auth) && auth.role !== 'admin'
}

function linkScoped(auth) {
  return Boolean(auth) && auth.kind === 'api_key' && auth.role !== 'admin'
}

function linkedServer(auth, serverId) {
  if (!linkScoped(auth)) return null
  return (
    db
      .prepare('select * from api_key_servers where api_key_id = ? and server_id = ?')
      .get(Number(auth.id), Number(serverId)) || null
  )
}

function serverLinked(auth, serverId) {
  return !linkScoped(auth) || Boolean(linkedServer(auth, serverId))
}

function serverCan(auth, serverId, permission) {
  if (!linkScoped(auth)) return true
  const link = linkedServer(auth, serverId)
  const column = SERVER_LINK_PERMISSION_COLUMNS[permission]
  return Boolean(link && column && link[column])
}

function serverReadable(auth, row) {
  return !linkScoped(auth) || serverCan(auth, row.id, 'read')
}

function requireServerPermission(auth, row, permission) {
  if (serverCan(auth, row.id, permission)) return
  const label = permission === 'operator' ? 'manage' : permission
  throw new ApiError(403, 'insufficient_scope', `this API key lacks the ${label} permission for server #${row.id}`)
}

function linkServerToApiKey(apiKeyId, serverId, permissions = {}) {
  const at = now()
  const flags = ['read', 'restart', 'shutdown', 'delete'].map((name) => (permissions[name] ? 1 : 0))
  db.prepare(
    `insert into api_key_servers
       (api_key_id, server_id, can_read, can_restart, can_shutdown, can_delete, created, updated)
     values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict(api_key_id, server_id) do update set
       can_read = excluded.can_read,
       can_restart = excluded.can_restart,
       can_shutdown = excluded.can_shutdown,
       can_delete = excluded.can_delete,
       updated = excluded.updated`
  ).run(Number(apiKeyId), Number(serverId), ...flags, at, at)
}

function unlinkServerFromApiKey(apiKeyId, serverId) {
  return db
    .prepare('delete from api_key_servers where api_key_id = ? and server_id = ?')
    .run(Number(apiKeyId), Number(serverId)).changes
}

function ownedBy(auth, row) {
  return !ownerScoped(auth) || Number(row.owner_key_id) === Number(auth.id)
}

function ownerKeyIdForCreate(auth) {
  return ownerScoped(auth) ? Number(auth.id) : 0
}

function actionVisible(row, auth) {
  if (!linkScoped(auth)) {
    if (!ownerScoped(auth)) return true
    // A user key's earlier volume history keeps the creator boundary. Server
    // actions follow the server link instead.
  }
  if (row.resource_type === 'server') {
    // An action id comes back from the mutation itself; a key with restart,
    // shutdown or delete but no read must still be able to poll its result.
    return serverLinked(auth, row.resource_id)
  }
  if (row.resource_type === 'volume') {
    const volume = db.prepare('select owner_key_id from volumes where id = ?').get(row.resource_id)
    return Boolean(volume) && Number(volume.owner_key_id) === Number(auth.id)
  }
  return false
}

function serverRow(id, auth = null, permission = 'read') {
  const row = db.prepare('select * from servers where id = ? and deleted_at is null').get(id)
  if (!row || !serverLinked(auth, row.id)) throw new ApiError(404, 'not_found', 'server not found')
  requireServerPermission(auth, row, permission)
  return row
}

function volumeRow(id, auth = null) {
  const row = db.prepare('select * from volumes where id = ? and deleted_at is null').get(id)
  if (!row || !ownedBy(auth, row)) throw new ApiError(404, 'not_found', 'volume not found')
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

function volumeMountsFor(serverId) {
  return db
    .prepare(
      `select m.*, v.name as volume_name, v.size as volume_size
       from volume_mounts m join volumes v on v.id = m.volume_id
       where m.server_id = ? order by m.id`
    )
    .all(serverId)
}

function appFoldersFor(server) {
  if (!server?.app_id) return []
  const app = apps.appForServer(server)
  return Array.isArray(app?.folders) ? app.folders : []
}

function findAppFolder(server, reference) {
  const text = String(reference ?? '').trim()
  if (!text) return null
  const folders = appFoldersFor(server)
  return folders.find((folder) => folder.id === text || folder.path === text) || null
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
    app_folder: row.app_folder || '',
    host_path: row.host_path || (share ? path.join(share.host_path, row.subpath || '') : null),
    created: row.created,
    mount_command: `mkdir -p ${row.mount_point} && mount -t 9p -o trans=virtio,version=9p2000.L,cache=none${row.readonly ? ',ro' : ''} ${row.mount_tag} ${row.mount_point}`,
  }
}

function volumeMountJson(row) {
  const server = db.prepare('select id, name from servers where id = ?').get(row.server_id)
  return {
    id: row.id,
    server: row.server_id,
    server_name: server?.name || null,
    volume: row.volume_id,
    volume_name: row.volume_name || null,
    volume_size: row.volume_size ?? null,
    app_folder: row.app_folder || '',
    mount_point: row.mount_point,
    readonly: Boolean(row.readonly),
    linux_device: `/dev/disk/by-id/virtio-vol${row.volume_id}`,
    created: row.created,
    mount_command: `mkdir -p ${row.mount_point} && mount -t ext4 -o ${row.readonly ? 'ro' : 'rw'} /dev/disk/by-id/virtio-vol${row.volume_id} ${row.mount_point}`,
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

function validateMountPoint(value, { appFolders = [] } = {}) {
  const point = path.posix.normalize(String(value || '').trim())
  if (!point.startsWith('/') || point === '/' || point.split('/').includes('..') || point.length > 128) {
    throw new ApiError(400, 'invalid_input', 'mount_point must be an absolute path under a data location')
  }
  // App-declared folders are explicit, validated destinations inside the app;
  // they may live under /var/lib, /etc/<app>, /home/<app>, etc. Arbitrary
  // system directories still remain refused.
  if (appFolders.some((folder) => folder.path === point)) return point
  const reserved = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/var', '/run', '/root', '/home']
  if (reserved.some((prefix) => point === prefix || point.startsWith(`${prefix}/`))) {
    throw new ApiError(
      400,
      'invalid_input',
      `mount_point ${point} would hide a system directory; map it to a folder declared by the app instead`
    )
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
    engine.writeMountConfig(server.id, mountsFor(server.id), volumeMountsFor(server.id))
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

function apiKeyServerLinks(apiKeyId) {
  return db
    .prepare(
      `select l.server_id, l.can_read, l.can_restart, l.can_shutdown, l.can_delete,
              s.name, s.hostname, s.status
         from api_key_servers l
         join servers s on s.id = l.server_id and s.deleted_at is null
        where l.api_key_id = ?
        order by s.id`
    )
    .all(Number(apiKeyId))
}

function serverLinkJson(row) {
  return {
    id: row.server_id,
    name: row.name,
    hostname: row.hostname,
    status: row.status,
    permissions: {
      read: Boolean(row.can_read),
      restart: Boolean(row.can_restart),
      shutdown: Boolean(row.can_shutdown),
      delete: Boolean(row.can_delete),
    },
  }
}

function apiKeyJson(row) {
  const servers = apiKeyServerLinks(row.id).map(serverLinkJson)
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
    server_count: servers.length,
    servers,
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

function sshKeyName(value) {
  const name = String(value || '').trim()
  if (!name) throw new ApiError(400, 'invalid_input', 'name is required')
  if (name.length > 64) throw new ApiError(400, 'invalid_input', 'name must be at most 64 characters')
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new ApiError(400, 'invalid_input', 'name must not contain control characters')
  return name
}

function sshKeyLabels(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_input', 'labels must be an object')
  }
  const labels = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!key || key.length > 64) throw new ApiError(400, 'invalid_input', 'label keys must be 1-64 characters')
    labels[key] = String(entry ?? '').slice(0, 256)
  }
  return labels
}

function sshKeyFromInput(value) {
  try {
    const publicKey = normalizePublicKey(value)
    return { public_key: publicKey, fingerprint: sshFingerprint(publicKey) }
  } catch (error) {
    throw new ApiError(400, 'invalid_input', error.message)
  }
}

// Resolve a key reference for a server endpoint. Accepts a registered key id or
// name, a raw public key (which is registered on the fly when it is new), or a
// full object. The key registry is the project-wide catalog; enrolling a raw
// public key here is what makes "paste a key on the server page" work.
function resolveServerKeyInput(body, { register = true } = {}) {
  const input = body || {}
  const reference = input.ssh_key ?? input.key ?? input.key_id ?? input.ssh_key_id
  if (reference !== undefined && reference !== null && String(reference).trim() !== '') {
    const row = registeredSshKey(reference)
    if (!row) throw new ApiError(400, 'invalid_input', `unknown ssh key: ${reference}`)
    return row
  }
  if (input.public_key === undefined || input.public_key === null || String(input.public_key).trim() === '') {
    throw new ApiError(400, 'invalid_input', 'provide ssh_key (id or name) or public_key')
  }
  const parsed = sshKeyFromInput(input.public_key)
  const existing = db
    .prepare('select * from ssh_keys where fingerprint = ? and deleted_at is null order by id limit 1')
    .get(parsed.fingerprint)
  if (existing) return existing
  if (!register) throw new ApiError(400, 'invalid_input', 'public_key is not registered')
  const name = sshKeyName(
    input.name || `key-${parsed.fingerprint.replace(/^SHA256:/, '').slice(0, 12).toLowerCase()}`
  )
  if (db.prepare('select 1 from ssh_keys where lower(name) = lower(?) and deleted_at is null').get(name)) {
    throw new ApiError(409, 'uniqueness_error', 'an ssh key with this name already exists')
  }
  const info = db
    .prepare(
      'insert into ssh_keys (project_id, name, fingerprint, public_key, labels, created) values (?, ?, ?, ?, ?, ?)'
    )
    .run(PROJECT_ID, name, parsed.fingerprint, parsed.public_key, '{}', now())
  return db.prepare('select * from ssh_keys where id = ?').get(Number(info.lastInsertRowid))
}

function sshExposureUpdate(server, exposed) {
  const labels = parseLabels(server.labels)
  if (exposed) labels['cj.io/ssh-port'] = String(server.ssh_port)
  else delete labels['cj.io/ssh-port']
  db.prepare('update servers set ssh_public = ?, labels = ?, updated = ? where id = ?').run(
    exposed ? 1 : 0,
    JSON.stringify(labels),
    now(),
    server.id
  )
  return serverRow(server.id)
}

async function restartServerForSshChange(row) {
  if (engine.isRunning(row.id)) {
    await engine.stop(row.id, 'shutdown')
    if (engine.isRunning(row.id)) throw new Error('could not stop the server to apply the SSH key change')
  }
  setStatus(row.id, 'starting')
  engine.writeMountConfig(row.id, mountsFor(row.id), volumeMountsFor(row.id))
  await engine.start(serverRow(row.id), volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
  const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
  if (!ready) {
    setStatus(row.id, 'unknown')
    throw new Error('the server did not become reachable over SSH after the key change')
  }
  setStatus(row.id, 'running')
}

async function changeServerSshKey({ serverId, keyRow = null, action, identifier = '', auth = null }) {
  const server = serverRow(serverId, auth, 'operator')
  assertFree('server', server.id)
  const management = access.managementPublicKey()
  const current = engine.seedTenantKeysFor(server.id, management)
  let target = keyRow
  let next
  if (action === 'attach') {
    if (!target) throw new ApiError(400, 'invalid_input', 'ssh_key is required')
    const present = current.some((publicKey) => sameSshKey(publicKey, target.public_key))
    next = present ? current : [...current, target.public_key]
  } else {
    target = findAttachedSshKey(server, identifier, { managementKey: management })
    if (!target) throw new ApiError(404, 'not_found', 'ssh key is not authorized on this server')
    next = current.filter((publicKey) => !sameSshKey(publicKey, target.public_key))
  }
  const wasRunning = engine.isRunning(server.id)
  const previousExposed = Boolean(server.ssh_public)
  const previousPasswordAuth = current.length === 0
  const nextExposed = next.length > 0
  const exposureChanged = previousExposed !== nextExposed
  // With tenant keys present the guest is key-only, matching a create that
  // supplied keys; without them it falls back to the keyless password policy.
  const passwordAuth = !nextExposed
  const command = action === 'attach' ? 'attach_ssh_key' : 'detach_ssh_key'
  const actionRow = createAction(command, 'server', server.id, {
    ssh_key_id: target.id ?? null,
    name: target.name || '',
    fingerprint: target.fingerprint || '',
  })
  let guestApplied = false
  try {
    const applied = await access.applyAuthorizedKey(server, target.public_key, {
      action: action === 'attach' ? 'add' : 'remove',
      passwordAuth,
    })
    guestApplied = true
    await engine.rewriteSeedKeys(server, next, management)
    sshExposureUpdate(server, nextExposed)
    let restarted = false
    let restartError = null
    const needsRestart = Boolean(applied.was_running) && (Boolean(applied.stopped) || exposureChanged)
    if (needsRestart) {
      try {
        await restartServerForSshChange(serverRow(server.id))
        restarted = true
      } catch (error) {
        restartError = error.message
      }
    }
    if (restartError) finishAction(actionRow.id, new Error(restartError))
    else finishAction(actionRow.id)
    const updated = serverRow(server.id)
    return {
      server: serverJson(updated, { detail: true }),
      ssh_keys: attachedSshKeys(updated, { managementKey: management }),
      method: applied.method,
      restarted,
      restart_error: restartError,
      online_error: applied.online_error,
      action: actionJson(db.prepare('select * from actions where id = ?').get(actionRow.id)),
    }
  } catch (error) {
    if (guestApplied) {
      try {
        await access.applyAuthorizedKey(server, target.public_key, {
          action: action === 'attach' ? 'remove' : 'add',
          passwordAuth: previousPasswordAuth,
        })
        await engine.rewriteSeedKeys(server, current, management)
      } catch (rollbackError) {
        console.error('[ssh] could not roll back the key change:', rollbackError.message)
      }
    }
    if (wasRunning && !engine.isRunning(server.id)) {
      try {
        await restartServerForSshChange(serverRow(server.id))
      } catch (restartError) {
        console.error('[ssh] could not restart the server after a failed key change:', restartError.message)
      }
    }
    finishAction(actionRow.id, error)
    if (error instanceof ApiError) throw error
    throw new ApiError(500, 'action_failed', `could not ${action} the SSH key: ${error.message}`, {
      online_error: error.online_error || null,
    })
  }
}

function parseServerId(value, auth = null) {
  const row = db
    .prepare('select * from servers where (id = ? or lower(name) = lower(?)) and deleted_at is null')
    .get(Number(value) || 0, String(value))
  if (!row || !serverLinked(auth, row.id)) throw new ApiError(404, 'not_found', 'server not found')
  requireServerPermission(auth, row, 'read')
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
  let folders
  try {
    folders = apps.normaliseFolders(body.folders !== undefined ? body.folders : existing?.folders ?? [])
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
    folders,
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
  const name = sshKeyName(body.name)
  const parsed = sshKeyFromInput(body.public_key)
  const labels = sshKeyLabels(body.labels)
  const duplicate = db
    .prepare('select 1 from ssh_keys where lower(name) = lower(?) and deleted_at is null')
    .get(name)
  if (duplicate) throw new ApiError(409, 'uniqueness_error', 'an ssh key with this name already exists')
  const info = db
    .prepare(
      'insert into ssh_keys (project_id, name, fingerprint, public_key, labels, created) values (?, ?, ?, ?, ?, ?)'
    )
    .run(PROJECT_ID, name, parsed.fingerprint, parsed.public_key, JSON.stringify(labels), now())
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

route('PUT', '/v1/ssh_keys/:id', ({ res, params, body }) => {
  const row = db
    .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
    .get(Number(params.id), params.id)
  if (!row) throw new ApiError(404, 'not_found', 'ssh key not found')
  const name = body.name === undefined ? row.name : sshKeyName(body.name)
  if (body.name !== undefined) {
    const duplicate = db
      .prepare('select 1 from ssh_keys where lower(name) = lower(?) and deleted_at is null and id <> ?')
      .get(name, row.id)
    if (duplicate) throw new ApiError(409, 'uniqueness_error', 'an ssh key with this name already exists')
  }
  const labels = body.labels === undefined ? row.labels || '{}' : JSON.stringify(sshKeyLabels(body.labels))
  db.prepare('update ssh_keys set name = ?, labels = ? where id = ?').run(name, labels, row.id)
  send(res, 200, { ssh_key: sshKeyJson(db.prepare('select * from ssh_keys where id = ?').get(row.id)) })
})

route('DELETE', '/v1/ssh_keys/:id', ({ res, params }) => {
  const row = db
    .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
    .get(Number(params.id), params.id)
  if (!row) throw new ApiError(404, 'not_found', 'ssh key not found')
  db.prepare('update ssh_keys set deleted_at = ? where id = ?').run(now(), row.id)
  send(res, 204, {})
})

// A server's authorized SSH keys. Registering a key in the project does not by
// itself authorize it on a machine; these endpoints enroll or revoke one key on
// one server (and apply it to the running guest, so another server can connect
// immediately). The console's server page is the UI for them.
route('GET', '/v1/servers/:id/ssh_keys', ({ res, params, auth }) => {
  const row = serverRow(params.id, auth)
  send(res, 200, {
    ssh_keys: attachedSshKeys(row),
    ssh_public: Boolean(row.ssh_public),
    ssh_port: row.ssh_port,
    host: PUBLIC_IP,
  })
})

route('POST', '/v1/servers/:id/ssh_keys', async ({ res, params, body, auth }) => {
  serverRow(params.id, auth, 'operator')
  const key = resolveServerKeyInput(body)
  const result = await changeServerSshKey({ serverId: params.id, keyRow: key, action: 'attach', auth })
  send(res, 200, result)
})

route('DELETE', '/v1/servers/:id/ssh_keys/:key', async ({ res, params, auth }) => {
  serverRow(params.id, auth, 'operator')
  const result = await changeServerSshKey({ serverId: params.id, action: 'detach', identifier: params.key, auth })
  send(res, 200, result)
})

route('GET', '/v1/servers', ({ res, url, auth }) => {
  const rows = db.prepare('select * from servers where deleted_at is null order by id').all()
  const status = url.searchParams.getAll('status')
  const name = url.searchParams.get('name')
  const filterLabels = labelFilter(url)
  let filtered = rows.filter(
    (row) =>
      serverReadable(auth, row) &&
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

route('POST', '/v1/servers', async ({ res, body, auth }) => {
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
            (project_id, owner_key_id, name, hostname, status, server_type_id, image_id, image_name, location_id, datacenter_id,
             cpus, memory, disk, http_port, ssh_port, root_password, labels, ssh_public, app_id, app_name,
             app_source, app_definition, app_env, created, updated)
           values (?, ?, ?, ?, 'initializing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          PROJECT_ID,
          ownerKeyIdForCreate(auth),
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
      // Every server created through an API key is linked to that key. The
      // operator can narrow the four permissions later from the server page.
      if (auth && auth.kind === 'api_key') {
        linkServerToApiKey(auth.id, row.id, { read: true, restart: true, shutdown: true, delete: true })
      }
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
    engine.writeMountConfig(server.id, [], [])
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

route('GET', '/v1/servers/:id', ({ res, params, auth }) => {
  const row = serverRow(params.id, auth)
  send(res, 200, { server: publicServerJson(row, { detail: true }) })
})

route('GET', '/v1/servers/:id/app', ({ res, params, auth }) => {
  const row = serverRow(params.id, auth)
  send(res, 200, {
    app: appDeployments.serverAppJson(row.id, { includeLog: true, includeHistory: true }),
    deployments: appDeployments.listDeployments(row.id).map((item) => appDeployments.deploymentJson(item)),
  })
})

// The small status check for a server's app: no installer log or usage text,
// just the state machine and the ready flag. Clients polling for an install
// use this instead of downloading the retained log on every request.
route('GET', '/v1/servers/:id/app/status', ({ res, params, auth }) => {
  const row = serverRow(params.id, auth)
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

route('PUT', '/v1/servers/:id', ({ res, params, body, auth }) => {
  const row = serverRow(params.id, auth, 'operator')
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
  send(res, 200, { server: publicServerJson(serverRow(row.id, auth), { detail: true }) })
})

route('DELETE', '/v1/servers/:id', ({ res, params, auth }) => {
  const row = serverRow(params.id, auth, 'delete')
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
    db.prepare('delete from volume_mounts where server_id = ?').run(row.id)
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

const SERVER_ACTION_PERMISSIONS = {
  start_server: 'restart',
  stop_server: 'shutdown',
  shutdown_server: 'shutdown',
  reboot_server: 'restart',
  power_cycle_server: 'restart',
  reset_server: 'restart',
}

function serverAction(req, res, params, command, fn, auth = null) {
  const row = serverRow(params.id, auth, SERVER_ACTION_PERMISSIONS[command] || 'operator')
  assertFree('server', row.id)
  const action = createAction(command, 'server', row.id)
  runAction(action.id, fn.bind(null, row))
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
}

route('POST', '/v1/servers/:id/actions/poweron', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'start_server', async (row, report) => {
    report(20)
    setStatus(row.id, 'starting')
    engine.writeMountConfig(row.id, mountsFor(row.id), volumeMountsFor(row.id))
    await engine.start(row, volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
    const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 90000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not become reachable in time')
    setStatus(row.id, 'running')
    appDeployments.resumeForServer(row.id)
    report(100)
  }, auth)
})

route('POST', '/v1/servers/:id/actions/poweroff', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'stop_server', async (row, report) => {
    report(30)
    await engine.stop(row.id, 'poweroff')
    setStatus(row.id, 'off')
    report(100)
  }, auth)
})

route('POST', '/v1/servers/:id/actions/shutdown', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'shutdown_server', async (row, report) => {
    report(30)
    await engine.stop(row.id, 'shutdown')
    setStatus(row.id, 'off')
    report(100)
  }, auth)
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

route('POST', '/v1/servers/:id/actions/reboot', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'reboot_server', resetGuest, auth)
})

// A cold restart of the QEMU process itself: graceful shutdown, then a start
// from the current launch arguments. Unlike a reboot it picks up changed host
// settings (and re-creates a qemu-guest-agent socket that a running process
// started without one never had).
route('POST', '/v1/servers/:id/actions/power_cycle', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'power_cycle_server', async (row, report) => {
    if (!engine.isRunning(row.id)) throw new ApiError(409, 'conflict', 'the server is not running')
    report(15)
    await engine.stop(row.id, 'shutdown')
    report(40)
    setStatus(row.id, 'starting')
    engine.writeMountConfig(row.id, mountsFor(row.id), volumeMountsFor(row.id))
    await engine.start(row, volumesFor(row.id), mountsFor(row.id), routesFor(row.id))
    const ready = await engine.waitSshBanner(row.ssh_port, '127.0.0.1', 120000)
    if (!ready) throw new ApiError(500, 'action_failed', 'the server did not become reachable in time')
    setStatus(row.id, 'running')
    report(100)
  }, auth)
})

route('POST', '/v1/servers/:id/actions/reset', ({ req, res, params, auth }) => {
  serverAction(req, res, params, 'reset_server', resetGuest, auth)
})

route('POST', '/v1/servers/:id/actions/rebuild', ({ res, params, body, auth }) => {
  const row = serverRow(params.id, auth, 'operator')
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
    engine.writeMountConfig(row.id, mountsFor(row.id), volumeMountsFor(row.id))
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

route('POST', '/v1/servers/:id/actions/change_protection', ({ res, params, body, auth }) => {
  const row = serverRow(params.id, auth, 'operator')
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

route('POST', '/v1/servers/:id/actions/resize', ({ res, params, body, auth }) => {
  const row = serverRow(params.id, auth, 'operator')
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
      engine.writeMountConfig(row.id, mountsFor(row.id), volumeMountsFor(row.id))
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

route('GET', '/v1/servers/:id/actions', ({ res, params, url, auth }) => {
  const row = serverRow(params.id, auth)
  const rows = db.prepare('select * from actions where resource_type = ? and resource_id = ? order by id desc').all(
    'server',
    row.id
  )
  const { page, perPage, meta } = pagination(url, rows.length)
  send(res, 200, { actions: rows.slice((page - 1) * perPage, page * perPage).map(actionJson), meta })
})

route('GET', '/v1/servers/:id/metrics', ({ res, params, url, auth }) => {
  const row = serverRow(params.id, auth)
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

route('GET', '/v1/actions', ({ res, url, auth }) => {
  const status = url.searchParams.getAll('status')
  const rows = db.prepare('select * from actions order by id desc').all()
  const filtered = rows.filter(
    (row) => actionVisible(row, auth) && (!status.length || status.includes(row.status))
  )
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, { actions: filtered.slice((page - 1) * perPage, page * perPage).map(actionJson), meta })
})

route('GET', '/v1/actions/:id', ({ res, params, auth }) => {
  const row = db.prepare('select * from actions where id = ?').get(Number(params.id))
  if (!row || !actionVisible(row, auth)) throw new ApiError(404, 'not_found', 'action not found')
  send(res, 200, { action: actionJson(row) })
})

// ---------------------------------------------------------------------------
// Volumes
// ---------------------------------------------------------------------------

route('GET', '/v1/volumes', ({ res, url, auth }) => {
  const rows = db.prepare('select * from volumes where deleted_at is null order by id').all()
  const filterLabels = labelFilter(url)
  const filtered = rows.filter((row) => ownedBy(auth, row) && filterLabels(row))
  const { page, perPage, meta } = pagination(url, filtered.length)
  send(res, 200, {
    volumes: filtered.slice((page - 1) * perPage, page * perPage).map(volumeJson),
    meta,
  })
})

route('POST', '/v1/volumes', ({ res, body, auth }) => {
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
  if (body.server) server = parseServerId(body.server, auth)
  const at = now()
  const info = db
    .prepare(
      'insert into volumes (project_id, owner_key_id, name, size, server_id, format, location_id, path, labels, created) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      PROJECT_ID,
      ownerKeyIdForCreate(auth),
      name,
      size,
      server?.id || null,
      body.format || null,
      location.id,
      '',
      JSON.stringify(body.labels || {}),
      at
    )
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

route('GET', '/v1/volumes/:id', ({ res, params, auth }) => {
  send(res, 200, { volume: volumeJson(volumeRow(params.id, auth)) })
})

route('DELETE', '/v1/volumes/:id', ({ res, params, auth }) => {
  const row = volumeRow(params.id, auth)
  if (row.server_id) throw new ApiError(409, 'conflict', 'volume is attached to a server')
  engine.removeVolumeFile(row.id)
  db.prepare('update volumes set deleted_at = ? where id = ?').run(now(), row.id)
  send(res, 204, {})
})

function volumeAction(res, params, command, fn, auth = null) {
  const row = volumeRow(params.id, auth)
  assertFree('volume', row.id)
  const action = createAction(command, 'volume', row.id)
  runAction(action.id, fn.bind(null, row))
  send(res, 201, { action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)) })
}

route('POST', '/v1/volumes/:id/actions/attach', ({ res, params, body, auth }) => {
  const server = parseServerId(body.server, auth)
  const volume = volumeRow(params.id, auth)
  if (volume.server_id) throw new ApiError(409, 'conflict', 'volume is already attached')
  volumeAction(res, params, 'attach_volume', async (row, report) => {
    db.prepare('update volumes set server_id = ? where id = ?').run(server.id, row.id)
    report(50)
    if (engine.isRunning(server.id)) {
      await engine.attachVolume(server, { id: row.id, path: row.path })
    }
    report(100)
  }, auth)
})

route('POST', '/v1/volumes/:id/actions/detach', ({ res, params, auth }) => {
  const volume = volumeRow(params.id, auth)
  if (!volume.server_id) throw new ApiError(409, 'conflict', 'volume is not attached')
  if (db.prepare('select 1 from volume_mounts where volume_id = ?').get(volume.id)) {
    throw new ApiError(409, 'conflict', 'remove the volume folder mapping before detaching the volume')
  }
  volumeAction(res, params, 'detach_volume', async (row, report) => {
    const server = db.prepare('select * from servers where id = ?').get(row.server_id)
    report(30)
    if (server && engine.isRunning(server.id)) {
      await engine.detachVolume(server, { id: row.id })
    }
    db.prepare('update volumes set server_id = null where id = ?').run(row.id)
    report(100)
  }, auth)
})

route('POST', '/v1/volumes/:id/actions/resize', ({ res, params, body, auth }) => {
  const size = Number(body.size)
  if (!Number.isFinite(size) || size < 10 || size > 10240) {
    throw new ApiError(400, 'invalid_input', 'size must be between 10 and 10240 GB')
  }
  const volume = volumeRow(params.id, auth)
  if (size <= volume.size) throw new ApiError(400, 'invalid_input', 'volume can only grow')
  volumeAction(res, params, 'resize_volume', async (row, report) => {
    report(30)
    await engine.resizeDisk(row.path, size)
    db.prepare('update volumes set size = ? where id = ?').run(size, row.id)
    report(100)
  }, auth)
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
  const session = readSession(req.headers.cookie)
  if (session) {
    const target =
      session.scope === 'full' && !adminAuth.adminNeedsSetup(session.account)
        ? next
        : session.scope === 'setup' || adminAuth.adminNeedsSetup(session.account)
          ? '/setup'
          : '/dashboard'
    res.writeHead(302, { Location: target })
    res.end()
    return
  }
  const message =
    url.searchParams.get('error') === '1'
      ? 'Invalid user, password, or 2FA code.'
      : url.searchParams.get('reset') === '1'
        ? 'Password reset. Sign in with your new password to finish setting up two-factor authentication.'
        : url.searchParams.get('expired') === '1'
          ? 'Session expired, sign in again.'
          : ''
  sendAuthHtml(res, 200, loginPage(message, next))
})

route('POST', '/login', ({ req, res, body }) => {
  const next = safeNext(body.next)
  if (!sameOrigin(req)) {
    sendAuthHtml(res, 403, loginPage('Cross-origin request rejected.', next))
    return
  }
  const ip = clientIp(req)
  if (!loginAllowed(ip)) {
    sendAuthHtml(res, 429, loginPage('Too many attempts. Wait five minutes.', next), { 'Retry-After': '300' })
    return
  }
  const loginName = String(body.username ?? '').trim()
  const account = adminAuth.verifyAdminLogin(
    ADMIN_EMAIL && loginName.toLowerCase() === ADMIN_EMAIL
      ? adminAuth.getAdminAccount()?.username || loginName
      : loginName,
    body.password
  )
  if (!account) {
    res.writeHead(302, { Location: `/login?error=1&next=${encodeURIComponent(next)}` })
    res.end()
    return
  }
  // The bootstrap credentials only get a setup session: the console stays
  // closed until the password is changed and TOTP has been tested and saved.
  if (adminAuth.adminNeedsSetup(account)) {
    loginAttempts.delete(ip)
    sendCookies(res, [sessionCookie(req, 'setup', account), clearLegacyCookie(req)])
    res.writeHead(302, { Location: '/setup' })
    res.end()
    return
  }
  if (!verifyTotp(account.totp_secret, body.code)) {
    res.writeHead(302, { Location: `/login?error=1&next=${encodeURIComponent(next)}` })
    res.end()
    return
  }
  loginAttempts.delete(ip)
  sendCookies(res, [sessionCookie(req, 'full', account), clearLegacyCookie(req)])
  res.writeHead(302, { Location: next })
  res.end()
})

function setupSession(req) {
  const session = readSession(req.headers.cookie)
  if (!session || session.scope !== 'setup') return null
  const account = adminAuth.getAdminAccount()
  if (!account) return null
  return { session, account }
}

function setupTotpPage(account, error = '') {
  let current = account
  if (!current.totp_secret) {
    current = adminAuth.setPendingTotpSecret(generateTotpSecret())
  }
  const uri = otpauthUri({
    issuer: PRODUCT_NAME,
    account: current.username,
    secret: current.totp_secret,
  })
  return setupPage({
    step: 'totp',
    account: current,
    secret: current.totp_secret,
    uri,
    error,
  })
}

route('GET', '/setup', ({ req, res }) => {
  const context = setupSession(req)
  if (!context) {
    const session = readSession(req.headers.cookie)
    if (session && session.scope === 'full' && !adminAuth.adminNeedsSetup(session.account)) {
      res.writeHead(302, { Location: '/dashboard' })
      res.end()
      return
    }
    res.writeHead(302, { Location: '/login' })
    res.end()
    return
  }
  const { account } = context
  if (!account.password_changed) {
    sendAuthHtml(res, 200, setupPage({ step: 'password', account }))
    return
  }
  if (!account.totp_enabled) {
    sendAuthHtml(res, 200, setupTotpPage(account))
    return
  }
  res.writeHead(302, { Location: '/dashboard' })
  res.end()
})

route('POST', '/setup/password', ({ req, res, body }) => {
  if (!sameOrigin(req)) {
    sendAuthHtml(res, 403, loginPage('Cross-origin request rejected.'))
    return
  }
  const context = setupSession(req)
  if (!context) {
    res.writeHead(302, { Location: '/login' })
    res.end()
    return
  }
  const { account } = context
  if (account.password_changed) {
    res.writeHead(302, { Location: '/setup' })
    res.end()
    return
  }
  const ip = clientIp(req)
  if (!loginAllowed(ip)) {
    sendAuthHtml(res, 429, setupPage({ step: 'password', account, error: 'Too many attempts. Wait five minutes.' }), {
      'Retry-After': '300',
    })
    return
  }
  let error = ''
  if (!adminAuth.verifyAdminPassword(body.current_password)) {
    error = 'The current password is incorrect.'
  } else if (String(body.new_password ?? '') === String(body.current_password ?? '')) {
    error = 'Choose a password different from the bootstrap password.'
  } else if (String(body.new_password ?? '') !== String(body.confirm_password ?? '')) {
    error = 'The new password and confirmation do not match.'
  } else {
    try {
      adminAuth.validateAdminPassword(body.new_password)
    } catch (validationError) {
      error = validationError.message
    }
  }
  if (error) {
    sendAuthHtml(res, 400, setupPage({ step: 'password', account, error }))
    return
  }
  const updated = adminAuth.setAdminPassword(body.new_password)
  loginAttempts.delete(ip)
  // The password hash is part of the session key, so the old setup cookie is
  // invalid. Issue a fresh setup session for the 2FA step.
  sendCookies(res, [sessionCookie(req, 'setup', updated), clearLegacyCookie(req)])
  res.writeHead(302, { Location: '/setup' })
  res.end()
})

route('POST', '/setup/2fa', ({ req, res, body }) => {
  if (!sameOrigin(req)) {
    sendAuthHtml(res, 403, loginPage('Cross-origin request rejected.'))
    return
  }
  const context = setupSession(req)
  if (!context) {
    res.writeHead(302, { Location: '/login' })
    res.end()
    return
  }
  const { account } = context
  if (!account.password_changed) {
    res.writeHead(302, { Location: '/setup' })
    res.end()
    return
  }
  if (account.totp_enabled) {
    res.writeHead(302, { Location: '/login' })
    res.end()
    return
  }
  const ip = clientIp(req)
  if (!loginAllowed(ip)) {
    sendAuthHtml(res, 429, setupTotpPage(account, 'Too many attempts. Wait five minutes.'), {
      'Retry-After': '300',
    })
    return
  }
  const current = account.totp_secret ? account : adminAuth.setPendingTotpSecret(generateTotpSecret())
  if (!verifyTotp(current.totp_secret, body.code)) {
    sendAuthHtml(
      res,
      400,
      setupTotpPage(current, 'That code did not match. Enter the current 6-digit code from the authenticator app.')
    )
    return
  }
  const updated = adminAuth.enableAdminTotp()
  loginAttempts.delete(ip)
  sendCookies(res, [sessionCookie(req, 'full', updated), clearLegacyCookie(req)])
  res.writeHead(302, { Location: '/dashboard' })
  res.end()
})

route('GET', '/logout', ({ req, res }) => {
  sendCookies(res, [clearSessionCookie(req), clearLegacyCookie(req)])
  res.writeHead(302, { Location: '/login' })
  res.end()
})

route('GET', '/forgot-password', ({ req, res }) => {
  sendCookies(res, [clearLegacyCookie(req)])
  sendAuthHtml(res, 200, forgotPasswordPage())
})

route('POST', '/forgot-password', async ({ req, res, body }) => {
  if (!sameOrigin(req)) {
    sendAuthHtml(res, 403, forgotPasswordPage({ error: 'Cross-origin request rejected.' }))
    return
  }
  const ip = clientIp(req)
  if (!passwordResetRequestAllowed(ip)) {
    sendAuthHtml(
      res,
      429,
      forgotPasswordPage({ error: 'Too many reset requests. Wait a few minutes.' }),
      { 'Retry-After': '900' }
    )
    return
  }
  if (!passwordResetAvailable()) {
    sendAuthHtml(
      res,
      503,
      forgotPasswordPage({
        error: 'Password reset email is not configured on this server. Reset the password from the host with npm run admin:reset-password.',
      })
    )
    return
  }
  const email = String(body.email ?? '').trim().toLowerCase()
  const account = adminAuth.getAdminAccount()
  const matches = Boolean(account && ADMIN_EMAIL && email === ADMIN_EMAIL)
  if (matches && Date.now() - lastResetEmailAt >= 30_000) {
    lastResetEmailAt = Date.now()
    let created = null
    try {
      created = adminAuth.createAdminPasswordResetToken({ ip })
      const resetUrl = `${PUBLIC_URL}/reset-password?token=${encodeURIComponent(created.token)}`
      const minutes = Math.round(adminAuth.ADMIN_PASSWORD_RESET_TTL_MS / 60000)
      await mail.sendMail({
        to: ADMIN_EMAIL,
        subject: `Reset your ${PRODUCT_NAME} admin password`,
        text: `A password reset was requested for the ${PRODUCT_NAME} admin account "${account.username}".\n\nOpen this link within ${minutes} minutes:\n${resetUrl}\n\nIf you did not request this, ignore this message. The link is single-use and expires automatically.\n`,
      })
    } catch (error) {
      if (created) adminAuth.deleteAdminPasswordResetToken(created.token)
      lastResetEmailAt = 0
      console.error('[auth] password-reset email failed:', error.message)
      sendAuthHtml(
        res,
        502,
        forgotPasswordPage({
          error: 'The reset email could not be sent. Try again or reset the password from the host with npm run admin:reset-password.',
        })
      )
      return
    }
  }
  sendAuthHtml(
    res,
    200,
    forgotPasswordPage({ message: 'If that address matches the admin account, a reset link has been sent.' })
  )
})

route('GET', '/reset-password', ({ res, url }) => {
  const token = String(url.searchParams.get('token') || '')
  if (!token || !adminAuth.adminPasswordResetTokenValid(token)) {
    sendAuthHtml(res, 400, resetPasswordPage({ error: 'This reset link is invalid or has expired.' }))
    return
  }
  sendAuthHtml(res, 200, resetPasswordPage({ token }))
})

route('POST', '/reset-password', ({ req, res, body }) => {
  const token = String(body.token || '')
  if (!sameOrigin(req)) {
    sendAuthHtml(res, 403, resetPasswordPage({ token, error: 'Cross-origin request rejected.' }))
    return
  }
  const ip = clientIp(req)
  if (!loginAllowed(ip)) {
    sendAuthHtml(res, 429, resetPasswordPage({ token, error: 'Too many attempts. Wait five minutes.' }), {
      'Retry-After': '300',
    })
    return
  }
  if (!adminAuth.adminPasswordResetTokenValid(token)) {
    sendAuthHtml(res, 400, resetPasswordPage({ error: 'This reset link is invalid or has expired.' }))
    return
  }
  let error = ''
  if (String(body.new_password ?? '') !== String(body.confirm_password ?? '')) {
    error = 'The new password and confirmation do not match.'
  } else {
    try {
      adminAuth.validateAdminPassword(body.new_password)
    } catch (validationError) {
      error = validationError.message
    }
  }
  if (error) {
    sendAuthHtml(res, 400, resetPasswordPage({ token, error }))
    return
  }
  let updated = null
  try {
    updated = adminAuth.resetAdminPasswordWithToken(token, body.new_password)
  } catch {
    updated = null
  }
  if (!updated) {
    sendAuthHtml(res, 400, resetPasswordPage({ error: 'This reset link is invalid or has expired.' }))
    return
  }
  loginAttempts.delete(ip)
  sendCookies(res, [clearSessionCookie(req), clearLegacyCookie(req)])
  res.writeHead(302, { Location: '/login?reset=1' })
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
  const appFolders = appFoldersFor(server)
  const folderRef = String(body.app_folder ?? body.folder ?? '').trim()
  let folder = folderRef ? findAppFolder(server, folderRef) : null
  if (folderRef && !folder) {
    throw new ApiError(400, 'invalid_input', `unknown app folder: ${folderRef}; use one from the server app definition`)
  }
  let mountPoint
  if (folder) {
    mountPoint = folder.path
    if (body.mount_point !== undefined && String(body.mount_point).trim() !== '') {
      const requested = validateMountPoint(body.mount_point, { appFolders })
      if (requested !== folder.path) {
        throw new ApiError(400, 'invalid_input', `mount_point must be the app folder path ${folder.path}`)
      }
    }
  } else {
    mountPoint = validateMountPoint(body.mount_point, { appFolders })
    folder = appFolders.find((item) => item.path === mountPoint) || null
  }
  const appFolder = folder?.id || ''
  if (db.prepare('select 1 from volume_mounts where server_id = ? and mount_point = ?').get(server.id, mountPoint)) {
    throw new ApiError(409, 'uniqueness_error', 'this server already has a volume mapped at that mount point')
  }
  const tag = String(body.tag || defaultMountTag(share, subpath)).trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(tag) || tag === 'cjconfig') {
    throw new ApiError(400, 'invalid_input', 'mount tag must match [a-z0-9][a-z0-9_.-]{0,31} and not be cjconfig')
  }
  const readonly = body.readonly === undefined ? (appFolder ? 0 : 1) : !(body.readonly === false)
  let info
  try {
    info = db
      .prepare(
        `insert into share_mounts (server_id, share_id, subpath, mount_point, readonly, mount_tag, app_folder, created)
         values (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(server.id, share.id, subpath, mountPoint, readonly ? 1 : 0, tag, appFolder, now())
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
// Volume folder maps: attach an attached block volume to an app folder
// ---------------------------------------------------------------------------

route('GET', '/admin/volume-mounts', ({ res, url }) => {
  const serverFilter = url.searchParams.get('server')
  let rows = db.prepare('select * from volume_mounts order by id').all()
  if (serverFilter) rows = rows.filter((row) => String(row.server_id) === String(serverFilter))
  send(res, 200, { volume_mounts: rows.map(volumeMountJson), meta: { pagination: null } })
})

route('POST', '/admin/volume-mounts', ({ res, body }) => {
  const server = parseServerId(body.server)
  if (server.status === 'deleting') throw new ApiError(409, 'conflict', 'server is being deleted')
  assertFree('server', server.id)
  const volumeRef = String(body.volume ?? body.volume_id ?? '').trim()
  const volume = db
    .prepare('select * from volumes where (id = ? or lower(name) = lower(?)) and deleted_at is null')
    .get(Number(volumeRef) || 0, volumeRef)
  if (!volume) throw new ApiError(400, 'invalid_input', 'unknown volume')
  if (Number(volume.server_id) !== Number(server.id)) {
    throw new ApiError(409, 'conflict', 'attach the volume to that server before mapping it to an app folder')
  }
  const appFolders = appFoldersFor(server)
  const folderRef = String(body.app_folder ?? body.folder ?? '').trim()
  let folder = folderRef ? findAppFolder(server, folderRef) : null
  if (folderRef && !folder) {
    throw new ApiError(400, 'invalid_input', `unknown app folder: ${folderRef}; use one from the server app definition`)
  }
  let mountPoint
  if (folder) {
    mountPoint = folder.path
    if (body.mount_point !== undefined && String(body.mount_point).trim() !== '') {
      const requested = validateMountPoint(body.mount_point, { appFolders })
      if (requested !== folder.path) {
        throw new ApiError(400, 'invalid_input', `mount_point must be the app folder path ${folder.path}`)
      }
    }
  } else {
    mountPoint = validateMountPoint(body.mount_point, { appFolders })
    folder = appFolders.find((item) => item.path === mountPoint) || null
  }
  const appFolder = folder?.id || ''
  if (db.prepare('select 1 from share_mounts where server_id = ? and mount_point = ?').get(server.id, mountPoint)) {
    throw new ApiError(409, 'uniqueness_error', 'this server already has a share mapped at that mount point')
  }
  if (db.prepare('select 1 from volume_mounts where server_id = ? and mount_point = ?').get(server.id, mountPoint)) {
    throw new ApiError(409, 'uniqueness_error', 'this server already has a volume mapped at that mount point')
  }
  if (db.prepare('select 1 from volume_mounts where volume_id = ?').get(volume.id)) {
    throw new ApiError(409, 'uniqueness_error', 'this volume is already mapped to a folder')
  }
  const readonly = body.readonly === true || body.readonly === 'true'
  let info
  try {
    info = db
      .prepare(
        `insert into volume_mounts (server_id, volume_id, app_folder, mount_point, readonly, created)
         values (?, ?, ?, ?, ?, ?)`
      )
      .run(server.id, volume.id, appFolder, mountPoint, readonly ? 1 : 0, now())
  } catch (error) {
    throw new ApiError(409, 'uniqueness_error', 'this volume or mount point is already mapped')
  }
  const mount = db.prepare('select * from volume_mounts where id = ?').get(Number(info.lastInsertRowid))
  const wasRunning = engine.isRunning(server.id)
  const action = restartForMounts(server, 'add_volume_mount', { mount: mount.id, restart: wasRunning })
  const full = volumeMountsFor(server.id).find((row) => row.id === mount.id) || mount
  send(res, 201, {
    volume_mount: volumeMountJson(full),
    action: actionJson(db.prepare('select * from actions where id = ?').get(action.id)),
    restart_required: !wasRunning,
  })
})

route('DELETE', '/admin/volume-mounts/:id', ({ res, params }) => {
  const mount = db.prepare('select * from volume_mounts where id = ?').get(Number(params.id))
  if (!mount) throw new ApiError(404, 'not_found', 'volume mount not found')
  const server = db.prepare('select * from servers where id = ?').get(mount.server_id)
  assertFree('server', mount.server_id)
  db.prepare('delete from volume_mounts where id = ?').run(mount.id)
  if (!server) {
    res.writeHead(204)
    res.end()
    return
  }
  const wasRunning = engine.isRunning(server.id)
  const action = restartForMounts(server, 'remove_volume_mount', { mount: mount.id, restart: wasRunning })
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

route('GET', '/admin/servers/:id/ssh-keys', ({ res, params }) => {
  const row = serverRow(params.id)
  send(res, 200, {
    ssh_keys: attachedSshKeys(row),
    ssh_public: Boolean(row.ssh_public),
    ssh_port: row.ssh_port,
    host: PUBLIC_IP,
    registered: db
      .prepare('select * from ssh_keys where deleted_at is null order by id')
      .all()
      .map(sshKeyJson),
  })
})

route('POST', '/admin/servers/:id/ssh-keys', async ({ res, params, body }) => {
  serverRow(params.id)
  const key = resolveServerKeyInput(body)
  const result = await changeServerSshKey({ serverId: params.id, keyRow: key, action: 'attach' })
  send(res, 200, result)
})

route('DELETE', '/admin/servers/:id/ssh-keys/:key', async ({ res, params }) => {
  const result = await changeServerSshKey({ serverId: params.id, action: 'detach', identifier: params.key })
  send(res, 200, result)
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
// Tenant custom hostnames (the website's "custom domain" on an app)
//
// A project token can attach a hostname to one of its servers without the
// admin session. The surface is deliberately narrow: a custom domain is always
// Host(<hostname>) -> the server's guest :80, at the root path, so it never
// allocates a new host port or restarts the machine. Hostnames under the
// engine's own edge zone (and the admin cookie domain) are refused: those
// aliases belong to the platform, not to one tenant.
// ---------------------------------------------------------------------------

function customRouteHostname(value) {
  const hostname = validateRouteHostname(String(value || '').trim().replace(/\.$/, ''))
  assertTenantHostname(hostname)
  if (!hostname.includes('.') || isIP(hostname)) {
    throw new ApiError(400, 'invalid_input', 'hostname must be a fully qualified DNS name')
  }
  if (hostWithinDomain(hostname, EDGE_ZONE)) {
    throw new ApiError(400, 'invalid_input', 'that hostname is inside the workspace zone; use a domain you own')
  }
  return hostname
}

route('GET', '/v1/servers/:id/routes', ({ res, params, auth }) => {
  const server = serverRow(params.id, auth)
  const rows = db
    .prepare('select * from server_routes where server_id = ? order by id')
    .all(server.id)
  send(res, 200, { routes: rows.map(routeJson), meta: { pagination: null } })
})

route('POST', '/v1/servers/:id/routes', ({ res, params, body, auth }) => {
  const server = serverRow(params.id, auth, 'operator')
  const hostname = customRouteHostname(body.hostname)
  const existing = db
    .prepare('select * from server_routes where hostname = ? and path_prefix = ?')
    .get(hostname, '/')
  if (existing) {
    // A retried request for the same server is the same route, not a conflict.
    // That makes the website's create call safe to repeat after a timeout.
    if (Number(existing.server_id) === Number(server.id) && Number(existing.target_port) === 80) {
      send(res, 200, { route: routeJson(existing), created: false, restart_required: false })
      return
    }
    throw new ApiError(409, 'uniqueness_error', 'a route with this hostname and path already exists')
  }
  const automatic = db
    .prepare('select 1 from servers where hostname = ? and deleted_at is null')
    .get(hostname)
  if (automatic) {
    throw new ApiError(409, 'uniqueness_error', 'this hostname is already the address of a server')
  }
  const hostPort = allocateRouteHostPort(server, 80)
  const info = db
    .prepare(
      `insert into server_routes (server_id, hostname, path_prefix, target_port, host_port, priority, enabled, created, updated)
       values (?, ?, '/', 80, ?, 1000, 1, ?, ?)`
    )
    .run(server.id, hostname, hostPort, now(), now())
  const route = db.prepare('select * from server_routes where id = ?').get(Number(info.lastInsertRowid))
  syncRoutes()
  send(res, 201, { route: routeJson(route), created: true, restart_required: false })
})

route('DELETE', '/v1/servers/:id/routes/:routeId', ({ res, params, auth }) => {
  const server = serverRow(params.id, auth, 'operator')
  const route = db
    .prepare('select * from server_routes where id = ? and server_id = ?')
    .get(Number(params.routeId) || 0, server.id)
  if (!route) throw new ApiError(404, 'not_found', 'route not found')
  db.prepare('delete from server_routes where id = ?').run(route.id)
  syncRoutes()
  const needsRestart = Number(route.target_port) !== 80 && engine.isRunning(server.id)
  const action = needsRestart ? restartForRoutes(server, 'delete_route', { route: route.id }) : null
  send(res, 200, {
    deleted: true,
    route: routeJson(route),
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

// ---------------------------------------------------------------------------
// API key ↔ server links
//
// A server link is the whole authorization boundary for a user-role key: the
// key reaches the server only while the link exists, and each operation is
// gated separately. Linking is an operator action (session only), never
// something a key can do for itself. Admin-role keys remain operator
// credentials and ignore links.
// ---------------------------------------------------------------------------

function requireSession(req, message) {
  if (!verifySession(req.headers.cookie)) throw new ApiError(403, 'forbidden', message)
}

function linkServerById(id) {
  const value = String(id ?? '').trim()
  const numeric = Number(value)
  const row = db
    .prepare(
      `select * from servers
        where deleted_at is null and (id = ? or lower(name) = lower(?))
        order by case when id = ? then 0 else 1 end
        limit 1`
    )
    .get(Number.isFinite(numeric) ? numeric : 0, value, Number.isFinite(numeric) ? numeric : 0)
  if (!row) throw new ApiError(404, 'not_found', 'server not found')
  return row
}

function linkApiKeyByReference(reference) {
  const value = String(reference ?? '').trim()
  const numeric = Number(value)
  const row = db
    .prepare(
      `select * from api_keys
        where project_id = ? and (id = ? or lower(name) = lower(?))
        order by case when id = ? then 0 when revoked_at is null then 1 else 2 end, id desc
        limit 1`
    )
    .get(PROJECT_ID, Number.isFinite(numeric) ? numeric : 0, value, Number.isFinite(numeric) ? numeric : 0)
  if (!row) throw new ApiError(404, 'not_found', 'api key not found')
  return row
}

function permissionInput(body) {
  let source = body.permissions
  if (source === undefined) {
    const flat = ['read', 'restart', 'shutdown', 'delete'].some((name) => body[name] !== undefined)
    if (flat) source = body
  }
  if (source === undefined) return null
  const truthy = (value) => value === true || value === 1 || value === '1' || value === 'true' || value === 'on'
  if (Array.isArray(source)) {
    const wanted = new Set(source.map((name) => String(name).toLowerCase()))
    return {
      read: wanted.has('read'),
      restart: wanted.has('restart'),
      shutdown: wanted.has('shutdown'),
      delete: wanted.has('delete'),
    }
  }
  if (!source || typeof source !== 'object') {
    throw new ApiError(400, 'invalid_input', 'permissions must be an object or an array')
  }
  return {
    read: truthy(source.read ?? source.can_read),
    restart: truthy(source.restart ?? source.can_restart),
    shutdown: truthy(source.shutdown ?? source.can_shutdown),
    delete: truthy(source.delete ?? source.can_delete),
  }
}

function linkJsonForServer(row) {
  const key = db.prepare('select * from api_keys where id = ?').get(row.api_key_id)
  if (!key) return null
  return {
    ...apiKeyJson(key),
    permissions: {
      read: Boolean(row.can_read),
      restart: Boolean(row.can_restart),
      shutdown: Boolean(row.can_shutdown),
      delete: Boolean(row.can_delete),
    },
  }
}

function serverLinksForApiKey(apiKeyId) {
  return db
    .prepare(
      `select l.*, s.name, s.hostname, s.status
         from api_key_servers l
         join servers s on s.id = l.server_id and s.deleted_at is null
        where l.api_key_id = ?
        order by s.id`
    )
    .all(Number(apiKeyId))
}

function saveServerApiKeyLink({ req, res, body, server, apiKey, statusOnCreate = 201 }) {
  requireSession(req, 'API keys can only be linked to servers from an admin browser session')
  if (apiKey.revoked_at) throw new ApiError(409, 'conflict', 'a revoked API key cannot be linked')
  const permissions = permissionInput(body) || { read: true, restart: false, shutdown: false, delete: false }
  // A read-only key can never mutate, whatever a link says. Keep the stored
  // grant honest so the console does not advertise operations the scope blocks.
  if (apiKey.scope === 'read') permissions.restart = permissions.shutdown = permissions.delete = false
  const existing = db
    .prepare('select 1 from api_key_servers where api_key_id = ? and server_id = ?')
    .get(apiKey.id, server.id)
  linkServerToApiKey(apiKey.id, server.id, permissions)
  send(res, existing ? 200 : statusOnCreate, {
    api_key: apiKeyJson(apiKey),
    server: { id: server.id, name: server.name, hostname: server.hostname },
    permissions,
  })
}

route('GET', '/admin/servers/:id/api-keys', ({ res, params }) => {
  const server = linkServerById(params.id)
  const rows = db
    .prepare('select * from api_key_servers where server_id = ? order by api_key_id')
    .all(server.id)
  send(res, 200, {
    server: { id: server.id, name: server.name, hostname: server.hostname },
    api_keys: rows.map(linkJsonForServer).filter(Boolean),
  })
})

route('POST', '/admin/servers/:id/api-keys', ({ req, res, body, params }) => {
  const server = linkServerById(params.id)
  const reference = body.api_key_id ?? body.key_id ?? body.api_key ?? body.key
  if (reference === undefined || reference === null || String(reference).trim() === '') {
    throw new ApiError(400, 'invalid_input', 'api_key_id is required')
  }
  const apiKey = linkApiKeyByReference(reference)
  saveServerApiKeyLink({ req, res, body, server, apiKey })
})

route('PUT', '/admin/servers/:id/api-keys/:keyId', ({ req, res, body, params }) => {
  const server = linkServerById(params.id)
  const apiKey = linkApiKeyByReference(params.keyId)
  saveServerApiKeyLink({ req, res, body, server, apiKey, statusOnCreate: 200 })
})

route('DELETE', '/admin/servers/:id/api-keys/:keyId', ({ req, res, params }) => {
  requireSession(req, 'API keys can only be unlinked from servers from an admin browser session')
  const server = linkServerById(params.id)
  const apiKey = linkApiKeyByReference(params.keyId)
  const changes = unlinkServerFromApiKey(apiKey.id, server.id)
  if (!changes) throw new ApiError(404, 'not_found', 'api key is not linked to this server')
  send(res, 200, { deleted: true, server_id: server.id, api_key_id: apiKey.id })
})

route('GET', '/admin/api-keys/:id/servers', ({ res, params }) => {
  const apiKey = linkApiKeyByReference(params.id)
  send(res, 200, { api_key: apiKeyJson(apiKey), servers: serverLinksForApiKey(apiKey.id).map(serverLinkJson) })
})

route('POST', '/admin/api-keys/:id/servers', ({ req, res, body, params }) => {
  const apiKey = linkApiKeyByReference(params.id)
  const reference = body.server_id ?? body.server ?? body.serverId
  if (reference === undefined || reference === null || String(reference).trim() === '') {
    throw new ApiError(400, 'invalid_input', 'server_id is required')
  }
  const server = linkServerById(reference)
  saveServerApiKeyLink({ req, res, body, server, apiKey })
})

route('PUT', '/admin/api-keys/:id/servers/:serverId', ({ req, res, body, params }) => {
  const apiKey = linkApiKeyByReference(params.id)
  const server = linkServerById(params.serverId)
  saveServerApiKeyLink({ req, res, body, server, apiKey, statusOnCreate: 200 })
})

route('DELETE', '/admin/api-keys/:id/servers/:serverId', ({ req, res, params }) => {
  requireSession(req, 'API keys can only be unlinked from servers from an admin browser session')
  const apiKey = linkApiKeyByReference(params.id)
  const server = linkServerById(params.serverId)
  const changes = unlinkServerFromApiKey(apiKey.id, server.id)
  if (!changes) throw new ApiError(404, 'not_found', 'api key is not linked to this server')
  send(res, 200, { deleted: true, server_id: server.id, api_key_id: apiKey.id })
})

route('GET', '/admin/verify', ({ req, res }) => {
  // Traefik forwardAuth: 200 lets the request through, 401 is the login wall.
  if (!verifySession(req.headers.cookie)) {
    fail(res, 401, 'unauthorized', 'admin session required')
    return
  }
  send(res, 200, { ok: true })
})

// Model Context Protocol: a stateless Streamable HTTP endpoint for DSH and
// other MCP clients. The bearer token is the same credential the public API
// accepts; tools call that API with it.
route('POST', '/api/mcp', async ({ req, res, body, auth }) => {
  const answer = await handleMcpPayload(body, {
    auth,
    version: VERSION,
    callApi: (request) => callLocalApi(request, req.headers.authorization),
  })
  if (answer.body === null) {
    res.writeHead(202)
    res.end()
    return
  }
  send(res, answer.status, answer.body)
})

// No server-initiated SSE stream and no sessions: 405 tells the client so.
for (const method of ['GET', 'DELETE']) {
  route(method, '/api/mcp', ({ res }) => {
    res.writeHead(405, { Allow: 'POST' })
    res.end()
  })
}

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
    mcp: `https://${HOST}/api/mcp`,
    auth: {
      schemes: ['bearer'],
      scopes: ['read', 'write'],
      roles: ['user', 'admin'],
      ownership:
        'user-role API keys see only servers and volumes they created; the installation token and admin-role keys see all',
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
  // Fetch Metadata is set by the browser itself and is the most reliable
  // signal when an edge/proxy does not pass Host/Origin through unchanged.
  // Cross-site form posts report "cross-site", never "same-origin".
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase()
  if (fetchSite === 'same-origin' || fetchSite === 'none') return true
  const origin = req.headers.origin
  if (!origin) return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false
  const originHost = parsed.host.toLowerCase().replace(/\.$/, '')
  const candidates = [req.headers.host, req.headers['x-forwarded-host'], HOST]
  for (const value of candidates) {
    const raw = String(value || '').split(',')[0].trim()
    if (!raw) continue
    try {
      const candidate = new URL(`${parsed.protocol}//${raw}`)
      if (candidate.host.toLowerCase().replace(/\.$/, '') === originHost) return true
    } catch {}
    if (raw.toLowerCase().replace(/\.$/, '') === originHost) return true
  }
  // The admin surface is pinned to CJ_CLOUD_HOST. Accept its origin even if
  // an edge/proxy did not forward the browser's Host header verbatim.
  if (parsed.hostname.toLowerCase().replace(/\.$/, '') === HOST.toLowerCase()) return true
  console.warn(
    '[security] cross-origin admin request rejected:',
    JSON.stringify({
      origin,
      host: req.headers.host || '',
      forwardedHost: req.headers['x-forwarded-host'] || '',
      configuredHost: HOST,
    })
  )
  return false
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

  let auth = null
  if (url.pathname === '/api/mcp') {
    auth = authenticateRequest(req.headers.authorization)
    if (!auth) {
      fail(res, 401, 'unauthorized', 'unable to authenticate')
      return
    }
  }

  if (
    url.pathname.startsWith('/v1/') &&
    url.pathname !== '/v1/meta' &&
    !url.pathname.startsWith('/v1/public/')
  ) {
    auth = authenticateRequest(req.headers.authorization)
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
    await entry.handler({ req, res, params, url, body, auth })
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
