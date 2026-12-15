// Saved analytics filter queries. The expression itself is validated by
// lib/filter.mjs before it is stored; this module only owns the name, the
// context snapshot and the database row.

import { db, now } from './db.mjs'
import { compileFilter } from './filter.mjs'
import { TRAFFIC_RANGES } from './ranges.mjs'

function parseContext(value) {
  if (value && typeof value === 'object') return value
  try {
    const parsed = JSON.parse(value || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function cleanContext(input = {}) {
  const source = parseContext(input)
  const context = {}
  const server = String(source.server ?? '').trim()
  if (server) context.server = server.slice(0, 32)
  const country = String(source.country ?? '').trim().toUpperCase()
  if (/^[A-Z]{2}$/.test(country)) context.country = country
  const ip = String(source.ip ?? '').trim()
  if (ip) context.ip = ip.slice(0, 64)
  const range = String(source.range ?? '').trim()
  if (TRAFFIC_RANGES[range]) context.range = range
  return context
}

function serialize(row) {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    context: parseContext(row.context),
    created: row.created,
    updated: row.updated,
    created_by: row.created_by,
  }
}

export function listSavedQueries() {
  return db.prepare('select * from saved_queries order by name collate nocase').all().map(serialize)
}

export function findSavedQuery(id) {
  const row = db.prepare('select * from saved_queries where id = ?').get(Number(id))
  return row ? serialize(row) : null
}

export function saveSavedQuery({ name, query, context } = {}, actor = 'admin') {
  const label = String(name || '').trim()
  if (!label || label.length > 80) throw new Error('saved query name must be 1-80 characters')
  const expression = String(query || '').trim()
  const compiled = compileFilter(expression)
  if (!compiled) throw new Error('a saved query needs a filter expression')
  const at = now()
  const contextJson = JSON.stringify(cleanContext(context))
  db.prepare(
    `insert into saved_queries (name, query, context, created, updated, created_by)
     values (?, ?, ?, ?, ?, ?)
     on conflict(name) do update set
       query = excluded.query,
       context = excluded.context,
       updated = excluded.updated,
       created_by = excluded.created_by`
  ).run(label, expression, contextJson, at, at, actor)
  const row = db.prepare('select * from saved_queries where name = ?').get(label)
  return serialize(row)
}

export function deleteSavedQuery(id) {
  const row = db.prepare('select * from saved_queries where id = ?').get(Number(id))
  if (!row) return null
  db.prepare('delete from saved_queries where id = ?').run(row.id)
  return serialize(row)
}
