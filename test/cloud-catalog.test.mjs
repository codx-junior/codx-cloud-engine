// Catalog: deployment data, lookup helpers and architecture availability.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HOST_ARCH, SERVER_TYPES, findType, pricing, typeAvailable } from '../lib/catalog.mjs'

const byName = (name) => SERVER_TYPES.find((type) => type.name === name)

test('the example catalog exposes the neutral sample types', () => {
  const small = byName('small')
  assert.ok(small)
  assert.equal(small.cores, 1)
  assert.equal(small.memory, 2)
  assert.equal(small.disk, 20)
  assert.equal(small.storage_type, 'local')
  assert.equal(small.architecture, 'x86')
  assert.equal(small.prices[0].price_monthly.gross, '0.0000')

  assert.ok(byName('medium'))
  assert.ok(byName('small-arm'))
  assert.equal(SERVER_TYPES.length, 3)
})

test('availability follows the host architecture and aliases are optional catalog data', () => {
  assert.equal(typeAvailable(byName('small')), true)
  assert.equal(findType('small')?.name, 'small')
  assert.equal(findType('SMALL')?.name, 'small')
  assert.equal(findType('missing'), null)

  const arm = byName('small-arm')
  if (HOST_ARCH === 'x86') assert.equal(typeAvailable(arm), false)
  else assert.equal(typeAvailable(arm), true)

  const priced = pricing().server_types
  assert.ok(Array.isArray(priced))
  assert.ok(priced.every((type) => typeof type.available === 'boolean'))
})

test('CJ_CATALOG_FILE replaces the example catalog at runtime', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-catalog-'))
  const file = path.join(dataDir, 'catalog.json')
  const sample = JSON.parse(fs.readFileSync(new URL('../config/catalog.example.json', import.meta.url), 'utf8'))
  sample.serverTypes = [sample.serverTypes[0]]
  sample.serverTypes[0].name = 'custom-type'
  fs.writeFileSync(file, JSON.stringify(sample))
  const root = path.resolve(import.meta.dirname, '..')
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { CATALOG_FILE, SERVER_TYPES } from './lib/catalog.mjs'; console.log(CATALOG_FILE); console.log(SERVER_TYPES.map((t) => t.name).join(','))",
    ],
    { cwd: root, env: { ...process.env, CJ_CATALOG_FILE: file }, encoding: 'utf8' }
  )
  fs.rmSync(dataDir, { recursive: true, force: true })
  assert.match(output, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(output, /custom-type/)
})
