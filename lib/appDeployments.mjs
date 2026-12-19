// App deployment records and log collection.
//
// The installer runs inside the guest on first boot and writes three files:
//
//   /var/lib/cj-app/state        running | done | failed
//   /var/lib/cj-app/usage        the connection details for the operator
//   /var/lib/cj-app/install.log  everything the installer printed
//
// A background collector polls them through qemu-guest-agent and stores the
// result in SQLite. The record is kept forever (rows survive server
// soft-deletes), so the output can be reviewed at any time from the API or the
// console even after the server is gone.

import { db, now } from './db.mjs'
import * as apps from './apps.mjs'
import * as engine from './qemu.mjs'

const POLL_MS = Math.max(1000, Number(process.env.CJ_APP_POLL_INTERVAL_MS) || 5000)
const TIMEOUT_MS = Math.max(60_000, Number(process.env.CJ_APP_INSTALL_TIMEOUT_MS) || 30 * 60 * 1000)
const LOG_LIMIT = Math.max(4096, Number(process.env.CJ_APP_LOG_LIMIT_BYTES) || 131072)

const STATE_MARK = '@@CJ_STATE@@'
const USAGE_MARK = '@@CJ_USAGE@@'
const LOG_MARK = '@@CJ_LOG@@'

const running = new Map()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseState(value) {
  const state = String(value || '').trim().split(/\s+/)[0] || ''
  if (state === 'done') return 'succeeded'
  if (state === 'failed') return 'failed'
  if (state === 'running') return 'running'
  return 'pending'
}

function changeOutput(current, next) {
  const value = String(next ?? '')
  if (!value) return current || ''
  // The guest sends a bounded tail; keep the same bound on our side so a
  // constantly updating log cannot grow the database without limit.
  return value.length > LOG_LIMIT ? value.slice(-LOG_LIMIT) : value
}

function parseSnapshot(text) {
  const output = String(text || '')
  const between = (start, end) => {
    const index = output.indexOf(start)
    if (index < 0) return ''
    const from = index + start.length
    const to = end ? output.indexOf(end, from) : -1
    return output.slice(from, to < 0 ? undefined : to).replace(/^\r?\n+|\r?\n+$/g, '')
  }
  return {
    state: parseState(between(STATE_MARK, USAGE_MARK)),
    usage: between(USAGE_MARK, LOG_MARK),
    output: between(LOG_MARK, null),
  }
}

function snapshotCommand() {
  return [
    `printf '${STATE_MARK}\\n'`,
    'cat /var/lib/cj-app/state 2>/dev/null || true',
    `printf '\\n${USAGE_MARK}\\n'`,
    'cat /var/lib/cj-app/usage 2>/dev/null || true',
    `printf '\\n${LOG_MARK}\\n'`,
    `tail -c ${LOG_LIMIT} /var/lib/cj-app/install.log 2>/dev/null || true`,
  ].join('; ')
}

async function snapshot(server) {
  const result = await engine.qgaExec(server, ['/bin/sh', '-c', snapshotCommand()], { timeout: 45_000 })
  return parseSnapshot(result?.stdout || '')
}

export function deploymentJson(row, { includeOutput = true } = {}) {
  if (!row) return null
  const json = {
    id: row.id,
    server_id: row.server_id,
    app_id: row.app_id,
    app_name: row.app_name,
    status: row.status,
    // "ready" is the done signal a client can wait for without parsing the log.
    ready: row.status === 'succeeded',
    done: row.status === 'succeeded' || row.status === 'failed',
    usage: row.usage || '',
    created: row.created,
    updated: row.updated,
    finished: row.finished || null,
  }
  if (includeOutput) {
    json.output = row.output || ''
    json.log = json.output
  }
  return json
}

export function createDeployment({ serverId, app }) {
  const definition = typeof app === 'string' ? apps.findApp(app) : app
  if (!definition) throw new Error('unknown app')
  const at = now()
  const info = db
    .prepare(
      `insert into server_app_deployments
         (server_id, app_id, app_name, status, usage, output, created, updated)
       values (?, ?, ?, 'pending', '', '', ?, ?)`
    )
    .run(Number(serverId), definition.id, definition.name, at, at)
  return deploymentById(Number(info.lastInsertRowid))
}

export function deploymentById(id) {
  const number = Number(id)
  if (!Number.isInteger(number) || number < 1) return null
  return db.prepare('select * from server_app_deployments where id = ?').get(number) || null
}

export function latestDeployment(serverId) {
  return (
    db
      .prepare('select * from server_app_deployments where server_id = ? order by id desc limit 1')
      .get(Number(serverId)) || null
  )
}

export function listDeployments(serverId) {
  return db
    .prepare('select * from server_app_deployments where server_id = ? order by id desc')
    .all(Number(serverId))
}

export function listAllDeployments({ serverId = null, appId = null, status = null, limit = 100 } = {}) {
  const where = []
  const params = []
  if (serverId !== null && serverId !== undefined && serverId !== '') {
    const number = Number(serverId)
    if (!Number.isInteger(number) || number < 1) return []
    where.push('server_id = ?')
    params.push(number)
  }
  if (appId) {
    where.push('app_id = ?')
    params.push(String(appId))
  }
  if (status) {
    where.push('status = ?')
    params.push(String(status))
  }
  const cap = Math.max(1, Math.min(500, Number(limit) || 100))
  return db
    .prepare(
      `select * from server_app_deployments ${where.length ? `where ${where.join(' and ')}` : ''}
       order by id desc limit ?`
    )
    .all(...params, cap)
}

// The public/admin projection of an app on a server. Metadata comes from the
// catalog, the deployment from the log table. Lists omit the (potentially
// large) installer output; the server detail includes it.
export function serverAppJson(serverId, { includeLog = false, includeHistory = false } = {}) {
  const row = db
    .prepare('select id, app_id, app_name, app_definition from servers where id = ?')
    .get(Number(serverId))
  if (!row || !row.app_id) return null
  const definition = apps.appForServer(row)
  const deployment = latestDeployment(serverId)
  const status = deployment?.status || 'pending'
  const json = {
    id: row.app_id,
    name: row.app_name || definition?.name || row.app_id,
    category: definition?.category || null,
    description: definition?.description || '',
    port: definition?.port ?? null,
    image: definition?.image ? { name: definition.image } : null,
    defaults: definition ? { ...definition.defaults } : null,
    website: definition?.website || null,
    documentation: definition?.documentation || null,
    folders: Array.isArray(definition?.folders) ? definition.folders : [],
    // The compact install state at the app level: clients that only need to
    // know whether the app is up read `status`/`ready` without walking into
    // `deployment` or the installer log.
    status,
    ready: status === 'succeeded',
    finished: deployment?.finished || null,
    deployment: deployment ? deploymentJson(deployment, { includeOutput: includeLog }) : null,
  }
  if (includeHistory) {
    json.deployments = listDeployments(serverId).map((item) =>
      deploymentJson(item, { includeOutput: includeLog })
    )
  }
  return json
}

async function collect(deploymentId) {
  let deployment = deploymentById(deploymentId)
  if (!deployment) return
  const deadline = Date.now() + TIMEOUT_MS
  let status = deployment.status
  let usage = deployment.usage || ''
  let output = deployment.output || ''
  let lastError = ''

  while (Date.now() < deadline) {
    const server = db.prepare('select * from servers where id = ?').get(deployment.server_id)
    if (!server) {
      mark(deploymentId, 'failed', output, usage, 'the server row no longer exists')
      return
    }
    if (server.deleted_at) {
      mark(deploymentId, 'failed', output, usage, 'the server was deleted while the app was installing')
      return
    }
    if (!engine.isRunning(server.id)) {
      // A stopped server cannot answer the guest agent. Keep the deployment
      // pending/running: a later power-on resumes this collector (see
      // resumeForServer()).
      if (server.status === 'off') return
      await sleep(POLL_MS)
      continue
    }
    try {
      const current = await snapshot(server)
      lastError = ''
      if (current.state !== 'pending') {
        const nextStatus = current.state
        const nextUsage = current.usage || usage
        const nextOutput = changeOutput(output, current.output)
        const changed =
          nextStatus !== status ||
          nextUsage !== usage ||
          nextOutput !== output ||
          deployment.status === 'pending'
        status = nextStatus === 'pending' ? 'pending' : nextStatus
        usage = nextUsage
        output = nextOutput
        const finished = status === 'succeeded' || status === 'failed' ? now() : null
        if (changed || finished) {
          db.prepare(
            `update server_app_deployments
                set status = ?, usage = ?, output = ?, updated = ?, finished = coalesce(?, finished)
              where id = ?`
          ).run(status, usage, output, now(), finished, deploymentId)
        }
        if (status === 'succeeded' || status === 'failed') return
      } else if (deployment.status === 'pending' && output) {
        // First answer from the agent before the installer has written state.
        db.prepare('update server_app_deployments set status = ?, updated = ? where id = ?').run(
          'running',
          now(),
          deploymentId
        )
        status = 'running'
      }
      deployment = deploymentById(deploymentId) || deployment
    } catch (error) {
      lastError = String(error?.message || error || '')
      // Surface an unreachable agent only while there is no installer output;
      // once the app speaks, its own log is the useful answer.
      if (!output && lastError) {
        const waiting = `[cj-cloud] waiting for the app installer: ${lastError}`
        if (waiting !== output) {
          output = waiting
          db.prepare('update server_app_deployments set output = ?, updated = ? where id = ?').run(
            output,
            now(),
            deploymentId
          )
        }
      }
    }
    await sleep(POLL_MS)
  }

  mark(
    deploymentId,
    'failed',
    changeOutput(output, `${output ? `${output}\n` : ''}[cj-cloud] the app installer did not finish within ${Math.round(TIMEOUT_MS / 60000)} minute(s)${lastError ? ` (${lastError})` : ''}`),
    usage,
    null
  )
}

function mark(deploymentId, status, output, usage, note = null) {
  const row = deploymentById(deploymentId)
  if (!row) return
  const text = note
    ? `${output ? `${output}\n` : ''}[cj-cloud] ${note}`
    : output
  db.prepare(
    `update server_app_deployments
        set status = ?, output = ?, usage = ?, updated = ?, finished = coalesce(finished, ?)
      where id = ?`
  ).run(status, changeOutput(text, text), usage || row.usage || '', now(), now(), deploymentId)
}

// Start (or return the existing) collector for one deployment. The collector is
// deliberately fire-and-forget: server creation must not block for the minutes
// an app install can take.
export function run(deploymentId) {
  const id = Number(deploymentId)
  if (!id) return null
  if (running.has(id)) return running.get(id)
  const task = Promise.resolve()
    .then(() => collect(id))
    .catch((error) => {
      console.error(`[app ${id}]`, error.message)
      mark(id, 'failed', deploymentById(id)?.output || '', deploymentById(id)?.usage || '', error.message)
    })
    .finally(() => running.delete(id))
  running.set(id, task)
  return task
}

export function start(serverId, app) {
  const row = createDeployment({ serverId, app })
  run(row.id)
  return row
}

// A server created with start_after_create=false stores the deployment as
// pending and never starts it. The power-on action calls this. It also picks up
// a collector lost to a controller restart.
export function resumeForServer(serverId) {
  const server = db.prepare('select * from servers where id = ?').get(Number(serverId))
  if (!server || server.deleted_at || !server.app_id) return []
  if (!engine.isRunning(server.id)) return []
  const rows = db
    .prepare(
      "select * from server_app_deployments where server_id = ? and status in ('pending', 'running') order by id"
    )
    .all(server.id)
  for (const row of rows) run(row.id)
  return rows
}

export function resume() {
  const rows = db
    .prepare(
      `select d.id from server_app_deployments d
         join servers s on s.id = d.server_id
        where d.status in ('pending', 'running') and s.deleted_at is null and s.status = 'running'`
    )
    .all()
  for (const row of rows) run(row.id)
  return rows.length
}
