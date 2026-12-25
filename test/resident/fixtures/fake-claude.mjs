#!/usr/bin/env node
// Speaks Claude Code's stream-json protocol (shapes as captured on 2.1.316) for resident tests.
// Records starts, received lines and stdin end in $FAKE_CLAUDE_LOG. Behaviour switches:
//  - a user message containing CRASH makes the first process that sees it exit 1 mid-turn
//  - a user message containing SLOW takes 3 s (interrupt tests)
//  - $FAKE_CLAUDE_FAIL_START makes every start fail like an unauthenticated CLI
//  - $FAKE_CLAUDE_STATE (a directory) remembers used session ids, so `--session-id` on a used id
//    fails like the real CLI ("already in use")
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_CLAUDE_LOG
const stateDir = process.env.FAKE_CLAUDE_STATE
const log = (rec) => logFile && appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...rec })}\n`)
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const newId = flag('--session-id')
const resumeId = flag('--resume')
const sessionId = newId ?? resumeId ?? 'no-session'
log({
  kind: 'start',
  args,
  cwd: process.cwd(),
  env: {
    OFFICEMATES_AGENT_ID: process.env.OFFICEMATES_AGENT_ID ?? null,
    OFFICEMATES_HOME: process.env.OFFICEMATES_HOME ?? null,
    CLAUDECODE: process.env.CLAUDECODE ?? null,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? null,
  },
  // Names only: which variables the resident passed on.
  envKeys: Object.keys(process.env).sort(),
})
if (process.env.FAKE_CLAUDE_FAIL_START) {
  process.stderr.write('Not logged in · Please run /login\n')
  process.exit(1)
}
if (stateDir) {
  mkdirSync(stateDir, { recursive: true })
  const used = join(stateDir, `${sessionId}.used`)
  if (newId && existsSync(used)) {
    process.stderr.write(`Error: Session ID ${newId} is already in use.\n`)
    process.exit(1)
  }
  if (resumeId && !existsSync(used)) {
    process.stderr.write(`No conversation found with session ID: ${resumeId}\n`)
    process.exit(1)
  }
}

out({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model: 'claude-haiku-5-5',
  apiKeySource: 'ANTHROPIC_API_KEY',
  capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1'],
})

let cost = 0
let pending // { uuid, timer }
const finishTurn = (uuid, subtype = 'success') => {
  cost += 0.01
  out({
    type: 'assistant',
    session_id: sessionId,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  })
  out({
    type: 'result',
    subtype,
    is_error: subtype !== 'success',
    ...(subtype === 'success' ? {} : { terminal_reason: 'aborted_streaming' }),
    result: subtype === 'success' ? 'done' : '',
    session_id: sessionId,
    user_message_uuid: uuid,
    user_message_uuids: [uuid],
    total_cost_usd: cost,
  })
  out({ type: 'command_lifecycle', command_uuid: uuid, state: 'completed' })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl = buffer.indexOf('\n')
  while (nl >= 0) {
    const line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    nl = buffer.indexOf('\n')
    if (line.trim()) onLine(JSON.parse(line))
  }
})
process.stdin.on('end', () => {
  log({ kind: 'end' })
  process.exit(0)
})

function onLine(msg) {
  log({ kind: 'line', msg })
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    out({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } },
    })
    if (pending) {
      clearTimeout(pending.timer)
      const uuid = pending.uuid
      pending = undefined
      out({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      })
      finishTurn(uuid, 'error_during_execution')
    }
    return
  }
  if (msg.type !== 'user') return
  if (stateDir) writeFileSync(join(stateDir, `${sessionId}.used`), '1')
  const uuid = msg.uuid
  out({ type: 'command_lifecycle', command_uuid: uuid, state: 'queued' })
  out({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
  out({ ...msg, isReplay: true, session_id: sessionId })
  const text = typeof msg.message?.content === 'string' ? msg.message.content : ''
  if (text.includes('CRASH') && stateDir && !existsSync(join(stateDir, 'crashed'))) {
    writeFileSync(join(stateDir, 'crashed'), '1')
    process.stderr.write('fake claude crashed\n')
    process.exit(1)
  }
  if (text.includes('SLOW')) {
    const timer = setTimeout(() => {
      pending = undefined
      finishTurn(uuid)
    }, 3000)
    pending = { uuid, timer }
    return
  }
  setTimeout(() => finishTurn(uuid), 30)
}
