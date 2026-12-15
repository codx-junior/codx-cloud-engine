// Creating an app from a git repository URL: the app definition can be
// imported into the catalog, resolved for a preview, or snapshotted on a
// server without joining the shared catalog.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-source-'))
const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-source-repo-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_app_source_test_token'
process.env.CJ_APP_REPOS = 'off'

const { db } = await import('../lib/db.mjs')
const apps = await import('../lib/apps.mjs')

function writeApp(folder, { id, version = '1.0.0' }) {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, 'app.json'),
    `${JSON.stringify(
      {
        format: 1,
        id,
        version,
        name: `Test ${id}`,
        category: 'Test',
        description: `Test app ${id}`,
        image: 'ubuntu-24.04',
        port: 80,
        defaults: { cpus: 1, memory: 2, disk: 20 },
        tags: ['test'],
        install: 'install.sh',
      },
      null,
      2
    )}\n`
  )
  fs.writeFileSync(
    path.join(folder, 'install.sh'),
    `# install ${id}\ncat > "$USAGE_FILE" <<USAGE\nURL: https://$CJ_HOSTNAME/\nUSAGE\n`
  )
}

test('a single-app repository resolves without a selector and a multi-app repository needs one', (t) => {
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  writeApp(repoRoot, { id: 'solo' })
  const resolved = apps.resolveRepoApp(repoRoot, { refresh: false })
  assert.equal(resolved.app.id, 'solo')
  assert.equal(resolved.app.category, 'Test')
  assert.equal(resolved.app.builtin, true)
  assert.equal(resolved.app.source, repoRoot)
  assert.equal(resolved.app.source_path, '.')

  const multi = path.join(repoRoot, 'multi')
  writeApp(path.join(multi, 'apps', 'alpha'), { id: 'alpha' })
  writeApp(path.join(multi, 'apps', 'beta'), { id: 'beta', version: '2.0.0' })
  assert.throws(() => apps.resolveRepoApp(multi, { refresh: false }), /contains several apps/)
  assert.equal(apps.resolveRepoApp(multi, { app: 'beta', refresh: false }).app.version, '2.0.0')
  assert.throws(
    () => apps.resolveRepoApp(multi, { app: 'missing', refresh: false }),
    /is not in/
  )
})

test('a public app source must be a git URL, not a local folder', (t) => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-local-'))
  t.after(() => fs.rmSync(local, { recursive: true, force: true }))
  writeApp(local, { id: 'local-app' })
  assert.throws(() => apps.resolveRepoApp(local, { remoteOnly: true, refresh: false }), /must be a git repository URL/)
  assert.throws(() => apps.resolveRepoApp(`file://${local}`, { remoteOnly: true, refresh: false }), /must be a git repository URL/)
})

test('importRepoApp creates a catalog row and a server keeps its own snapshot', (t) => {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-import-'))
  t.after(() => fs.rmSync(source, { recursive: true, force: true }))
  writeApp(path.join(source, 'apps', 'imported'), { id: 'imported' })
  const result = apps.importRepoApp(`${source}::apps/imported`, { refresh: false })
  assert.equal(result.app.id, 'imported')
  assert.equal(result.app.source, `${source}::apps/imported`)
  assert.equal(result.app.source_path, '.')
  assert.ok(result.app.source_hash)
  assert.equal(apps.findApp('imported')?.name, 'Test imported')
  assert.throws(() => apps.importRepoApp(`${source}::apps/imported`, { refresh: false }), /already exists/)

  // A server definition can point at a repository snapshot that is not in the
  // catalog, and the snapshot survives the catalog changing later.
  const snapshot = apps.appSnapshot({ ...result.app, id: 'snap', name: 'Snapshot', script: 'echo snap' })
  const row = { app_id: 'snap', app_name: 'Snapshot', app_definition: snapshot }
  assert.equal(apps.appForServer(row).script, 'echo snap')
  assert.equal(apps.findApp('snap'), null)
  assert.equal(apps.appForServer({ app_id: 'imported' }).id, 'imported')

  const columns = db.prepare('pragma table_info(servers)').all().map((column) => column.name)
  assert.ok(columns.includes('app_source'))
  assert.ok(columns.includes('app_definition'))
})
