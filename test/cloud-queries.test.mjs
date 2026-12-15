// Saved analytics queries: validation, upsert by name, context and deletion.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-queries-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_queries_test_token'

const queries = await import('../lib/queries.mjs')

test('saved queries are validated, updated by name and deletable', () => {
  const created = queries.saveSavedQuery({
    name: 'API errors from ES',
    query: "status >= 400 AND path LIKE '/api/%'",
    context: { server: '14', country: 'es', range: '7d', ip: '203.0.113.10' },
  })
  assert.equal(created.name, 'API errors from ES')
  assert.deepEqual(created.context, { server: '14', country: 'ES', ip: '203.0.113.10', range: '7d' })
  const updated = queries.saveSavedQuery({
    name: 'API errors from ES',
    query: 'status >= 500',
    context: { range: '24h', bogus: 'ignored' },
  })
  assert.equal(updated.id, created.id)
  assert.equal(updated.query, 'status >= 500')
  assert.deepEqual(updated.context, { range: '24h' })
  assert.equal(queries.listSavedQueries().length, 1)
  assert.equal(queries.deleteSavedQuery(created.id).id, created.id)
  assert.equal(queries.listSavedQueries().length, 0)
  assert.equal(queries.deleteSavedQuery(created.id), null)
})

test('saved queries require a name and a valid expression', () => {
  assert.throws(() => queries.saveSavedQuery({ name: '', query: 'status = 200' }), /name/)
  assert.throws(() => queries.saveSavedQuery({ name: 'x', query: '' }), /filter expression/)
  assert.throws(() => queries.saveSavedQuery({ name: 'x', query: 'status = 200; DROP TABLE x' }), /unexpected/)
})

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
