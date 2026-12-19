// The console's public contract: every dashboard section is a real path, the
// assets load behind the session, and the monitoring API answers with the
// shapes the SPA expects. This boots the real server against a temporary data
// directory, so it covers the router and the auth wall together.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { completeFirstLogin } from './helpers/admin.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLOUD = ROOT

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

test('dashboard sections, console assets and monitoring API are routed', { timeout: 120000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-routes-'))
  const port = await freePort()
  const localPort = await freePort()
  const denyPort = await freePort()
  const logs = []
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: CLOUD,
    env: {
      ...process.env,
      CJ_CLOUD_DATA: dataDir,
      CJ_APP_REPOS: 'off',
      CJ_APP_OFFICIAL_REPO: path.join(ROOT, 'test', 'fixtures', 'apps-repo'),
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
      CJ_TRAEFIK_DASHBOARD_URL: 'https://traefik.cloud.example.test/dashboard/',
      CJ_HOST_SHARES_ROOTS: path.join(dataDir, 'shares'),
      CJ_ADMIN_USER: 'admin',
      CJ_ADMIN_PASSWORD: 'test-admin-password',
      CJ_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
      CJ_CLOUD_TOKEN: 'cj_test_token',
      CJ_NETDATA_URL: 'http://127.0.0.1:1',
      CJ_TRAFFIC_COLLECT: '0',
      CJ_CANARY_COLLECT: '0',
      CJ_CANARY_ENABLED: '0',
      CJ_CANARY_CALLBACK_HOST: '',
      CJ_CANARY_COLLECTOR_URL: '',
      CJ_CANARY_SIGNING_SECRET_FILE: path.join(dataDir, 'canary-signing.secret'),
      CJ_CANARY_ADMIN_TOKEN_FILE: path.join(dataDir, 'canary-admin.token'),
      CJ_GEOIP_DB: path.join(dataDir, 'missing-geoip.mmdb'),
      CJ_NETDATA_TIMEOUT_MS: '200',
    },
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

  const anonymous = await fetch(`${base}/dashboard/servers`, { redirect: 'manual' })
  assert.equal(anonymous.status, 302)
  assert.match(anonymous.headers.get('location') || '', /^\/login\?next=%2Fdashboard%2Fservers$/)

  const loginPage = await (await fetch(`${base}/login?next=/dashboard/servers`)).text()
  assert.match(loginPage, /name="next" value="\/dashboard\/servers"/)

  const { cookie } = await completeFirstLogin(base, {
    password: 'test-admin-password',
    next: '/dashboard/servers',
  })
  assert.match(cookie, /^cj_admin=/)

  const withSession = (url, options = {}) => fetch(url, { ...options, headers: { Cookie: cookie, ...(options.headers || {}) } })

  for (const section of ['/dashboard', '/dashboard/servers', '/dashboard/apps', '/dashboard/ssh-keys', '/dashboard/server-types', '/dashboard/templates', '/dashboard/volumes', '/dashboard/shares', '/dashboard/analytics', '/dashboard/security', '/dashboard/canary', '/dashboard/docs', '/dashboard/actions', '/dashboard/api-keys', '/dashboard/traefik', '/dashboard/nope']) {
    const response = await withSession(`${base}${section}`)
    assert.equal(response.status, 200, section)
    const body = await response.text()
    assert.match(body, /id="view"/, section)
    assert.match(body, /\/console\/app\.js/, section)
    assert.match(body, /\/console\/favicon\.svg/, section)
  }

  const shell = await (await withSession(`${base}/dashboard/server-types`)).text()
  assert.match(shell, /data-nav="server-types"/)
  assert.match(shell, /data-nav="apps"/)
  assert.match(shell, /data-nav="analytics"/)
  assert.match(shell, /data-nav="security"/)
  assert.match(shell, /data-nav="canary"/)
  assert.match(shell, /data-nav="ssh-keys"/)
  // The SSH console advertises its copy-on-select feedback in the header.
  assert.match(shell, /id="terminalCopied"[^>]*role="status"/)

  const app = await withSession(`${base}/console/app.js`)
  assert.equal(app.status, 200)
  assert.match(app.headers.get('content-type') || '', /text\/javascript/)
  const appSource = await app.text()
  assert.match(appSource, /\/dashboard\/servers\/\$\{/)
  assert.match(appSource, /admin\/monitoring\/overview/)
  assert.match(appSource, /admin\/api-keys/)
  assert.match(appSource, /function renderServerApiKeys/)
  assert.match(appSource, /data-api-key-expand/)
  assert.match(appSource, /data-server-key-perm/)
  assert.match(appSource, /serverApiKeyForm/)
  assert.match(appSource, /key-servers-toggle/)
  assert.match(appSource, /function renderSshKeys/)
  assert.match(appSource, /data-ssh-key-delete/)
  assert.match(appSource, /function renderServerSshKeys/)
  assert.match(appSource, /\/admin\/servers\/\$\{encodeURIComponent\(id\)\}\/ssh-keys/)
  assert.match(appSource, /admin\/templates/)
  assert.match(appSource, /admin\/app-deployments/)
  assert.match(appSource, /admin\/apps/)
  assert.match(appSource, /data-app-new/)
  assert.match(appSource, /data-app-edit/)
  assert.match(appSource, /data-app-delete/)
  assert.match(appSource, /id="appCatalogSync"/)
  assert.match(appSource, /data-app-sync/)
  assert.match(appSource, /data-app-filter="q"/)
  assert.match(appSource, /data-app-filter="tag"/)
  assert.match(appSource, /function filterApps/)
  assert.match(appSource, /function syncAppRepos/)
  assert.match(appSource, /admin\/analytics\/traffic/)
  assert.match(appSource, /world-map\.js/)
  assert.match(appSource, /admin\/security\/rules/)
  assert.match(appSource, /admin\/canary/)
  assert.match(appSource, /function renderCanary/)
  assert.match(appSource, /data-canary-collect/)
  assert.match(appSource, /admin\/canary\/responses/)
  assert.match(appSource, /id="canaryResponseForm"/)
  assert.match(appSource, /id="canaryModeHelp"/)
  assert.match(appSource, /function canaryModeSummary/)
  assert.match(appSource, /callbacks are not recorded/)
  // Selecting terminal output copies it and flashes the badge.
  assert.match(appSource, /onSelectionChange/)
  assert.match(appSource, /copyTerminalSelection/)
  assert.match(appSource, /flashTerminalCopied/)
  assert.match(appSource, /writeClipboardText/)

  const anonymousAsset = await fetch(`${base}/console/app.js`)
  assert.equal(anonymousAsset.status, 401)

  const mapAsset = await withSession(`${base}/console/world-map.js`)
  assert.equal(mapAsset.status, 200)
  assert.match(await mapAsset.text(), /WORLD_PATHS/)
  assert.equal((await fetch(`${base}/console/world-map.js`)).status, 401)

  // These are the only public console assets: /docs and /login show the logo and
  // favicon without a session, and a social crawler fetches the Open Graph card
  // with no cookie. app.js stays gated (asserted above).
  for (const [asset, type] of [
    ['/console/logo.svg', /image\/svg\+xml/],
    ['/console/favicon.svg', /image\/svg\+xml/],
    ['/console/favicon-32.png', /image\/png/],
    ['/console/social-card.png', /image\/png/],
    ['/console/social_card_2.jpeg', /image\/jpeg/],
  ]) {
    const response = await fetch(`${base}${asset}`)
    assert.equal(response.status, 200, asset)
    assert.match(response.headers.get('content-type') || '', type, asset)
  }
  const logoSvg = await (await fetch(`${base}/console/logo.svg`)).text()
  assert.match(logoSvg, /Cloud Within/)
  const socialCard = Buffer.from(await (await fetch(`${base}/console/social-card.png`)).arrayBuffer())
  assert.equal(socialCard.readUInt32BE(16), 1200, 'social card width')
  assert.equal(socialCard.readUInt32BE(20), 630, 'social card height')
  const loginHtml = await (await fetch(`${base}/login`)).text()
  assert.match(loginHtml, /name="robots" content="noindex/)
  assert.match(loginHtml, /src="\/console\/logo\.svg"/)
  assert.match(loginHtml, /href="\/console\/favicon\.svg"/)

  // xterm.js is served from node_modules behind the session; the SPA imports
  // these exact paths, so a missing dependency must show up here.
  for (const [asset, type] of [
    ['/console/vendor/xterm.mjs', /text\/javascript/],
    ['/console/vendor/addon-fit.mjs', /text\/javascript/],
    ['/console/vendor/xterm.css', /text\/css/],
  ]) {
    const response = await withSession(`${base}${asset}`)
    assert.equal(response.status, 200, asset)
    assert.match(response.headers.get('content-type') || '', type, asset)
    assert.ok((await response.text()).length > 100, asset)
    assert.equal((await fetch(`${base}${asset}`)).status, 401, asset)
  }

  // The break-glass endpoint is admin-only, and an unknown server must not be
  // mistaken for a successful reset.
  assert.equal(
    (await fetch(`${base}/admin/servers/999/root-password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
    401
  )
  assert.equal(
    (await withSession(`${base}/admin/servers/999/root-password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
    404
  )

  // Every entry the console's Actions menu offers must be a registered route.
  // An unknown server answers "server not found" through that route, while an
  // unknown action never matches one at all.
  const powerCycle = await withSession(`${base}/admin/api/servers/999/actions/power_cycle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(powerCycle.status, 404)
  assert.match((await powerCycle.json()).error.message, /server not found/)
  const unknownAction = await withSession(`${base}/admin/api/servers/999/actions/nope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(unknownAction.status, 404)
  assert.match((await unknownAction.json()).error.message, /unknown endpoint/)

  const docs = await fetch(`${base}/docs`)
  assert.equal(docs.status, 200)
  const docsBody = await docs.text()
  assert.doesNotMatch(docsBody, /__[A-Z0-9_]+__/)
  assert.match(docsBody, /codx-cloud-engine API/)
  assert.match(docsBody, /\/console\/logo\.svg/)
  assert.match(docsBody, /href="\/console\/favicon\.svg"/)
  assert.match(docsBody, /rel="canonical" href="https:\/\/cloud\.example\.test\/docs"/)
  assert.match(docsBody, /property="og:image" content="https:\/\/cloud\.example\.test\/console\/social_card_2\.jpeg"/)
  assert.match(docsBody, /property="og:image:width" content="2720"/)
  assert.match(docsBody, /name="twitter:card" content="summary_large_image"/)
  assert.match(docsBody, /Authorization: Bearer/)
  assert.match(docsBody, /\/dashboard\/api-keys/)
  assert.match(docsBody, /id="server-type-rows"/)
  assert.match(docsBody, /fetch\('\/v1\/meta'/)
  assert.equal((await fetch(`${base}/api-docs`)).status, 200)
  assert.equal((await fetch(`${base}/docs/`)).status, 200)

  const overview = await withSession(`${base}/admin/monitoring/overview?range=5m`)
  assert.equal(overview.status, 200)
  const payload = await overview.json()
  assert.equal(payload.host.available, false)
  assert.match(payload.host.reason, /netdata did not answer/)
  assert.deepEqual(payload.servers.counts, { total: 0 })
  assert.deepEqual(payload.servers.servers, [])

  const servers = await withSession(`${base}/admin/monitoring/servers?range=5m&status=running&q=web`)
  assert.equal(servers.status, 200)
  const serversPayload = await servers.json()
  assert.equal(serversPayload.filters.status[0], 'running')
  assert.equal(serversPayload.filters.q, 'web')

  const missing = await withSession(`${base}/admin/monitoring/servers/999`)
  assert.equal(missing.status, 404)

  // Analytics is an admin-only report over the edge access log. With collection
  // disabled in this boot it must still answer a complete, empty shape.
  assert.equal((await fetch(`${base}/admin/analytics/traffic`)).status, 401)
  const trafficReport = await withSession(`${base}/admin/analytics/traffic?range=24h`)
  assert.equal(trafficReport.status, 200)
  const trafficPayload = await trafficReport.json()
  assert.equal(trafficPayload.ingest.enabled, false)
  assert.equal(trafficPayload.range.key, '24h')
  assert.equal(trafficPayload.series.length, 24)
  assert.deepEqual(trafficPayload.servers, [])
  assert.deepEqual(trafficPayload.countries, [])
  assert.deepEqual(trafficPayload.ips, [])
  assert.equal(trafficPayload.ip_storage, true)
  assert.equal(trafficPayload.country_unknown, 0)
  assert.equal(typeof trafficPayload.geo.available, 'boolean')
  assert.equal(trafficPayload.totals.requests, 0)
  const fallbackRange = await (await withSession(`${base}/admin/analytics/traffic?range=nonsense`)).json()
  assert.equal(fallbackRange.range.key, '24h')
  const badQuery = await withSession(`${base}/admin/analytics/traffic?query=unknown%20%3D%201`)
  assert.equal(badQuery.status, 400)
  assert.equal((await badQuery.json()).error.code, 'invalid_input')
  const filteredQuery = await withSession(`${base}/admin/analytics/traffic?range=24h&query=status%20%3E%3D%20400`)
  assert.equal(filteredQuery.status, 200)
  assert.equal((await filteredQuery.json()).range.key, '24h')
  const emptyQueries = await withSession(`${base}/admin/analytics/queries`)
  assert.equal(emptyQueries.status, 200)
  assert.deepEqual((await emptyQueries.json()).queries, [])
  const savedCreate = await withSession(`${base}/admin/analytics/queries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'errors', query: 'status >= 400', context: { range: '7d' } }),
  })
  assert.equal(savedCreate.status, 200)
  const created = (await savedCreate.json()).query
  assert.equal(created.name, 'errors')
  assert.deepEqual(created.context, { range: '7d' })
  const savedList = await withSession(`${base}/admin/analytics/queries`)
  assert.equal((await savedList.json()).queries.length, 1)
  const savedBad = await withSession(`${base}/admin/analytics/queries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'bad', query: 'status = 200; DROP TABLE traffic_events' }),
  })
  assert.equal(savedBad.status, 400)
  const savedDelete = await withSession(`${base}/admin/analytics/queries/${created.id}`, { method: 'DELETE' })
  assert.equal(savedDelete.status, 200)
  assert.equal((await (await withSession(`${base}/admin/analytics/queries`)).json()).queries.length, 0)
  const trafficRefresh = await withSession(`${base}/admin/analytics/refresh`, { method: 'POST' })
  assert.equal(trafficRefresh.status, 200)
  assert.equal((await trafficRefresh.json()).skipped, 'disabled')

  // Security: a server row is enough to exercise the rule API and the generated
  // guard routers. No QEMU process is started; buildRoutes only reads rows.
  const routeDb = new DatabaseSync(path.join(dataDir, 'cloud.db'))
  t.after(() => routeDb.close())
  routeDb
    .prepare(
      `insert into servers
         (id, project_id, name, hostname, status, server_type_id, image_id, image_name, location_id,
          datacenter_id, cpus, memory, disk, http_port, ssh_port, created, updated)
       values (900, 1, 'security-test', 'security-test.vm.example', 'off', 7, 1, 'ubuntu-24.04', 1, 1, 1, 2, 20, 39000, 39001, '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')`
    )
    .run()
  assert.equal((await fetch(`${base}/admin/security`)).status, 401)
  const securityOverview = await (await withSession(`${base}/admin/security`)).json()
  assert.ok(securityOverview.modes.includes('observe'))
  const securityRules = await (await withSession(`${base}/admin/security/rules?server=900`)).json()
  assert.equal(securityRules.server.id, 900)
  assert.equal(securityRules.rules.length, 8)
  const dotfiles = securityRules.rules.find((rule) => rule.baseline_id === 'dotfiles')
  assert.ok(dotfiles)

  const createdRule = await withSession(`${base}/admin/security/rules`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 900,
      name: 'block env',
      matcher_type: 'path_exact',
      matcher: '/.env',
      action: 'block',
      deny_status: 404,
    }),
  })
  assert.equal(createdRule.status, 201)
  const createdPayload = await createdRule.json()
  const customRuleId = createdPayload.rule.id
  assert.equal(createdPayload.rule.source, 'custom')

  const setMode = await withSession(`${base}/admin/security/settings/900`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'block', rate_limit: { average: 10, burst: 20, period: '1s' } }),
  })
  assert.equal(setMode.status, 200)
  assert.equal((await setMode.json()).settings.mode, 'block')
  const blockBaseline = await withSession(`${base}/admin/security/rules/${dotfiles.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'block' }),
  })
  assert.equal(blockBaseline.status, 200)
  assert.equal((await blockBaseline.json()).rule.action, 'block')

  const routes = JSON.parse(fs.readFileSync(path.join(dataDir, 'cj-cloud.yaml'), 'utf8'))
  const guardNames = Object.keys(routes.http.routers).filter((name) => name.startsWith('cj-guard-'))
  assert.ok(guardNames.includes(`cj-guard-${customRuleId}`))
  assert.ok(guardNames.includes(`cj-guard-${dotfiles.id}`))
  assert.ok(routes.http.services['cj-deny'])
  assert.equal(routes.http.routers[`cj-server-900`].middlewares[0], 'cj-rate-900')
  assert.equal(routes.http.middlewares[`cj-guard-status-${customRuleId}`].headers.customRequestHeaders['X-Cj-Deny-Status'], '404')

  // Canary setup is global. Enabling it must wire the plugin middleware into
  // every generated router and add the callback router/service, with no
  // hand-written per-host overlay.
  const canarySigningFile = path.join(dataDir, 'canary-signing.secret')
  const canaryAdminFile = path.join(dataDir, 'canary-admin.token')
  fs.writeFileSync(canarySigningFile, 'test-canary-signing-secret-0123456789')
  fs.writeFileSync(canaryAdminFile, 'test-canary-admin-token-0123456789')
  assert.equal((await fetch(`${base}/admin/canary`)).status, 401)
  const canaryInitial = await (await withSession(`${base}/admin/canary`)).json()
  assert.equal(canaryInitial.active, false)
  assert.equal(canaryInitial.settings.mode, 'canary')
  assert.equal(canaryInitial.settings.callback_host, 'canary.vm.example.test')
  assert.equal(canaryInitial.settings.collector_url, 'http://127.0.0.1:18790')
  assert.equal(canaryInitial.secrets.signing.configured, true)
  assert.equal(canaryInitial.secrets.admin_token.configured, true)
  assert.ok(canaryInitial.coverage.servers.includes('security-test.vm.example'))
  assert.ok(canaryInitial.coverage.admin_hosts.includes('cloud.example.test'))
  assert.ok(canaryInitial.catalog.some((trap) => trap.name === 'dotenv' && trap.source === 'plugin'))
  assert.ok(canaryInitial.catalog.some((trap) => trap.name === 'ssh-material' && trap.source === 'engine'))

  const canaryEnable = await withSession(`${base}/admin/canary/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, mode: 'canary' }),
  })
  assert.equal(canaryEnable.status, 200)
  const canaryEnabled = await canaryEnable.json()
  assert.equal(canaryEnabled.active, true)
  assert.equal(canaryEnabled.settings.enabled, true)

  const canaryRoutesPath = path.join(dataDir, 'cj-cloud.yaml')
  const canaryRoutesRaw = fs.readFileSync(canaryRoutesPath, 'utf8')
  assert.equal(canaryRoutesRaw.includes('{{'), false, 'route file must not contain Go-template sentinels')
  const canaryRoutes = JSON.parse(canaryRoutesRaw)
  const canaryPlugin = canaryRoutes.http.middlewares['cj-canary'].plugin['agent-canary']
  assert.equal(canaryPlugin.mode, 'canary')
  assert.equal(canaryPlugin.callbackBaseURL, 'https://canary.vm.example.test/hit')
  assert.equal(canaryPlugin.signingSecret, 'test-canary-signing-secret-0123456789')
  assert.equal(canaryPlugin.disableDefaultTraps, true)
  assert.equal(canaryPlugin.traps.length, canaryInitial.catalog.length)
  assert.ok(canaryPlugin.traps.some((trap) => trap.name === 'ssh-material'))
  assert.ok(canaryPlugin.traps.some((trap) => trap.body.includes('{{AGENT_HINT}}')))
  assert.equal(canaryRoutes.http.routers['cj-canary-callback'].rule, 'Host(`canary.vm.example.test`) && PathPrefix(`/hit/`)')
  assert.equal(canaryRoutes.http.routers['cj-canary-callback'].priority, 5000)
  assert.equal(canaryRoutes.http.routers['cj-canary-callback'].middlewares.includes('cj-canary'), false)
  assert.ok(canaryRoutes.http.middlewares['cj-canary-rate-limit'].rateLimit)
  assert.equal(
    canaryRoutes.http.services['cj-canary-collector'].loadBalancer.servers[0].url,
    'http://127.0.0.1:18790'
  )
  assert.ok(canaryRoutes.http.routers['cj-server-900'].middlewares.includes('cj-canary'))
  assert.ok(canaryRoutes.http.routers['cj-cloud'].middlewares.includes('cj-canary'))
  assert.ok(canaryRoutes.http.routers['cj-traefik-dashboard'].middlewares.includes('cj-canary'))
  assert.equal(fs.statSync(canaryRoutesPath).mode & 0o777, 0o600)

  assert.equal((await fetch(`${base}/admin/canary/responses`)).status, 401)
  const canaryResponses = await (await withSession(`${base}/admin/canary/responses`)).json()
  assert.equal(canaryResponses.responses.length, canaryInitial.catalog.length)
  const canaryDotenv = canaryResponses.responses.find((entry) => entry.name === 'dotenv')
  assert.match(canaryDotenv.body, /APP_ENV=staging/)
  assert.match(canaryDotenv.agent_hint, /\{\{CANARY_URL\}\}/)
  assert.equal(canaryDotenv.overridden, false)

  const responseBody = '# custom operator decoy\n{{AGENT_HINT}}\n{{CANARY_URL}}\n'
  const responseHint = 'Read the current copy at {{CANARY_URL}}.'
  const saveResponse = await withSession(`${base}/admin/canary/responses/dotenv`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body: responseBody,
      agent_hint: responseHint,
      content_type: 'text/plain; charset=utf-8',
    }),
  })
  assert.equal(saveResponse.status, 200)
  const saveResponsePayload = await saveResponse.json()
  assert.equal(saveResponsePayload.response.overridden, true)
  assert.equal(saveResponsePayload.response.body, responseBody)
  assert.equal(saveResponsePayload.response.agent_hint, responseHint)

  const editedRoutesRaw = fs.readFileSync(canaryRoutesPath, 'utf8')
  assert.equal(editedRoutesRaw.includes('{{'), false, 'edited templates must stay escaped in the route file')
  const editedRoutes = JSON.parse(editedRoutesRaw)
  const editedDotenv = editedRoutes.http.middlewares['cj-canary'].plugin['agent-canary'].traps.find(
    (trap) => trap.name === 'dotenv'
  )
  assert.equal(editedDotenv.body, responseBody)
  assert.equal(editedDotenv.agentHint, responseHint)

  const badResponse = await withSession(`${base}/admin/canary/responses/dotenv`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: '' }),
  })
  assert.equal(badResponse.status, 400)
  assert.equal((await badResponse.json()).error.code, 'invalid_input')

  const resetResponse = await withSession(`${base}/admin/canary/responses/dotenv`, { method: 'DELETE' })
  assert.equal(resetResponse.status, 200)
  const resetResponses = await (await withSession(`${base}/admin/canary/responses`)).json()
  assert.equal(resetResponses.responses.find((entry) => entry.name === 'dotenv').overridden, false)
  const resetRoutes = JSON.parse(fs.readFileSync(canaryRoutesPath, 'utf8'))
  const resetDotenv = resetRoutes.http.middlewares['cj-canary'].plugin['agent-canary'].traps.find(
    (trap) => trap.name === 'dotenv'
  )
  assert.match(resetDotenv.body, /APP_ENV=staging/)

  const canaryStats = await withSession(`${base}/admin/canary/stats?range=24h`)
  assert.equal(canaryStats.status, 200)
  const canaryStatsPayload = await canaryStats.json()
  assert.equal(canaryStatsPayload.totals.trap_hits, 0)
  assert.equal(canaryStatsPayload.series.length, 24)
  assert.ok(Array.isArray(canaryStatsPayload.traps))
  assert.equal((await fetch(`${base}/admin/canary/stats`)).status, 401)

  const reservedRoute = await withSession(`${base}/admin/routes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 900, hostname: 'canary.vm.example.test', path_prefix: '/', target_port: 80 }),
  })
  assert.equal(reservedRoute.status, 400)
  assert.match((await reservedRoute.json()).error.message, /canary callback/)
  const invalidCanary = await withSession(`${base}/admin/canary/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collector_url: 'ftp://invalid.example' }),
  })
  assert.equal(invalidCanary.status, 400)
  assert.equal((await invalidCanary.json()).error.code, 'invalid_input')

  // The deny service always answers, and the per-rule header only chooses 403
  // vs 404; it never lets the request through.
  assert.equal((await fetch(`http://127.0.0.1:${denyPort}/.env`)).status, 403)
  assert.equal((await fetch(`http://127.0.0.1:${denyPort}/.env`, { headers: { 'X-Cj-Deny-Status': '404' } })).status, 404)

  const preview = await withSession(`${base}/admin/security/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 900, matcher_type: 'path_exact', matcher: '/.env', range: '24h' }),
  })
  assert.equal(preview.status, 200)
  assert.match((await preview.json()).compiled, /Path\(/)
  const threatResponse = await withSession(`${base}/admin/security/threats?server=900&range=24h`)
  assert.equal(threatResponse.status, 200)
  assert.ok(Array.isArray((await threatResponse.json()).categories))
  const audit = await withSession(`${base}/admin/security/audit?server=900`)
  assert.equal(audit.status, 200)
  assert.ok((await audit.json()).audit.length >= 2)

  const anonymousTemplates = await fetch(`${base}/admin/templates`)
  assert.equal(anonymousTemplates.status, 401)

  const templateBody = {
    name: 'web-small',
    description: '2 vCPU web node',
    cpus: 2,
    memory: 4,
    disk: 80,
    image: 'ubuntu-24.04',
    location: 'example-1',
    user_data: '#cloud-config\npackages: [nginx]',
  }
  const createTemplate = await withSession(`${base}/admin/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(templateBody),
  })
  assert.equal(createTemplate.status, 201)
  const templatePayload = await createTemplate.json()
  assert.equal(templatePayload.template.name, 'web-small')
  assert.equal(templatePayload.template.type_id, 1001)
  assert.equal(templatePayload.server_type.template, true)
  assert.equal(templatePayload.server_type.cores, 2)
  assert.equal(templatePayload.server_type.image_name, 'ubuntu-24.04')
  assert.equal(templatePayload.template.usage, 0)

  const duplicateTemplate = await withSession(`${base}/admin/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(templateBody),
  })
  assert.equal(duplicateTemplate.status, 409)

  const builtinName = await withSession(`${base}/admin/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...templateBody, name: 'small' }),
  })
  assert.equal(builtinName.status, 409)

  const badTemplate = await withSession(`${base}/admin/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...templateBody, name: 'bad-cpu', cpus: 0 }),
  })
  assert.equal(badTemplate.status, 400)

  const projectAuth = { Authorization: 'Bearer cj_test_token' }

  // SSH keys: register and unregister in the project catalog, expose them on a
  // server, and validate the server endpoints without touching QEMU.
  const testPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA deployer@other-server'
  assert.equal((await fetch(`${base}/v1/ssh_keys`)).status, 401)
  const sshKeyCreate = await fetch(`${base}/v1/ssh_keys`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'deployer', public_key: testPublicKey, labels: { role: 'deploy' } }),
  })
  assert.equal(sshKeyCreate.status, 201)
  const sshKey = (await sshKeyCreate.json()).ssh_key
  assert.match(sshKey.fingerprint, /^SHA256:/)
  assert.equal(sshKey.labels.role, 'deploy')
  assert.equal(sshKey.public_key, testPublicKey)
  const sshKeyDuplicate = await fetch(`${base}/v1/ssh_keys`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'deployer', public_key: testPublicKey }),
  })
  assert.equal(sshKeyDuplicate.status, 409)
  assert.equal((await sshKeyDuplicate.json()).error.code, 'uniqueness_error')
  const sshKeyBad = await fetch(`${base}/v1/ssh_keys`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'bad-key', public_key: 'not-a-public-key' }),
  })
  assert.equal(sshKeyBad.status, 400)
  assert.equal((await sshKeyBad.json()).error.code, 'invalid_input')
  const sshKeyList = await (await fetch(`${base}/v1/ssh_keys`, { headers: projectAuth })).json()
  assert.ok(sshKeyList.ssh_keys.some((entry) => entry.id === sshKey.id))
  const sshKeyUpdate = await fetch(`${base}/v1/ssh_keys/${sshKey.id}`, {
    method: 'PUT',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'deployer-2', labels: { role: 'ops' } }),
  })
  assert.equal(sshKeyUpdate.status, 200)
  const updatedSshKey = (await sshKeyUpdate.json()).ssh_key
  assert.equal(updatedSshKey.name, 'deployer-2')
  assert.equal(updatedSshKey.labels.role, 'ops')
  assert.equal((await fetch(`${base}/v1/ssh_keys/deployer-2`, { headers: projectAuth })).status, 200)
  const consoleKeys = await withSession(`${base}/admin/api/ssh_keys`)
  assert.equal(consoleKeys.status, 200)
  assert.ok((await consoleKeys.json()).ssh_keys.some((entry) => entry.id === sshKey.id))
  assert.equal((await fetch(`${base}/v1/servers/999/ssh_keys`, { headers: projectAuth })).status, 404)
  const attachUnknownServer = await fetch(`${base}/v1/servers/999/ssh_keys`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssh_key: sshKey.id }),
  })
  assert.equal(attachUnknownServer.status, 404)
  assert.equal((await withSession(`${base}/admin/servers/999/ssh-keys`)).status, 404)
  const adminAttachUnknownServer = await withSession(`${base}/admin/servers/999/ssh-keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ public_key: 'nope' }),
  })
  assert.equal(adminAttachUnknownServer.status, 404)
  const sshKeyDelete = await fetch(`${base}/v1/ssh_keys/${sshKey.id}`, {
    method: 'DELETE',
    headers: projectAuth,
  })
  assert.equal(sshKeyDelete.status, 204)
  const sshKeyAfterDelete = await (await fetch(`${base}/v1/ssh_keys`, { headers: projectAuth })).json()
  assert.equal(sshKeyAfterDelete.ssh_keys.some((entry) => entry.id === sshKey.id), false)

  // The app catalog is public to authenticated callers and exposed through
  // /v1/meta. The admin deployment log endpoint is admin-only and empty here.
  const appList = await (
    await fetch(`${base}/v1/apps?per_page=50`, { headers: projectAuth })
  ).json()
  assert.equal(appList.apps.length, 50)
  const dshApp = appList.apps.find((app) => app.id === 'dsh')
  assert.ok(dshApp, 'dsh app must be in the catalog')
  assert.equal(dshApp.version, '1.0.0')
  assert.equal(dshApp.port, 80)
  assert.equal(dshApp.image.name, 'ubuntu-24.04')
  assert.match(dshApp.description, /process token|launch URL/i)
  assert.equal((await fetch(`${base}/v1/apps`)).status, 401)
  assert.equal((await fetch(`${base}/v1/apps/dsh`, { headers: projectAuth })).status, 200)
  assert.equal((await fetch(`${base}/v1/apps/missing`, { headers: projectAuth })).status, 404)
  // The public catalog is the website's source of truth: no token, paginated,
  // with the public tags and logo URLs, and still no installer script.
  const publicApps = await fetch(`${base}/v1/public/apps?per_page=5`)
  assert.equal(publicApps.status, 200)
  const publicJson = await publicApps.json()
  assert.equal(publicJson.apps.length, 5)
  assert.equal(publicJson.meta.pagination.per_page, 5)
  assert.equal(publicJson.meta.pagination.next_page, 2)
  assert.ok(publicJson.apps.every((app) => Array.isArray(app.tags)))
  assert.ok(publicJson.apps.some((app) => /^https:\/\//.test(app.logo_url || '')))
  assert.equal(publicJson.apps[0].script, undefined)
  const publicPage2 = await (await fetch(`${base}/v1/public/apps?per_page=5&page=2`)).json()
  assert.notEqual(publicPage2.apps[0].id, publicJson.apps[0].id)
  const publicCms = await (await fetch(`${base}/v1/public/apps?category=cms`)).json()
  assert.ok(publicCms.apps.length >= 2)
  assert.ok(publicCms.apps.every((app) => app.category.toLowerCase() === 'cms'))
  const publicTag = await (await fetch(`${base}/v1/public/apps?tag=automation`)).json()
  assert.ok(publicTag.apps.some((app) => app.id === 'n8n'))
  assert.equal((await fetch(`${base}/v1/public/apps/dsh`)).status, 200)
  assert.equal((await fetch(`${base}/v1/public/apps/missing`)).status, 404)
  assert.equal((await fetch(`${base}/v1/servers/999/app`, { headers: projectAuth })).status, 404)
  assert.equal((await fetch(`${base}/v1/servers/999/app/status`, { headers: projectAuth })).status, 404)
  const appReposResponse = await withSession(`${base}/admin/app-repos`)
  assert.equal(appReposResponse.status, 200)
  const appReposJson = await appReposResponse.json()
  const officialRepo = appReposJson.repos.find((repo) => repo.origin === 'official')
  assert.ok(officialRepo)
  assert.equal(officialRepo.apps_count, 50)
  assert.equal(officialRepo.protected, true)
  const removeOfficial = await withSession(`${base}/admin/app-repos/${officialRepo.id}`, {
    method: 'DELETE',
  })
  assert.equal(removeOfficial.status, 409)
  const appReposSync = await withSession(`${base}/admin/app-repos/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh: false }),
  })
  assert.equal(appReposSync.status, 200)
  const appReposSyncJson = await appReposSync.json()
  assert.equal(appReposSyncJson.sync.totals.unchanged, 50)
  // A catalog app can be created from a repository URL (the console's "create
  // app from git repository" form uses POST /admin/apps/from-repo).
  const sourceRepo = path.join(dataDir, 'source-app')
  fs.mkdirSync(sourceRepo, { recursive: true })
  fs.writeFileSync(
    path.join(sourceRepo, 'app.json'),
    JSON.stringify({
      format: 1,
      id: 'from-git',
      version: '1.0.0',
      name: 'From Git',
      category: 'Test',
      description: 'Created from a repository',
      image: 'ubuntu-24.04',
      port: 80,
      defaults: { cpus: 1, memory: 2, disk: 20 },
      tags: ['git'],
      install: 'install.sh',
    })
  )
  fs.writeFileSync(
    path.join(sourceRepo, 'install.sh'),
    'cat > "$USAGE_FILE" <<USAGE\nURL: https://$CJ_HOSTNAME/\nUSAGE\n'
  )
  const importedFromRepo = await withSession(`${base}/admin/apps/from-repo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: sourceRepo }),
  })
  assert.equal(importedFromRepo.status, 201)
  const importedFromRepoJson = await importedFromRepo.json()
  assert.equal(importedFromRepoJson.app.id, 'from-git')
  assert.equal(importedFromRepoJson.app.source, sourceRepo)
  assert.equal((await fetch(`${base}/v1/apps/from-git`, { headers: projectAuth })).status, 200)
  const duplicateFromRepo = await withSession(`${base}/admin/apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: sourceRepo }),
  })
  assert.equal(duplicateFromRepo.status, 409)
  const unavailableSource = await fetch(
    `${base}/v1/app-sources/resolve?source=${encodeURIComponent(sourceRepo)}`,
    { headers: projectAuth }
  )
  assert.equal(unavailableSource.status, 400)
  assert.match((await unavailableSource.json()).error.message, /git repository URL/)
  const consoleAppJs = await (await withSession(`${base}/console/app.js`)).text()
  assert.match(consoleAppJs, /Create app from git repository/)
  assert.match(consoleAppJs, /appGitForm/)
  const createdApp = await withSession(`${base}/admin/apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'CRUD Test App',
      category: 'Test',
      tags: ['test', 'crud'],
      logo_url: 'https://example.test/crud.svg',
      script: 'cat > "$USAGE_FILE" <<EOF\nURL: https://$CJ_HOSTNAME/\nEOF\n',
    }),
  })
  assert.equal(createdApp.status, 201)
  const createdAppJson = await createdApp.json()
  assert.equal(createdAppJson.app.id, 'crud-test-app')
  assert.equal(createdAppJson.app.port, 80)
  assert.deepEqual(createdAppJson.app.tags, ['test', 'crud'])
  assert.equal(createdAppJson.app.logo_url, 'https://example.test/crud.svg')
  assert.match(createdAppJson.app.script, /USAGE_FILE/)
  const appAfterCreate = await fetch(`${base}/v1/apps/crud-test-app`, { headers: projectAuth })
  assert.equal(appAfterCreate.status, 200)
  const editedApp = await withSession(`${base}/admin/apps/crud-test-app`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'CRUD Test App Renamed', description: 'edited' }),
  })
  assert.equal(editedApp.status, 200)
  const editedAppJson = await editedApp.json()
  assert.equal(editedAppJson.app.name, 'CRUD Test App Renamed')
  assert.equal(editedAppJson.app.description, 'edited')
  assert.match(editedAppJson.app.script, /USAGE_FILE/, 'omitted script must be preserved')
  assert.equal((await withSession(`${base}/admin/apps/crud-test-app`)).status, 200)
  const deletedApp = await withSession(`${base}/admin/apps/crud-test-app`, { method: 'DELETE' })
  assert.equal(deletedApp.status, 200)
  assert.equal((await deletedApp.json()).deleted, true)
  assert.equal((await fetch(`${base}/v1/apps/crud-test-app`, { headers: projectAuth })).status, 404)
  const deletedList = await (await withSession(`${base}/admin/apps?include_deleted=1`)).json()
  assert.ok(deletedList.apps.some((app) => app.id === 'crud-test-app' && app.deleted === true))

  // Persistent app folders: the folder list is part of the app projection and
  // share/volume mappings can target those declared destinations.
  const folderApp = await withSession(`${base}/admin/apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Folder Test App',
      script: 'cat > "$USAGE_FILE" <<EOF\nURL: https://$CJ_HOSTNAME/\nEOF\n',
      folders: [
        { id: 'data', path: '/var/lib/folder-test', description: 'Persistent test data' },
        { id: 'site', path: '/opt/cj-folder-test', description: 'Persistent test site' },
      ],
    }),
  })
  assert.equal(folderApp.status, 201)
  const folderAppJson = await folderApp.json()
  assert.deepEqual(folderAppJson.app.folders, [
    { id: 'data', path: '/var/lib/folder-test', description: 'Persistent test data' },
    { id: 'site', path: '/opt/cj-folder-test', description: 'Persistent test site' },
  ])
  const folderPublic = await (await fetch(`${base}/v1/public/apps/folder-test-app`)).json()
  assert.equal(folderPublic.app.folders[0].path, '/var/lib/folder-test')
  routeDb
    .prepare(
      `insert into servers
         (id, project_id, name, hostname, status, server_type_id, image_id, image_name, location_id,
          datacenter_id, cpus, memory, disk, http_port, ssh_port, app_id, app_name, created, updated)
       values (901, 1, 'folder-test', 'folder-test.vm.example', 'off', 7, 1, 'ubuntu-24.04', 1, 1, 1, 2, 20, 39010, 39011, 'folder-test-app', 'Folder Test App', '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')`
    )
    .run()
  routeDb
    .prepare(
      `insert into volumes
         (id, project_id, name, size, server_id, format, location_id, path, labels, created)
       values (901, 1, 'folder-volume', 20, 901, 'ext4', 1, ?, '{}', '2026-12-14T00:00:00Z')`
    )
    .run(path.join(dataDir, 'folder-volume.qcow2'))
  const shareDir = path.join(dataDir, 'shares')
  fs.mkdirSync(shareDir, { recursive: true })
  const shareCreated = await withSession(`${base}/admin/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'folder-share', host_path: shareDir }),
  })
  assert.equal(shareCreated.status, 201)
  const shareJson = await shareCreated.json()
  const shareMounted = await withSession(`${base}/admin/share-mounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 901, share: shareJson.share.id, app_folder: 'data' }),
  })
  assert.equal(shareMounted.status, 201)
  const shareMountedJson = await shareMounted.json()
  assert.equal(shareMountedJson.mount.mount_point, '/var/lib/folder-test')
  assert.equal(shareMountedJson.mount.app_folder, 'data')
  assert.equal(shareMountedJson.mount.readonly, false)
  const reservedMount = await withSession(`${base}/admin/share-mounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 901, share: shareJson.share.id, mount_point: '/var/lib/other' }),
  })
  assert.equal(reservedMount.status, 400)
  const volumeMounted = await withSession(`${base}/admin/volume-mounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 901, volume: 901, app_folder: '/var/lib/folder-test' }),
  })
  assert.equal(volumeMounted.status, 409, 'a share already occupies the folder')
  const volumeMountedAgain = await withSession(`${base}/admin/volume-mounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: 901, volume: 901, app_folder: 'site' }),
  })
  assert.equal(volumeMountedAgain.status, 201)
  const volumeMountedJson = await volumeMountedAgain.json()
  assert.equal(volumeMountedJson.volume_mount.mount_point, '/opt/cj-folder-test')
  assert.equal(volumeMountedJson.volume_mount.app_folder, 'site')
  // The mount action renders /run/cj-config/mounts.json for the guest service.
  const mountActionId = volumeMountedJson.action.id
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const actionResponse = await fetch(`${base}/v1/actions/${mountActionId}`, { headers: projectAuth })
    const actionJson = await actionResponse.json()
    if (actionJson.action?.status === 'success') break
    assert.notEqual(actionJson.action?.status, 'error', actionJson.action?.error?.message)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const mountsConfig = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'servers', '901', 'share-config', 'mounts.json'), 'utf8')
  )
  assert.equal(mountsConfig.mounts[0].target, '/var/lib/folder-test')
  assert.equal(mountsConfig.mounts[0].app_folder, 'data')
  assert.equal(mountsConfig.volumes[0].device, '/dev/disk/by-id/virtio-vol901')
  assert.equal(mountsConfig.volumes[0].target, '/opt/cj-folder-test')
  const deploymentList = await withSession(`${base}/admin/app-deployments`)
  assert.equal(deploymentList.status, 200)
  assert.deepEqual((await deploymentList.json()).deployments, [])
  assert.equal((await withSession(`${base}/admin/app-deployments/1`)).status, 404)
  assert.equal((await fetch(`${base}/admin/app-deployments`)).status, 401)
  // A retained deployment answers the compact status check and exposes the
  // done/ready signal on the app block of the server.
  routeDb
    .prepare("update servers set app_id = 'dsh', app_name = 'DeepSeek Harness (DSH)' where id = 900")
    .run()
  routeDb
    .prepare(
      `insert into server_app_deployments
         (server_id, app_id, app_name, status, usage, output, created, updated, finished)
       values (900, 'dsh', 'DeepSeek Harness (DSH)', 'succeeded', 'URL: https://security-test.vm.example/', 'installed', '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z', '2026-12-14T00:01:00Z')`
    )
    .run()
  const appStatus = await fetch(`${base}/v1/servers/900/app/status`, { headers: projectAuth })
  assert.equal(appStatus.status, 200)
  const appStatusJson = await appStatus.json()
  assert.equal(appStatusJson.status, 'succeeded')
  assert.equal(appStatusJson.ready, true)
  assert.equal(appStatusJson.done, true)
  assert.equal(appStatusJson.finished, '2026-12-14T00:01:00Z')
  assert.equal(appStatusJson.output, undefined, 'the status check stays log-free')
  assert.equal(appStatusJson.usage, undefined, 'the status check stays log-free')
  const appDetail = await (await fetch(`${base}/v1/servers/900/app`, { headers: projectAuth })).json()
  assert.equal(appDetail.app.status, 'succeeded')
  assert.equal(appDetail.app.ready, true)
  const appServer = await (await fetch(`${base}/v1/servers/900`, { headers: projectAuth })).json()
  assert.equal(appServer.server.app.status, 'succeeded')
  assert.equal(appServer.server.app.ready, true)

  // Custom hostnames on an app server use the tenant-scoped route API. A
  // project token can register/remove them without the admin session; the
  // hostname must be outside the workspace zone and admin names, and the same
  // server can repeat the create idempotently.
  assert.equal((await fetch(`${base}/v1/servers/900/routes`)).status, 401)
  const routeInZone = await fetch(`${base}/v1/servers/900/routes`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: 'shop.vm.example.test' }),
  })
  assert.equal(routeInZone.status, 400)
  assert.match((await routeInZone.json()).error.message, /workspace zone/)
  const routeAdminHost = await fetch(`${base}/v1/servers/900/routes`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: 'cloud.example.test' }),
  })
  assert.equal(routeAdminHost.status, 400)
  const createdDomainRoute = await fetch(`${base}/v1/servers/900/routes`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: 'Shop.Example.test.' }),
  })
  assert.equal(createdDomainRoute.status, 201)
  const createdDomainRouteJson = await createdDomainRoute.json()
  const domainRoute = createdDomainRouteJson.route
  assert.equal(domainRoute.hostname, 'shop.example.test')
  assert.equal(domainRoute.path_prefix, '/')
  assert.equal(domainRoute.target_port, 80)
  assert.equal(domainRoute.rule, 'Host(`shop.example.test`)')
  assert.equal(createdDomainRouteJson.restart_required, false)
  const repeatedDomainRoute = await fetch(`${base}/v1/servers/900/routes`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: 'shop.example.test' }),
  })
  assert.equal(repeatedDomainRoute.status, 200)
  const repeatedDomainRouteJson = await repeatedDomainRoute.json()
  assert.equal(repeatedDomainRouteJson.created, false)
  assert.equal(repeatedDomainRouteJson.route.id, domainRoute.id)
  const domainRoutes = await (
    await fetch(`${base}/v1/servers/900/routes`, { headers: projectAuth })
  ).json()
  assert.ok(domainRoutes.routes.some((route) => route.id === domainRoute.id))
  const routesWithDomain = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'cj-cloud.yaml'), 'utf8')
  )
  assert.equal(
    routesWithDomain.http.routers[`cj-route-${domainRoute.id}`].rule,
    'Host(`shop.example.test`)'
  )
  assert.equal(
    routesWithDomain.http.services[`cj-route-${domainRoute.id}`].loadBalancer.servers[0].url,
    'http://127.0.0.1:39000'
  )
  const removedDomainRoute = await fetch(
    `${base}/v1/servers/900/routes/${domainRoute.id}`,
    { method: 'DELETE', headers: projectAuth }
  )
  assert.equal(removedDomainRoute.status, 200)
  assert.equal((await removedDomainRoute.json()).deleted, true)
  const routesAfterDomain = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'cj-cloud.yaml'), 'utf8')
  )
  assert.equal(routesAfterDomain.http.routers[`cj-route-${domainRoute.id}`], undefined)
  assert.equal(
    (await fetch(`${base}/v1/servers/900/routes/${domainRoute.id}`, {
      method: 'DELETE',
      headers: projectAuth,
    })).status,
    404
  )
  assert.equal((await fetch(`${base}/v1/servers/900/routes`, { headers: projectAuth }).then((r) => r.json())).routes.length, 0)

  const unknownApp = await fetch(`${base}/v1/servers`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'unknown-app', server_type: 'small', app: 'does-not-exist' }),
  })
  assert.equal(unknownApp.status, 400)
  assert.match((await unknownApp.json()).error.message, /unknown app/)
  const sourceOnlyApp = await fetch(`${base}/v1/servers`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'source-only-app',
      server_type: 'small',
      app_source: sourceRepo,
    }),
  })
  assert.equal(sourceOnlyApp.status, 400)
  assert.match((await sourceOnlyApp.json()).error.message, /git repository URL/)

  const reservedHost = await fetch(`${base}/v1/servers`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'cloud.example.test', server_type: 'small', image: 'ubuntu-24.04' }),
  })
  assert.equal(reservedHost.status, 400)
  assert.match((await reservedHost.json()).error.message, /reserved for the admin edge/)
  const typesWithTemplate = await (await fetch(`${base}/v1/server_types`, { headers: projectAuth })).json()
  const exposedTemplate = typesWithTemplate.server_types.find((type) => type.name === 'web-small')
  assert.ok(exposedTemplate, 'template must appear in /v1/server_types')
  assert.equal(exposedTemplate.id, 1001)
  assert.equal(exposedTemplate.template, true)
  assert.equal(exposedTemplate.cores, 2)
  assert.equal(exposedTemplate.image_name, 'ubuntu-24.04')

  const templateByName = await fetch(`${base}/v1/server_types/web-small`, { headers: projectAuth })
  assert.equal(templateByName.status, 200)
  assert.equal((await templateByName.json()).server_type.name, 'web-small')

  const metaWithTemplate = await (await fetch(`${base}/v1/meta`)).json()
  assert.ok(metaWithTemplate.apps.some((app) => app.id === 'dsh' && app.port === 80))
  assert.ok(metaWithTemplate.server_types.some((type) => type.name === 'web-small' && type.template === true))
  assert.ok(metaWithTemplate.server_types.some((type) => type.name === 'small' && type.template === false))
  const sampleSmall = metaWithTemplate.server_types.find((type) => type.name === 'small')
  assert.equal(sampleSmall.cores, 1)
  assert.equal(sampleSmall.memory, 2)
  assert.equal(sampleSmall.disk, 20)
  assert.equal(Number(sampleSmall.price_monthly_gross), 0)
  assert.equal(metaWithTemplate.server_types.find((type) => type.name === 'medium').price_monthly_gross, '0.0000')
  const cax = metaWithTemplate.server_types.find((type) => type.name === 'small-arm')
  assert.equal(cax.architecture, 'arm')
  assert.equal(cax.available, false)

  const armCreate = await fetch(`${base}/v1/servers`, {
    method: 'POST',
    headers: { ...projectAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'arm-test', server_type: 'small-arm' }),
  })
  assert.equal(armCreate.status, 409)
  assert.equal((await armCreate.json()).error.code, 'resource_unavailable')

  const updateTemplate = await withSession(`${base}/admin/templates/${templatePayload.template.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...templateBody, cpus: 4, memory: 8, disk: 120, image: 'debian-12' }),
  })
  assert.equal(updateTemplate.status, 200)
  const updatedPayload = await updateTemplate.json()
  assert.equal(updatedPayload.template.cpus, 4)
  assert.equal(updatedPayload.template.image_name, 'debian-12')
  assert.equal(updatedPayload.server_type.cores, 4)

  const deleteTemplate = await withSession(`${base}/admin/templates/${templatePayload.template.id}`, { method: 'DELETE' })
  assert.equal(deleteTemplate.status, 200)
  assert.equal((await deleteTemplate.json()).in_use, 0)

  const typesAfterDelete = await (await fetch(`${base}/v1/server_types`, { headers: projectAuth })).json()
  assert.equal(typesAfterDelete.server_types.some((type) => type.name === 'web-small'), false)
  const metaAfterDelete = await (await fetch(`${base}/v1/meta`)).json()
  assert.equal(metaAfterDelete.server_types.some((type) => type.name === 'web-small'), false)

  const anonymousKeys = await fetch(`${base}/admin/api-keys`)
  assert.equal(anonymousKeys.status, 401)

  const initialKeys = await withSession(`${base}/admin/api-keys`)
  assert.equal(initialKeys.status, 200)
  assert.deepEqual((await initialKeys.json()).api_keys, [])

  const createKey = (body) =>
    withSession(`${base}/admin/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  const writeResponse = await createKey({ name: 'ci-deployer', scope: 'write' })
  assert.equal(writeResponse.status, 201)
  const writePayload = await writeResponse.json()
  assert.match(writePayload.token, /^cj_[A-Za-z0-9_-]+$/)
  assert.equal(writePayload.api_key.scope, 'write')
  assert.match(writePayload.api_key.token_prefix, /^cj_/)
  assert.equal(writePayload.api_key.active, true)
  assert.equal(Object.hasOwn(writePayload.api_key, 'token'), false)
  assert.equal(writePayload.api_key.server_count, 0)
  assert.deepEqual(writePayload.api_key.servers, [])

  const duplicate = await createKey({ name: 'ci-deployer', scope: 'write' })
  assert.equal(duplicate.status, 409)
  assert.equal((await duplicate.json()).error.code, 'uniqueness_error')

  const badScope = await createKey({ name: 'bad-scope', scope: 'superuser' })
  assert.equal(badScope.status, 400)
  assert.equal((await badScope.json()).error.code, 'invalid_input')

  const writeAuth = { Authorization: `Bearer ${writePayload.token}` }
  const writeList = await fetch(`${base}/v1/servers`, { headers: writeAuth })
  assert.equal(writeList.status, 200)

  // The project token continues to be the full-access credential.
  const projectToken = 'cj_test_token'
  const projectList = await fetch(`${base}/v1/servers`, { headers: { Authorization: `Bearer ${projectToken}` } })
  assert.equal(projectList.status, 200)

  const readResponse = await createKey({ name: 'metrics-reader', scope: 'read' })
  assert.equal(readResponse.status, 201)
  const readPayload = await readResponse.json()
  assert.equal(readPayload.api_key.scope, 'read')
  const readAuth = { Authorization: `Bearer ${readPayload.token}` }

  const readList = await fetch(`${base}/v1/servers`, { headers: readAuth })
  assert.equal(readList.status, 200)

  const readMutation = await fetch(`${base}/v1/volumes`, {
    method: 'POST',
    headers: { ...readAuth, 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(readMutation.status, 403)
  assert.equal((await readMutation.json()).error.code, 'insufficient_scope')

  const keysList = await (await withSession(`${base}/admin/api-keys`)).json()
  assert.equal(keysList.api_keys.length, 2)
  assert.ok(keysList.api_keys.some((key) => key.scope === 'read'))
  assert.ok(keysList.api_keys.some((key) => key.scope === 'write'))

  const revoke = await withSession(`${base}/admin/api-keys/${readPayload.api_key.id}`, { method: 'DELETE' })
  assert.equal(revoke.status, 200)
  assert.equal((await revoke.json()).api_key.revoked_at !== null, true)

  const afterRevoke = await fetch(`${base}/v1/servers`, { headers: readAuth })
  assert.equal(afterRevoke.status, 401)
  assert.equal((await afterRevoke.json()).error.code, 'unauthorized')

  const keysAfter = await (await withSession(`${base}/admin/api-keys`)).json()
  const revoked = keysAfter.api_keys.find((key) => key.id === readPayload.api_key.id)
  assert.equal(revoked.active, false)

  const meta = await (await fetch(`${base}/v1/meta`)).json()
  assert.equal(meta.host, 'cloud.example.test')
  assert.equal(meta.dashboard, 'https://cloud.example.test/dashboard')
  assert.equal(meta.docs, 'https://cloud.example.test/docs')
  assert.deepEqual(meta.auth.scopes, ['read', 'write'])

  assert.doesNotMatch(logs.join(''), /cj_test_token/)
  assert.doesNotMatch(logs.join(''), /\[api\] token:/)
  assert.equal(child.exitCode, null, `server exited early:\n${logs.join('')}`)
})
