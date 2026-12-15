// Edge traffic analytics: the Traefik JSON log parser, the per-server report and
// the file-based collector. No Docker and no HTTP here; the route test covers
// the session wall.
//
//   npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-traffic-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_traffic_test_token'
process.env.CJ_TRAFFIC_COLLECT = '0'

const { db } = await import('../lib/db.mjs')
const traffic = await import('../lib/traffic.mjs')

const NOW = Date.parse('2026-12-14T12:00:00Z')
let counter = 0

function line({
  at = NOW - 60000,
  host = 'web.example.test',
  router = 'cj-server-7@file',
  route = '/',
  method = 'GET',
  status = 200,
  contentType = 'text/html; charset=utf-8',
  ua = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0',
  referrer = '',
  cookie = '',
  client = '203.0.113.10',
  bytes = 1000,
  duration = 2000000,
} = {}) {
  counter += 1
  return JSON.stringify({
    ClientAddr: `${client}:${40000 + counter}`,
    ClientHost: client,
    DownstreamContentSize: bytes,
    DownstreamStatus: status,
    Duration: duration,
    RequestAddr: host,
    RequestHost: host,
    RequestMethod: method,
    RequestPath: route,
    RouterName: router,
    StartUTC: new Date(at).toISOString(),
    'downstream_Content-Type': contentType,
    'request_User-Agent': ua,
    ...(referrer ? { 'request_Referer': referrer } : {}),
    ...(cookie ? { 'request_Cookie': `cxj_analytics=${cookie}` } : {}),
  })
}

function addServer(id, name, hostname) {
  db.prepare(
    `insert into servers
       (id, project_id, name, hostname, status, server_type_id, image_id, image_name, location_id,
        datacenter_id, cpus, memory, disk, http_port, ssh_port, created, updated)
     values (?, 1, ?, ?, 'running', 7, 1, 'ubuntu-24.04', 1, 1, 1, 2, 20, ?, ?, ?, ?)`
  ).run(id, name, hostname, 30000 + id, 31000 + id, '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')
}

addServer(7, 'web-1', 'web.example.test')
addServer(8, 'api-1', 'api.example.test')

test('parseAccessLine keeps the page/source shape and drops secrets', () => {
  const parsed = traffic.parseAccessLine(
    line({
      route: '/pricing?token=secret&utm_source=newsletter',
      referrer: 'https://www.google.com/search?q=cloud',
      cookie: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    })
  )
  assert.equal(parsed.path, '/pricing')
  assert.equal(parsed.pageview, true)
  assert.equal(parsed.source, 'campaign')
  assert.equal(parsed.referrer_host, 'google.com')
  assert.equal(parsed.bot, false)
  assert.equal(parsed.device, 'desktop')
  assert.equal(parsed.client_ip, '203.0.113.10')
  assert.match(parsed.visitor, /^c[0-9a-f]{16}$/)
  assert.equal(JSON.stringify(parsed).includes('token=secret'), false)
  assert.equal(JSON.stringify(parsed).includes('aaaaaaaa-bbbb'), false)

  const asset = traffic.parseAccessLine(
    line({ route: '/app.js', contentType: 'text/javascript; charset=utf-8' })
  )
  assert.equal(asset.pageview, false)
  assert.equal(asset.method, 'GET')

  const missing = traffic.parseAccessLine(
    line({ route: '/api/nope', status: 404, contentType: 'text/plain; charset=utf-8' })
  )
  assert.equal(missing.pageview, false)
  assert.equal(missing.status, 404)

  const bot = traffic.parseAccessLine(line({ ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }))
  assert.equal(bot.bot, true)
  assert.equal(bot.device, 'bot')

  // A dot-file probe that an SPA catch-all answers with 200 text/html is not a
  // page view, even though it looks like one in the log.
  assert.equal(traffic.parseAccessLine(line({ route: '/.env' })).pageview, false)

  assert.equal(traffic.parseAccessLine('not json'), null)
  assert.equal(traffic.parseAccessLine('{"RequestMethod":"GET"}'), null)
})

test('classifySource separates direct, internal, search, social, referral and campaigns', () => {
  assert.equal(traffic.classifySource('', 'web.example.test'), 'direct')
  assert.equal(traffic.classifySource('https://web.example.test/next', 'web.example.test'), 'internal')
  assert.equal(traffic.classifySource('https://www.bing.com/search?q=x', 'web.example.test'), 'search')
  assert.equal(traffic.classifySource('https://www.reddit.com/r/selfhosted', 'web.example.test'), 'social')
  assert.equal(traffic.classifySource('https://example.org/post', 'web.example.test'), 'referral')
  assert.equal(traffic.classifySource('', 'web.example.test', 'utm_medium=email'), 'email')
})

test('report aggregates per server and filters by server', () => {
  traffic.resetTrafficCaches()
  const lines = [
    line({ at: NOW - 10 * 60000, route: '/home', cookie: 'visitor-a' }),
    line({ at: NOW - 9 * 60000, route: '/home', cookie: 'visitor-a' }),
    line({ at: NOW - 8 * 60000, route: '/pricing', cookie: 'visitor-b' }),
    line({ at: NOW - 7 * 60000, route: '/api/fail', cookie: 'visitor-a', status: 500, contentType: 'application/json' }),
    line({ at: NOW - 6 * 60000, route: '/app.js', cookie: 'visitor-a', contentType: 'text/javascript' }),
    line({ at: NOW - 5 * 60000, route: '/home', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }),
    line({ at: NOW - 4 * 60000, host: 'api.example.test', router: 'cj-server-8@file', route: '/docs', cookie: 'visitor-c' }),
    line({ at: NOW - 3 * 60000, host: 'api.example.test', router: 'cj-server-8@file', route: '/api/read', cookie: 'visitor-c', contentType: 'application/json' }),
    line({ at: NOW - 2 * 60000, host: 'cloud.example.test', router: 'cj-cloud@file', route: '/' }),
    line({ at: NOW - 90 * 60000, route: '/older', cookie: 'visitor-a' }),
  ]
  const first = traffic.ingestLines(lines, { now: NOW })
  assert.equal(first.inserted, lines.length)
  // A re-read of the same log window is idempotent.
  assert.equal(traffic.ingestLines(lines, { now: NOW }).inserted, 0)

  const report = traffic.report({ range: '1h', now: NOW })
  assert.equal(report.totals.requests, 8)
  assert.equal(report.totals.pageviews, 5)
  assert.equal(report.totals.visitors, 4)
  assert.equal(report.totals.errors, 1)
  assert.equal(report.totals.server_errors, 1)
  assert.equal(report.totals.bot_requests, 1)
  assert.equal(report.series.length, 12)
  assert.equal(
    report.series.reduce((sum, row) => sum + row.bot_requests, 0),
    1,
    'the bot series must carry the bot requests per bucket'
  )
  assert.equal(report.totals.total_requests, report.totals.requests + report.totals.bot_requests)
  assert.ok(report.totals.real_rate > 0 && report.totals.real_rate < 1)
  assert.ok(report.totals.bot_rate > 0 && report.totals.bot_rate < 1)
  assert.equal(Math.round(report.totals.real_rate * 100 + report.totals.bot_rate * 100), 100)

  const web = report.servers.find((row) => row.id === 7)
  assert.equal(web.name, 'web-1')
  assert.equal(web.requests, 5)
  assert.equal(web.pageviews, 3)
  assert.equal(web.visitors, 2)
  assert.equal(web.errors, 1)
  assert.deepEqual(web.hosts, ['web.example.test'])

  const api = report.servers.find((row) => row.id === 8)
  assert.equal(api.requests, 2)
  assert.equal(api.pageviews, 1)

  const unattributed = report.servers.find((row) => row.id === null)
  assert.equal(unattributed.requests, 1)
  assert.equal(unattributed.name, 'Unattributed hosts')

  assert.equal(report.pages[0].path, '/home')
  assert.equal(report.pages[0].pageviews, 2)
  assert.ok(report.paths.some((row) => row.path === '/api/fail'))
  assert.ok(report.sources.some((row) => row.key === 'direct'))
  assert.ok(report.devices.some((row) => row.key === 'desktop'))
  assert.ok(report.statuses.some((row) => row.key === 500))

  const onlyWeb = traffic.report({ range: '1h', now: NOW, server: '7' })
  assert.equal(onlyWeb.totals.requests, 5)
  assert.equal(onlyWeb.totals.pageviews, 3)
  assert.deepEqual(onlyWeb.servers.map((row) => row.id), [7])

  const onlyApi = traffic.report({ range: '1h', now: NOW, server: '8' })
  assert.equal(onlyApi.totals.requests, 2)

  const onlyEdge = traffic.report({ range: '1h', now: NOW, server: 'unattributed' })
  assert.equal(onlyEdge.totals.requests, 1)
  assert.deepEqual(onlyEdge.servers.map((row) => row.id), [null])
  const byName = traffic.report({ range: '1h', now: NOW, query: "server = 'web-1'" })
  assert.equal(byName.totals.requests, web.requests)

  // The previous window of a 1h report is [now-2h, now-1h), so the one older
  // page view is the only comparison point.
  assert.equal(report.previous.requests, 1)
  assert.equal(report.range.bucket_seconds, 300)
  assert.equal(report.ingest.stored, lines.length)
})

test('the report aggregates countries and supports a country filter', () => {
  db.prepare("update traffic_events set country = 'ES', country_scanned = 1").run()
  db.prepare("update traffic_events set country = 'US' where path = '/docs'").run()
  const report = traffic.report({ range: '1h', now: NOW })
  const es = report.countries.find((row) => row.code === 'ES')
  const us = report.countries.find((row) => row.code === 'US')
  assert.ok(es && es.requests > 0)
  assert.ok(us && us.requests > 0)
  assert.equal(report.country_unknown, 0)
  const onlyEs = traffic.report({ range: '1h', now: NOW, country: 'es' })
  assert.equal(onlyEs.totals.requests, es.requests)
  // The map keeps the full distribution for context even while the KPIs are
  // filtered; the selected country is highlighted client-side.
  assert.ok(onlyEs.countries.some((row) => row.code === 'ES'))
  assert.ok(onlyEs.countries.some((row) => row.code === 'US'))
})

test('the report lists source IPs and filters by an exact IP', () => {
  db.prepare("update traffic_events set client_ip = '203.0.113.10', client_ip_scanned = 1").run()
  db.prepare("update traffic_events set client_ip = '198.51.100.7' where path = '/docs'").run()
  const report = traffic.report({ range: '1h', now: NOW })
  assert.equal(report.ip_storage, true)
  assert.ok(report.ips.some((row) => row.ip === '203.0.113.10'))
  assert.ok(report.ips.some((row) => row.ip === '198.51.100.7'))
  const filtered = traffic.report({ range: '1h', now: NOW, ip: '198.51.100.7' })
  assert.equal(filtered.totals.pageviews, 1)
  assert.equal(filtered.totals.requests, 1)
  assert.ok(filtered.ips.length >= 2, 'the IP list stays around for switching sources')
  assert.equal(filtered.ips.find((row) => row.ip === '198.51.100.7').requests, 1)
})

test('the report applies a SQL-like filter expression to its sections', () => {
  const errors = traffic.report({ range: '1h', now: NOW, query: "status >= 400 AND path = '/api/fail'" })
  assert.equal(errors.totals.requests, 1)
  assert.equal(errors.totals.errors, 1)
  assert.equal(errors.ips.length, 1)
  assert.equal(errors.ips[0].errors, 1)
  const us = traffic.report({ range: '1h', now: NOW, query: "WHERE country = 'US'" })
  assert.equal(us.totals.requests, 1)
  const none = traffic.report({ range: '1h', now: NOW, query: "path = '/not-here'" })
  assert.equal(none.totals.requests, 0)
  assert.deepEqual(none.ips, [])
  assert.throws(() => traffic.report({ range: '1h', now: NOW, query: 'bogus = 1' }), /unknown field/)
})

test('the file collector reads incrementally and never duplicates a line', async (t) => {
  const logFile = path.join(dataDir, 'traefik-access.log')
  fs.writeFileSync(
    logFile,
    [line({ at: NOW - 30000, route: '/one', cookie: 'file-a' }), line({ at: NOW - 20000, route: '/two', cookie: 'file-b' })].join('\n') + '\n'
  )
  process.env.CJ_TRAEFIK_ACCESS_LOG = logFile
  process.env.CJ_TRAFFIC_COLLECT = '1'
  traffic.resetTrafficCaches()
  t.after(() => {
    process.env.CJ_TRAFFIC_COLLECT = '0'
    delete process.env.CJ_TRAEFIK_ACCESS_LOG
    traffic.stopCollector()
  })

  const first = await traffic.collectNow({ backfill: true, now: NOW })
  assert.equal(first.ok, true)
  assert.equal(first.ingested, 2)

  fs.appendFileSync(logFile, line({ at: NOW - 10000, route: '/three', cookie: 'file-c' }) + '\n')
  const second = await traffic.collectNow({ now: NOW })
  assert.equal(second.ok, true)
  assert.equal(second.ingested, 1)

  const third = await traffic.collectNow({ now: NOW })
  assert.equal(third.ok, true)
  assert.equal(third.ingested, 0)

  const state = traffic.ingestState()
  assert.equal(state.enabled, true)
  assert.equal(state.source, 'file')
  assert.equal(state.target, logFile)
  assert.ok(state.stored >= 3)
})

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
})
