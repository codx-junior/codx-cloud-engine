// The app catalog and its deployment log records.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-apps-'))
const ROOT = path.resolve(import.meta.dirname, '..')
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_apps_test_token'
process.env.CJ_APP_REPOS = 'off'
process.env.CJ_APP_OFFICIAL_REPO = path.join(ROOT, 'test', 'fixtures', 'apps-repo')

const apps = await import('../lib/apps.mjs')
const { db } = await import('../lib/db.mjs')
const deployments = await import('../lib/appDeployments.mjs')
apps.syncAppRepos({ refresh: false })

test('the catalog ships 50 unique apps with valid installers', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const list = apps.listApps()
  assert.equal(list.length, 50)
  assert.equal(new Set(list.map((app) => app.id)).size, 50)
  assert.equal(new Set(list.map((app) => app.name)).size, 50)
  for (const id of ['dsh', 'wordpress', 'codx-junior', 'static-website', 'nodejs-website', 'python-website', 'postgresql', 'redis']) {
    assert.ok(apps.findApp(id), `missing app ${id}`)
  }
  const entrepreneur = list.filter((app) => app.tags.includes('entrepreneur'))
  assert.equal(entrepreneur.length, 30, 'the entrepreneur catalog has thirty apps')
  for (const app of entrepreneur) {
    assert.ok(app.tags.includes('business'), `${app.id} is a business app`)
    assert.equal(app.port, 80, `${app.id} has a web front door`)
  }
  for (const id of ['online-store', 'appointments', 'crm', 'invoicing', 'email-marketing', 'helpdesk', 'project-management', 'time-tracking', 'online-courses', 'contracts', 'odoo', 'prestashop', 'nitropage', 'drupal', 'mautic', 'akaunting', 'chatwoot', 'postiz', 'bookstack', 'umami', 'mastodon', 'peertube', 'linkstack', 'penpot', 'castopod', 'excalidraw', 'pocketbase', 'directus', 'appsmith', 'nocodb']) {
    assert.ok(apps.findApp(id), `missing entrepreneur app ${id}`)
  }
  assert.ok(apps.findApp('WordPress'))
  assert.equal(apps.findApp('not-an-app'), null)
  const wordpress = apps.findApp('wordpress')
  assert.ok(wordpress.tags.includes('cms'), 'built-in apps carry public tags')
  assert.match(wordpress.logo_url, /^https:\/\//, 'built-in apps carry a real logo URL')
  assert.equal(wordpress.version, '1.0.0')
  assert.equal(wordpress.source, process.env.CJ_APP_OFFICIAL_REPO)
  assert.equal(wordpress.source_path, 'apps/wordpress')
  assert.equal(apps.appJson(wordpress).version, '1.0.0')
  assert.match(apps.appDetailJson(wordpress).source, /apps-repo/)
  const official = apps.listAppRepos()[0]
  assert.equal(official.origin, 'official')
  assert.equal(official.protected, true)
  assert.throws(() => apps.removeAppRepo(official.id), /cannot be removed/)
  for (const app of list) {
    assert.equal(app.image, 'ubuntu-24.04')
    assert.ok(app.description.length > 10)
    assert.ok(Number.isInteger(app.defaults.cpus) && app.defaults.cpus > 0)
    assert.ok(Number.isInteger(app.defaults.memory) && app.defaults.memory > 0)
    assert.ok(Number.isInteger(app.defaults.disk) && app.defaults.disk > 0)
    if (app.port !== null) assert.equal(app.port, 80)

    const script = apps.installScript(app, { hostname: 'demo.vm.example.test' })
    assert.match(script, /^#!\/bin\/bash/, app.id)
    assert.match(script, /APP_DIR=\/var\/lib\/cj-app/, app.id)
    assert.match(script, /USAGE_FILE=\$APP_DIR\/usage/, app.id)
    assert.match(script, /STATE_FILE=\$APP_DIR\/state/, app.id)
    assert.match(script, /fail|failed|finish/, app.id)
    assert.match(script, /cat > "\$USAGE_FILE"/, `${app.id} must output usage`)
    // Every generated installer must at least parse as bash.
    fs.writeFileSync(path.join(dataDir, `installer-${app.id}.sh`), script)
    const syntax = spawnSync('bash', ['-n', path.join(dataDir, `installer-${app.id}.sh`)], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, `${app.id}: ${syntax.stderr}`)
    if (app.port === 80) assert.match(script, /systemctl disable --now cj-landing\.service/, app.id)
    else assert.match(script, /does not take over port 80/, app.id)
  }
})

test('the DSH app listens on port 80 at /dsh behind nginx and uses the DSH process token', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const app = apps.findApp('dsh')
  assert.equal(app.port, 80)
  const script = apps.installScript(app, { hostname: 'harness.vm.example.test' })
  assert.match(script, /@deepseek-ai\/dsh/)
  assert.match(script, /dsh --profile web --no-open --host 127\.0\.0\.1 --port 3080/)
  assert.match(script, /--trusted-host \$CJ_HOSTNAME --public-url https:\/\/\$CJ_HOSTNAME\/dsh\//)
  assert.match(script, /listen 80 default_server;/)
  assert.match(script, /location = \/dsh \{\s*return 301 \/dsh\/\$is_args\$args;/)
  assert.match(script, /location \/dsh\/ \{\s*proxy_pass http:\/\/127\.0\.0\.1:3080\/;/)
  assert.match(script, /proxy_cookie_path \/ \/dsh\/;/)
  assert.match(script, /proxy_cookie_flags ~\.\* secure;/)
  assert.match(script, /location = \/ \{\s*return 302 \/dsh\/;/)
  assert.doesNotMatch(script, /auth_basic/)
  assert.doesNotMatch(script, /htpasswd/)
  assert.doesNotMatch(script, /Basic auth username/)
  assert.match(script, /dsh web:/)
  assert.match(script, /DSH launch URL\s*\(contains the one-time process token\): \$LAUNCH_URL/)
  assert.match(script, /DSH authenticates with its process token/)
  assert.match(script, /Environment=DSH_PERMISSION_MODE=danger-full-access/)
  assert.match(script, /usermod -aG sudo dsh/)
  assert.match(script, /dsh ALL=\(ALL:ALL\) NOPASSWD:ALL/)
  assert.match(script, /\/etc\/sudoers\.d\/cj-dsh/)
  assert.match(script, /visudo -cf \/etc\/sudoers\.d\/cj-dsh/)
  assert.match(script, /thinkingFormat: deepseek/)
  assert.match(script, /supportsReasoningEffort: true/)
  assert.match(script, /requiresReasoningContentOnAssistantMessages: true/)
  assert.match(script, /reasoningEfforts:/)
  assert.match(script, /low: low/)
  assert.match(script, /max: max/)
  assert.match(script, /URL: https:\/\/\$CJ_HOSTNAME\/dsh\//)
  assert.deepEqual(Object.keys(app.env).sort(), [
    'CODX_JUNIOR_AI_KEY',
    'CODX_JUNIOR_AI_MODEL',
    'CODX_JUNIOR_AI_URL',
  ])
  assert.equal(app.env.CODX_JUNIOR_AI_KEY.secret, true)
  assert.equal(app.env.CODX_JUNIOR_AI_URL.required, true)
  assert.deepEqual(apps.resolveAppEnv(app, {}).missing.sort(), [
    'CODX_JUNIOR_AI_KEY',
    'CODX_JUNIOR_AI_MODEL',
    'CODX_JUNIOR_AI_URL',
  ])
  const configured = apps.installScript(app, {
    hostname: 'harness.vm.example.test',
    app_env: JSON.stringify({
      CODX_JUNIOR_AI_URL: 'https://ai.example.test/api/v1',
      CODX_JUNIOR_AI_KEY: 'wal_test',
      CODX_JUNIOR_AI_MODEL: 'codx-junior-chat',
    }),
  })
  assert.match(configured, /export CODX_JUNIOR_AI_URL='https:\/\/ai\.example\.test\/api\/v1'/)
  assert.match(configured, /export CODX_JUNIOR_AI_KEY='wal_test'/)
  assert.match(configured, /export CODX_JUNIOR_AI_MODEL='codx-junior-chat'/)
  // The nginx package can start with its default site before the app config is
  // written; reload makes the generated site effective without a reboot.
  assert.match(script, /systemctl enable --now nginx/)
  assert.match(script, /systemctl reload nginx/)
  assert.doesNotMatch(script, /listen 3080/)
  const cloudInit = apps.appCloudInit(app, { hostname: 'harness.vm.example.test' })
  assert.equal(cloudInit.file.path, '/usr/local/sbin/cj-app-install')
  assert.equal(cloudInit.file.encoding, 'b64')
  assert.deepEqual(cloudInit.run, ['/usr/local/sbin/cj-app-install'])
  assert.equal(Buffer.from(cloudInit.file.content, 'base64').toString('utf8'), script)
  assert.equal(apps.appJson(app).port, 80)
  assert.equal(apps.appJson(app).image.name, 'ubuntu-24.04')
})

test('apps can be created, edited and removed through the catalog layer', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const before = apps.listApps().length
  const created = apps.createApp({
    id: 'custom-app',
    name: 'Custom App',
    category: 'Test',
    description: 'custom deployment',
    image: 'ubuntu-24.04',
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 20 },
    website: 'https://example.test',
    documentation: '',
    tags: ['custom', 'test'],
    logo_url: 'https://example.test/logo.svg',
    script: 'echo "custom installer"\ncat > "$USAGE_FILE" <<EOF\nURL: https://$CJ_HOSTNAME/\nEOF',
  })
  assert.equal(created.id, 'custom-app')
  assert.equal(created.builtin, false)
  assert.deepEqual(created.tags, ['custom', 'test'])
  assert.equal(created.logo_url, 'https://example.test/logo.svg')
  assert.equal(apps.listApps().length, before + 1)
  assert.ok(apps.findActiveApp('custom-app'))
  assert.equal(apps.findActiveApp('Custom App')?.id, 'custom-app')
  assert.equal(apps.appNameConflict('Custom App'), true)
  const updated = apps.updateApp('custom-app', {
    ...created,
    name: 'Custom App 2',
    description: 'edited',
    defaults: { cpus: 2, memory: 4, disk: 40 },
    tags: 'cms, Blog',
    logo_url: 'https://example.test/logo-2.svg',
  })
  assert.equal(updated.name, 'Custom App 2')
  assert.equal(updated.description, 'edited')
  assert.equal(updated.defaults.memory, 4)
  assert.deepEqual(updated.tags, ['cms', 'blog'])
  assert.equal(updated.logo_url, 'https://example.test/logo-2.svg')
  assert.equal(apps.appJson(updated).tags.length, 2)
  assert.equal(apps.appNameConflict('Custom App 2', 'custom-app'), false)
  const removed = apps.deleteApp('custom-app')
  assert.equal(removed.deleted, true)
  assert.equal(apps.findActiveApp('custom-app'), null)
  assert.ok(apps.findApp('custom-app'), 'deleted apps stay resolvable for old servers')
  assert.equal(apps.listApps().length, before)
  assert.equal(apps.listApps({ includeDeleted: true }).length, before + 1)
  assert.equal(apps.appUsage('custom-app'), 0)
})

test('app deployment usage and logs are retained in SQLite', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const at = new Date().toISOString()
  const info = db
    .prepare(
      `insert into servers
        (project_id, name, hostname, status, server_type_id, image_id, image_name, location_id, datacenter_id,
         cpus, memory, disk, http_port, ssh_port, labels, app_id, app_name, created, updated)
       values (1, 'app-1', 'app-1.vm.example.test', 'running', 1, 1, 'ubuntu-24.04', 1, 1,
               1, 2, 20, 20001, 25001, '{}', 'dsh', 'DeepSeek Harness (DSH)', ?, ?)`
    )
    .run(at, at)
  const serverId = Number(info.lastInsertRowid)
  const deployment = deployments.createDeployment({ serverId, app: apps.findApp('dsh') })
  assert.equal(deployment.status, 'pending')
  const pending = deployments.deploymentJson(deployment)
  assert.equal(pending.ready, false)
  assert.equal(pending.done, false)
  assert.equal(deployments.latestDeployment(serverId).id, deployment.id)
  // Simulate the collector's write. The real path is covered by the API tests
  // and uses the guest agent.
  db.prepare(
    "update server_app_deployments set status = 'succeeded', usage = ?, output = ?, finished = ?, updated = ? where id = ?"
  ).run('DSH launch URL (contains the one-time process token): https://app-1.vm.example.test/?token=secret', 'installer output', at, at, deployment.id)

  const report = deployments.serverAppJson(serverId, { includeLog: true, includeHistory: true })
  assert.equal(report.id, 'dsh')
  assert.equal(report.status, 'succeeded')
  assert.equal(report.ready, true, 'the app-level projection carries the done/ready signal')
  assert.equal(report.finished, at)
  assert.equal(report.deployment.status, 'succeeded')
  assert.equal(report.deployment.ready, true)
  assert.equal(report.deployment.done, true)
  assert.match(report.deployment.usage, /token=secret/)
  assert.equal(report.deployment.output, 'installer output')
  assert.equal(report.deployment.log, 'installer output')
  assert.equal(report.deployments.length, 1)
  // Lists omit the installer output and stay small.
  const light = deployments.serverAppJson(serverId)
  assert.equal(light.deployment.output, undefined)
  assert.equal(light.deployment.usage.includes('secret'), true)

  // Soft-deleting the server keeps the log reviewable.
  db.prepare('update servers set deleted_at = ?, status = ? where id = ?').run(at, 'deleting', serverId)
  const all = deployments.listAllDeployments({ serverId })
  assert.equal(all.length, 1)
  assert.equal(all[0].output, 'installer output')
  assert.equal(deployments.listAllDeployments({ appId: 'dsh' }).length, 1)
  assert.equal(deployments.listAllDeployments({ appId: 'wordpress' }).length, 0)
  assert.equal(deployments.deploymentJson(all[0]).log, 'installer output')
  assert.equal(deployments.deploymentJson(all[0], { includeOutput: false }).output, undefined)
})
