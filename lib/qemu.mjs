// QEMU driver: one qemu-system-x86_64 process per server, one qcow2 overlay
// per disk, user-mode networking with host-forwarded ports.
//
// This is the MVP engine. It intentionally keeps the host untouched: no
// bridges, no libvirt, no iptables. The edge (Traefik) reaches a VM through
// 10.201.0.1:<http_port>, and SSH is forwarded to 127.0.0.1:<ssh_port>.
//
// The public API does not know any of this. It asks for a server; the engine
// makes one.

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import net from 'node:net'
import path from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { SERVER_DIR, VOLUME_DIR, IMAGE_DIR } from './db.mjs'
import * as apps from './apps.mjs'

const exec = promisify(execFile)

export const QEMU = process.env.CJ_CLOUD_QEMU || '/usr/bin/qemu-system-x86_64'
export const QEMU_IMG = process.env.CJ_CLOUD_QEMU_IMG || '/usr/bin/qemu-img'
export const EDGE_IFACE_IP = process.env.CJ_CLOUD_EDGE_IFACE_IP || '10.201.0.1'

const BASE_IMAGES = {
  'ubuntu-24.04': path.join(IMAGE_DIR, 'ubuntu-24.04-minimal-cloudimg-amd64.img'),
  'debian-12': path.join(IMAGE_DIR, 'debian-12-genericcloud-amd64.qcow2'),
}

export function baseImageFor(imageName) {
  const file = BASE_IMAGES[imageName]
  if (!file) throw new Error(`no base image for ${imageName}`)
  if (!existsSync(file)) throw new Error(`base image missing: ${file}`)
  return file
}

export function serverDir(id) {
  const dir = path.join(SERVER_DIR, String(id))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export const diskPath = (id) => path.join(serverDir(id), 'disk.qcow2')
export const seedPath = (id) => path.join(serverDir(id), 'seed.iso')
export const qmpPath = (id) => path.join(serverDir(id), 'qmp.sock')
export const qgaPath = (id) => path.join(serverDir(id), 'qga.sock')
export const pidPath = (id) => path.join(serverDir(id), 'qemu.pid')
export const consolePath = (id) => path.join(serverDir(id), 'console.log')
export const configDir = (id) => {
  const dir = path.join(serverDir(id), 'share-config')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function writeMountConfig(id, mounts = [], volumeMounts = []) {
  const dir = configDir(id)
  const payload = {
    mounts: mounts.map((mount) => ({
      share: mount.share_name || '',
      subpath: mount.subpath || '',
      tag: mount.mount_tag,
      target: mount.mount_point,
      readonly: Boolean(mount.readonly),
      app_folder: mount.app_folder || '',
    })),
    volumes: volumeMounts.map((mount) => ({
      id: mount.volume_id,
      device: `/dev/disk/by-id/virtio-vol${mount.volume_id}`,
      target: mount.mount_point,
      readonly: Boolean(mount.readonly),
      app_folder: mount.app_folder || '',
    })),
  }
  const file = path.join(dir, 'mounts.json')
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 })
  renameSync(temp, file)
}
export const volumePath = (id) => path.join(VOLUME_DIR, `volume-${id}.qcow2`)

async function run(command, args, timeout = 120000) {
  try {
    return await exec(command, args, { timeout, maxBuffer: 4 * 1024 * 1024 })
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim()
    throw new Error(`${path.basename(command)} failed: ${detail}`)
  }
}

export async function createOverlay(base, destination, sizeGb) {
  await run(QEMU_IMG, ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base, destination, `${sizeGb}G`])
}

export async function createBlankDisk(destination, sizeGb) {
  await run(QEMU_IMG, ['create', '-f', 'qcow2', destination, `${sizeGb}G`])
}

export async function resizeDisk(file, sizeGb) {
  const info = JSON.parse((await run(QEMU_IMG, ['info', '--output=json', file])).stdout)
  if (Number(info['virtual-size']) >= sizeGb * 1024 * 1024 * 1024) {
    throw new Error('volume can only grow')
  }
  await run(QEMU_IMG, ['resize', file, `${sizeGb}G`])
}

export function readPid(id) {
  const file = pidPath(id)
  if (!existsSync(file)) return null
  const pid = Number(readFileSync(file, 'utf8').trim())
  return Number.isFinite(pid) && pid > 1 ? pid : null
}

export function isRunning(id) {
  const pid = readPid(id)
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function landingPage(server) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${server.hostname}</title>
<style>body{font-family:system-ui,sans-serif;background:#0f0f13;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:640px;padding:2rem;border:1px solid #333;border-radius:16px;background:#17171d}
code{background:#000;padding:.2rem .4rem;border-radius:6px}h1{margin-top:0}</style></head>
<body><main>
<h1>${server.hostname}</h1>
<p>This virtual server is running on <strong>codx-cloud-engine</strong>.</p>
<p>Server <code>${server.id}</code> · ${server.cpus} vCPU · ${server.memory} GB RAM · ${server.disk} GB disk</p>
<p>Replace this page with your application. It is served by the default
<code>cj-landing</code> service, which you can disable:</p>
<pre>systemctl disable --now cj-landing</pre>
</main></body></html>`
}

const MOUNT_SCRIPT = `#!/usr/bin/python3
import json, os, subprocess, time
CONFIG = '/run/cj-config'
STATE = '/run/cj-shares.json'
os.makedirs(CONFIG, exist_ok=True)
if not os.path.ismount(CONFIG):
    subprocess.run(['mount', '-t', '9p', '-o', 'trans=virtio,version=9p2000.L,ro', 'cjconfig', CONFIG], check=False)
try:
    with open(os.path.join(CONFIG, 'mounts.json')) as handle:
        data = json.load(handle)
except Exception as error:
    print('cj-mount-shares: no config:', error)
    raise SystemExit(0)
try:
    with open(STATE) as handle:
        previous = json.load(handle)
except Exception:
    previous = {}
current = {}

def volume_device(volume):
    device = volume.get('device') or '/dev/disk/by-id/virtio-vol%s' % volume.get('id', '')
    for _ in range(40):
        if os.path.exists(device):
            break
        time.sleep(0.5)
    return device

def has_filesystem(device):
    try:
        result = subprocess.run(
            ['blkid', '-p', '-s', 'TYPE', '-o', 'value', device],
            capture_output=True,
            text=True,
        )
        return bool(result.stdout.strip())
    except FileNotFoundError:
        return True

for mount in data.get('mounts', []):
    target = mount.get('target')
    tag = mount.get('tag')
    if not target or not tag:
        continue
    readonly = bool(mount.get('readonly', True))
    current[target] = {'kind': 'share', 'tag': tag, 'readonly': readonly}
    os.makedirs(target, exist_ok=True)
    if os.path.ismount(target):
        continue
    options = 'trans=virtio,version=9p2000.L,cache=none' + (',ro' if readonly else '')
    result = subprocess.run(['mount', '-t', '9p', '-o', options, tag, target], capture_output=True, text=True)
    print('cj-mount-shares:', tag, '->', target, result.returncode, result.stderr.strip())

for volume in data.get('volumes', []):
    target = volume.get('target')
    if not target:
        continue
    volume_id = volume.get('id')
    device = volume_device(volume)
    readonly = bool(volume.get('readonly', False))
    current[target] = {'kind': 'volume', 'id': volume_id, 'device': device, 'readonly': readonly}
    os.makedirs(target, exist_ok=True)
    if os.path.ismount(target):
        continue
    if not os.path.exists(device):
        print('cj-mount-shares: volume device missing:', device, '->', target)
        continue
    if not has_filesystem(device):
        formatted = subprocess.run(
            ['mkfs.ext4', '-F', '-q', '-L', 'cj-vol%s' % volume_id, device],
            capture_output=True,
            text=True,
        )
        if formatted.returncode != 0:
            print('cj-mount-shares: could not format', device, formatted.stderr.strip())
            continue
    options = 'ro' if readonly else 'rw'
    result = subprocess.run(['mount', '-t', 'ext4', '-o', options, device, target], capture_output=True, text=True)
    print('cj-mount-shares:', device, '->', target, result.returncode, result.stderr.strip())

for target in previous:
    if target not in current and os.path.ismount(target):
        subprocess.run(['umount', target], check=False)
with open(STATE, 'w') as handle:
    json.dump(current, handle)
`


export async function writeSeed(server, sshKeys, managementKey = null) {
  if (!String(server.root_password || '').trim()) throw new Error('writeSeed requires a root password')
  const dir = serverDir(server.id)
  const label = server.hostname.split('.')[0]
  const meta = [
    `instance-id: cj-${server.id}`,
    `local-hostname: ${label}`,
    '',
  ].join('\n')

  const keys = sshKeys.map((key) => key.public_key.trim()).filter(Boolean)
  // App installers travel in vendor-data, which cloud-init merges after the
  // tenant's user-data. A customer cloud-config can therefore not replace the
  // installer, and the 32 KiB user-data cap does not apply to the script.
  // Prefer the definition captured on the server row: a server created from a
  // git repository keeps its own app snapshot and does not rely on the catalog.
  const app = server.app_id ? apps.appForServer(server) : null
  const appCloudInit = app ? apps.appCloudInit(app, server) : null
  // The platform management key is what the browser console authenticates
  // with. Enrolling it at first boot means a new server is reachable from the
  // console without asking the tenant for their private key.
  const platformKeys = [...new Set([managementKey, ...keys].map((key) => String(key || '').trim()).filter(Boolean))]
  const vendor = [
    '#cloud-config',
    `hostname: ${label}`,
    `fqdn: ${server.hostname}`,
    'manage_etc_hosts: true',
    'ssh_pwauth: true',
    'disable_root: false',
    // The agent lets an admin change the root password while the server keeps
    // running. If the package cannot be installed the offline reset still
    // works, so this is an optimisation and not a boot dependency.
    'package_update: true',
    'packages:',
    '  - qemu-guest-agent',
    '  - e2fsprogs',
    'chpasswd:',
    '  expire: false',
    '  list: |',
    `    root:${server.root_password}`,
    ...(platformKeys.length
      ? [
          'users:',
          '  - name: root',
          '    ssh_authorized_keys:',
          ...platformKeys.map((key) => `      - ${JSON.stringify(key)}`),
        ]
      : []),
    'write_files:',
    '  - path: /etc/ssh/sshd_config.d/00-cj-cloud.conf',
    '    permissions: "0644"',
    '    content: |',
    '      PermitRootLogin yes',
    `      PasswordAuthentication ${keys.length ? 'no' : 'yes'}`,
    '  - path: /etc/systemd/system/cj-landing.service',
    '    permissions: "0644"',
    '    content: |',
    '      [Unit]',
    '      Description=codx-cloud-engine landing page',
    '      After=network-online.target',
    '      [Service]',
    '      ExecStart=/usr/bin/python3 -m http.server 80 --directory /var/www/cj',
    '      Restart=always',
    '      [Install]',
    '      WantedBy=multi-user.target',
    '  - path: /var/www/cj/index.html',
    '    permissions: "0644"',
    '    content: |',
    ...landingPage(server)
      .split('\n')
      .map((line) => `      ${line}`),
    '  - path: /usr/local/sbin/cj-mount-shares',
    '    permissions: "0755"',
    '    content: |',
    ...MOUNT_SCRIPT.split('\n').map((line) => `      ${line}`),
    '  - path: /etc/systemd/system/cj-shares.service',
    '    permissions: "0644"',
    '    content: |',
    '      [Unit]',
    '      Description=codx-cloud-engine host shares',
    '      After=local-fs.target',
    '      [Service]',
    '      Type=oneshot',
    '      ExecStart=/usr/local/sbin/cj-mount-shares',
    '      RemainAfterExit=yes',
    '      [Install]',
    '      WantedBy=multi-user.target',
    '  - path: /etc/systemd/system/qemu-guest-agent.service.d/10-cj-quiet.conf',
    '    permissions: "0644"',
    '    content: |',
    '      [Service]',
    '      # The monitor calls guest-exec for /proc/meminfo every few minutes.',
    '      # The agent logs every call at info level; filtering it keeps the',
    '      # probes out of the persistent journal and the VM disk write path.',
    '      LogLevelMax=warning',
    ...(appCloudInit
      ? [
          '  - path: /usr/local/sbin/cj-app-install',
          '    permissions: "0755"',
          '    encoding: b64',
          `    content: ${JSON.stringify(appCloudInit.file.content)}`,
        ]
      : []),
    'runcmd:',
    '  - [ systemctl, daemon-reload ]',
    '  - [ systemctl, enable, --now, cj-landing.service ]',
    '  - [ systemctl, enable, --now, cj-shares.service ]',
    '  - [ systemctl, enable, --now, qemu-guest-agent ]',
    '  - [ systemctl, restart, qemu-guest-agent ]',
    '  - [ systemctl, restart, ssh ]',
    ...(appCloudInit ? [`  - [ ${appCloudInit.run.map((part) => JSON.stringify(part)).join(', ')} ]`] : []),
    '',
  ].join('\n')

  writeFileSync(path.join(dir, 'meta-data'), meta, { mode: 0o600 })
  writeFileSync(path.join(dir, 'vendor-data'), vendor, { mode: 0o600 })
  writeFileSync(path.join(dir, 'user-data'), server.user_data || '#cloud-config\n{}\n', { mode: 0o600 })

  // Build next to the real file and rename, so a running QEMU that still has
  // the old ISO open never sees a truncated image.
  const output = `${seedPath(server.id)}.tmp`
  rmSync(output, { force: true })
  try {
    await run('genisoimage', [
      '-quiet',
      '-output',
      output,
      '-volid',
      'cidata',
      '-joliet',
      '-rock',
      path.join(dir, 'meta-data'),
      path.join(dir, 'user-data'),
      path.join(dir, 'vendor-data'),
    ])
    renameSync(output, seedPath(server.id))
  } finally {
    rmSync(output, { force: true })
  }
  return seedPath(server.id)
}

function seedAuthorizedKeys(vendor) {
  const keys = []
  let inKeys = false
  for (const line of String(vendor || '').split('\n')) {
    if (/^\s*ssh_authorized_keys:\s*$/.test(line)) {
      inKeys = true
      continue
    }
    if (!inKeys) continue
    const item = line.match(/^\s*-\s+(.+?)\s*$/)
    if (!item) {
      if (!line.trim()) continue
      inKeys = false
      continue
    }
    let value = item[1]
    try {
      value = JSON.parse(value)
    } catch {
      value = value.replace(/^['"]|['"]$/g, '')
    }
    if (String(value).startsWith('ssh-')) keys.push(String(value))
  }
  return keys
}

// The seed also carries the platform key. Do not feed it back as a tenant key:
// that would flip PasswordAuthentication to "no" on a server created without a
// tenant key, which is exactly the case the console key is meant to serve.
export function seedTenantKeys(vendor, managementKey = null) {
  const platformBlob = String(managementKey || '').trim().split(/\s+/)[1] || null
  return seedAuthorizedKeys(vendor).filter(
    (publicKey) => !platformBlob || publicKey.trim().split(/\s+/)[1] !== platformBlob
  )
}

// The tenant keys currently enrolled in a server's NoCloud seed. This is the
// source of truth for "which keys are authorized on this server": the console
// and the attach/detach API read it, and both online and offline updates write
// it back, so a rebuild or first boot never loses a key.
export function seedTenantKeysFor(serverId, managementKey = null) {
  const vendorFile = path.join(serverDir(serverId), 'vendor-data')
  if (!existsSync(vendorFile)) return []
  return seedTenantKeys(readFileSync(vendorFile, 'utf8'), managementKey)
}

// Rewrite the seed with a new tenant-key set while preserving the root password
// and user-data. Used after a key is attached to or removed from a server.
export async function rewriteSeedKeys(server, tenantKeys, managementKey = null) {
  const dir = serverDir(server.id)
  const vendorFile = path.join(dir, 'vendor-data')
  const userFile = path.join(dir, 'user-data')
  const existing = existsSync(vendorFile) ? readFileSync(vendorFile, 'utf8') : ''
  const root = existing.match(/^[ \t]+root:(.+?)[ \t]*$/m)
  if (!root) throw new Error('the current seed does not contain a root password to preserve')
  const userData = existsSync(userFile) ? readFileSync(userFile, 'utf8') : server.user_data || '#cloud-config\n{}\n'
  const keys = (tenantKeys || []).map((publicKey) => ({ public_key: publicKey }))
  await writeSeed({ ...server, root_password: root[1], user_data: userData }, keys, managementKey)
  return seedPath(server.id)
}

// Rebuild the NoCloud seed with a new root password while keeping the tenant's
// authorized keys. This matters for a server that was created with
// start_after_create=false: its first boot would otherwise restore the
// original password from the seed on top of the offline /etc/shadow edit.
export async function rewriteSeedPassword(server, password, managementKey = null) {
  const dir = serverDir(server.id)
  const vendorFile = path.join(dir, 'vendor-data')
  const userFile = path.join(dir, 'user-data')
  const existing = existsSync(vendorFile) ? readFileSync(vendorFile, 'utf8') : ''
  const userData = existsSync(userFile) ? readFileSync(userFile, 'utf8') : server.user_data || '#cloud-config\n{}\n'
  const keys = seedTenantKeys(existing, managementKey).map((publicKey) => ({ public_key: publicKey }))
  await writeSeed({ ...server, root_password: password, user_data: userData }, keys, managementKey)
  return seedPath(server.id)
}

// Rebuild the seed from the current app definition while preserving the
// existing root password, tenant keys and user-data. A rebuild starts from a
// fresh overlay, so cloud-init runs the app installer again; regenerating the
// seed is what makes an edited app (or a fixed built-in script) apply to an
// existing server on rebuild instead of reusing the snapshot from launch day.
export async function refreshSeedApp(server, managementKey = null) {
  const dir = serverDir(server.id)
  const vendorFile = path.join(dir, 'vendor-data')
  const userFile = path.join(dir, 'user-data')
  const existing = existsSync(vendorFile) ? readFileSync(vendorFile, 'utf8') : ''
  const root = existing.match(/^[ \t]+root:(.+?)[ \t]*$/m)
  if (!root) throw new Error('the current seed does not contain a root password to preserve')
  const userData = existsSync(userFile) ? readFileSync(userFile, 'utf8') : server.user_data || '#cloud-config\n{}\n'
  const keys = seedTenantKeys(existing, managementKey).map((publicKey) => ({ public_key: publicKey }))
  await writeSeed({ ...server, root_password: root[1], user_data: userData }, keys, managementKey)
  return seedPath(server.id)
}

function qemuArgs(server, volumes, mounts = [], routes = []) {
  const hostfwd = [
    `hostfwd=tcp:${server.ssh_public ? '0.0.0.0' : '127.0.0.1'}:${server.ssh_port}-:22`,
    `hostfwd=tcp:${EDGE_IFACE_IP}:${server.http_port}-:80`,
    `hostfwd=tcp:127.0.0.1:${server.http_port}-:80`,
  ]
  const seen = new Set(hostfwd)
  for (const route of routes) {
    if (!route.enabled) continue
    if (Number(route.target_port) === 80) continue
    const forward = `hostfwd=tcp:${EDGE_IFACE_IP}:${route.host_port}-:${route.target_port}`
    if (seen.has(forward)) continue
    seen.add(forward)
    hostfwd.push(forward)
  }
  const args = [
    '-name',
    `cj-${server.id}`,
    '-machine',
    'pc,accel=kvm',
    '-cpu',
    'host',
    '-smp',
    String(server.cpus),
    '-m',
    String(server.memory * 1024),
    '-drive',
    `file=${diskPath(server.id)},if=virtio,format=qcow2,cache=writeback,discard=unmap`,
    '-drive',
    `file=${seedPath(server.id)},if=virtio,format=raw,readonly=on`,
    '-netdev',
    ['user,id=n0', ...hostfwd].join(','),
    '-device',
    'virtio-net-pci,netdev=n0',
    '-display',
    'none',
    '-serial',
    `file:${consolePath(server.id)}`,
    '-qmp',
    `unix:${qmpPath(server.id)},server=on,wait=off`,
    // Guest agent channel: online password changes and future run-command
    // support. qemu-guest-agent is installed by cloud-init; without it the
    // socket simply stays unused and the offline reset path applies.
    '-chardev',
    `socket,id=qga0,path=${qgaPath(server.id)},server=on,wait=off`,
    '-device',
    'virtio-serial-pci',
    '-device',
    'virtserialport,chardev=qga0,name=org.qemu.guest_agent.0',
    '-pidfile',
    pidPath(server.id),
    '-daemonize',
  ]
  for (const volume of volumes) {
    args.push(
      '-drive',
      `file=${volume.path},if=none,id=vol${volume.id},format=qcow2,cache=writeback,discard=unmap`,
      '-device',
      `virtio-blk-pci,drive=vol${volume.id},serial=vol${volume.id}`
    )
  }
  // A read-only config share tells the guest service which data shares to
  // mount and where. It is always present, even when the list is empty.
  args.push(
    '-virtfs',
    `local,path=${configDir(server.id)},mount_tag=cjconfig,security_model=none,readonly=on`
  )
  for (const mount of mounts) {
    args.push(
      '-virtfs',
      `local,path=${mount.host_path},mount_tag=${mount.mount_tag},security_model=mapped-xattr,readonly=${mount.readonly ? 'on' : 'off'}`
    )
  }
  return args
}

export async function start(server, volumes = [], mounts = [], routes = []) {
  if (isRunning(server.id)) return
  try {
    rmSync(qmpPath(server.id), { force: true })
    rmSync(qgaPath(server.id), { force: true })
  } catch {}
  await new Promise((resolve, reject) => {
    const child = spawn(QEMU, qemuArgs(server, volumes, mounts, routes), {
      detached: true,
      stdio: 'ignore',
    })
    child.on('error', reject)
    // -daemonize detaches; the parent exits once the monitor is ready.
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`qemu exited with code ${code}`))
    })
  })
  if (!isRunning(server.id)) throw new Error('qemu did not start')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitPort(port, host, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect({ port, host })
      const done = (value) => {
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(1500)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
    if (ok) return true
    await sleep(1000)
  }
  return false
}

// A QEMU hostfwd accepts the TCP connection even when the guest's sshd is not
// listening yet, so "port open" is not readiness. Wait for the SSH banner: it
// also proves the host keys exist, which matters because a hard power-off in
// the middle of first boot can leave them zero-length.
export async function waitSshBanner(port, host, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await new Promise((resolve) => {
      const socket = net.connect({ port, host })
      let data = ''
      let settled = false
      const done = (value) => {
        if (settled) return
        settled = true
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(2500)
      socket.on('data', (chunk) => {
        data += chunk.toString('latin1')
        if (data.includes('SSH-2.0')) done(true)
      })
      socket.once('connect', () => {})
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
      socket.once('close', () => done(false))
    })
    if (ready) return true
    await sleep(1000)
  }
  return false
}

export async function waitHttp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${EDGE_IFACE_IP}:${port}/`, {
        signal: AbortSignal.timeout(3000),
      })
      if (response.status > 0) return true
    } catch {}
    await sleep(1500)
  }
  return false
}

export async function waitExit(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isRunning(id)) return true
    await sleep(500)
  }
  return !isRunning(id)
}

export function qmp(server, commands) {
  const file = qmpPath(server.id)
  return new Promise((resolve, reject) => {
    const socket = net.connect(file)
    let buffer = ''
    let expected = 0
    const results = []
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('qmp timeout'))
    }, 10000)

    const finish = (error) => {
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(results)
    }

    socket.on('error', (error) => finish(error))
    socket.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.QMP) {
          socket.write(`${JSON.stringify({ execute: 'qmp_capabilities', id: 0 })}\n`)
          for (let i = 0; i < commands.length; i += 1) {
            socket.write(`${JSON.stringify({ ...commands[i], id: i + 1 })}\n`)
          }
          expected = commands.length + 1
          continue
        }
        if (message.error) {
          finish(new Error(message.error.desc || 'qmp error'))
          return
        }
        if (message.id !== undefined) {
          results.push(message)
          if (results.length >= expected) finish()
        }
      }
    })
  })
}

// qemu-guest-agent speaks newline-delimited JSON over its virtio-serial
// socket. One connection carries one command; that is enough for the
// guest-ping / guest-exec / guest-exec-status sequence.
export function qga(server, execute, args = {}, timeout = 15000) {
  const file = qgaPath(server.id)
  return new Promise((resolve, reject) => {
    const socket = net.connect(file)
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => finish(new Error('guest agent timeout')), timeout)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    socket.on('error', (error) => finish(error))
    socket.on('close', () => finish(new Error('guest agent closed the connection')))
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ execute, arguments: args })}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.error) {
          finish(new Error(message.error.desc || message.error.class || 'guest agent error'))
          return
        }
        if (message.return !== undefined) finish(null, message.return)
      }
    })
  })
}

export async function qgaPing(server, timeout = 2500) {
  try {
    await qga(server, 'guest-ping', {}, timeout)
    return true
  } catch {
    return false
  }
}

export async function qgaExec(server, argv, { timeout = 60000 } = {}) {
  if (!Array.isArray(argv) || !argv.length) throw new Error('qgaExec needs a command')
  const started = await qga(
    server,
    'guest-exec',
    { path: argv[0], arg: argv.slice(1), 'capture-output': true },
    Math.min(timeout, 20000)
  )
  const pid = started.pid
  if (!pid) throw new Error('guest agent did not return a process id')
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const status = await qga(server, 'guest-exec-status', { pid }, 10000)
    if (status.exited) {
      // guest-exec-status names the captured streams `out-data` / `err-data`.
      // Older agents and the qemu docs also mention `out` / `err`; accept both
      // so a version difference never turns a successful command into empty
      // output (which the memory sampler would report as a broken guest).
      const decode = (value) => (value ? Buffer.from(String(value), 'base64').toString('utf8') : '')
      return {
        exitcode: Number(status.exitcode ?? 0),
        stdout: decode(status['out-data'] ?? status.out),
        stderr: decode(status['err-data'] ?? status.err),
      }
    }
    await sleep(200)
  }
  throw new Error('guest command timed out')
}

export async function stop(id, mode = 'poweroff') {
  if (!isRunning(id)) return
  if (mode === 'shutdown') {
    try {
      await qmp({ id }, [{ execute: 'system_powerdown' }])
    } catch {}
    if (!(await waitExit(id, 60000))) {
      try {
        await qmp({ id }, [{ execute: 'quit' }])
      } catch {}
      await waitExit(id, 10000)
    }
    return
  }
  if (mode === 'reboot') {
    try {
      await qmp({ id }, [{ execute: 'system_reset' }])
      return
    } catch {}
  }
  try {
    await qmp({ id }, [{ execute: 'quit' }])
  } catch {}
  if (!(await waitExit(id, 10000))) {
    const pid = readPid(id)
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
      await waitExit(id, 5000)
    }
  }
}

export async function attachVolume(server, volume) {
  if (!isRunning(server.id)) return
  await qmp(server, [
    {
      execute: 'blockdev-add',
      arguments: {
        'node-name': `vol${volume.id}`,
        driver: 'qcow2',
        file: { driver: 'file', filename: volume.path },
      },
    },
    {
      execute: 'device_add',
      arguments: {
        driver: 'virtio-blk-pci',
        drive: `vol${volume.id}`,
        id: `vol${volume.id}`,
        serial: `vol${volume.id}`,
      },
    },
  ])
}

export async function detachVolume(server, volume) {
  if (!isRunning(server.id)) return
  await qmp(server, [{ execute: 'device_del', arguments: { id: `vol${volume.id}` } }])
  await sleep(500)
  try {
    await qmp(server, [{ execute: 'blockdev-del', arguments: { 'node-name': `vol${volume.id}` } }])
  } catch {}
}

export function removeServerFiles(id) {
  rmSync(serverDir(id), { recursive: true, force: true })
}

export function removeVolumeFile(id) {
  rmSync(volumePath(id), { force: true })
}

export function serverPaths(id) {
  return {
    dir: serverDir(id),
    disk: diskPath(id),
    seed: seedPath(id),
    qmp: qmpPath(id),
    qga: qgaPath(id),
    pid: pidPath(id),
    console: consolePath(id),
  }
}
