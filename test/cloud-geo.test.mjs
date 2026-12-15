// GeoIP lookup used by the traffic-origin map. The database is a runtime
// download (DB-IP Lite), so these checks skip on a checkout that has not run
// `npm run geoip:update`; the module itself must still load.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'

const database = path.resolve(
  process.env.CJ_GEOIP_DB || path.join(import.meta.dirname, '..', 'var', 'geoip', 'dbip-country-lite.mmdb')
)
const { countryForIp, geoStatus } = await import('../lib/geo.mjs')

test('geo module degrades to an empty country when the database is absent', () => {
  assert.equal(typeof geoStatus().available, 'boolean')
  assert.equal(countryForIp(''), '')
  assert.equal(countryForIp('127.0.0.1'), '')
  assert.equal(countryForIp('192.168.1.10'), '')
})

test('countryForIp resolves public IPv4 and IPv6 when DB-IP Lite is installed', { skip: !existsSync(database) }, () => {
  assert.equal(geoStatus().available, true)
  assert.equal(countryForIp('8.8.8.8'), 'US')
  assert.equal(countryForIp('1.1.1.1'), 'AU')
  assert.equal(countryForIp('2a00:1450:4001::1'), 'DE')
  assert.equal(countryForIp('::ffff:8.8.8.8'), 'US')
})
