import { connect, Socket } from 'node:net'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { sleep, startTestHub, type TestHub, waitFor } from './helpers'
import { answerOf, mcpUrl, type NewLink, Operator, postMcp, toolCall, waitsForMail } from './link-helpers'

// When a message counts as read by a linked app. A written answer is no proof: the app may be on a laptop
// that has gone to sleep. The hub waits for its next call, and offers a message again when an answer may have
// been lost.

let hub: TestHub
let operator: Operator
let linked: NewLink

beforeEach(async () => {
  hub = await startTestHub()
  operator = await Operator.signedIn(hub)
  linked = await operator.addLink('cursor')
})

afterEach(async () => {
  expect(operator.ui.invalid).toEqual([])
  operator.ui.close()
  await hub.stop()
})

/** Calls a tool and reads the answer. */
async function call(name: string, args: Record<string, unknown> = {}, id?: number): Promise<string> {
  return JSON.stringify(await answerOf(await postMcp(hub, linked.token, toolCall(name, args, id))))
}

/** An app that sends a call and never looks at the answer, over a connection of its own. */
async function deafCall(body: unknown): Promise<Socket> {
  const { host, hostname, port, pathname } = mcpUrl(hub)
  const socket = connect(Number(port), hostname)
  await new Promise((resolve) => socket.once('connect', resolve))
  socket.pause()
  const payload = JSON.stringify(body)
  const head = [
    `POST ${pathname} HTTP/1.1`,
    `Host: ${host}`,
    `Authorization: Bearer ${linked.token}`,
    'Content-Type: application/json',
    'Accept: application/json, text/event-stream',
    `Content-Length: ${Buffer.byteLength(payload)}`,
  ]
  socket.write(`${head.join('\r\n')}\r\n\r\n${payload}`)
  return socket
}

/** Like curl: a connection for one call, closed as soon as the answer is there. */
async function oneShot(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const socket = await deafCall(toolCall(name, args))
  let answer = ''
  socket.on('data', (chunk) => {
    answer += chunk
  })
  socket.resume()
  await waitFor(() => answer.endsWith('\r\n0\r\n\r\n'), 3000, 'the whole answer')
  socket.end()
  return answer
}

/** The hub's end of a connection. Both ends live in this process. */
function hubEnd(socket: Socket): Socket {
  const { localPort } = socket
  const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
  const end = handles.find((h): h is Socket => h instanceof Socket && h.remotePort === localPort)
  if (!end) throw new Error('no such connection')
  return end
}

const answered = (messageId: string) =>
  waitFor(
    () =>
      hub.core.db.get('SELECT 1 FROM deliveries WHERE message_id = $messageId AND handed_at IS NOT NULL', {
        messageId,
      }) !== undefined,
    3000,
    'the answer to be written',
  )

const REPEAT = 'may be a repeat'

it('counts a message as read when the app calls again', async () => {
  const id = operator.say('Which branch?', linked.link.agentId)
  expect(await call('inbox')).toContain('Which branch?')
  await answered(id)
  expect(operator.deliveryState(id)).toBe('delivered')
  expect(await call('inbox')).toContain('No new messages')
  expect(operator.deliveryState(id)).toBe('acked')
})

it('offers a message again, and says so, when the connection broke after the answer was written', async () => {
  const laptop = await deafCall(toolCall('inbox', { wait_seconds: 45 }))
  await waitsForMail(hub, linked.link.agentId)
  const id = operator.say('Still there?', linked.link.agentId)
  await answered(id)
  laptop.resetAndDestroy()
  // The next call may have nothing to do with messages.
  await call('status', { text: 'back' })
  expect(operator.deliveryState(id)).toBe('delivered')
  const inbox = await call('inbox')
  expect(inbox).toContain('Still there?')
  expect(inbox).toContain(`Message ${id} ${REPEAT}`)
  expect(await call('inbox')).toContain('No new messages')
  expect(operator.deliveryState(id)).toBe('acked')
})

it('offers a message again when the app hung up just as it was answered', async () => {
  const laptop = await deafCall(toolCall('inbox', { wait_seconds: 45 }))
  await waitsForMail(hub, linked.link.agentId)
  const id = operator.say('One more thing', linked.link.agentId)
  await answered(id)
  // A goodbye without an error. This is all that shows on Linux when an app gave up a moment too early.
  laptop.end()
  const inbox = await call('inbox')
  expect(inbox).toContain('One more thing')
  expect(inbox).toContain(REPEAT)
  laptop.destroy()
})

it('counts a message as read when the app closes the connection some time after the answer', async () => {
  const laptop = await deafCall(toolCall('inbox', { wait_seconds: 45 }))
  await waitsForMail(hub, linked.link.agentId)
  const id = operator.say('No hurry', linked.link.agentId)
  await answered(id)
  hub.core.now = () => Date.now() + 5000
  laptop.end()
  expect(await call('inbox')).toContain('No new messages')
  expect(operator.deliveryState(id)).toBe('acked')
  laptop.destroy()
})

it('repeats nothing to an app that hangs up after every answer', async () => {
  await oneShot('status', { text: 'here' })
  for (const text of ['First', 'Second']) {
    operator.say(text, linked.link.agentId)
    expect(await oneShot('inbox')).toContain(text)
    expect(await oneShot('inbox')).toContain('No new messages')
  }
})

it('offers a message again when nothing was heard from the app and its connection was given up', async () => {
  const laptop = await deafCall(toolCall('inbox', { wait_seconds: 45 }))
  await waitsForMail(hub, linked.link.agentId)
  const id = operator.say('Good night', linked.link.agentId)
  await answered(id)
  const end = hubEnd(laptop)
  await waitFor(
    () => (end.timeout ?? 0) >= 2 * 60_000,
    3000,
    'a longer limit than that of an idle connection',
  )
  end.emit('timeout')
  expect(await call('inbox')).toContain(REPEAT)
  laptop.destroy()
})

it('offers a message again after a restart of the hub, when the app had not called since', async () => {
  const id = operator.say('Overnight', linked.link.agentId)
  await call('inbox')
  await answered(id)
  operator.ui.close()
  await hub.close()
  hub = await startTestHub({ dataDir: hub.dataDir })
  operator = await Operator.signedIn(hub)
  const inbox = await call('inbox')
  expect(inbox).toContain('Overnight')
  expect(inbox).toContain(REPEAT)
})

it('does not repeat what the app replied to', async () => {
  const laptop = await deafCall(toolCall('inbox', { wait_seconds: 45 }))
  await waitsForMail(hub, linked.link.agentId)
  const id = operator.say('Ping', linked.link.agentId)
  await answered(id)
  laptop.resetAndDestroy()
  expect(await call('reply', { message_id: id, text: 'Pong' })).toContain('Replied to the operator')
  expect(operator.deliveryState(id)).toBe('acked')
  expect(await call('inbox')).toContain('No new messages')
})

it('does not call a message stalled that the app was given and may still be working on', async () => {
  const id = operator.say('Take your time', linked.link.agentId)
  await call('inbox')
  await answered(id)
  hub.core.delivery.checkStalled(Date.now() + 60 * 60_000)
  expect(hub.core.delivery.progressOf([id]).get(id)?.delivery?.stalled).toBeUndefined()
})

it('loses no message while the app aborts its calls at any moment', async () => {
  const { agentId } = linked.link
  const got = new Set<string>()
  const read = (text: string) => {
    for (const [, n] of text.matchAll(/note-(\d+)-/g)) got.add(n ?? '')
  }
  // Fewer than the calls a link may make at once.
  const total = 50
  for (let n = 0; n < total; n++) {
    const gone = new AbortController()
    const res = postMcp(hub, linked.token, toolCall('inbox', { wait_seconds: 5 }), { signal: gone.signal })
    const reading = res.then((r) => r.text()).then(read, () => {})
    const abort = sleep(2 + ((n * 7) % 25)).then(() => gone.abort())
    if (n % 2 === 0) await sleep(3)
    operator.say(`note-${n}-`, agentId)
    await Promise.all([reading, abort])
  }
  for (let i = 0; i < 4; i++) read(await call('inbox'))
  expect(got.size).toBe(total)
})

const cancelled = (requestId: number) => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId },
})

it('offers a message again when the app cancels the call that has just been answered', async () => {
  const id = operator.say('Too late', linked.link.agentId)
  await call('inbox', {}, 7)
  await answered(id)
  await postMcp(hub, linked.token, cancelled(7))
  expect(await call('inbox')).toContain(REPEAT)
})

it('ends the call an app cancels, and gives its messages to the next one', async () => {
  const first = call('inbox', { wait_seconds: 45 }, 3).catch(() => 'ended')
  await waitsForMail(hub, linked.link.agentId)
  await postMcp(hub, linked.token, cancelled(3))
  expect(await first).toBe('ended')
  operator.say('Hello', linked.link.agentId)
  const inbox = await call('inbox')
  expect(inbox).toContain('Hello')
  expect(inbox).not.toContain(REPEAT)
})

it('does not end the call of another window of the app that uses the same request id', async () => {
  const windows = [1, 2].map(async () =>
    JSON.stringify(
      await answerOf(await postMcp(hub, linked.token, toolCall('inbox', { wait_seconds: 45 }, 3))),
    ),
  )
  await sleep(200)
  // One of them gives up. Nothing says which.
  await postMcp(hub, linked.token, cancelled(3))
  operator.say('Hello both', linked.link.agentId)
  // So nobody is cut off, and the message that may have gone to the wrong one comes again.
  for (const text of await Promise.all(windows)) expect(text).toContain('Hello both')
})

it('does not end the call of another app with the same token', async () => {
  const headers = { 'User-Agent': 'other-app/1.0' }
  const other = postMcp(hub, linked.token, toolCall('inbox', { wait_seconds: 45 }, 3), { headers })
  await waitsForMail(hub, linked.link.agentId)
  await postMcp(hub, linked.token, cancelled(3))
  operator.say('Hello', linked.link.agentId)
  expect(JSON.stringify(await answerOf(await other))).toContain('Hello')
})
