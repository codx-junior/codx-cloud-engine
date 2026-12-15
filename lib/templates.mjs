// Instance templates: admin-defined launch presets that the API sees as
// server types.
//
// Built-in catalog ids stay untouched. A template gets the exposed id
// 1000 + its row id, so `POST /v1/servers {"server_type":"web-small"}` and
// `{"server_type":1001}` mean the same thing. The server row snapshots the
// specs and image, so editing or deleting a template never changes a server
// that is already running.

import { db, PROJECT_ID, now } from './db.mjs'
import * as catalog from './catalog.mjs'

export const TEMPLATE_TYPE_BASE = 1000

function parseLabels(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value || {}
  } catch {
    return {}
  }
}

function imageFor(row) {
  return (
    catalog.IMAGES.find((image) => image.id === row.image_id) ||
    catalog.IMAGES.find((image) => image.name === row.image_name) ||
    { id: row.image_id, name: row.image_name }
  )
}

function locationFor(row) {
  return catalog.LOCATIONS.find((location) => location.id === row.location_id) || catalog.LOCATIONS[0] || null
}

export function templateType(row) {
  const image = imageFor(row)
  const location = locationFor(row)
  return {
    id: TEMPLATE_TYPE_BASE + row.id,
    name: row.name,
    description: row.description || `Template ${row.name}`,
    cores: row.cpus,
    memory: row.memory,
    disk: row.disk,
    storage_type: 'local',
    cpu_type: 'shared',
    architecture: 'x86',
    deprecated: Boolean(row.deleted_at),
    prices: [],
    template: true,
    template_id: row.id,
    image: image ? { id: image.id, name: image.name } : null,
    image_name: row.image_name,
    location: location ? { id: location.id, name: location.name } : null,
    location_name: location?.name || null,
  }
}

export function templateJson(row) {
  const image = imageFor(row)
  const location = locationFor(row)
  return {
    id: row.id,
    type_id: TEMPLATE_TYPE_BASE + row.id,
    name: row.name,
    description: row.description || '',
    cpus: row.cpus,
    memory: row.memory,
    disk: row.disk,
    image: image ? { id: image.id, name: image.name } : null,
    image_name: row.image_name,
    location: location ? { id: location.id, name: location.name } : null,
    location_name: location?.name || null,
    user_data: row.user_data || '',
    labels: parseLabels(row.labels),
    created: row.created,
    updated: row.updated,
    active: !row.deleted_at,
    usage: templateUsage(row.id),
  }
}

export function listTemplates({ includeDeleted = false } = {}) {
  const where = includeDeleted ? '' : 'where deleted_at is null'
  return db.prepare(`select * from templates ${where} order by id desc`).all()
}

export function templateById(id, { includeDeleted = false } = {}) {
  const number = Number(id)
  if (!Number.isInteger(number) || number < 1) return null
  const where = includeDeleted ? '' : 'and deleted_at is null'
  return db.prepare(`select * from templates where id = ? ${where}`).get(number) || null
}

export function templateForServerType(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  const number = Number(text)
  if (Number.isInteger(number) && number >= TEMPLATE_TYPE_BASE) {
    return templateById(number - TEMPLATE_TYPE_BASE)
  }
  return (
    db.prepare('select * from templates where lower(name) = lower(?) and deleted_at is null').get(text) || null
  )
}

export function templateNameConflict(name, excludeId = null) {
  const row = db
    .prepare('select id from templates where lower(name) = lower(?) and deleted_at is null')
    .get(String(name))
  return Boolean(row) && Number(row.id) !== Number(excludeId)
}

export function findServerType(value) {
  const builtIn = catalog.findType(value)
  if (builtIn && !builtIn.deleted) return builtIn
  const row = builtIn ? null : templateForServerType(value)
  return row ? templateType(row) : null
}

export function allServerTypes() {
  return [...catalog.SERVER_TYPES.filter((type) => !type.deleted), ...listTemplates().map(templateType)]
}

// Serialization of an existing server: a soft-deleted template still explains
// what the server was launched from, and an orphaned type id falls back to the
// specs snapshot stored on the server row.
export function typeForServer(row) {
  const builtIn = catalog.SERVER_TYPES.find((type) => type.id === row.server_type_id)
  if (builtIn) {
    // The server row is the snapshot: editing a built-in type changes future
    // launches, not the specs an existing server reports.
    const snapshot = { ...builtIn, cores: row.cpus, memory: row.memory, disk: row.disk }
    delete snapshot.deleted
    return snapshot
  }
  const template = templateById(Number(row.server_type_id) - TEMPLATE_TYPE_BASE, { includeDeleted: true })
  if (template) {
    // Serialize the snapshot stored on the server, not the template's current
    // values: editing a template must not rewrite the specs of old servers.
    const type = templateType(template)
    return {
      ...type,
      cores: row.cpus,
      memory: row.memory,
      disk: row.disk,
      image: row.image_id ? { id: row.image_id, name: row.image_name } : type.image,
      image_name: row.image_name || type.image_name,
    }
  }
  return {
    id: row.server_type_id,
    name: `type-${row.server_type_id}`,
    description: 'unknown type snapshot',
    cores: row.cpus,
    memory: row.memory,
    disk: row.disk,
    storage_type: 'local',
    cpu_type: 'shared',
    architecture: 'x86',
    deprecated: true,
    prices: [],
  }
}

export function templateUsage(id) {
  return (
    db
      .prepare('select count(*) as n from servers where server_type_id = ? and deleted_at is null')
      .get(TEMPLATE_TYPE_BASE + Number(id))?.n || 0
  )
}

export function createTemplate({ name, description = '', cpus, memory, disk, image, location, user_data = '', labels = {} }) {
  const at = now()
  const info = db
    .prepare(
      `insert into templates
         (project_id, name, description, cpus, memory, disk, image_id, image_name, location_id, user_data, labels, created, updated)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      PROJECT_ID,
      String(name),
      String(description || ''),
      Number(cpus),
      Number(memory),
      Number(disk),
      Number(image.id),
      String(image.name),
      Number(location.id),
      String(user_data || ''),
      JSON.stringify(labels || {}),
      at,
      at
    )
  return db.prepare('select * from templates where id = ?').get(Number(info.lastInsertRowid))
}

export function updateTemplate(id, { name, description = '', cpus, memory, disk, image, location, user_data = '', labels = {} }) {
  const row = templateById(id)
  if (!row) return null
  db.prepare(
    `update templates
        set name = ?, description = ?, cpus = ?, memory = ?, disk = ?, image_id = ?, image_name = ?,
            location_id = ?, user_data = ?, labels = ?, updated = ?
      where id = ?`
  ).run(
    String(name),
    String(description || ''),
    Number(cpus),
    Number(memory),
    Number(disk),
    Number(image.id),
    String(image.name),
    Number(location.id),
    String(user_data || ''),
    JSON.stringify(labels || {}),
    now(),
    row.id
  )
  return db.prepare('select * from templates where id = ?').get(row.id)
}

export function deleteTemplate(id) {
  const row = templateById(id)
  if (!row) return null
  db.prepare('update templates set deleted_at = ?, updated = ? where id = ?').run(now(), now(), row.id)
  return db.prepare('select * from templates where id = ?').get(row.id)
}
