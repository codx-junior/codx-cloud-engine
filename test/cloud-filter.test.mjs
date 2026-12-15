// The analytics filter expression parser: allowlisted columns, bound values,
// no raw SQL. These tests also pin the field names the UI advertises.
import test from 'node:test'
import assert from 'node:assert/strict'
import { compileFilter, FILTER_FIELDS, FilterError, fieldNames } from '../lib/filter.mjs'

test('compiles SQL-like comparisons and boolean/string/number coercion', () => {
  const filter = compileFilter("status >= 400 AND path LIKE '/api/%' AND country = 'es'")
  assert.match(filter.sql, /status >= \?/)
  assert.match(filter.sql, /path LIKE \?/)
  assert.match(filter.sql, /country = \?/)
  assert.equal(filter.sql.includes('es'), false, 'values must be bound, not interpolated')
  assert.deepEqual(filter.params, [400, '/api/%', 'ES'])
  assert.deepEqual(filter.fields, ['status', 'path', 'country'])

  const bot = compileFilter('bot = true AND effective = 0')
  assert.deepEqual(bot.params, [1, 0])

  const ip = compileFilter("client_ip IN ('203.0.113.10', '198.51.100.7')")
  assert.match(ip.sql, /client_ip IN \(\?, \?\)/)
  assert.deepEqual(ip.params, ['203.0.113.10', '198.51.100.7'])

  const range = compileFilter('duration_ms BETWEEN 100 AND 2000')
  assert.match(range.sql, /BETWEEN \? AND \?/)
  assert.deepEqual(range.params, [100, 2000])

  const negated = compileFilter("NOT (status = 404 OR method = 'post')")
  assert.match(negated.sql, /NOT/)
  assert.deepEqual(negated.params, [404, 'POST'])

  const where = compileFilter('WHERE status = 404')
  assert.deepEqual(where.params, [404])

  const server = compileFilter("server = 'Web.Example'")
  assert.deepEqual(server.params, ['web.example'])
  assert.match(server.sql, /select name from servers/)
  assert.throws(() => compileFilter('WHERE'), FilterError)
})

test('supports aliases, dates and escaped string quotes', () => {
  const filter = compileFilter("referrer = 'google.com' AND ip = '::ffff:8.8.8.8'")
  assert.deepEqual(filter.params, ['google.com', '8.8.8.8'])
  assert.ok(filter.sql.includes('referrer_host'))
  assert.ok(filter.sql.includes('client_ip'))

  const date = compileFilter("at >= '2026-12-14T00:00:00Z'")
  assert.equal(date.params[0], Date.parse('2026-12-14T00:00:00Z'))

  const quote = compileFilter("path = 'it''s fine'")
  assert.deepEqual(quote.params, ["it's fine"])
})

test('rejects injection, unknown fields and malformed expressions', () => {
  for (const input of [
    '1 = 1',
    'status = 200; DROP TABLE traffic_events',
    'unknown = 1',
    'path = 404',
    "path LIKE 404",
    "path = 'unterminated",
    'status IN ()',
    'status = 200 OR',
    'bot > 1',
    "path NOT = 'x'",
  ]) {
    assert.throws(() => compileFilter(input), FilterError, input)
  }
  assert.equal(compileFilter('   '), null)
  assert.equal(fieldNames().includes('client_ip'), true)
  assert.equal(FILTER_FIELDS.client_ip.column, 'client_ip')
})
