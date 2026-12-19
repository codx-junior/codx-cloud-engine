// App repositories: local/remote loading, source syntax, sync updates and
// preservation of local operator edits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'apps-repo')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-repos-'))
const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-source-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_app_repos_test_token'
process.env.CJ_APP_REPOS = 'off'
process.env.CJ_APP_OFFICIAL_REPO = sourceRoot

const appRepos = await import('../lib/appRepos.mjs')
const apps = await import('../lib/apps.mjs')

function writeApp(folder, { id, version = '1.0.0', name = `Test ${id}`, script = null }) {
  fs.mkdirSync(folder, { recursive: true })
  const manifest = {
    format: 1,
    id,
    version,
    name,
    category: 'Test',
    description: `Test app ${id}`,
    image: 'ubuntu-24.04',
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 20 },
    tags: ['test'],
    install: 'install.sh',
  }
  fs.writeFileSync(path.join(folder, 'app.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  fs.writeFileSync(
    path.join(folder, 'install.sh'),
    script ||
      `# install ${id}\ncat > "$USAGE_FILE" <<EOF\nURL: https://$CJ_HOSTNAME/\nEOF\n`
  )
}

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

writeApp(path.join(sourceRoot, 'apps', 'alpha'), { id: 'alpha' })
writeApp(path.join(sourceRoot, 'apps', 'beta'), { id: 'beta', version: '2.3.4' })

test('source syntax accepts local folders, refs and repository subfolders', () => {
  const local = appRepos.parseAppSource('/srv/apps')
  assert.equal(local.remote, false)
  assert.equal(local.location, '/srv/apps')
  const remote = appRepos.parseAppSource('https://github.com/org/apps.git#v1.2.3::apps/my-app')
  assert.equal(remote.remote, true)
  assert.equal(remote.ref, 'v1.2.3')
  assert.equal(remote.subpath, 'apps/my-app')
  assert.throws(() => appRepos.parseAppSource('https://github.com/org/apps.git::../escape'), /stay inside/)
})

test('the loader discovers single-app and multi-app folders', () => {
  const multi = path.join(sourceRoot, 'multi')
  writeApp(path.join(multi, 'apps', 'alpha'), { id: 'alpha' })
  writeApp(path.join(multi, 'apps', 'beta'), { id: 'beta', version: '2.3.4' })
  const loaded = appRepos.loadAppRepository(multi, { refresh: false })
  assert.equal(loaded.apps.length, 2)
  assert.deepEqual(
    loaded.apps.map((app) => [app.id, app.version]).sort(),
    [['alpha', '1.0.0'], ['beta', '2.3.4']]
  )
  const single = appRepos.loadAppRepository(path.join(multi, 'apps', 'alpha'), { refresh: false })
  assert.equal(single.apps.length, 1)
  assert.equal(single.apps[0].source_path, '.')
  const subpath = appRepos.loadAppRepository(`${multi}::apps/beta`, { refresh: false })
  assert.equal(subpath.apps.length, 1)
  assert.equal(subpath.apps[0].id, 'beta')
})

test('a remote git source is cloned, pinned by ref and refreshed', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-git-'))
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-cache-'))
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true })
    fs.rmSync(cacheRoot, { recursive: true, force: true })
  })
  git(['init', '-b', 'main'], repo)
  git(['config', 'user.email', 'test@example.test'], repo)
  git(['config', 'user.name', 'Test'], repo)
  writeApp(path.join(repo, 'apps', 'gamma'), { id: 'gamma' })
  git(['add', '.'], repo)
  git(['commit', '-m', 'gamma 1.0.0'], repo)
  const spec = `file://${repo}#main::apps/gamma`
  const first = appRepos.loadAppRepository(spec, { refresh: true, cacheRoot })
  assert.equal(first.apps[0].version, '1.0.0')
  writeApp(path.join(repo, 'apps', 'gamma'), { id: 'gamma', version: '1.1.0' })
  git(['add', '.'], repo)
  git(['commit', '-m', 'gamma 1.1.0'], repo)
  const second = appRepos.loadAppRepository(spec, { refresh: true, cacheRoot })
  assert.equal(second.apps[0].version, '1.1.0')
})

test('sync creates repository apps, follows updates and preserves local edits', (t) => {
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(sourceRoot, { recursive: true, force: true })
  })
  const initial = apps.syncAppRepos({ refresh: false })
  assert.equal(initial.totals.created, 2)
  const alpha = apps.findApp('alpha')
  assert.equal(alpha.version, '1.0.0')
  assert.equal(alpha.source, sourceRoot)
  assert.equal(alpha.source_path, 'apps/alpha')
  assert.equal(alpha.builtin, true)
  assert.match(alpha.source_hash, /^[0-9a-f]{64}$/)
  assert.match(apps.installScript(alpha, { hostname: 'alpha.example.test' }), /export CJ_APP_VERSION="1\.0\.0"/)
  const official = apps.listAppRepos().find((repo) => repo.origin === 'official')
  assert.ok(official, 'the official repository is always present')
  assert.equal(official.spec, sourceRoot)
  assert.equal(official.protected, true)
  assert.throws(() => apps.removeAppRepo(official.id), /cannot be removed/)

  // A repository version update follows a row without local edits.
  writeApp(path.join(sourceRoot, 'apps', 'alpha'), { id: 'alpha', version: '1.1.0' })
  const updated = apps.syncAppRepos({ refresh: false })
  assert.deepEqual(updated.sources[0].updated, ['alpha'])
  assert.equal(apps.findApp('alpha').version, '1.1.0')

  // Local operator edits are kept; force is required to adopt the repository.
  const current = apps.findApp('alpha')
  apps.updateApp(current.id, { ...current, description: 'local edit' })
  writeApp(path.join(sourceRoot, 'apps', 'alpha'), { id: 'alpha', version: '1.2.0' })
  const skipped = apps.syncAppRepos({ refresh: false })
  assert.equal(skipped.totals.skipped, 1)
  assert.equal(apps.findApp('alpha').description, 'local edit')
  assert.equal(apps.findApp('alpha').version, '1.1.0')
  const forced = apps.syncAppRepos({ refresh: false, force: true })
  assert.equal(forced.sources[0].updated.includes('alpha'), true)
  assert.equal(apps.findApp('alpha').version, '1.2.0')
  assert.notEqual(apps.findApp('alpha').description, 'local edit')

  // A single-app folder can be added as another source.
  const singleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-single-'))
  t.after(() => fs.rmSync(singleDir, { recursive: true, force: true }))
  writeApp(singleDir, { id: 'delta-app', name: 'Delta App' })
  const repo = apps.addAppRepo({ spec: singleDir, label: 'Local single app' })
  assert.equal(repo.origin, 'admin')
  const added = apps.syncAppRepos({ refresh: false })
  assert.equal(added.totals.created, 1)
  const delta = apps.findApp('delta-app')
  assert.equal(delta.source, singleDir)
  assert.equal(delta.source_path, '.')
  assert.ok(apps.listAppRepos().some((item) => item.origin === 'admin' && item.spec === singleDir))

  // A bad repository is reported without hiding valid apps/sources.
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-bad-'))
  t.after(() => fs.rmSync(bad, { recursive: true, force: true }))
  writeApp(bad, { id: 'bad-app' })
  fs.writeFileSync(path.join(bad, 'install.sh'), 'if then\n')
  const badRepo = apps.addAppRepo({ spec: bad })
  assert.ok(badRepo.id)
  const report = apps.syncAppRepos({ refresh: false })
  const badSource = report.sources.find((source) => source.spec === bad)
  assert.equal(badSource.errors.length >= 1, true)
  assert.equal(apps.findApp('bad-app'), null)
  assert.equal(apps.findApp('alpha')?.id, 'alpha')

  // Environment sources add custom repositories without displacing the
  // official one.
  const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-app-env-'))
  t.after(() => fs.rmSync(envDir, { recursive: true, force: true }))
  writeApp(envDir, { id: 'env-app', name: 'Env App' })
  process.env.CJ_APP_REPOS = envDir
  apps.syncAppRepos({ refresh: false })
  assert.equal(apps.findApp('env-app')?.id, 'env-app')
  assert.equal(apps.listAppRepos().filter((item) => item.origin === 'official').length, 1)
  assert.ok(apps.listAppRepos().some((item) => item.origin === 'env' && item.spec === envDir))
})

test('app manifests declare persistent folders with safe paths', () => {
  const folderApp = path.join(sourceRoot, 'apps', 'foldered')
  writeApp(folderApp, { id: 'foldered', name: 'Foldered App' })
  const manifestPath = path.join(folderApp, 'app.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.folders = [
    { id: 'data', path: '/var/lib/foldered', description: 'Database and uploads' },
    { id: 'site', path: '/opt/cj-foldered/site' },
  ]
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const loaded = appRepos.loadAppRepository(folderApp, { refresh: false })
  assert.equal(loaded.errors.length, 0)
  assert.deepEqual(loaded.apps[0].folders, [
    { id: 'data', path: '/var/lib/foldered', description: 'Database and uploads' },
    { id: 'site', path: '/opt/cj-foldered/site', description: '' },
  ])
  assert.throws(
    () => appRepos.normaliseFolders([{ id: 'bad', path: '/var' }]),
    /system directory root/
  )
  assert.throws(
    () => appRepos.normaliseFolders([{ id: 'escape', path: '/opt/../etc' }]),
    /must not contain/
  )
  assert.throws(
    () => appRepos.normaliseFolders([
      { id: 'a', path: '/opt/a' },
      { id: 'a', path: '/opt/b' },
    ]),
    /repeats folder/
  )
})

test('the official fixture repo is still loadable', () => {
  const loaded = appRepos.loadAppRepository(FIXTURE, { refresh: false })
  assert.equal(loaded.errors.length, 0)
  assert.equal(loaded.apps.length, 50)
  assert.ok(loaded.apps.some((app) => app.id === 'dsh' && app.script.includes('location /dsh/')))
})
