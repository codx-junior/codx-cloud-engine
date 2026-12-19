// Admin access to a guest: the platform management key and root-password
// recovery.
//
// Two paths, in order of preference:
//
//   1. Online, through qemu-guest-agent. New servers get the agent at first
//      boot (cloud-init) and a virtio-serial channel from lib/qemu.mjs, so a
//      password change needs no reboot.
//   2. Offline, through qemu-nbd. The disk is attached to the host, the root
//      filesystem is mounted, /etc/shadow is rewritten and the platform key is
//      enrolled. This works on any server, including old ones without the
//      agent, but the machine must be stopped first.
//
// The management key is generated once in var/management_key (root-only) and
// is injected into every new server. It is what makes the browser SSH console
// work without an operator key; the operator-held root password remains the
// break-glass credential.

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'
import { DATA_DIR } from './db.mjs'
import * as engine from './qemu.mjs'

const exec = promisify(execFile)
const MANAGEMENT_KEY = path.join(DATA_DIR, 'management_key')
const MANAGEMENT_PUBLIC = path.join(DATA_DIR, 'management_key.pub')
const ROOT_FILESYSTEMS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs'])
const NBD_DEVICES = 16

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function run(command, args, timeout = 30000) {
  try {
    return await exec(command, args, { timeout, maxBuffer: 8 * 1024 * 1024 })
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim()
    throw new Error(`${path.basename(command)} failed: ${detail}`)
  }
}

function runWithInput(command, args, input, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${command} timed out`))
    }, timeout)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout.trim())
      else reject(new Error(`${command} failed: ${stderr.trim() || `exit ${code}`}`))
    })
    child.stdin.end(input)
  })
}

// ---------------------------------------------------------------------------
// Management key
// ---------------------------------------------------------------------------

let cachedKeys = null

export function managementKeyPath() {
  return MANAGEMENT_KEY
}

export function managementKeys() {
  if (cachedKeys) return cachedKeys
  let privateKey
  let publicKey
  if (existsSync(MANAGEMENT_KEY)) {
    privateKey = readFileSync(MANAGEMENT_KEY, 'utf8')
    chmodSync(MANAGEMENT_KEY, 0o600)
    if (existsSync(MANAGEMENT_PUBLIC)) {
      publicKey = readFileSync(MANAGEMENT_PUBLIC, 'utf8').trim()
    } else {
      // Older hosts may only have the private half; do not rotate a key that
      // is already enrolled in running guests.
      publicKey = execPemToPublic(MANAGEMENT_KEY)
      writeFileSync(MANAGEMENT_PUBLIC, `${publicKey}\n`, { mode: 0o644 })
    }
  } else {
    const pair = ssh2.utils.generateKeyPairSync('ed25519', {
      comment: 'codx-cloud-engine console',
    })
    privateKey = pair.private
    publicKey = pair.public.trim()
    writeFileSync(MANAGEMENT_KEY, privateKey, { mode: 0o600 })
    writeFileSync(MANAGEMENT_PUBLIC, `${publicKey}\n`, { mode: 0o644 })
  }
  if (!publicKey.startsWith('ssh-')) throw new Error('management public key is not an SSH key')
  // db.mjs narrows the process umask for its own files; the public half is
  // intentionally world-readable (the private half stays 0600).
  if (existsSync(MANAGEMENT_PUBLIC)) chmodSync(MANAGEMENT_PUBLIC, 0o644)
  cachedKeys = { private: privateKey, public: publicKey }
  return cachedKeys
}

function execPemToPublic(file) {
  // ssh2 can parse the private half; getPublicSSH() returns the wire blob.
  const parsed = ssh2.utils.parseKey(readFileSync(file, 'utf8'))
  if (parsed instanceof Error) throw parsed
  const blob = parsed.getPublicSSH()
  return `ssh-ed25519 ${blob.toString('base64')} codx-cloud-engine console`
}

export function managementPublicKey() {
  return managementKeys().public
}

export function generateRootPassword() {
  return randomBytes(18).toString('base64url')
}

// ---------------------------------------------------------------------------
// Pure helpers (tested without touching a disk)
// ---------------------------------------------------------------------------

export function validateRootPassword(value) {
  if (typeof value !== 'string') throw new Error('password must be a string')
  if (value.length < 12) throw new Error('password must be at least 12 characters')
  if (value.length > 256) throw new Error('password must be at most 256 characters')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('password must not contain control characters')
  return value
}

export function authorizedKeyPresent(text, publicKey) {
  const blob = String(publicKey || '').trim().split(/\s+/)[1]
  if (!blob) return false
  return String(text || '')
    .split('\n')
    .some((line) => line.split(/\s+/).includes(blob))
}

export function authorizedKeysWith(text, publicKey) {
  const current = String(text || '').replace(/\s*$/, '')
  if (authorizedKeyPresent(current, publicKey)) return current ? `${current}\n` : ''
  return `${current ? `${current}\n` : ''}${String(publicKey).trim()}\n`
}

// Remove every authorized_keys line carrying this key blob. Other keys
// (including the platform management key) are left untouched.
export function authorizedKeysWithout(text, publicKey) {
  const blob = String(publicKey || '').trim().split(/\s+/)[1]
  if (!blob) return String(text || '')
  return String(text || '')
    .split('\n')
    .filter((line) => !line.split(/\s+/).includes(blob))
    .join('\n')
    .replace(/\s*$/, '')
}

// Single-quote a value for /bin/sh. Key material is validated before it gets
// here, but the guest script is still built from operator input, so quote it.
function shellQuote(value) {
  return `'${String(value ?? '').replaceAll("'", "'\\''")}'`
}

// Rewrite only the password hash and the "last change" field of the root line.
// Everything else in /etc/shadow (ageing policy, other users, comments) stays.
export function shadowWithPassword(shadow, hash, lastChange = Math.floor(Date.now() / 86400000)) {
  if (!/^\$[0-9a-z]+\$/i.test(String(hash))) throw new Error('invalid password hash')
  const lines = String(shadow).split('\n')
  const index = lines.findIndex((line) => line.startsWith('root:'))
  if (index < 0) throw new Error('the guest shadow file has no root entry')
  const fields = lines[index].split(':')
  while (fields.length < 9) fields.push('')
  fields[1] = hash
  fields[2] = String(lastChange)
  lines[index] = fields.join(':')
  return lines.join('\n')
}

export async function cryptRootPassword(password) {
  validateRootPassword(password)
  const hash = await runWithInput('openssl', ['passwd', '-6', '-stdin'], password)
  if (!hash.startsWith('$6$')) throw new Error('openssl did not return a SHA-512 password hash')
  return hash
}

// ---------------------------------------------------------------------------
// Offline disk patch (qemu-nbd)
// ---------------------------------------------------------------------------

let offlineChain = Promise.resolve()

// Only one guest disk may be attached and mounted at a time. Serialising the
// offline path also protects the host from two resets choosing the same
// /dev/nbdN.
function withOfflineLock(fn) {
  const next = offlineChain.then(fn, fn)
  offlineChain = next.catch(() => {})
  return next
}

function freeNbdDevice() {
  for (let index = 0; index < NBD_DEVICES; index += 1) {
    const device = `/dev/nbd${index}`
    if (!existsSync(device)) continue
    if (existsSync(`/sys/block/nbd${index}/pid`)) continue
    return device
  }
  throw new Error('no free /dev/nbd device; disconnect one with qemu-nbd --disconnect')
}

function flattenBlockDevices(items, out = []) {
  for (const item of items || []) {
    out.push(item)
    flattenBlockDevices(item.children, out)
  }
  return out
}

async function rootCandidates(device) {
  let info
  try {
    info = JSON.parse((await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TYPE,FSTYPE,SIZE', device], 10000)).stdout)
  } catch {
    return []
  }
  const candidates = flattenBlockDevices(info.blockdevices).filter((item) => {
    if (item.path === device) return Boolean(item.fstype)
    return item.type === 'part' && ROOT_FILESYSTEMS.has(String(item.fstype || '').toLowerCase())
  })
  // Partitions are more likely to hold the OS; within a class prefer the
  // largest filesystem, which is the root for cloud images.
  return candidates
    .filter((item) => ROOT_FILESYSTEMS.has(String(item.fstype || '').toLowerCase()))
    .sort((left, right) => Number(right.size || 0) - Number(left.size || 0))
}

async function waitForRootCandidates(device, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // qemu-nbd usually triggers the kernel partition scan; partx is the
    // portable nudge when it does not.
    if (!existsSync(`${device}p1`)) {
      try {
        await run('partx', ['-a', device], 5000)
      } catch {}
    }
    const candidates = await rootCandidates(device)
    if (candidates.length) return candidates
    await sleep(300)
  }
  return []
}

async function mountGuestRoot(candidates) {
  for (const candidate of candidates) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cj-root-'))
    try {
      await run('mount', ['-o', 'rw', candidate.path, dir], 15000)
      if (existsSync(path.join(dir, 'etc', 'shadow'))) return { dir, candidate }
      await run('umount', [dir], 15000).catch(() => {})
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  throw new Error('could not find a mountable guest root filesystem (LVM, LUKS and unknown layouts are not supported)')
}

function writeFileAs(file, content, mode = 0o600) {
  writeFileSync(file, content, { mode })
  chmodSync(file, mode)
}

function installManagementKey(root, publicKey) {
  const sshDir = path.join(root, 'root', '.ssh')
  const file = path.join(sshDir, 'authorized_keys')
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  chmodSync(sshDir, 0o700)
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  writeFileAs(file, authorizedKeysWith(existing, publicKey), 0o600)
  try {
    chownSync(sshDir, 0, 0)
    chownSync(file, 0, 0)
  } catch {}
}

function enablePasswordLogin(root) {
  const dir = path.join(root, 'etc', 'ssh', 'sshd_config.d')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  const file = path.join(dir, '00-cj-cloud.conf')
  let text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const set = (key, value) => {
    const pattern = new RegExp(`^${key}\\s+.*$`, 'm')
    if (pattern.test(text)) text = text.replace(pattern, `${key} ${value}`)
    else text = `${text.replace(/\s*$/, '')}\n${key} ${value}\n`
  }
  // In sshd_config the first value wins, so this file keeps the 00- prefix: it
  // is the earliest drop-in and overrides 50/60/99 files shipped by images.
  set('PermitRootLogin', 'yes')
  set('PasswordAuthentication', 'yes')
  writeFileAs(file, text.replace(/\n{3,}/g, '\n\n'), 0o644)
}

// Write just the PasswordAuthentication switch of the CJ drop-in. Adding the
// first tenant key mirrors a key-only create (password login off); removing the
// last key mirrors a keyless create (password login back on).
function setPasswordAuthentication(root, enabled) {
  const dir = path.join(root, 'etc', 'ssh', 'sshd_config.d')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  const file = path.join(dir, '00-cj-cloud.conf')
  let text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const pattern = /^PasswordAuthentication\s+.*$/m
  const line = `PasswordAuthentication ${enabled ? 'yes' : 'no'}`
  if (pattern.test(text)) text = text.replace(pattern, line)
  else text = `${text.replace(/\s*$/, '')}\n${line}\n`
  writeFileAs(file, text.replace(/\n{3,}/g, '\n\n'), 0o644)
}

function updateAuthorizedKeyFile(root, publicKey, action) {
  const sshDir = path.join(root, 'root', '.ssh')
  const file = path.join(sshDir, 'authorized_keys')
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  chmodSync(sshDir, 0o700)
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const next = action === 'remove' ? authorizedKeysWithout(existing, publicKey) : authorizedKeysWith(existing, publicKey)
  const content = next ? (next.endsWith('\n') ? next : `${next}\n`) : ''
  writeFileAs(file, content, 0o600)
  try {
    chownSync(sshDir, 0, 0)
    chownSync(file, 0, 0)
  } catch {}
}

async function applyOffline(server, { password, publicKey, allowPassword }) {
  return withOfflineLock(async () => {
    if (engine.isRunning(server.id)) throw new Error('the server must be stopped before the disk is attached')
    const device = freeNbdDevice()
    const disk = engine.diskPath(server.id)
    if (!existsSync(disk)) throw new Error(`the server disk is missing: ${disk}`)
    let connected = false
    try {
      try {
        await run('qemu-nbd', [`--connect=${device}`, '--format=qcow2', disk], 30000)
        connected = true
      } catch (error) {
        // A crash can leave the lock socket behind on an otherwise unused
        // device. The kernel pid file is the authoritative "in use" marker.
        if (existsSync(`/sys/block/${path.basename(device)}/pid`)) throw error
        rmSync(`/var/lock/qemu-nbd-${path.basename(device)}`, { force: true })
        await run('qemu-nbd', [`--connect=${device}`, '--format=qcow2', disk], 30000)
        connected = true
      }
      const candidates = await waitForRootCandidates(device)
      if (!candidates.length) throw new Error('the guest disk has no recognisable root filesystem')
      const { dir } = await mountGuestRoot(candidates)
      try {
        // A server created with start_after_create=false has never run
        // cloud-init. Its seed still carries the original password, and the
        // first boot would overwrite the /etc/shadow edit below. Rewrite the
        // seed as well (keeping tenant keys) in that case.
        const instanceState = path.join(dir, 'var', 'lib', 'cloud', 'instances', `cj-${server.id}`)
        const firstBoot = !existsSync(instanceState) && !existsSync(path.join(dir, 'var', 'lib', 'cloud', 'instance'))
        try {
          await engine.rewriteSeedPassword(server, password, publicKey)
        } catch (error) {
          if (firstBoot) throw new Error(`could not update the first-boot seed: ${error.message}`)
          console.warn('[access] could not refresh the seed (already booted):', error.message)
        }

        const hash = await cryptRootPassword(password)
        const shadowPath = path.join(dir, 'etc', 'shadow')
        const stat = statSync(shadowPath)
        const next = shadowWithPassword(readFileSync(shadowPath, 'utf8'), hash)
        const temporary = `${shadowPath}.cj-tmp`
        writeFileSync(temporary, next, { mode: stat.mode & 0o777 })
        chmodSync(temporary, stat.mode & 0o777)
        try {
          chownSync(temporary, stat.uid, stat.gid)
        } catch {}
        renameSync(temporary, shadowPath)
        installManagementKey(dir, publicKey)
        if (allowPassword) enablePasswordLogin(dir)
        await run('sync', [], 15000).catch(() => {})
      } finally {
        await run('umount', [dir], 30000).catch(() => {})
        rmSync(dir, { recursive: true, force: true })
      }
    } finally {
      if (connected) await run('qemu-nbd', ['--disconnect', device], 30000).catch(() => {})
    }
  })
}

// Offline key change: mount the guest root and edit authorized_keys (and the
// sshd drop-in when the key set changes the password-auth policy).
async function applyKeyOffline(server, publicKey, { action, passwordAuth = undefined }) {
  return withOfflineLock(async () => {
    if (engine.isRunning(server.id)) throw new Error('the server must be stopped before the disk is attached')
    const device = freeNbdDevice()
    const disk = engine.diskPath(server.id)
    if (!existsSync(disk)) throw new Error(`the server disk is missing: ${disk}`)
    let connected = false
    try {
      try {
        await run('qemu-nbd', [`--connect=${device}`, '--format=qcow2', disk], 30000)
        connected = true
      } catch (error) {
        if (existsSync(`/sys/block/${path.basename(device)}/pid`)) throw error
        rmSync(`/var/lock/qemu-nbd-${path.basename(device)}`, { force: true })
        await run('qemu-nbd', [`--connect=${device}`, '--format=qcow2', disk], 30000)
        connected = true
      }
      const candidates = await waitForRootCandidates(device)
      if (!candidates.length) throw new Error('the guest disk has no recognisable root filesystem')
      const { dir } = await mountGuestRoot(candidates)
      try {
        updateAuthorizedKeyFile(dir, publicKey, action)
        if (passwordAuth !== undefined) setPasswordAuthentication(dir, passwordAuth)
        await run('sync', [], 15000).catch(() => {})
      } finally {
        await run('umount', [dir], 30000).catch(() => {})
        rmSync(dir, { recursive: true, force: true })
      }
    } finally {
      if (connected) await run('qemu-nbd', [`--disconnect=${device}`], 30000).catch(() => {})
    }
  })
}

// ---------------------------------------------------------------------------
// Online patch (qemu-guest-agent)
// ---------------------------------------------------------------------------

function qgaScript(password, publicKey, allowPassword) {
  const blob = publicKey.trim().split(/\s+/)[1]
  const payload = Buffer.from(`root:${password}`, 'utf8').toString('base64')
  const lines = [
    'set -e',
    'TMP=$(mktemp)',
    `printf '%s' '${payload}' | base64 -d > "$TMP"`,
    'chpasswd < "$TMP"',
    'rm -f "$TMP"',
    'install -d -m 700 -o root -g root /root/.ssh',
    'touch /root/.ssh/authorized_keys',
    'chmod 600 /root/.ssh/authorized_keys',
    `grep -qF '${blob}' /root/.ssh/authorized_keys || printf '%s\\n' '${publicKey.trim()}' >> /root/.ssh/authorized_keys`,
  ]
  if (allowPassword) {
    lines.push(
      'mkdir -p /etc/ssh/sshd_config.d',
      'F=/etc/ssh/sshd_config.d/00-cj-cloud.conf',
      'touch "$F"',
      `grep -q '^PermitRootLogin' "$F" && sed -i 's/^PermitRootLogin .*/PermitRootLogin yes/' "$F" || echo 'PermitRootLogin yes' >> "$F"`,
      `grep -q '^PasswordAuthentication' "$F" && sed -i 's/^PasswordAuthentication .*/PasswordAuthentication yes/' "$F" || echo 'PasswordAuthentication yes' >> "$F"`,
      'systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true'
    )
  }
  return lines.join('\n')
}

async function tryOnline(server, { password, publicKey, allowPassword }) {
  if (!(await engine.qgaPing(server, 2500))) return false
  const result = await engine.qgaExec(server, ['/bin/sh', '-c', qgaScript(password, publicKey, allowPassword)], {
    timeout: 60000,
  })
  if (result.exitcode !== 0) {
    throw new Error(`the guest agent could not change the password: ${result.stderr || `exit ${result.exitcode}`}`)
  }
  return true
}

function qgaKeyScript(publicKey, { action, passwordAuth = undefined }) {
  const blob = String(publicKey).trim().split(/\s+/)[1]
  const lines = [
    'set -e',
    'install -d -m 700 -o root -g root /root/.ssh',
    'touch /root/.ssh/authorized_keys',
    'chmod 600 /root/.ssh/authorized_keys',
  ]
  if (action === 'remove') {
    lines.push(
      `if grep -qF ${shellQuote(blob)} /root/.ssh/authorized_keys; then`,
      `  grep -vF ${shellQuote(blob)} /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.cj-tmp || true`,
      '  mv /root/.ssh/authorized_keys.cj-tmp /root/.ssh/authorized_keys',
      '  chmod 600 /root/.ssh/authorized_keys',
      'fi'
    )
  } else {
    lines.push(
      `grep -qF ${shellQuote(blob)} /root/.ssh/authorized_keys || printf '%s\\n' ${shellQuote(
        String(publicKey).trim()
      )} >> /root/.ssh/authorized_keys`
    )
  }
  if (passwordAuth !== undefined) {
    const value = passwordAuth ? 'yes' : 'no'
    lines.push(
      'mkdir -p /etc/ssh/sshd_config.d',
      'F=/etc/ssh/sshd_config.d/00-cj-cloud.conf',
      'touch "$F"',
      'grep -q \'^PermitRootLogin\' "$F" || printf \'PermitRootLogin yes\\n\' >> "$F"',
      `if grep -q '^PasswordAuthentication' "$F"; then sed -i 's/^PasswordAuthentication .*/PasswordAuthentication ${value}/' "$F"; else printf 'PasswordAuthentication ${value}\\n' >> "$F"; fi`,
      'systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true'
    )
  }
  return lines.join('\n')
}

async function tryOnlineKey(server, publicKey, { action, passwordAuth = undefined }) {
  if (!(await engine.qgaPing(server, 2500))) return false
  const result = await engine.qgaExec(server, ['/bin/sh', '-c', qgaKeyScript(publicKey, { action, passwordAuth })], {
    timeout: 60000,
  })
  if (result.exitcode !== 0) {
    throw new Error(`the guest agent could not update SSH keys: ${result.stderr || `exit ${result.exitcode}`}`)
  }
  return true
}

// Enroll or remove one public key on a guest. The online path needs no reboot;
// when the guest agent is unavailable a running server is stopped, patched
// offline and left stopped so the caller can restart it (after it has updated
// the seed and exposure fields).
export async function applyAuthorizedKey(
  server,
  publicKey,
  { action = 'add', passwordAuth = undefined } = {}
) {
  if (!['add', 'remove'].includes(action)) throw new Error('action must be add or remove')
  if (!String(publicKey || '').trim()) throw new Error('public key is required')
  const wasRunning = engine.isRunning(server.id)
  let onlineError = null
  try {
    if (await tryOnlineKey(server, publicKey, { action, passwordAuth })) {
      return { method: 'guest-agent', was_running: wasRunning, stopped: false, online_error: null }
    }
  } catch (error) {
    onlineError = error.message
  }

  if (wasRunning) {
    await engine.stop(server.id, 'shutdown')
    if (engine.isRunning(server.id)) throw new Error('could not stop the server to update its SSH keys')
  }
  try {
    await applyKeyOffline(server, publicKey, { action, passwordAuth })
  } catch (error) {
    error.stopped = wasRunning
    error.online_error = onlineError
    throw error
  }
  return { method: 'offline', was_running: wasRunning, stopped: wasRunning, online_error: onlineError }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function resetRootPassword(
  server,
  { password, allowPassword = true, restart = null, reboot = true, publicKey = managementPublicKey() } = {}
) {
  validateRootPassword(password)

  // Online first. If the agent answers but the command fails, fall through to
  // the offline path rather than leaving the operator without a working reset.
  let onlineError = null
  try {
    if (await tryOnline(server, { password, publicKey, allowPassword })) {
      // Keep the NoCloud seed in step with the live password. A later rebuild
      // runs cloud-init against this seed, so the seed must still carry the
      // password the operator was given.
      try {
        await engine.rewriteSeedPassword(server, password, publicKey)
      } catch (error) {
        console.warn('[access] could not refresh the seed after an online reset:', error.message)
      }
      return { method: 'guest-agent', restarted: false, was_running: engine.isRunning(server.id) }
    }
  } catch (error) {
    onlineError = error.message
  }

  const wasRunning = engine.isRunning(server.id)
  if (wasRunning) {
    await engine.stop(server.id, 'shutdown')
    if (engine.isRunning(server.id)) throw new Error('could not stop the server for the offline password change')
  }

  try {
    await applyOffline(server, { password, publicKey, allowPassword })
  } catch (error) {
    // Do not leave a machine that was running switched off because the disk
    // patch failed. The old password still works; the operator can retry.
    if (wasRunning && reboot && restart) {
      try {
        await restart()
      } catch (restartError) {
        console.error('[access] could not restart the server after a failed reset:', restartError.message)
      }
    }
    throw error
  }

  let restarted = false
  let restartError = null
  if (wasRunning && reboot && restart) {
    try {
      await restart()
      restarted = true
    } catch (error) {
      restartError = error.message
    }
  }

  return {
    method: 'offline',
    was_running: wasRunning,
    restarted,
    stopped: wasRunning && !restarted,
    restart_error: restartError,
    online_error: onlineError,
  }
}
