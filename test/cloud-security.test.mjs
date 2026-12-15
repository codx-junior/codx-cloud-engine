// Security rules and threat analysis at the data layer: classification, rule
// compilation, the guard view and the threat report. The HTTP wall and route
// generation are covered by cloud-console-routes.test.mjs.
//
//   npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-security-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_security_test_token'
process.env.CJ_TRAFFIC_COLLECT = '0'

const { db } = await import('../lib/db.mjs')
const security = await import('../lib/security.mjs')
const traffic = await import('../lib/traffic.mjs')

const NOW = Date.now()

function addServer(id, name, hostname, status = 'running') {
  db.prepare(
    `insert into servers
       (id, project_id, name, hostname, status, server_type_id, image_id, image_name, location_id,
        datacenter_id, cpus, memory, disk, http_port, ssh_port, created, updated)
     values (?, 1, ?, ?, ?, 7, 1, 'ubuntu-24.04', 1, 1, 2, 4, 40, ?, ?, ?, ?)`
  ).run(id, name, hostname, status, 30000 + id, 31000 + id, '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')
}

let counter = 0
function line({
  at = NOW - 60000,
  host = 'dev.example.test',
  router = 'cj-server-14@file',
  route = '/',
  method = 'GET',
  status = 200,
  contentType = 'text/html; charset=utf-8',
  ua = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120',
  client = '203.0.113.20',
} = {}) {
  counter += 1
  return JSON.stringify({
    ClientAddr: `${client}:${50000 + counter}`,
    ClientHost: client,
    DownstreamContentSize: 900,
    DownstreamStatus: status,
    Duration: 1000000,
    RequestAddr: host,
    RequestHost: host,
    RequestMethod: method,
    RequestPath: route,
    RouterName: router,
    StartUTC: new Date(at).toISOString(),
    'downstream_Content-Type': contentType,
    'request_User-Agent': ua,
  })
}

addServer(14, 'dev.example.test', 'dev.example.test')
addServer(15, 'other.example.test', 'other.example.test')

test('classifyRequest labels the prompt examples and keeps 2xx HTML as observed', () => {
  const classify = (input) => security.classifyRequest({ status: 200, method: 'GET', contentType: 'text/html', ...input })
  assert.equal(classify({ path: '/.env' }).threat, 'dotfiles')
  assert.equal(classify({ path: '/.env' }).effective, false)
  assert.equal(classify({ path: '/.env', contentType: 'text/plain' }).effective, true)
  assert.equal(classify({ path: '/admin/.env' }).threat, 'dotfiles')
  assert.equal(classify({ path: '/administrator/.env' }).threat, 'dotfiles')
  assert.equal(classify({ path: '/app/.env' }).threat, 'dotfiles')
  assert.equal(classify({ path: '/_environment' }).threat, 'debug')
  assert.equal(classify({ path: '/_phpinfo.php' }).threat, 'debug')
  assert.equal(classify({ path: '/_profiler/phpinfo' }).threat, 'debug')
  assert.equal(classify({ path: '/administrator/', status: 200 }).threat, 'cms')
  assert.equal(classify({ path: '/../etc/passwd' }).threat, 'traversal')
  assert.equal(classify({ path: '/', method: 'TRACE' }).threat, 'dangerous-methods')
  assert.equal(classify({ path: '/', userAgent: 'sqlmap/1.7' }).threat, 'scanner')
  assert.equal(classify({ path: '/' }).threat, '')
  assert.equal(security.responseKind('application/json'), 'json')
  assert.equal(security.responseKind(''), 'none')
})

test('baseline rules, settings, guard compilation and validation', () => {
  const rules = security.listRules(14)
  assert.equal(rules.length, security.BASELINE_RULES.length)
  const dotfiles = rules.find((rule) => rule.baseline_id === 'dotfiles')
  assert.ok(dotfiles)
  assert.equal(dotfiles.action, 'observe')
  assert.match(dotfiles.compiled, /PathRegexp/)
  assert.doesNotMatch(dotfiles.compiled, /\\\\\\\\./)

  assert.equal(security.getSettings(14).mode, 'observe')
  security.updateSettings(14, { mode: 'block' })
  security.updateRule(dotfiles.id, { action: 'block' })
  const guards = security.guardRules()
  const guard = guards.find((entry) => entry.row.id === dotfiles.id)
  assert.ok(guard)
  assert.match(guard.expression, /Host\(`dev\.example\.test`\)/)
  assert.match(guard.expression, /PathRegexp/)
  assert.match(guard.expression, /!Path\(`\/api\/health`\)/)
  assert.match(guard.expression, /!PathPrefix\(`\/\.well-known\/acme-challenge\/`\)/)

  // Rate limits only enforce in block mode.
  security.updateSettings(14, { rate_limit: { average: 10, burst: 20, period: '1s' } })
  assert.equal(security.rateLimitedServers().get(14).average, 10)
  security.updateSettings(14, { mode: 'observe' })
  assert.equal(security.rateLimitedServers().has(14), false)

  const custom = security.createRule(14, {
    name: 'Block a path',
    matcher_type: 'path_exact',
    matcher: '/secret',
    action: 'block',
    deny_status: 404,
    priority: 200,
  })
  assert.equal(custom.source, 'custom')
  assert.equal(custom.deny_status, 404)
  security.updateSettings(14, { mode: 'block' })
  assert.equal(security.guardRules().length, 2)
  assert.throws(
    () => security.createRule(14, { name: 'bad', matcher_type: 'path_regex', matcher: '(?<=x)/y', action: 'block' }),
    /look-around/
  )
  security.deleteRule(custom.id)
  assert.equal(security.guardRules().length, 1)
})

test('ingested threats are reported, counted by rule and attributed to guards', async () => {
  traffic.resetTrafficCaches()
  const rules = security.listRules(14)
  const dotfiles = rules.find((rule) => rule.baseline_id === 'dotfiles')
  const custom = security.createRule(14, {
    name: 'Block the dotfile probe',
    matcher_type: 'path_exact',
    matcher: '/.env',
    action: 'block',
  })
  const lines = [
    line({ route: '/.env', contentType: 'text/html' }),
    line({ route: '/.env', contentType: 'text/plain' }),
    line({ route: '/_environment' }),
    line({ route: '/' }),
    line({ route: '/.env', router: `cj-guard-${custom.id}@file`, status: 403 }),
  ]
  const ingested = traffic.ingestLines(lines, { now: NOW })
  assert.equal(ingested.inserted, 5)

  const report = security.threatReport({ range: '1h', server: '14', now: NOW })
  assert.equal(report.totals.requests, 4)
  assert.equal(report.totals.blocked, 1)
  assert.equal(report.totals.effective, 1)
  assert.ok(report.categories.some((row) => row.threat === 'dotfiles' && row.blocked === 1))
  assert.ok(report.paths.some((row) => row.path === '/.env' && row.server_ids.includes(14)))

  const after = security.listRules(14)
  const baselineAfter = after.find((rule) => rule.id === dotfiles.id)
  assert.ok(baselineAfter.hits >= 3)
  const customAfter = after.find((rule) => rule.id === custom.id)
  assert.equal(customAfter.blocked, 1)
  assert.equal(customAfter.hits, 1)

  const preview = security.previewRule({ server: '14', matcherType: 'path_exact', matcher: '/.env', range: '1h', now: NOW })
  assert.equal(preview.matched_requests, 3)
  assert.ok(preview.paths.some((row) => row.path === '/.env'))

  // An old row without threat_scanned is classified by the startup backfill.
  db.prepare(
    `insert into traffic_events (at, host, path, method, status, visitor, server_id, dedupe)
     values (?, 'dev.example.test', '/_profiler/phpinfo', 'GET', 404, 'v-old', 14, 'manual-old-row')`
  ).run(NOW - 120000)
  const backfilled = await security.backfillThreats()
  assert.ok(backfilled >= 1)
  const row = db.prepare("select threat, threat_scanned from traffic_events where dedupe = 'manual-old-row'").get()
  assert.equal(row.threat, 'debug')
  assert.equal(row.threat_scanned, 1)
})

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
})
