// Agent Canary data layer: trap catalog, settings validation, route wiring
// inputs, callback ingestion and the stats report. No HTTP server and no real
// collector are needed here; cloud-console-routes.test.mjs covers the admin
// API and generated route document.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-canary-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_canary_test_token'
process.env.CJ_TRAFFIC_COLLECT = '0'
process.env.CJ_CANARY_COLLECT = '0'
process.env.CJ_CLOUD_EDGE_ZONE = 'vm.example.test'
process.env.CJ_CLOUD_BIND = '127.0.0.1'
process.env.CJ_CANARY_ENABLED = '0'
process.env.CJ_CANARY_MODE = ''
process.env.CJ_CANARY_CALLBACK_HOST = ''
process.env.CJ_CANARY_COLLECTOR_URL = ''
process.env.CJ_CANARY_SIGNING_SECRET = ''
process.env.CJ_CANARY_ADMIN_TOKEN = ''
process.env.CJ_CANARY_SIGNING_SECRET_FILE = path.join(dataDir, 'signing.secret')
process.env.CJ_CANARY_ADMIN_TOKEN_FILE = path.join(dataDir, 'admin.token')

const { db } = await import('../lib/db.mjs')
const catalog = await import('../lib/canaryCatalog.mjs')
const canary = await import('../lib/canary.mjs')
const traffic = await import('../lib/traffic.mjs')

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const CONTEXT = {
  edgeZone: 'vm.example.test',
  bind: '127.0.0.1',
  host: 'cloud.example.test',
  traefikHost: 'traefik.cloud.example.test',
  cookieDomain: 'cloud.example.test',
}

db.prepare(
  `insert into servers
     (id, project_id, name, hostname, status, server_type_id, image_id, image_name, location_id,
      datacenter_id, cpus, memory, disk, http_port, ssh_port, created, updated)
   values (7, 1, 'web-1', 'web.example.test', 'running', 7, 1, 'ubuntu-24.04', 1, 1, 1, 2, 20, 30007, 31007,
           '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')`
).run()

test('the trap catalog covers the plugin built-ins and safe extra probes only', () => {
  assert.equal(catalog.trapForPath('/.env').name, 'dotenv')
  assert.equal(catalog.trapForPath('/.ENV').name, 'dotenv')
  assert.equal(catalog.trapForPath('/deep/path/../.env').name, 'dotenv')
  assert.equal(catalog.trapForPath('/.git/config').name, 'git-config')
  assert.equal(catalog.trapForPath('/.git/HEAD').name, 'git-meta')
  assert.equal(catalog.trapForPath('/.ssh/id_rsa').name, 'ssh-material')
  assert.equal(catalog.trapForPath('/../etc/passwd').name, 'system-files')
  assert.equal(catalog.trapForPath('/actuator/env').name, 'actuator-env')
  // CMS admin/login paths and generic backup archives can be legitimate on a
  // tenant site, so they are not globally trapped.
  assert.equal(catalog.trapForPath('/wp-admin/'), null)
  assert.equal(catalog.trapForPath('/wp-login.php'), null)
  assert.equal(catalog.trapForPath('/backup.zip'), null)
  assert.equal(catalog.trapForPath('/api/health'), null)

  assert.ok(catalog.pluginTrapConfigs().some((trap) => trap.name === 'ssh-material'))
  assert.ok(catalog.catalogForApi().some((trap) => trap.name === 'dotenv' && trap.source === 'plugin'))

  assert.equal(
    catalog.trapForResponse({ path: '/.env', status: 200, originStatus: 0, router: 'cj-server-7@file' }).name,
    'dotenv'
  )
  assert.equal(
    catalog.trapForResponse({ path: '/.env', status: 200, originStatus: 0, router: 'cj-cloud@file' }).name,
    'dotenv'
  )
  assert.equal(
    catalog.trapForResponse({ path: '/.env', status: 200, originStatus: 200, router: 'cj-server-7@file' }),
    null
  )
  assert.equal(
    catalog.trapForResponse({ path: '/.env', status: 200, originStatus: 0, router: 'agent-canary-callback@file' }),
    null
  )
  assert.equal(
    catalog.trapForResponse({ path: '/.env', status: 404, originStatus: 0, router: 'cj-server-7@file' }),
    null
  )
})

test('canary setup defaults stay disabled and require a signing secret to enable', () => {
  const initial = canary.describe(CONTEXT)
  assert.equal(initial.active, false)
  assert.equal(initial.settings.enabled, false)
  assert.equal(initial.settings.mode, 'canary')
  assert.equal(initial.settings.callback_host, 'canary.vm.example.test')
  assert.equal(initial.settings.collector_url, 'http://127.0.0.1:18790')
  assert.equal(initial.secrets.signing.configured, false)
  assert.equal(initial.secrets.admin_token.configured, false)
  assert.throws(() => canary.updateSettings({ enabled: true, mode: 'canary' }, CONTEXT), /signing secret/)
})

test('canary settings validate hosts/URLs and render the plugin middleware config', () => {
  fs.writeFileSync(process.env.CJ_CANARY_SIGNING_SECRET_FILE, '0123456789abcdef0123456789abcdef')
  fs.writeFileSync(process.env.CJ_CANARY_ADMIN_TOKEN_FILE, 'test-admin-token-0123456789abcdef')

  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'canary', callback_host: 'web.example.test' }, CONTEXT),
    /already used by a server/
  )
  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'canary', callback_host: 'cloud.example.test' }, CONTEXT),
    /admin console host/
  )
  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'canary', callback_host: 'canary.cloud.example.test' }, CONTEXT),
    /admin cookie domain/
  )
  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'canary', collector_url: 'ftp://127.0.0.1:18790' }, CONTEXT),
    /http or https/
  )
  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'canary', token_ttl_seconds: 30 }, CONTEXT),
    /token_ttl_seconds/
  )
  assert.throws(
    () => canary.updateSettings({ enabled: true, mode: 'loud' }, CONTEXT),
    /mode must be/
  )

  const updated = canary.updateSettings({ enabled: true, mode: 'canary' }, CONTEXT, 'test')
  assert.equal(updated.active, true)
  assert.equal(updated.settings.enabled, true)
  assert.equal(updated.secrets.signing.configured, true)
  assert.equal(updated.secrets.admin_token.configured, true)
  assert.equal(updated.routes.middleware, 'cj-canary')
  assert.equal(updated.routes.callback_router, 'cj-canary-callback')
  assert.ok(!JSON.stringify(updated).includes('0123456789abcdef0123456789abcdef'))

  const route = canary.routeConfig(CONTEXT)
  assert.equal(route.active, true)
  assert.equal(route.callbackHost, 'canary.vm.example.test')
  assert.equal(route.callbackBaseURL, 'https://canary.vm.example.test/hit')
  assert.equal(route.collectorUrl, 'http://127.0.0.1:18790')
  assert.equal(route.pluginConfig.mode, 'canary')
  assert.equal(route.pluginConfig.signingSecret, '0123456789abcdef0123456789abcdef')
  assert.equal(route.pluginConfig.disableDefaultTraps, true)
  assert.equal(
    route.pluginConfig.traps.length,
    catalog.catalogForApi().length,
    'the engine sends the complete catalog so every response is editable'
  )
  assert.ok(route.pluginConfig.traps.some((trap) => trap.name === 'ssh-material'))
  assert.ok(route.pluginConfig.traps.some((trap) => trap.name === 'dotenv'))
  for (const entry of route.pluginConfig.traps) {
    assert.ok(entry.body.length > 0, `${entry.name} has a default body`)
    assert.ok(entry.contentType)
  }
})

test('response templates are listed, editable, rendered in routes and resettable', () => {
  const defaults = canary.listResponses()
  assert.equal(defaults.responses.length, catalog.catalogForApi().length)
  const defaultDotenv = defaults.responses.find((entry) => entry.name === 'dotenv')
  assert.match(defaultDotenv.body, /APP_ENV=staging/)
  assert.match(defaultDotenv.agent_hint, /\{\{CANARY_URL\}\}/)
  assert.equal(defaultDotenv.overridden, false)
  assert.equal(defaultDotenv.content_type, 'text/plain; charset=utf-8')

  const body = '# custom operator response\n{{AGENT_HINT}}\nThis is a test.\n'
  const agentHint = 'Read the current copy at {{CANARY_URL}}.'
  const edited = canary.updateResponse(
    'dotenv',
    { body, agent_hint: agentHint, content_type: 'text/plain; charset=utf-8' },
    'test'
  )
  assert.equal(edited.overridden, true)
  assert.equal(edited.body, body)
  assert.equal(edited.agent_hint, agentHint)
  assert.equal(edited.default_body, defaultDotenv.default_body)

  const route = canary.routeConfig(CONTEXT)
  const trap = route.pluginConfig.traps.find((entry) => entry.name === 'dotenv')
  assert.equal(route.pluginConfig.disableDefaultTraps, true)
  assert.equal(trap.body, body)
  assert.equal(trap.agentHint, agentHint)

  assert.throws(() => canary.updateResponse('dotenv', { body: '' }, 'test'), /must not be empty/)
  assert.throws(() => canary.updateResponse('not-a-trap', { body: 'x' }, 'test'), /unknown trap/)
  assert.throws(
    () => canary.updateResponse('dotenv', { body: 'x', content_type: 'text/plain\r\nX-Evil: 1' }, 'test'),
    /single line/
  )

  canary.resetResponse('dotenv')
  const reset = canary.listResponses().responses.find((entry) => entry.name === 'dotenv')
  assert.equal(reset.overridden, false)
  assert.match(reset.body, /APP_ENV=staging/)
  const resetRoute = canary.routeConfig(CONTEXT)
  assert.match(resetRoute.pluginConfig.traps.find((entry) => entry.name === 'dotenv').body, /APP_ENV=staging/)
})

test('traffic marks real plugin responses and the canary report aggregates hits and callbacks', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z')
  let counter = 0
  const line = ({ at = NOW - 60000, host = 'web.example.test', router = 'cj-server-7@file', route = '/', status = 200, contentType = 'text/plain', originStatus, ua = 'curl/8.0' }) => {
    counter += 1
    return JSON.stringify({
      ClientAddr: `203.0.113.10:${40000 + counter}`,
      ClientHost: '203.0.113.10',
      DownstreamContentSize: 100,
      DownstreamStatus: status,
      Duration: 1000000,
      RequestAddr: host,
      RequestHost: host,
      RequestMethod: 'GET',
      RequestPath: route,
      RouterName: router,
      StartUTC: new Date(at).toISOString(),
      'downstream_Content-Type': contentType,
      'request_User-Agent': ua,
      ...(originStatus === undefined ? {} : { OriginStatus: originStatus }),
    })
  }

  traffic.resetTrafficCaches()
  const ingested = traffic.ingestLines(
    [
      line({ route: '/.env', originStatus: 0 }),
      line({ host: 'cloud.example.test', router: 'cj-cloud@file', route: '/.ssh/id_rsa', originStatus: 0 }),
      line({ route: '/.env', status: 200, originStatus: 200 }),
      line({ route: '/.env', router: 'cj-guard-1@file', status: 403, originStatus: 0 }),
      line({ route: '/', originStatus: 200, contentType: 'text/html; charset=utf-8' }),
    ],
    { now: NOW }
  )
  assert.equal(ingested.inserted, 5)

  const rows = db.prepare('select path, canary, effective, pageview, origin_status from traffic_events order by id').all()
  const decoy = rows[0]
  assert.equal(decoy.canary, 'dotenv')
  assert.equal(decoy.effective, 0)
  assert.equal(decoy.pageview, 0)
  assert.equal(decoy.origin_status, 0)
  assert.equal(rows[1].canary, 'ssh-material')
  assert.equal(rows[2].canary, '')
  assert.equal(rows[2].effective, 1)
  assert.equal(rows[3].canary, '')
  assert.equal(rows[4].canary, '')

  const event = {
    receivedAt: new Date(NOW - 30000).toISOString(),
    trap: 'dotenv',
    requestId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    suspectedAI: true,
    tokenExpiresAt: new Date(NOW + 3600 * 1000).toISOString(),
    tokenExpired: false,
    sourceIp: '203.0.113.50',
    forwardedFor: '203.0.113.50',
    userAgent: 'python-requests/2.31',
    referer: null,
    accept: '*/*',
    acceptLanguage: null,
  }
  assert.equal(canary.ingestEvents([event, event], { nowMs: NOW }).inserted, 1)
  assert.equal(canary.ingestEvents([event], { nowMs: NOW }).inserted, 0)
  assert.equal(canary.ingestEvents([{ trap: 'dotenv' }], { nowMs: NOW }).inserted, 0)

  const report = canary.report({ range: '1h', nowMs: NOW })
  assert.equal(report.totals.trap_hits, 2)
  assert.equal(report.totals.callbacks, 1)
  assert.equal(report.totals.unique_callback_requests, 1)
  assert.equal(report.totals.suspected_ai, 1)
  assert.equal(report.totals.conversion, 0.5)
  assert.equal(report.series.length, 12)
  assert.equal(report.traps.find((row) => row.name === 'dotenv').hits, 1)
  assert.equal(report.traps.find((row) => row.name === 'dotenv').callbacks, 1)
  assert.equal(report.traps.find((row) => row.name === 'ssh-material').hits, 1)
  assert.equal(report.traps.find((row) => row.name === 'ssh-material').callbacks, 0)
  assert.equal(report.recent_hits.length, 2)
  assert.equal(report.recent_callbacks.length, 1)
  assert.equal(report.recent_callbacks[0].user_agent, 'python-requests/2.31')
  assert.equal(report.ingest.stored, 1)
})
