// Template semantics at the data layer: a template is exposed as a server
// type, and editing/deleting it must not rewrite the snapshot of a server that
// was already created from it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-templates-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_template_test_token'

const { db } = await import('../lib/db.mjs')
const templates = await import('../lib/templates.mjs')
const catalog = await import('../lib/catalog.mjs')

test('templates become server types and keep existing server specs frozen', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

  const image = catalog.IMAGES[0]
  const location = catalog.LOCATIONS[0]
  const created = templates.createTemplate({
    name: 'web-small',
    description: 'web node',
    cpus: 2,
    memory: 4,
    disk: 80,
    image,
    location,
    user_data: '#cloud-config\npackages: [nginx]',
    labels: { team: 'web' },
  })

  assert.equal(created.id, 1)
  const type = templates.templateType(created)
  assert.equal(type.id, 1001)
  assert.equal(type.template, true)
  assert.equal(type.cores, 2)
  assert.equal(type.image_name, image.name)
  assert.equal(templates.findServerType('web-small')?.id, 1001)
  assert.equal(templates.findServerType(1001)?.name, 'web-small')
  assert.equal(templates.findServerType('small')?.name, 'small')
  assert.ok(templates.allServerTypes().some((item) => item.id === 1001))
  assert.equal(templates.templateJson(created).usage, 0)

  // The server snapshot at launch time.
  const serverRow = {
    server_type_id: 1001,
    cpus: 2,
    memory: 4,
    disk: 80,
    image_id: image.id,
    image_name: image.name,
  }
  assert.equal(templates.typeForServer(serverRow).cores, 2)

  templates.updateTemplate(created.id, {
    name: 'web-small',
    description: 'bigger now',
    cpus: 8,
    memory: 16,
    disk: 160,
    image,
    location,
  })
  assert.equal(templates.findServerType('web-small')?.cores, 8)
  // The old server still reports the specs it was created with.
  const frozen = templates.typeForServer(serverRow)
  assert.equal(frozen.cores, 2)
  assert.equal(frozen.memory, 4)
  assert.equal(frozen.disk, 80)

  templates.deleteTemplate(created.id)
  assert.equal(templates.findServerType('web-small'), null)
  assert.equal(templates.allServerTypes().some((item) => item.id === 1001), false)
  // A soft-deleted template still explains an existing server.
  assert.equal(templates.typeForServer(serverRow).name, 'web-small')
  assert.equal(templates.typeForServer(serverRow).deprecated, true)
  assert.equal(templates.templateNameConflict('web-small'), false)
  assert.ok(db.prepare('select count(*) as n from templates').get().n === 1)
})
