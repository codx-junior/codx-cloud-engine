// Admin password recovery: the emailed single-use link and the host-side
// break-glass script both clear the password and authenticator so the next
// sign-in enrolls a fresh TOTP secret.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { totpCode } from '../lib/totp.mjs'
import { completeFirstLogin, firstLogin, sessionCookieFrom, totpSecretFrom } from './helpers/admin.mjs'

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
    CJ_CLOUD_TOKEN: 'cj_admin_reset_test_token',
    CJ_NETDATA_URL: 'http://127.0.0.1:1',
    CJ_TRAFFIC_COLLECT: '0',
    CJ_GEOIP_DB: path.join(dataDir, 'missing-geoip.mmdb'),
    CJ_NETDATA_TIMEOUT_MS: '200',
    CJ_ADMIN_EMAIL: 'gustavo.brian@gmail.com',
    CJ_GMAIL_CLIENT_ID: 'test-client-id',
    CJ_GMAIL_CLIENT_SECRET: 'test-client-secret',
    CJ_GMAIL_REFRESH_TOKEN: 'test-refresh-token',
  }
}

async function startFakeGmail(t) {
  const messages = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'fake-access-token', expires_in: 3600, token_type: 'Bearer' }))
      return
    }
    if (req.url === '/send') {
      let payload = {}
      try {
        payload = JSON.parse(body || '{}')
      } catch {}
      messages.push(payload)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: `message-${messages.length}` }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return {
    messages,
    base: `http://127.0.0.1:${server.address().port}`,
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

test('emailed reset link sets a new password, clears TOTP and is single-use', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-admin-reset-email-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const gmail = await startFakeGmail(t)
  const { base, child } = await startServer(t, dataDir, {
    CJ_GMAIL_TOKEN_URL: `${gmail.base}/token`,
    CJ_GMAIL_API_URL: `${gmail.base}/send`,
  })
  const { cookie: oldCookie, secret: oldSecret, newPassword: oldChangedPassword } = await completeFirstLogin(base, {
    password: 'test-admin-password',
  })
  assert.equal((await fetch(`${base}/dashboard`, { headers: { Cookie: oldCookie } })).status, 200)

  const aliasLogin = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: 'gustavo.brian@gmail.com',
      password: oldChangedPassword,
      code: totpCode(oldSecret),
      next: '/dashboard',
    }).toString(),
  })
  assert.equal(aliasLogin.status, 302)
  assert.equal(aliasLogin.headers.get('location'), '/dashboard')

  const loginPage = await (await fetch(`${base}/login`)).text()
  assert.match(loginPage, /href="\/forgot-password"/)
  const forgotPage = await (await fetch(`${base}/forgot-password`)).text()
  assert.match(forgotPage, /name="email"/)

  const postForgot = (email) =>
    fetch(`${base}/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email }).toString(),
    })

  const wrongEmail = await postForgot('someone-else@example.test')
  assert.equal(wrongEmail.status, 200)
  assert.match(await wrongEmail.text(), /If that address matches/)
  assert.equal(gmail.messages.length, 0, 'an unknown address must not trigger mail')

  const sent = await postForgot('gustavo.brian@gmail.com')
  assert.equal(sent.status, 200)
  assert.equal(gmail.messages.length, 1)
  const raw = Buffer.from(gmail.messages[0].raw, 'base64url').toString('utf8')
  const [headers, encodedBody] = raw.split(/\r\n\r\n/)
  assert.match(headers, /^From: gustavo\.brian@gmail\.com/m)
  assert.match(headers, /^To: gustavo\.brian@gmail\.com/m)
  const body = Buffer.from(encodedBody.replace(/\s+/g, ''), 'base64').toString('utf8')
  const link = body.match(/https:\/\/cloud\.example\.test\/reset-password\?token=([A-Za-z0-9_-]+)/)
  assert.ok(link, 'reset email must contain the public reset URL')
  const token = link[1]

  const resetPage = await fetch(`${base}/reset-password?token=${encodeURIComponent(token)}`)
  assert.equal(resetPage.status, 200)
  assert.match(await resetPage.text(), /name="new_password"/)

  const postReset = (fields) =>
    fetch(`${base}/reset-password`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    })

  const mismatch = await postReset({
    token,
    new_password: 'recovered-admin-password-456',
    confirm_password: 'something-else',
  })
  assert.equal(mismatch.status, 400)
  // A typo must not consume the single-use token.
  const reset = await postReset({
    token,
    new_password: 'recovered-admin-password-456',
    confirm_password: 'recovered-admin-password-456',
  })
  assert.equal(reset.status, 302)
  assert.equal(reset.headers.get('location'), '/login?reset=1')

  // The old session is dead and the link cannot be reused.
  const oldSession = await fetch(`${base}/dashboard`, {
    redirect: 'manual',
    headers: { Cookie: oldCookie },
  })
  assert.equal(oldSession.status, 302)
  assert.match(oldSession.headers.get('location') || '', /^\/login/)
  assert.equal((await fetch(`${base}/reset-password?token=${encodeURIComponent(token)}`)).status, 400)
  assert.equal(
    (
      await postReset({
        token,
        new_password: 'another-recovered-password-789',
        confirm_password: 'another-recovered-password-789',
      })
    ).status,
    400
  )

  const row = new DatabaseSync(path.join(dataDir, 'cloud.db'))
    .prepare('select * from admin_account where id = 1')
    .get()
  assert.equal(row.totp_enabled, 0)
  assert.equal(row.totp_secret, null)
  assert.equal(row.password_changed, 1)

  // The old password is rejected. The new one enters the TOTP enrollment step.
  const oldPassword = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: 'admin',
      password: 'new-admin-password-123',
      next: '/dashboard',
    }).toString(),
  })
  assert.match(oldPassword.headers.get('location') || '', /^\/login\?error=1/)

  const recovered = await firstLogin(base, {
    username: 'admin',
    password: 'recovered-admin-password-456',
  })
  assert.equal(recovered.response.status, 302)
  assert.equal(recovered.response.headers.get('location'), '/setup')
  const totpPage = await fetch(`${base}/setup`, { headers: { Cookie: recovered.cookie } })
  assert.equal(totpPage.status, 200)
  const totpHtml = await totpPage.text()
  assert.doesNotMatch(totpHtml, /name="new_password"/)
  const secret = totpSecretFrom(totpHtml)
  const enrolled = await fetch(`${base}/setup/2fa`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: recovered.cookie,
    },
    body: new URLSearchParams({ code: totpCode(secret) }).toString(),
  })
  assert.equal(enrolled.status, 302)
  assert.equal(enrolled.headers.get('location'), '/dashboard')
  const freshCookie = sessionCookieFrom(enrolled)
  assert.equal((await fetch(`${base}/dashboard`, { headers: { Cookie: freshCookie } })).status, 200)
  await stop(child)
})

test('host recovery script resets the password without email', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-admin-reset-script-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const first = await startServer(t, dataDir)
  await completeFirstLogin(first.base, { password: 'test-admin-password' })
  await stop(first.child)

  const result = spawnSync(
    process.execPath,
    ['scripts/admin-reset-password.mjs', '--password', 'cli-recovery-password-789'],
    {
      cwd: CLOUD,
      env: { ...baseEnv(dataDir, 65520, 65521, 65522) },
      encoding: 'utf8',
      timeout: 60000,
    }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Admin password reset/)
  assert.match(result.stdout, /2FA:\s+cleared/)

  const second = await startServer(t, dataDir)
  const login = await firstLogin(second.base, {
    username: 'admin',
    password: 'cli-recovery-password-789',
  })
  assert.equal(login.response.status, 302)
  assert.equal(login.response.headers.get('location'), '/setup')
  await stop(second.child)
})
