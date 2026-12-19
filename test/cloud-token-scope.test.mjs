// Per-token scope for servers, volumes and actions, plus the MCP projection.
// Boots the real server against a temporary data directory. Servers are
// created through the API with start_after_create=false so no QEMU process
// starts; the catalog base image only needs to exist for the create check.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { completeFirstLogin } from './helpers/admin.mjs'
import { listMcpTools, mcpToolNames } from '../lib/mcp.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PROJECT_TOKEN = 'cj_test_token'

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return response
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`server did not answer at ${url}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('MCP catalog names are unique and read-only tokens lose mutating tools', () => {
  const names = mcpToolNames()
  assert.equal(new Set(names).size, names.length)
  const write = listMcpTools('write')
  const read = listMcpTools('read')
  assert.equal(write.length, names.length)
  assert.ok(write.some((tool) => tool.name === 'create_server'))
  assert.ok(write.every((tool) => tool.inputSchema?.type === 'object'))
  assert.ok(read.length < write.length)
  assert.ok(read.every((tool) => tool.annotations?.readOnlyHint === true))
  assert.equal(read.some((tool) => tool.name === 'create_server'), false)
})

test('the legacy ownership backfill claims owner-less resources for the only user key', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-owner-'))
  const previous = {
    data: process.env.CJ_CLOUD_DATA,
    token: process.env.CJ_CLOUD_TOKEN,
    legacy: process.env.CJ_LEGACY_OWNER_KEY,
  }
  process.env.CJ_CLOUD_DATA = dataDir
  process.env.CJ_CLOUD_TOKEN = 'cj_legacy_backfill_test'
  delete process.env.CJ_LEGACY_OWNER_KEY
  try {
    const first = await import(`../lib/db.mjs?legacy=1`)
    const key = first.createApiKey({ name: 'legacy-owner', scope: 'write', role: 'user' })
    const at = new Date().toISOString()
    first.db
      .prepare(
        `insert into servers (project_id, owner_key_id, name, hostname, status, server_type_id, image_id,
          image_name, location_id, datacenter_id, cpus, memory, disk, http_port, ssh_port, root_password, labels, created, updated)
         values (1, 0, 'legacy-server', 'legacy.vm.example.test', 'off', 1, 1, 'ubuntu-24.04', 1, 1,
          1, 1024, 10, 31000, 31001, null, '{}', ?, ?)`
      )
      .run(at, at)
    first.db
      .prepare(
        `insert into volumes (project_id, owner_key_id, name, size, server_id, format, location_id, path, labels, created)
         values (1, 0, 'legacy-volume', 10, null, 'ext4', 1, '', '{}', ?)`
      )
      .run(at)
    first.db.prepare("delete from meta where key = 'owner_backfill_v1'").run()

    const second = await import(`../lib/db.mjs?legacy=2`)
    const server = second.db.prepare("select owner_key_id from servers where name = 'legacy-server'").get()
    const volume = second.db.prepare("select owner_key_id from volumes where name = 'legacy-volume'").get()
    const marker = second.db.prepare("select value from meta where key = 'owner_backfill_v1'").get()
    assert.equal(server.owner_key_id, key.row.id)
    assert.equal(volume.owner_key_id, key.row.id)
    assert.equal(marker.value, '1')
    const link = second.db
      .prepare(
        `select l.* from api_key_servers l
           join servers s on s.id = l.server_id
          where s.name = 'legacy-server'`
      )
      .get()
    assert.equal(link.api_key_id, key.row.id)
    assert.equal(link.can_read, 1)
    assert.equal(link.can_restart, 1)
    assert.equal(link.can_shutdown, 1)
    assert.equal(link.can_delete, 1)
    first.db.close()
    second.db.close()
  } finally {
    if (previous.data === undefined) delete process.env.CJ_CLOUD_DATA
    else process.env.CJ_CLOUD_DATA = previous.data
    if (previous.token === undefined) delete process.env.CJ_CLOUD_TOKEN
    else process.env.CJ_CLOUD_TOKEN = previous.token
    if (previous.legacy === undefined) delete process.env.CJ_LEGACY_OWNER_KEY
    else process.env.CJ_LEGACY_OWNER_KEY = previous.legacy
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('user-role API tokens only see and manage linked servers; MCP enforces the same scope', { timeout: 240000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-scope-'))
  fs.mkdirSync(path.join(dataDir, 'images'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'images', 'ubuntu-24.04-minimal-cloudimg-amd64.img'), '')
  const port = await freePort()
  const localPort = await freePort()
  const denyPort = await freePort()
  const logs = []
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CJ_CLOUD_DATA: dataDir,
      CJ_APP_REPOS: 'off',
      CJ_APP_OFFICIAL_REPO: path.join(ROOT, 'test', 'fixtures', 'apps-repo'),
      CJ_CLOUD_BIND: '127.0.0.1',
      CJ_CLOUD_PORT: String(port),
      CJ_CLOUD_LOCAL_PORT: String(localPort),
      CJ_CLOUD_DENY_PORT: String(denyPort),
      CJ_CLOUD_TRAEFIK_ROUTES: path.join(dataDir, 'cj-cloud.yaml'),
      CJ_CLOUD_PUBLIC_IP: '203.0.113.10',
      CJ_CLOUD_EDGE_ZONE: 'vm.example.test',
      CJ_CLOUD_HOST: 'cloud.example.test',
      CJ_TRAEFIK_HOST: 'traefik.cloud.example.test',
      CJ_COOKIE_DOMAIN: 'cloud.example.test',
      CJ_TRAEFIK_DASHBOARD_URL: 'https://traefik.cloud.example.test/dashboard/',
      CJ_HOST_SHARES_ROOTS: path.join(dataDir, 'shares'),
      CJ_ADMIN_USER: 'admin',
      CJ_ADMIN_PASSWORD: 'test-admin-password',
      CJ_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
      CJ_CLOUD_TOKEN: PROJECT_TOKEN,
      CJ_NETDATA_URL: 'http://127.0.0.1:1',
      CJ_TRAFFIC_COLLECT: '0',
      CJ_CANARY_COLLECT: '0',
      CJ_CANARY_ENABLED: '0',
      CJ_CANARY_CALLBACK_HOST: '',
      CJ_CANARY_COLLECTOR_URL: '',
      CJ_CANARY_SIGNING_SECRET_FILE: path.join(dataDir, 'canary-signing.secret'),
      CJ_CANARY_ADMIN_TOKEN_FILE: path.join(dataDir, 'canary-admin.token'),
      CJ_GEOIP_DB: path.join(dataDir, 'missing-geoip.mmdb'),
      CJ_NETDATA_TIMEOUT_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr.on('data', (chunk) => logs.push(String(chunk)))
  t.after(async () => {
    child.kill('SIGTERM')
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/healthz`, 180000)

  const { cookie } = await completeFirstLogin(base, { password: 'test-admin-password' })
  assert.match(cookie, /^cj_admin=/)
  const admin = (url, options = {}) =>
    fetch(url, { ...options, headers: { Cookie: cookie, ...(options.headers || {}) } })

  async function createKey(name, options = {}) {
    const response = await admin(`${base}/admin/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, scope: options.scope || 'write', role: options.role || 'user' }),
    })
    assert.equal(response.status, 201)
    return response.json()
  }

  const alice = await createKey('alice')
  const bob = await createKey('bob')
  const reader = await createKey('reader', { scope: 'read' })
  const operator = await createKey('operator', { role: 'admin' })
  const carol = await createKey('carol')

  const call = (token, method, endpoint, body) =>
    fetch(`${base}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  async function jsonOf(response) {
    const text = await response.text()
    return text ? JSON.parse(text) : null
  }

  async function waitAction(token, id) {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await call(token, 'GET', `/v1/actions/${id}`)
      assert.equal(response.status, 200)
      const payload = await jsonOf(response)
      if (payload.action.status !== 'running') return payload.action
      await sleep(100)
    }
    throw new Error(`action ${id} did not finish`)
  }

  async function createServer(token, name) {
    const response = await call(token, 'POST', '/v1/servers', {
      name,
      server_type: 'small',
      image: 'ubuntu-24.04',
      start_after_create: false,
    })
    const text = await response.text()
    assert.equal(response.status, 201, text)
    const payload = JSON.parse(text)
    const action = await waitAction(token, payload.action.id)
    assert.ok(['success', 'error'].includes(action.status))
    return payload.server
  }

  const aliceServer = await createServer(alice.token, 'alice-server')
  const bobServer = await createServer(bob.token, 'bob-server')

  const db = new DatabaseSync(path.join(dataDir, 'cloud.db'))
  t.after(() => db.close())
  const owners = db
    .prepare('select id, name, owner_key_id from servers where id in (?, ?) order by id')
    .all(aliceServer.id, bobServer.id)
  assert.equal(owners.length, 2)
  assert.equal(owners.find((row) => row.name === 'alice-server').owner_key_id, alice.api_key.id)
  assert.equal(owners.find((row) => row.name === 'bob-server').owner_key_id, bob.api_key.id)

  // Every server created through a key is linked to it with the four
  // permissions, and the key list exposes the links for the console.
  const autoLinks = db
    .prepare('select * from api_key_servers where server_id in (?, ?) order by server_id')
    .all(aliceServer.id, bobServer.id)
  assert.equal(autoLinks.length, 2)
  for (const link of autoLinks) {
    assert.equal(link.can_read, 1)
    assert.equal(link.can_restart, 1)
    assert.equal(link.can_shutdown, 1)
    assert.equal(link.can_delete, 1)
  }
  const listedKeys = await jsonOf(await admin(`${base}/admin/api-keys`))
  const aliceLinkSummary = listedKeys.api_keys.find((key) => key.id === alice.api_key.id)
  assert.equal(aliceLinkSummary.server_count, 1)
  assert.equal(aliceLinkSummary.servers[0].id, aliceServer.id)
  assert.deepEqual(aliceLinkSummary.servers[0].permissions, {
    read: true,
    restart: true,
    shutdown: true,
    delete: true,
  })

  // Linking is session-only and grants exactly the selected operations.
  const linkRequest = (serverId, keyId, permissions) =>
    admin(`${base}/admin/servers/${serverId}/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key_id: keyId, permissions }),
    })
  const firstLink = await linkRequest(aliceServer.id, carol.api_key.id, { read: true })
  assert.equal(firstLink.status, 201)
  const firstLinkPayload = await jsonOf(firstLink)
  assert.equal(firstLinkPayload.api_key.server_count, 1)
  assert.deepEqual(firstLinkPayload.permissions, {
    read: true,
    restart: false,
    shutdown: false,
    delete: false,
  })
  assert.equal((await call(carol.token, 'GET', `/v1/servers/${aliceServer.id}`)).status, 200)
  assert.equal((await call(carol.token, 'GET', `/v1/servers/${bobServer.id}`)).status, 404)
  const carolShutdown = await call(carol.token, 'POST', `/v1/servers/${aliceServer.id}/actions/shutdown`)
  assert.equal(carolShutdown.status, 403)
  assert.equal((await jsonOf(carolShutdown)).error.code, 'insufficient_scope')
  assert.equal(
    (
      await call(operator.token, 'POST', `/admin/servers/${aliceServer.id}/api-keys`, {
        api_key_id: carol.api_key.id,
        permissions: { read: true },
      })
    ).status,
    403
  )
  const serverLinks = await jsonOf(await admin(`${base}/admin/servers/${aliceServer.id}/api-keys`))
  const carolServerLink = serverLinks.api_keys.find((key) => key.id === carol.api_key.id)
  assert.deepEqual(carolServerLink.permissions, {
    read: true,
    restart: false,
    shutdown: false,
    delete: false,
  })
  const updatedLink = await admin(`${base}/admin/servers/${aliceServer.id}/api-keys/${carol.api_key.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { read: true, shutdown: true } }),
  })
  assert.equal(updatedLink.status, 200)
  const carolShutdownAllowed = await call(carol.token, 'POST', `/v1/servers/${aliceServer.id}/actions/shutdown`)
  assert.equal(carolShutdownAllowed.status, 201)
  assert.equal((await call(carol.token, 'POST', `/v1/servers/${aliceServer.id}/actions/reboot`)).status, 403)
  const carolKeyLinks = await jsonOf(await admin(`${base}/admin/api-keys/${carol.api_key.id}/servers`))
  assert.deepEqual(carolKeyLinks.servers.map((server) => server.id), [aliceServer.id])
  const unlink = await admin(`${base}/admin/api-keys/${carol.api_key.id}/servers/${aliceServer.id}`, {
    method: 'DELETE',
  })
  assert.equal(unlink.status, 200)
  assert.equal((await call(carol.token, 'GET', `/v1/servers/${aliceServer.id}`)).status, 404)

  // Listing: the owner sees only its own; the project and admin tokens keep
  // the operator view, and the console proxy still sees everything.
  const idsOf = async (token, endpoint = '/v1/servers?per_page=50') => {
    const response = await call(token, 'GET', endpoint)
    assert.equal(response.status, 200)
    const payload = await jsonOf(response)
    return payload.servers.map((server) => server.id).sort((a, b) => a - b)
  }
  assert.deepEqual(await idsOf(alice.token), [aliceServer.id])
  assert.deepEqual(await idsOf(bob.token), [bobServer.id])
  assert.deepEqual(await idsOf(PROJECT_TOKEN), [aliceServer.id, bobServer.id].sort((a, b) => a - b))
  assert.deepEqual(await idsOf(operator.token), [aliceServer.id, bobServer.id].sort((a, b) => a - b))
  const consoleServers = await jsonOf(await admin(`${base}/admin/api/servers?per_page=50`))
  assert.deepEqual(
    consoleServers.servers.map((server) => server.id).sort((a, b) => a - b),
    [aliceServer.id, bobServer.id].sort((a, b) => a - b)
  )

  // Direct reads of another token's server look absent, not forbidden.
  for (const suffix of ['', '/app', '/app/status', '/actions', '/metrics', '/ssh_keys', '/routes']) {
    const response = await call(alice.token, 'GET', `/v1/servers/${bobServer.id}${suffix}`)
    assert.equal(response.status, 404, suffix)
  }
  assert.equal((await call(alice.token, 'GET', `/v1/servers/${bobServer.id}/ssh_keys`)).status, 404)
  assert.equal((await call(alice.token, 'DELETE', `/v1/servers/${bobServer.id}/ssh_keys/nope`)).status, 404)
  assert.equal((await call(alice.token, 'DELETE', `/v1/servers/${bobServer.id}`)).status, 404)

  // Mutations: linked operations work, the other token's server stays
  // untouched, and operations outside the four link permissions are denied.
  const ownShutdown = await call(alice.token, 'POST', `/v1/servers/${aliceServer.id}/actions/shutdown`)
  assert.equal(ownShutdown.status, 201)
  const ownShutdownAction = (await jsonOf(ownShutdown)).action
  const deniedOwnChange = await call(alice.token, 'POST', `/v1/servers/${aliceServer.id}/actions/change_protection`, {
    delete: true,
  })
  assert.equal(deniedOwnChange.status, 403)
  assert.equal((await deniedOwnChange.json()).error.code, 'insufficient_scope')
  const foreignShutdown = await call(alice.token, 'POST', `/v1/servers/${bobServer.id}/actions/shutdown`)
  assert.equal(foreignShutdown.status, 404)
  const bobProtection = await call(PROJECT_TOKEN, 'POST', `/v1/servers/${bobServer.id}/actions/change_protection`, {
    delete: false,
    rebuild: false,
  })
  assert.equal(bobProtection.status, 201)
  const bobProtectionAction = (await jsonOf(bobProtection)).action

  // Action lists only include resources the token is linked to.
  const aliceActions = (await jsonOf(await call(alice.token, 'GET', '/v1/actions?per_page=50'))).actions
  assert.ok(aliceActions.some((action) => action.id === ownShutdownAction.id))
  assert.equal(aliceActions.some((action) => action.id === bobProtectionAction.id), false)
  assert.equal((await call(alice.token, 'GET', `/v1/actions/${bobProtectionAction.id}`)).status, 404)
  const bobActions = (await jsonOf(await call(bob.token, 'GET', '/v1/actions?per_page=50'))).actions
  assert.ok(bobActions.some((action) => action.id === bobProtectionAction.id))
  assert.equal(bobActions.some((action) => action.id === ownShutdownAction.id), false)

  // Volumes are owned by the token that created them and cannot cross servers.
  const location = (await jsonOf(await call(PROJECT_TOKEN, 'GET', '/v1/locations'))).locations[0]
  const insertVolume = db.prepare(
    `insert into volumes (project_id, owner_key_id, name, size, server_id, format, location_id, path, labels, created)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const at = new Date().toISOString()
  const aliceVolumeId = Number(
    insertVolume.run(1, alice.api_key.id, 'alice-volume', 10, aliceServer.id, 'ext4', location.id, '', '{}', at)
      .lastInsertRowid
  )
  const bobVolumeId = Number(
    insertVolume.run(1, bob.api_key.id, 'bob-volume', 10, bobServer.id, 'ext4', location.id, '', '{}', at)
      .lastInsertRowid
  )
  const aliceVolumes = (await jsonOf(await call(alice.token, 'GET', '/v1/volumes?per_page=50'))).volumes
  assert.deepEqual(aliceVolumes.map((volume) => volume.id), [aliceVolumeId])
  assert.equal((await call(alice.token, 'GET', `/v1/volumes/${bobVolumeId}`)).status, 404)
  assert.equal(
    (await call(alice.token, 'POST', `/v1/volumes/${bobVolumeId}/actions/detach`)).status,
    404
  )
  assert.equal(
    (await call(alice.token, 'POST', `/v1/volumes/${bobVolumeId}/actions/attach`, { server: aliceServer.id })).status,
    404
  )
  assert.equal(
    (await call(alice.token, 'POST', '/v1/volumes', { name: 'cross-server', size: 10, server: bobServer.id })).status,
    404
  )
  const aliceVolumeActions = (await jsonOf(await call(alice.token, 'GET', '/v1/actions?per_page=50'))).actions
  assert.ok(aliceVolumeActions.every((action) => action.resources[0].type !== 'volume' || action.resources[0].id === aliceVolumeId))

  // MCP: initialize, notifications, tools and the same token scope.
  const mcp = async (token, message) => {
    const response = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(message),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }

  const init = await mcp(alice.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  })
  assert.equal(init.status, 200)
  assert.equal(init.body.result.protocolVersion, '2025-06-18')
  assert.equal(init.body.result.serverInfo.name, 'codx-cloud-engine')
  assert.match(init.body.result.instructions, /only sees and changes servers linked to it/)
  const notification = await mcp(alice.token, { jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notification.status, 202)
  assert.equal(notification.body, null)

  const aliceTools = (await mcp(alice.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools
  const aliceToolNames = aliceTools.map((tool) => tool.name)
  assert.ok(aliceToolNames.includes('list_servers'))
  assert.ok(aliceToolNames.includes('create_server'))
  assert.ok(aliceToolNames.includes('get_server_metrics'))
  const readTools = (await mcp(reader.token, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).body.result.tools
  assert.equal(readTools.some((tool) => tool.name === 'create_server'), false)
  assert.ok(readTools.some((tool) => tool.name === 'list_servers'))

  const toolCall = async (token, id, name, args = {}) => {
    const answer = await mcp(token, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    assert.equal(answer.status, 200)
    assert.ok(answer.body.result, JSON.stringify(answer.body))
    return {
      isError: answer.body.result.isError,
      text: answer.body.result.content.map((part) => part.text).join('\n'),
    }
  }

  const listed = await toolCall(alice.token, 4, 'list_servers', { per_page: 50 })
  assert.equal(listed.isError, false)
  assert.deepEqual(JSON.parse(listed.text).servers.map((server) => server.id), [aliceServer.id])
  const foreign = await toolCall(alice.token, 5, 'get_server', { id: String(bobServer.id) })
  assert.equal(foreign.isError, true)
  assert.match(foreign.text, /not found/)
  const updated = await toolCall(alice.token, 6, 'update_server', {
    id: String(aliceServer.id),
    labels: { mcp: 'ok' },
  })
  assert.equal(updated.isError, true)
  assert.match(updated.text, /lacks the manage permission/)
  const deniedMutation = await toolCall(alice.token, 7, 'change_server_protection', {
    id: String(bobServer.id),
    delete: true,
  })
  assert.equal(deniedMutation.isError, true)
  const readerMutation = await toolCall(reader.token, 8, 'create_server', {
    name: 'reader-server',
    server_type: 'small',
  })
  assert.equal(readerMutation.isError, true)
  assert.match(readerMutation.text, /read-only/)
  const unknown = await mcp(alice.token, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'no_such_tool', arguments: {} },
  })
  assert.equal(unknown.body.error.code, -32602)
  const badArg = await toolCall(alice.token, 10, 'get_server', { bogus: 1 })
  assert.equal(badArg.isError, true)
  assert.match(badArg.text, /unknown argument/)
  const aliceMcpActions = await toolCall(alice.token, 11, 'list_actions', { per_page: 50 })
  assert.equal(aliceMcpActions.isError, false)
  assert.equal(
    JSON.parse(aliceMcpActions.text).actions.some((action) => action.id === bobProtectionAction.id),
    false
  )
  assert.equal(JSON.parse(aliceMcpActions.text).actions.some((action) => action.id === ownShutdownAction.id), true)

  const getMcp = await fetch(`${base}/api/mcp`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${alice.token}` },
  })
  assert.equal(getMcp.status, 405)
  assert.equal(getMcp.headers.get('allow'), 'POST')
  const anonymousMcp = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(anonymousMcp.status, 401)

  assert.equal((await call(alice.token, 'GET', '/v1/servers')).status, 200)
  assert.equal((await call(reader.token, 'POST', '/v1/servers', { name: 'reader-server', server_type: 'small' })).status, 403)
})
