#!/usr/bin/env node
// Opt-in check against the real Claude Code CLI. Not part of CI: it needs a logged-in `claude` and spends a
// few cents on a small model.
//
// Two machines with temporary homes join a hub started from the freshly bundled CLI:
//   srv-b runs `officemates resident --name backend` in a project whose config file holds the API port;
//   mac-a runs a one-shot `officemates claude -p` asked to find out that port from its colleague.
// Passes when mac-a's answer names the port, the hub carried the ask and the answer, and hooks moved both
// agents through their statuses in the office (seen live on the operator socket and in a fresh snapshot).
//
// Usage: node e2e/real-claude.mjs [--model haiku] [--timeout 240] [--keep] [--logs <dir>]
//
// Nothing outside the temporary directory is configured: settings and MCP config are per run. Every process
// the run starts (hub, daemons, resident, claude, MCP servers, hook processes) is stopped and the temporary
// directory removed, whether the run passes, fails, or is interrupted (Ctrl-C, SIGTERM, SIGHUP). If this
// script is killed outright, a small detached reaper notices its pipe closing and does the same. Logs are
// copied to --logs (default e2e/output/real-claude/<time>); --keep also leaves the temporary directory.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import WebSocket from 'ws'

const SCRIPT = fileURLToPath(import.meta.url)
const ROOT = join(dirname(SCRIPT), '..')
const MACHINES = ['mac-a', 'srv-b']
const { values: opts } = parseArgs({
  options: {
    model: { type: 'string', default: 'haiku' },
    keep: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '240' },
    logs: { type: 'string' },
    // Internal: the detached watchdog started by startReaper().
    reaper: { type: 'string' },
  },
})

const node = process.execPath
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const homeOf = (work, machine) => join(work, `${machine}-home`)

// ---------- process and temp-dir cleanup (shared with the reaper) ----------

/** Pids whose command line contains `token`, except the ones in `skip`. */
function pidsMentioning(token, skip) {
  const r = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8' })
  const pids = []
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (m?.[2].includes(token) && !skip.has(Number(m[1]))) pids.push(Number(m[1]))
  }
  return pids
}

function signal(pid, sig) {
  try {
    process.kill(pid, sig)
    return true
  } catch {
    return false
  }
}

/**
 * Stops every process whose command line names this run's directory: the hub, the daemons, the resident,
 * claude (its --settings and --mcp-config live there), the MCP servers and the hook processes (dist/ is
 * there too). Hook processes lead their own process groups, so this is the net that catches all of them.
 */
function sweep(token, skip) {
  const hit = new Set()
  for (let pass = 0; pass < 6; pass++) {
    const pids = pidsMentioning(token, skip)
    if (pids.length === 0) break
    for (const pid of pids) {
      hit.add(pid)
      signal(pid, pass < 2 ? 'SIGTERM' : 'SIGKILL')
    }
    sleepSync(pass < 2 ? 1500 : 300)
  }
  return [...hit]
}

/** Where the CLI puts the daemon socket when `<home>/run/daemon.sock` would be too long (src/shared/paths). */
function socketFallbackDir(home) {
  if (Buffer.byteLength(join(home, 'run', 'daemon.sock')) <= 100) return undefined
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return join('/tmp', `officemates-${uid}-${createHash('sha256').update(home).digest('hex').slice(0, 10)}`)
}

/** Claude Code keeps per-project scratch directories in /tmp/claude-<uid>, named after the working dir. */
function claudeScratchDirs(token) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const base = join('/tmp', `claude-${uid}`)
  try {
    return readdirSync(base)
      .filter((e) => e.includes(token))
      .map((e) => join(base, e))
  } catch {
    return []
  }
}

function removeTemp(work, keep) {
  const token = basename(work)
  for (const dir of claudeScratchDirs(token)) rmSync(dir, { recursive: true, force: true })
  for (const m of MACHINES) {
    const dir = socketFallbackDir(homeOf(work, m))
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  if (!keep) rmSync(work, { recursive: true, force: true })
}

if (opts.reaper) {
  // Watchdog mode: wait for the parent's end of the stdin pipe to close (it closes however the parent
  // dies, SIGKILL included), then make sure nothing of the run is left behind.
  const work = opts.reaper
  let done = false
  const finish = () => {
    if (done) return
    done = true
    sweep(basename(work), new Set([process.pid]))
    removeTemp(work, opts.keep)
    process.exit(0)
  }
  for (const sig of ['SIGINT', 'SIGHUP']) process.on(sig, () => {})
  process.stdin.on('end', finish)
  process.stdin.on('close', finish)
  process.stdin.on('error', finish)
  process.stdin.resume()
} else {
  await main()
}

// ---------- the run ----------

async function main() {
  const TIMEOUT_MS = Number(opts.timeout) * 1000
  // A port nobody could guess: the only way to know it is to ask the colleague who owns the project.
  const PORT = String(41000 + Math.floor(Math.random() * 8000))
  const started = Date.now()
  const t = () => `+${((Date.now() - started) / 1000).toFixed(1)}s`
  const say = (...a) => console.log(t(), ...a)

  const probe = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 30_000 })
  if (probe.status !== 0) {
    console.error('Claude Code (`claude`) is not on PATH or does not start; nothing to check.')
    process.exit(2)
  }

  const work = mkdtempSync(join(tmpdir(), 'om-real-'))
  const token = basename(work)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logsDir = opts.logs ?? join(ROOT, 'e2e', 'output', 'real-claude', stamp)
  const cli = join(work, 'dist', 'cli.mjs')
  const reaper = spawn(node, [SCRIPT, '--reaper', work, ...(opts.keep ? ['--keep'] : [])], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  reaper.stdin.on('error', () => {})
  reaper.unref()

  /** Everything this script spawned and still owns (each leads its own process group). */
  const procs = []
  const sockets = []
  const files = {}

  /** No trace of the agent session this may run in; the user's own HOME stays so claude finds its login. */
  function cleanEnv(extra = {}) {
    const env = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (k === 'CLAUDE_CONFIG_DIR') {
        env[k] = v
        continue
      }
      if (/^(CLAUDE|OFFICEMATES_|AI_AGENT|CURSOR_|CODEX_)/.test(k) || k === 'CLAUDECODE') continue
      env[k] = v
    }
    env.NO_COLOR = '1'
    return { ...env, ...extra }
  }

  function runSync(args, env, cwd = work) {
    const r = spawnSync(node, args, { env, cwd, encoding: 'utf8', timeout: 60_000 })
    if (r.status !== 0)
      throw new Error(`${args.slice(1).join(' ')} failed (${r.status}):\n${r.stdout}\n${r.stderr}`)
    return r.stdout
  }

  function start(name, args, { env, cwd = work }) {
    // Own process group: Ctrl-C in the terminal reaches only this script, which then stops everything in
    // a safe order, and one group signal reaches claude and its MCP server along with the wrapper.
    const child = spawn(node, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const rec = { name, child, stdout: '', stderr: '' }
    child.stdout.on('data', (c) => {
      rec.stdout += c
    })
    child.stderr.on('data', (c) => {
      rec.stderr += c
    })
    child.stdin.on('error', () => {})
    rec.exited = new Promise((r) => child.once('exit', (code, sig) => r({ code, signal: sig })))
    procs.push(rec)
    return rec
  }

  const running = (rec) => rec.child.exitCode === null && rec.child.signalCode === null

  /** The leader gets `sig` and a grace period to shut down its own way; then its whole group is killed. */
  async function stopProc(rec, sig, graceMs) {
    if (!rec) return
    if (running(rec)) {
      rec.child.kill(sig)
      await Promise.race([rec.exited, sleep(graceMs)])
    }
    signal(-rec.child.pid, 'SIGKILL')
    if (running(rec)) await Promise.race([rec.exited, sleep(2_000)])
  }

  function stopDaemon(home) {
    if (existsSync(cli)) {
      spawnSync(node, [cli, 'daemon', 'stop'], {
        env: cleanEnv({ OFFICEMATES_HOME: home }),
        timeout: 10_000,
        stdio: 'ignore',
      })
    }
    try {
      const raw = readFileSync(join(home, 'run', 'daemon.pid'), 'utf8').trim()
      const pid = raw.startsWith('{') ? Number(JSON.parse(raw).pid) : Number.parseInt(raw, 10)
      if (Number.isInteger(pid) && pid > 0 && signal(pid, 0)) {
        signal(pid, 'SIGTERM')
        for (let i = 0; i < 30 && signal(pid, 0); i++) sleepSync(100)
        signal(pid, 'SIGKILL')
      }
    } catch {}
  }

  function copyLogs(home, prefix) {
    const take = (dir, pick) => {
      try {
        for (const f of readdirSync(dir)) {
          const p = join(dir, f)
          if (statSync(p).isFile() && pick(f)) writeFileSync(join(logsDir, `${prefix}-${f}`), readFileSync(p))
        }
      } catch {}
    }
    take(join(home, 'logs'), () => true)
    try {
      for (const r of readdirSync(join(home, 'resident'))) {
        take(join(home, 'resident', r), (f) => f.endsWith('.log'))
      }
    } catch {}
  }

  function saveLogs() {
    try {
      mkdirSync(logsDir, { recursive: true })
      for (const p of procs)
        writeFileSync(join(logsDir, `${p.name}.txt`), `${p.stdout}\n--- stderr ---\n${p.stderr}`)
      for (const m of MACHINES) copyLogs(homeOf(work, m), m)
      for (const [name, body] of Object.entries(files)) writeFileSync(join(logsDir, name), body)
    } catch (e) {
      say('could not save logs:', e instanceof Error ? e.message : String(e))
    }
  }

  let cleaning
  function cleanup() {
    cleaning ??= (async () => {
      for (const ws of sockets) {
        try {
          ws.terminate()
        } catch {}
      }
      const byName = (n) => procs.find((p) => p.name === n)
      // Agents first: a live MCP server restarts a daemon that was stopped under it.
      await stopProc(byName('claude-a'), 'SIGTERM', 5_000)
      await stopProc(byName('resident'), 'SIGINT', 8_000)
      for (const m of MACHINES) stopDaemon(homeOf(work, m))
      await stopProc(byName('hub'), 'SIGTERM', 5_000)
      for (const p of procs) await stopProc(p, 'SIGTERM', 2_000)
      const leftovers = sweep(token, new Set([process.pid, reaper.pid]))
      if (leftovers.length > 0)
        say(`stopped ${leftovers.length} leftover process(es): ${leftovers.join(' ')}`)
      saveLogs()
      removeTemp(work, opts.keep)
      const still = pidsMentioning(token, new Set([process.pid, reaper.pid]))
      if (still.length > 0) say(`WARNING: still running: ${still.join(' ')}`)
      say(opts.keep ? `kept ${work}` : 'removed the temporary directory', `(logs: ${logsDir})`)
    })()
    return cleaning
  }

  let exitCode = 1
  let interrupted = false
  const onSignal = (sig) => {
    if (interrupted) {
      // Second signal: no more waiting.
      sweep(token, new Set([process.pid, reaper.pid]))
      removeTemp(work, opts.keep)
      process.exit(130)
    }
    interrupted = true
    say(`${sig}: stopping everything`)
    cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143))
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => onSignal(sig))

  // ---------- operator view ----------

  const office = { agents: new Map(), messages: [], approvals: new Map(), answered: new Set(), statusLog: [] }
  const noteStatus = (agentId, status) => {
    const handle = office.agents.get(agentId)?.handle ?? agentId
    office.statusLog.push({ at: Date.now() - started, handle, ...status })
  }

  async function operatorSocket(url, { cookie, pageKey }, onFrame) {
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws/ui`, ['officemates-ui', pageKey], {
      headers: { cookie },
      origin: url,
    })
    sockets.push(ws)
    ws.on('message', (data) => onFrame(JSON.parse(String(data))))
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.on('error', () => {})
    return ws
  }

  async function operatorLogin(url, token) {
    const res = await fetch(new URL('/api/login', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, 'x-officemates-page': 'none' },
      body: JSON.stringify({ token }),
    })
    if (res.status !== 200) throw new Error(`operator login failed: ${res.status}`)
    const cookie = (res.headers.getSetCookie()[0] ?? '').split(';')[0]
    const session = { cookie, pageKey: (await res.json()).pageKey }
    let operator
    operator = await operatorSocket(url, session, (f) => {
      if (f.t === 'snapshot') {
        for (const a of f.agents) office.agents.set(a.agentId, a)
        office.messages.push(...f.messages)
      } else if (f.t === 'agent.update') {
        const before = office.agents.get(f.agent.agentId)
        office.agents.set(f.agent.agentId, f.agent)
        if (!before || before.status.since !== f.agent.status.since)
          noteStatus(f.agent.agentId, f.agent.status)
      } else if (f.t === 'agent.status') {
        const a = office.agents.get(f.agentId)
        if (a) office.agents.set(f.agentId, { ...a, status: f.status })
        noteStatus(f.agentId, f.status)
      } else if (f.t === 'message') office.messages.push(f.message)
      else if (f.t === 'approval.update') {
        const ap = f.approval
        office.approvals.set(ap.approvalId, ap)
        // The policy gate holds risky steps of a colleague-requested turn for the operator. Nobody watches
        // this run, so the script answers like an operator clicking Allow (the test project holds no secrets).
        if (ap.status === 'pending' && ap.kind === 'blocking' && !office.answered.has(ap.approvalId)) {
          office.answered.add(ap.approvalId)
          say('operator allows:', JSON.stringify(ap.summary), `(${ap.reasons.join('; ')})`)
          operator?.send(
            JSON.stringify({ t: 'approval.decide', approvalId: ap.approvalId, decision: 'allow' }),
          )
        }
      }
    })
    return session
  }

  /** A second operator socket, opened at the end: the snapshot a browser would load now. */
  async function freshSnapshot(url, session) {
    let ws
    const snap = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no snapshot within 10 s')), 10_000)
      operatorSocket(url, session, (f) => {
        if (f.t !== 'snapshot') return
        clearTimeout(timer)
        resolve(f)
      })
        .then((s) => {
          ws = s
        })
        .catch(reject)
    })
    ws?.close()
    return snap
  }

  const byHandle = (h) => [...office.agents.values()].find((a) => a.handle === h)

  async function waitOut(rec, re, ms, what) {
    const deadline = Date.now() + ms
    for (;;) {
      const m = re.exec(rec.stdout)
      if (m) return m
      if (!running(rec)) throw new Error(`${what}: ${rec.name} exited\n${rec.stdout}\n${rec.stderr}`)
      if (Date.now() > deadline) throw new Error(`${what}: timed out\n${rec.stdout}\n${rec.stderr}`)
      await sleep(50)
    }
  }

  async function until(fn, ms, what) {
    const deadline = Date.now() + ms
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await sleep(200)
    }
  }

  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail })
    say(ok ? 'PASS' : 'FAIL', name, detail ? `(${detail})` : '')
  }
  const states = (list) => list.map((s) => s.state + (s.activity ? `:${s.activity.kind}` : '')).join(' ')

  try {
    say('work dir', work, `(claude ${probe.stdout.trim()}, model ${opts.model}, port ${PORT})`)
    const build = spawnSync(
      node,
      [join(ROOT, 'scripts/build.mjs'), '--out', join(work, 'dist'), '--no-web'],
      {
        cwd: ROOT,
        encoding: 'utf8',
      },
    )
    if (build.status !== 0) throw new Error(`build failed:\n${build.stderr}`)

    const hubData = join(work, 'hub')
    const hub = start('hub', [cli, 'hub', '--port', '0', '--host', '127.0.0.1', '--data-dir', hubData], {
      env: cleanEnv(),
    })
    // The first start prints a one-time sign-in link; the script spends it on its own operator session.
    const signInToken = decodeURIComponent(
      (await waitOut(hub, /\/login#t=(\S+)/, 20_000, 'hub sign-in link'))[1],
    )
    const hubUrl = (await waitOut(hub, /running at (http:\/\/127\.0\.0\.1:\d+)/, 5_000, 'hub url'))[1]
    say('hub', hubUrl)
    const session = await operatorLogin(hubUrl, signInToken)

    const machine = (name, agent, role) => {
      const home = homeOf(work, name)
      const project = join(work, name, agent)
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, '.officemates.json'), `${JSON.stringify({ name: agent, role }, null, 2)}\n`)
      const env = cleanEnv({ OFFICEMATES_HOME: home })
      const invite = runSync([cli, 'invite', '--auto-approve', '--data-dir', hubData], env)
      const code = /Invite code: (\S+)/.exec(invite)?.[1]
      runSync([cli, 'join', hubUrl, code, '--name', name, '--no-setup'], env)
      say('joined', name)
      return { name, home, project, env }
    }
    const a = machine('mac-a', 'frontend', 'Owns the web app')
    const b = machine('srv-b', 'backend', 'Owns the Orders API')
    mkdirSync(join(b.project, 'config'))
    writeFileSync(
      join(b.project, 'config', 'server.json'),
      `${JSON.stringify({ host: '0.0.0.0', port: Number(PORT), basePath: '/v1' }, null, 2)}\n`,
    )
    writeFileSync(
      join(b.project, 'README.md'),
      '# Orders API\n\nThe HTTP server reads its host and port from config/server.json.\n',
    )

    const resident = start(
      'resident',
      [
        cli,
        'resident',
        '--name',
        'backend',
        '--cwd',
        b.project,
        '--role',
        'Owns the Orders API',
        '--model',
        opts.model,
        '--max-budget-usd',
        '0.5',
        '--max-turns',
        '12',
      ],
      { env: b.env, cwd: b.project },
    )
    await until(() => byHandle('backend@srv-b')?.online || !running(resident), 60_000, 'resident online')
    if (!running(resident)) throw new Error(`the resident exited\n${resident.stdout}\n${resident.stderr}`)
    say('resident backend@srv-b is online')

    const prompt =
      'Ask your colleague backend what port their API listens on, and report it. ' +
      'Answer with the port number in your final message.'
    const runA = start(
      'claude-a',
      [cli, 'claude', '-p', prompt, '--model', opts.model, '--max-turns', '8', '--output-format', 'json'],
      { env: a.env, cwd: a.project },
    )
    runA.child.stdin.end()
    const outcome = await Promise.race([runA.exited, sleep(TIMEOUT_MS).then(() => ({ code: 'timeout' }))])
    // Interrupted: the signal handler is already tearing everything down and exits when done.
    if (interrupted) return
    say('claude -p finished', JSON.stringify(outcome))
    let result = {}
    try {
      result = JSON.parse(runA.stdout.trim().split('\n').pop() ?? '{}')
    } catch {}
    const answerText = String(result.result ?? '')
    say('frontend answered:', JSON.stringify(answerText.slice(0, 300)))
    say('cost (frontend run):', result.total_cost_usd, 'turns:', result.num_turns)

    // The last status frames (SessionEnd, the resident going idle) arrive shortly after.
    await until(
      () =>
        byHandle('frontend@mac-a')?.online === false && byHandle('backend@srv-b')?.status.state === 'idle',
      15_000,
      'frontend offline and backend idle',
    ).catch(() => undefined)
    const ask = office.messages.find((m) => m.type === 'ask' && m.fromLabel === 'frontend@mac-a')
    const answer = ask && office.messages.find((m) => m.type === 'answer' && m.replyTo === ask.id)
    const statusesOf = (h) => office.statusLog.filter((s) => s.handle === h)
    const aStates = statusesOf('frontend@mac-a')
    const bStates = statusesOf('backend@srv-b')

    check('claude -p exited 0', outcome.code === 0, `exit ${outcome.code}`)
    check('frontend reports the port', answerText.includes(PORT), answerText.slice(0, 120))
    check('the hub carried an ask from frontend@mac-a to backend@srv-b', ask?.toLabel === 'backend@srv-b')
    check(
      'backend@srv-b answered the ask through the hub with the port',
      answer?.text.includes(PORT),
      answer?.text.slice(0, 120),
    )
    check(
      'hooks drove frontend through working with a message activity',
      aStates.some((s) => s.state === 'working') && aStates.some((s) => s.activity?.kind === 'message'),
      states(aStates),
    )
    check('frontend went offline when its session ended', byHandle('frontend@mac-a')?.online === false)
    check(
      'hooks drove the resident through working back to idle',
      bStates.some((s) => s.state === 'working') && byHandle('backend@srv-b')?.status.state === 'idle',
      states(bStates),
    )
    const approvals = [...office.approvals.values()]
    check(
      'every approval the gate asked for was answered through the hub',
      approvals.every((ap) => ap.status === 'allowed' || ap.kind === 'terminal'),
      approvals.length === 0
        ? 'none needed'
        : approvals.map((ap) => `${ap.status}: ${ap.summary} (${ap.reasons.join('; ')})`).join(' | '),
    )

    const snap = await freshSnapshot(hubUrl, session)
    const snapAgent = (h) => snap.agents.find((x) => x.handle === h)
    const snapAsk = ask && snap.messages.find((m) => m.id === ask.id)
    const snapAnswer = answer && snap.messages.find((m) => m.id === answer.id)
    check(
      'a fresh operator snapshot shows the ask and the answer',
      snapAsk?.fromLabel === 'frontend@mac-a' && snapAnswer?.fromLabel === 'backend@srv-b',
    )
    check(
      'the snapshot shows frontend offline and backend online and idle',
      snapAgent('frontend@mac-a')?.online === false &&
        snapAgent('backend@srv-b')?.online === true &&
        snapAgent('backend@srv-b')?.status.state === 'idle',
      `frontend ${snapAgent('frontend@mac-a')?.status.state}, backend ${snapAgent('backend@srv-b')?.status.state}`,
    )
    if (snapAsk?.delivery || snapAnswer?.delivery) {
      check(
        'both messages were acknowledged by the receiving machines',
        snapAsk?.delivery?.state === 'acked' && snapAnswer?.delivery?.state === 'acked',
        `ask ${snapAsk?.delivery?.state}, answer ${snapAnswer?.delivery?.state}`,
      )
    }
    files['office.json'] = JSON.stringify(
      {
        port: PORT,
        messages: office.messages,
        statusLog: office.statusLog,
        approvals,
        result,
        snapshot: snap,
      },
      null,
      2,
    )
    exitCode = checks.every((c) => c.ok) ? 0 : 1
  } catch (e) {
    say('ERROR', e instanceof Error ? e.message : String(e))
    exitCode = 1
  }
  if (interrupted) return
  await cleanup()
  say(exitCode === 0 ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED')
  process.exit(exitCode)
}
