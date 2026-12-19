// Root access helpers: the password hash written into /etc/shadow, the
// platform console key and the credential rules. The disk-mounting path is
// exercised end to end against a real VM during the deploy verification; these
// are the pure pieces that must not regress silently.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-access-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_access_test_token'

const access = await import('../lib/access.mjs')
const sshKeys = await import('../lib/sshKeys.mjs')
const { attachedSshKeys, findAttachedSshKey } = await import('../lib/serverKeys.mjs')
const { rewriteSeedKeys, seedTenantKeys, seedTenantKeysFor, writeSeed } = await import('../lib/qemu.mjs')

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

test('shadowWithPassword rewrites only the root password and ageing field', () => {
  const shadow = 'root:old:1:0:99999:7:::\nsshd:!:2:0:99999:7:::\n'
  const next = access.shadowWithPassword(shadow, '$6$salt$hash', 20321)
  const lines = next.split('\n')
  assert.equal(lines[0], 'root:$6$salt$hash:20321:0:99999:7:::')
  assert.equal(lines[1], 'sshd:!:2:0:99999:7:::')
  assert.equal(lines[2], '')
  assert.throws(() => access.shadowWithPassword('nobody:x:1:0:99999:7:::', '$6$salt$hash'), /no root entry/)
  assert.throws(() => access.shadowWithPassword(shadow, 'plaintext'), /invalid password hash/)
})

test('validateRootPassword accepts strong values and rejects control characters', () => {
  assert.equal(access.validateRootPassword('correct horse battery'), 'correct horse battery')
  assert.throws(() => access.validateRootPassword('short'), /at least 12/)
  assert.throws(() => access.validateRootPassword('a'.repeat(257)), /at most 256/)
  assert.throws(() => access.validateRootPassword('long-enough\nvalue'), /control characters/)
  assert.throws(() => access.validateRootPassword(42), /string/)
})

test('authorizedKeysWith appends a key once and keeps existing entries', () => {
  const first = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA tenant'
  const console = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB console'
  const next = access.authorizedKeysWith(`${first}\n`, console)
  assert.match(next, /tenant/)
  assert.match(next, /console/)
  assert.equal(next, access.authorizedKeysWith(next, console))
})

test('authorizedKeysWithout removes only the selected key', () => {
  const first = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA first'
  const second = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB second'
  const third = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICCC third'
  const text = `${first}\n${second}\n${third}\n`
  const removed = access.authorizedKeysWithout(text, second)
  assert.equal(access.authorizedKeyPresent(removed, second), false)
  assert.equal(access.authorizedKeyPresent(removed, first), true)
  assert.equal(access.authorizedKeyPresent(removed, third), true)
  assert.equal(access.authorizedKeysWithout(removed, second), removed)
})

test('public SSH keys are validated, canonicalized and fingerprinted', () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA deployer@other-server'
  assert.equal(sshKeys.normalizePublicKey(`  ${key}  `), key)
  assert.equal(sshKeys.normalizePublicKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA')
  assert.match(sshKeys.sshFingerprint(key), /^SHA256:[A-Za-z0-9+/]+$/)
  assert.equal(sshKeys.sameSshKey(key, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA another-comment'), true)
  assert.equal(sshKeys.sameSshKey(key, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB another'), false)
  assert.throws(() => sshKeys.normalizePublicKey(''), /required/)
  assert.throws(() => sshKeys.normalizePublicKey('ssh-unknown AAAAC3NzaC1lZDI1NTE5AAAAIAAA'), /unsupported/)
  assert.throws(() => sshKeys.normalizePublicKey('ssh-ed25519 not-base64!'), /base64/)
  assert.throws(() => sshKeys.normalizePublicKey(`${key}\nrm -rf /`), /control characters/)
})

test('seedTenantKeys keeps tenant keys and drops only the platform key', () => {
  const management = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA codx-cloud-engine console'
  const tenant = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB laptop'
  const vendor = [
    '#cloud-config',
    'users:',
    '  - name: root',
    '    ssh_authorized_keys:',
    `      - ${JSON.stringify(management)}`,
    `      - ${JSON.stringify(tenant)}`,
    'runcmd:',
    '  - [ systemctl, daemon-reload ]',
    '',
  ].join('\n')
  assert.deepEqual(seedTenantKeys(vendor, management), [tenant])
  assert.deepEqual(seedTenantKeys(vendor), [management, tenant])
  assert.deepEqual(seedTenantKeys(vendor, 'ssh-ed25519 AAAA other'), [management, tenant])
})

test('new servers ship a quiet qemu-guest-agent drop-in', { skip: spawnSync('genisoimage', ['--version']).status !== 0 }, async () => {
  await writeSeed(
    {
      id: 424242,
      hostname: 'monitor-test.vm.example.test',
      root_password: 'correct horse battery staple',
      user_data: '#cloud-config\n{}\n',
    },
    [],
    null
  )
  const vendor = fs.readFileSync(path.join(dataDir, 'servers', '424242', 'vendor-data'), 'utf8')
  assert.match(vendor, /qemu-guest-agent\.service\.d\/10-cj-quiet\.conf/)
  assert.match(vendor, /LogLevelMax=warning/)
  assert.match(vendor, /systemctl, restart, qemu-guest-agent/)
})

test('rewriteSeedKeys preserves the root password and enrolls the new key set', { skip: spawnSync('genisoimage', ['--version']).status !== 0 }, async () => {
  const management = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDDD engine-console'
  const first = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA server-a'
  const second = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB server-b'
  const server = {
    id: 424243,
    hostname: 'keys-test.vm.example.test',
    root_password: 'correct horse battery staple',
    user_data: '#cloud-config\n{}\n',
  }
  await writeSeed(server, [], management)
  await rewriteSeedKeys(server, [first, second], management)
  assert.deepEqual(seedTenantKeysFor(server.id, management), [first, second])
  const vendor = fs.readFileSync(path.join(dataDir, 'servers', String(server.id), 'vendor-data'), 'utf8')
  assert.match(vendor, /root:correct horse battery staple/)
  assert.match(vendor, /AAAAC3NzaC1lZDI1NTE5AAAAIAAA server-a/)
  assert.match(vendor, /AAAAC3NzaC1lZDI1NTE5AAAAIBBB server-b/)
})

test('attachedSshKeys and findAttachedSshKey read the seed and match by identity', { skip: spawnSync('genisoimage', ['--version']).status !== 0 }, async () => {
  const management = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDDD engine-console'
  const first = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAA server-a'
  const second = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBB server-b'
  const server = { id: 424244, hostname: 'keys-read.vm.example.test', root_password: 'another-strong-password', user_data: '' }
  await writeSeed(server, [], management)
  await rewriteSeedKeys(server, [first, second], management)
  const attached = attachedSshKeys(server, { managementKey: management })
  assert.equal(attached.length, 2)
  assert.equal(attached[0].name, 'server-a')
  assert.match(attached[0].fingerprint, /^SHA256:/)
  assert.equal(findAttachedSshKey(server, attached[1].fingerprint, { managementKey: management }).public_key, second)
  assert.equal(findAttachedSshKey(server, 'not-there', { managementKey: management }), null)
})

test('openssl produces a SHA-512 crypt hash for the guest', async () => {
  const hash = await access.cryptRootPassword('a-strong-password')
  assert.match(hash, /^\$6\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+$/)
  const second = await access.cryptRootPassword('a-strong-password')
  assert.notEqual(hash, second, 'each hash uses a fresh salt')
})

test('management key is generated once, root-only, and reused', () => {
  const keys = access.managementKeys()
  assert.match(keys.public, /^ssh-ed25519 /)
  assert.match(keys.private, /BEGIN OPENSSH PRIVATE KEY/)
  const keyPath = access.managementKeyPath()
  const mode = fs.statSync(keyPath).mode & 0o777
  assert.equal(mode, 0o600)
  assert.equal(fs.statSync(`${keyPath}.pub`).mode & 0o777, 0o644)
  assert.equal(access.managementKeys().public, keys.public)
  assert.equal(fs.readFileSync(`${keyPath}.pub`, 'utf8').trim(), keys.public)
})

test('generated root passwords carry enough entropy to be a break-glass value', () => {
  const password = access.generateRootPassword()
  assert.ok(password.length >= 20)
  assert.notEqual(password, access.generateRootPassword())
})
