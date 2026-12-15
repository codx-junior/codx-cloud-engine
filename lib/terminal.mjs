// Browser SSH terminal bridge.
//
// The browser WebSocket is already authenticated as an admin session before
// this module is called. This side opens a real SSH connection to the VM's
// host-forwarded port (127.0.0.1:<ssh_port>) and pumps the pty both ways.
//
// Authentication tries, in order:
//   1. the private key the operator pasted into the console (tenant key);
//   2. the platform management key (enrolled at create / password reset);
//   3. a legacy root password stored for older servers (break-glass).
//
// The host key is not verified on purpose: the connection never leaves
// loopback (QEMU hostfwd) and the alternative is pinning a key that changes on
// every rebuild.

import ssh2 from 'ssh2'

const { Client } = ssh2

export function attachSshTerminal({ ws, server, key = null, password = null, log = console.log }) {
  let client = null
  let stream = null
  let started = false
  let disposed = false
  const remote = ws._socket?.remoteAddress || 'unknown'

  const send = (message) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(message))
  }
  const status = (message) => send({ type: 'status', message })
  const fail = (code, message) => send({ type: 'error', code, message })

  const cleanup = () => {
    if (disposed) return
    disposed = true
    try {
      stream?.end()
    } catch {}
    try {
      client?.end()
    } catch {}
    stream = null
    client = null
  }

  function connect({ cols = 80, rows = 24, privateKey = null, username = 'root' } = {}) {
    if (disposed) return
    const queue = []
    if (privateKey) queue.push({ kind: 'key', value: privateKey, label: 'operator key' })
    if (key) queue.push({ kind: 'key', value: key, label: 'console key' })
    if (password) queue.push({ kind: 'password', value: password, label: 'stored root password' })
    if (!queue.length) {
      fail(
        'no_credential',
        'No SSH credential is available. Reset the root password to enroll the console key, or connect with a private key.'
      )
      return
    }
    status(`connecting to ${server.hostname}…`)

    let index = 0
    const next = (lastError) => {
      if (disposed) return
      if (index >= queue.length) {
        fail(
          'no_credential',
          `SSH rejected every credential (${lastError?.message || 'authentication failed'}). Reset the root password to enroll the console key, or connect with a private key.`
        )
        return
      }
      const attempt = queue[index]
      index += 1
      let settled = false
      const config = {
        host: '127.0.0.1',
        port: server.ssh_port,
        username,
        readyTimeout: 20000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
        hostVerifier: () => true,
      }
      if (attempt.kind === 'key') config.privateKey = attempt.value
      else config.password = attempt.value
      status(`authenticating with ${attempt.label}…`)
      const connection = new Client()
      client = connection
      const advance = (error) => {
        if (settled) return
        settled = true
        if (client === connection) client = null
        try {
          connection.end()
        } catch {}
        next(error)
      }
      connection.on('ready', () => {
        settled = true
        if (disposed) {
          connection.end()
          return
        }
        connection.shell({ term: 'xterm-256color', cols, rows }, (error, channel) => {
          if (error) {
            fail('shell_failed', `could not open a shell: ${error.message}`)
            connection.end()
            return
          }
          stream = channel
          channel.on('data', (data) => send({ type: 'output', data: data.toString('utf8') }))
          channel.stderr.on('data', (data) => send({ type: 'output', data: data.toString('utf8') }))
          channel.on('close', (code) => {
            send({ type: 'exit', code: code ?? 0 })
            connection.end()
          })
          // Only now is the pty writable; sending input before this point
          // would be dropped by the SSH channel.
          send({ type: 'ready', auth: attempt.label, hostname: server.hostname })
        })
      })
      connection.on('error', (error) => advance(error))
      connection.on('close', () => {
        if (!settled) advance(new Error('connection closed before authentication'))
      })
      try {
        connection.connect(config)
      } catch (error) {
        advance(error)
      }
    }
    next()
  }

  const startTimer = setTimeout(() => {
    if (!started) {
      fail('timeout', 'the terminal did not start in time')
      ws.close()
    }
  }, 15000)

  ws.on('message', (raw) => {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (message.type === 'start') {
      if (started) return
      started = true
      clearTimeout(startTimer)
      connect(message)
      return
    }
    if (message.type === 'input' && stream) {
      stream.write(String(message.data ?? ''))
      return
    }
    if (message.type === 'resize' && stream) {
      const cols = Math.max(1, Math.min(1000, Number(message.cols) || 80))
      const rows = Math.max(1, Math.min(1000, Number(message.rows) || 24))
      try {
        stream.setWindow(rows, cols, 0, 0)
      } catch {}
    }
  })

  ws.on('close', () => {
    clearTimeout(startTimer)
    log(`[console] close ${server.hostname} from ${remote}`)
    cleanup()
  })
  ws.on('error', cleanup)

  log(`[console] opened ${server.hostname} (#${server.id}) from ${remote}`)
  status('ready for the terminal handshake')
}
