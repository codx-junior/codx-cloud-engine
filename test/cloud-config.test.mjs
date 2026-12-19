// Configuration boundaries that are easy to regress: required secrets, the
// admin cookie scope, and legacy parent-domain cookie cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
    CJ_CLOUD_TOKEN: 'cj_config_test_token',
    CJ_NETDATA_URL: 'http://127.0.0.1:1',
    CJ_TRAFFIC_COLLECT: '0',
    CJ_GEOIP_DB: path.join(dataDir, 'missing-geoip.mmdb'),
    CJ_NETDATA_TIMEOUT_MS: '200',
  }
}

test('the service refuses to start without CJ_SESSION_SECRET', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-secret-'))
  const env = baseEnv(dataDir, 65530, 65531, 65532)
  delete env.CJ_SESSION_SECRET
  const result = spawnSync(process.execPath, ['server.mjs'], {
    cwd: CLOUD,
    env,
    encoding: 'utf8',
    timeout: 60000,
  })
  fs.rmSync(dataDir, { recursive: true, force: true })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /CJ_SESSION_SECRET is required/)
})

test('a parent-domain cookie setting is narrowed and the legacy cookie is cleared', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-cookie-'))
  const port = await freePort()
  const localPort = await freePort()
  const denyPort = await freePort()
  const logs = []
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: CLOUD,
    env: { ...baseEnv(dataDir, port, localPort, denyPort), CJ_COOKIE_DOMAIN: '.example.test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/healthz`)

  const login = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=admin&password=test-admin-password&next=%2Fdashboard',
  })
  assert.equal(login.status, 302)
  const cookies = login.headers.get('set-cookie') || ''
  assert.match(cookies, /Domain=cloud\.example\.test/)
  assert.match(cookies, /Max-Age=0[^,]*Domain=example\.test|Domain=example\.test[^,]*Max-Age=0/)
  assert.match(logs.join(''), /CJ_COOKIE_DOMAIN covers the tenant zone/)
})
