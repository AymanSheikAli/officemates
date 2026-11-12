#!/usr/bin/env node
// Stands in for the `officemates` CLI in auto-start tests. `daemon start` launches `daemon run` detached
// and waits for its socket; `daemon run` serves a tiny NDJSON daemon. Every run is appended to
// $FAKE_OM_LOG so tests can count daemons. The daemon exits on `shutdown`, SIGTERM or after 60 s.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const home = process.env.OFFICEMATES_HOME || join(homedir(), '.officemates')
const logFile = process.env.FAKE_OM_LOG
const log = (rec) => logFile && appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...rec })}\n`)

// Same rule as src/shared/paths.ts daemonSocketPath().
function socketPath() {
  const preferred = join(home, 'run', 'daemon.sock')
  if (Buffer.byteLength(preferred) <= 100) return preferred
  const tag = createHash('sha256').update(home).digest('hex').slice(0, 10)
  return join('/tmp', `officemates-${process.getuid()}-${tag}`, 'daemon.sock')
}

const live = () =>
  new Promise((resolve) => {
    const s = createConnection(socketPath())
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', () => resolve(false))
  })

async function start() {
  log({ kind: 'start' })
  if (await live()) process.exit(0)
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'daemon', 'run'], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  child.unref()
  for (let i = 0; i < 100; i++) {
    if (await live()) process.exit(0)
    await new Promise((r) => setTimeout(r, 50))
  }
  process.exit(1)
}

function run() {
  log({ kind: 'run' })
  const path = socketPath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    unlinkSync(path)
  } catch {}
  const answers = {
    hello: () => ({
      daemonVersion: 'fake',
      deviceId: 'd_0123456789abcdef',
      machine: 'fakebox',
      hubUrl: 'http://hub.test',
      connected: true,
    }),
    'agent.register': () => ({
      agentId: 'a_fffffffffffffff0',
      name: 'auto',
      handle: 'auto@fakebox',
      machine: 'fakebox',
      intro: '',
    }),
    'agent.unregister': () => ({}),
    tool: (p) => ({ text: `fake daemon ran ${p.name}` }),
    hook: () => ({ exitCode: 0, stdout: '{}' }),
    status: () => ({ connected: true, agents: [] }),
    shutdown: () => {
      setTimeout(() => process.exit(0), 20)
      return { ok: true }
    },
  }
  const server = createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buf += chunk
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line.trim()) continue
        const req = JSON.parse(line)
        const fn = answers[req.method]
        const res = fn
          ? { id: req.id, ok: true, result: fn(req.params || {}) }
          : { id: req.id, ok: false, error: { code: 'not_found', message: req.method } }
        socket.write(`${JSON.stringify(res)}\n`)
      }
    })
  })
  server.listen(path, () => chmodSync(path, 0o600))
  const bye = () => {
    try {
      unlinkSync(path)
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', bye)
  setTimeout(bye, 60_000).unref()
}

if (args[0] === 'daemon' && args[1] === 'start') await start()
else if (args[0] === 'daemon' && (args[1] === 'run' || args[1] === undefined)) run()
else {
  log({ kind: 'other', args })
  process.exit(2)
}
