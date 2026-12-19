// The admin console security flow, end to end: a .env bootstrap user/password
// only grants a setup session; the first login must replace the password and
// test-and-save a TOTP authenticator from the setup QR; afterwards both are
// required. Changing the .env pair resets the account to that setup flow.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { totpCode } from '../lib/totp.mjs'
import { completeFirstLogin, sessionCookieFrom, totpSecretFrom } from './helpers/admin.mjs'

const CLOUD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return response
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`server did not answer at ${url}`)
}

function baseEnv(dataDir, port, localPort, denyPort) {
  return {
    ...process.env,
    CJ_CLOUD_DATA: dataDir,
    CJ_APP_REPOS: 'off',
    CJ_APP_OFFICIAL_REPO: path.join(CLOUD, 'test', 'fixtures', 'apps-repo'),
    CJ_CLOUD_BIND: '127.0.0.1',
    CJ_CLOUD_PORT: String(port),
    CJ_CLOUD_LOCAL_PORT: String(localPort),
    CJ_CLOUD_DENY_PORT: String(denyPort),
    CJ_CLOUD_TRAEFIK_ROUTES: path.join(dataDir, 'cj-cloud.yaml'),
    CJ_CLOUD_PUBLIC_IP: '203.0.113.10',
    CJ_CLOUD_EDGE_ZONE: 'vm.example.test',
    CJ_CLOUD_HOST: 'cloud.example.test',
    CJ_TRAEFIK_HOST: 'traefik.cloud.example.test',
    CJ_COOKIE_DOMAIN: 'cloud.example.test',
    CJ_ADMIN_USER: 'admin',
    CJ_ADMIN_PASSWORD: 'test-admin-password',
    CJ_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
    CJ_CLOUD_TOKEN: 'cj_admin_auth_test_token',
    CJ_NETDATA_URL: 'http://127.0.0.1:1',
    CJ_TRAFFIC_COLLECT: '0',
    CJ_GEOIP_DB: path.join(dataDir, 'missing-geoip.mmdb'),
    CJ_NETDATA_TIMEOUT_MS: '200',
  }
}

async function startServer(t, dataDir, overrides = {}) {
  const port = await freePort()
  const localPort = await freePort()
  const denyPort = await freePort()
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: CLOUD,
    env: { ...baseEnv(dataDir, port, localPort, denyPort), ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const logs = []
  child.stdout.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr.on('data', (chunk) => logs.push(String(chunk)))
  t.after(async () => {
    child.kill('SIGTERM')
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  })
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/healthz`)
  return { base, child, logs }
}

async function stop(child) {
  child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function loginForm(base, fields) {
  return fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })
}

test('first login requires a password change and tested TOTP setup, then both credentials', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-admin-auth-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const { base } = await startServer(t, dataDir)

  // First login only asks for the bootstrap user/password; the code field
  // appears after the password change and TOTP enrollment are complete.
  const firstLoginPage = await (await fetch(`${base}/login`)).text()
  assert.doesNotMatch(firstLoginPage, /name="code"/)
  assert.match(firstLoginPage, /name="username"/)
  assert.match(firstLoginPage, /name="password"/)

  const crossOrigin = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://evil.example.test',
    },
    body: new URLSearchParams({
      username: 'admin',
      password: 'test-admin-password',
      next: '/dashboard',
    }).toString(),
  })
  assert.equal(crossOrigin.status, 403)
  assert.match(await crossOrigin.text(), /Cross-origin request rejected/)
  const configuredOrigin = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://cloud.example.test',
    },
    body: new URLSearchParams({
      username: 'admin',
      password: 'test-admin-password',
      next: '/dashboard',
    }).toString(),
  })
  assert.equal(configuredOrigin.status, 302)
  assert.equal(configuredOrigin.headers.get('location'), '/setup')

  const badUser = await loginForm(base, { username: 'root', password: 'test-admin-password', next: '/dashboard' })
  assert.equal(badUser.status, 302)
  assert.match(badUser.headers.get('location'), /^\/login\?error=1/)
  assert.equal(badUser.headers.get('set-cookie'), null)

  const wrongPassword = await loginForm(base, { username: 'admin', password: 'not-the-password', next: '/dashboard' })
  assert.match(wrongPassword.headers.get('location'), /^\/login\?error=1/)

  const bootstrap = await loginForm(base, { username: 'admin', password: 'test-admin-password', next: '/dashboard' })
  assert.equal(bootstrap.status, 302)
  assert.equal(bootstrap.headers.get('location'), '/setup')
  const setupCookie = sessionCookieFrom(bootstrap)

  // A setup session cannot reach the operator console or admin APIs.
  const lockedDashboard = await fetch(`${base}/dashboard`, { redirect: 'manual', headers: { Cookie: setupCookie } })
  assert.equal(lockedDashboard.status, 302)
  assert.equal(lockedDashboard.headers.get('location'), '/setup')
  const lockedAdmin = await fetch(`${base}/admin/api-keys`, { headers: { Cookie: setupCookie } })
  assert.equal(lockedAdmin.status, 401)

  const stepOne = await (await fetch(`${base}/setup`, { headers: { Cookie: setupCookie } })).text()
  assert.match(stepOne, /name="current_password"/)
  assert.match(stepOne, /name="new_password"/)
  assert.doesNotMatch(stepOne, /id="totp-secret"/)

  const wrongCurrent = await fetch(`${base}/setup/password`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: setupCookie },
    body: new URLSearchParams({
      current_password: 'wrong-current-password',
      new_password: 'new-admin-password-123',
      confirm_password: 'new-admin-password-123',
    }).toString(),
  })
  assert.equal(wrongCurrent.status, 400)
  assert.match(await wrongCurrent.text(), /current password is incorrect/)

  const samePassword = await fetch(`${base}/setup/password`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: setupCookie },
    body: new URLSearchParams({
      current_password: 'test-admin-password',
      new_password: 'test-admin-password',
      confirm_password: 'test-admin-password',
    }).toString(),
  })
  assert.equal(samePassword.status, 400)

  const changed = await fetch(`${base}/setup/password`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: setupCookie },
    body: new URLSearchParams({
      current_password: 'test-admin-password',
      new_password: 'new-admin-password-123',
      confirm_password: 'new-admin-password-123',
    }).toString(),
  })
  assert.equal(changed.status, 302)
  assert.equal(changed.headers.get('location'), '/setup')
  const pwCookie = sessionCookieFrom(changed)

  // The password change rotated the session key; the old setup cookie is dead.
  const oldCookie = await fetch(`${base}/setup`, { redirect: 'manual', headers: { Cookie: setupCookie } })
  assert.equal(oldCookie.status, 302)
  assert.equal(oldCookie.headers.get('location'), '/login')

  const totpPage = await fetch(`${base}/setup`, { headers: { Cookie: pwCookie } })
  assert.equal(totpPage.status, 200)
  const totpHtml = await totpPage.text()
  assert.match(totpHtml, /<svg[^>]+role="img"/)
  const secret = totpSecretFrom(totpHtml)

  const wrongCode = await fetch(`${base}/setup/2fa`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: pwCookie },
    body: new URLSearchParams({ code: '000000' }).toString(),
  })
  assert.equal(wrongCode.status, 400)
  const afterWrong = await (await fetch(`${base}/setup`, { headers: { Cookie: pwCookie } })).text()
  assert.match(afterWrong, new RegExp(`id="totp-secret">${secret}<`), 'a rejected code must not save/rotate the secret')
  const rowAfterWrong = new DatabaseSync(path.join(dataDir, 'cloud.db')).prepare('select * from admin_account where id = 1').get()
  assert.equal(rowAfterWrong.totp_enabled, 0)

  const saved = await fetch(`${base}/setup/2fa`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: pwCookie },
    body: new URLSearchParams({ code: totpCode(secret) }).toString(),
  })
  assert.equal(saved.status, 302)
  assert.equal(saved.headers.get('location'), '/dashboard')
  const fullCookie = sessionCookieFrom(saved)

  const dashboard = await fetch(`${base}/dashboard`, { headers: { Cookie: fullCookie } })
  assert.equal(dashboard.status, 200)

  const configuredLoginPage = await (await fetch(`${base}/login`)).text()
  assert.match(configuredLoginPage, /name="code"[^>]*required/)

  // Subsequent logins require the new password plus a current TOTP code.
  const oldBootstrap = await loginForm(base, { username: 'admin', password: 'test-admin-password', next: '/dashboard' })
  assert.match(oldBootstrap.headers.get('location'), /^\/login\?error=1/)

  const noCode = await loginForm(base, { username: 'admin', password: 'new-admin-password-123', next: '/dashboard' })
  assert.match(noCode.headers.get('location'), /^\/login\?error=1/)

  const badCode = await loginForm(base, {
    username: 'admin',
    password: 'new-admin-password-123',
    code: '000000',
    next: '/dashboard',
  })
  assert.match(badCode.headers.get('location'), /^\/login\?error=1/)

  const fullLogin = await loginForm(base, {
    username: 'admin',
    password: 'new-admin-password-123',
    code: totpCode(secret),
    next: '/dashboard',
  })
  assert.equal(fullLogin.status, 302)
  assert.equal(fullLogin.headers.get('location'), '/dashboard')
  const freshCookie = sessionCookieFrom(fullLogin)
  assert.equal((await fetch(`${base}/dashboard`, { headers: { Cookie: freshCookie } })).status, 200)
})

test('changing the .env admin credentials resets the account to first-login setup', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-admin-reset-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const first = await startServer(t, dataDir)
  const { secret } = await completeFirstLogin(first.base, { password: 'test-admin-password' })
  assert.ok(secret)
  await stop(first.child)

  // The account is now configured with the changed password and 2FA. Booting
  // with the same .env keeps it that way.
  const sameEnv = await startServer(t, dataDir)
  const stillRequiresTotp = await loginForm(sameEnv.base, {
    username: 'admin',
    password: 'new-admin-password-123',
    next: '/dashboard',
  })
  assert.match(stillRequiresTotp.headers.get('location'), /^\/login\?error=1/)
  await stop(sameEnv.child)

  // Changing CJ_ADMIN_PASSWORD resets credentials and disables TOTP, forcing
  // the password change + enrollment flow again with the new bootstrap pair.
  const reset = await startServer(t, dataDir, { CJ_ADMIN_PASSWORD: 'rotated-bootstrap-password' })
  const oldChangedPassword = await loginForm(reset.base, {
    username: 'admin',
    password: 'new-admin-password-123',
    next: '/dashboard',
  })
  assert.match(oldChangedPassword.headers.get('location'), /^\/login\?error=1/)
  const bootstrap = await loginForm(reset.base, {
    username: 'admin',
    password: 'rotated-bootstrap-password',
    next: '/dashboard',
  })
  assert.equal(bootstrap.status, 302)
  assert.equal(bootstrap.headers.get('location'), '/setup')
  const forDatabase = new DatabaseSync(path.join(dataDir, 'cloud.db')).prepare('select * from admin_account where id = 1').get()
  assert.equal(forDatabase.password_changed, 0)
  assert.equal(forDatabase.totp_enabled, 0)
  assert.equal(forDatabase.totp_secret, null)
})

test('the service refuses to start without CJ_ADMIN_USER', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-admin-user-'))
  const env = baseEnv(dataDir, 65520, 65521, 65522)
  delete env.CJ_ADMIN_USER
  const result = spawnSync(process.execPath, ['server.mjs'], {
    cwd: CLOUD,
    env,
    encoding: 'utf8',
    timeout: 60000,
  })
  fs.rmSync(dataDir, { recursive: true, force: true })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /CJ_ADMIN_USER is required/)
})
