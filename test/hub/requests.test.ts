import { afterEach, describe, expect, it } from 'vitest'
import { newAgentId, newMessageId } from '../../src/shared/ids'
import { TEAM_ROOM_ID } from '../../src/shared/protocol'
import { login, sleep, startTestHub, TestDevice, type TestHub, UiClient } from './helpers'

// A browser that sends a frame with a reqId gets one result for it, after everything the frame caused.

let hub: TestHub
let dev: TestDevice | undefined
let ui: UiClient

afterEach(async () => {
  expect(ui.invalid).toEqual([])
  ui.close()
  await dev?.disconnect()
  dev = undefined
  await hub.stop()
})

async function setup() {
  hub = await startTestHub()
  dev = await TestDevice.online(hub, 'db')
  const agent = await dev.addAgent('api')
  ui = await UiClient.connect(hub, await login(hub))
  await ui.wait('snapshot')
  ui.frames.clear()
  return agent
}

const results = () => ui.frames.items.filter((f) => f.t === 'result')
const toasts = () => ui.frames.items.filter((f) => f.t === 'toast')

describe('results', () => {
  it('come after the frames the request caused, once, with the id of the message', async () => {
    const agent = await setup()
    ui.send({
      t: 'operator.say',
      reqId: 'say-1',
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      recipients: [agent.agentId],
      text: 'hello',
    })
    const result = await ui.wait('result')
    const order = ui.frames.items.map((f) => f.t)
    expect(order.indexOf('message')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('message')).toBeLessThan(order.indexOf('result'))
    const shown = ui.frames.find((f) => f.t === 'message')
    expect(result).toEqual({
      t: 'result',
      reqId: 'say-1',
      ok: true,
      id: shown?.t === 'message' ? shown.message.id : '',
    })
    await sleep(50)
    expect(results()).toHaveLength(1)
  })

  it('answer every kind of frame that takes a reqId', async () => {
    const agent = await setup()
    ui.send({ t: 'agent.rename', reqId: 'rename', agentId: agent.agentId, name: 'backend' })
    ui.send({ t: 'agent.forget', reqId: 'forget', agentId: agent.agentId })
    ui.send({ t: 'meeting.start', reqId: 'meet', topic: 'Plan', invite: [agent.agentId] })
    expect(await ui.wait('result', (f) => f.reqId === 'rename')).toEqual({
      t: 'result',
      reqId: 'rename',
      ok: true,
    })
    expect(await ui.wait('result', (f) => f.reqId === 'forget')).toMatchObject({ ok: false })
    const met = await ui.wait('result', (f) => f.reqId === 'meet')
    expect(hub.core.db.getRoom(met.id ?? '')?.topic).toBe('Plan')
    expect(results()).toHaveLength(3)
  })

  it('carry the error instead of a toast', async () => {
    await setup()
    const gone = newAgentId()
    ui.send({
      t: 'operator.say',
      reqId: 'bad',
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      recipients: [gone],
      text: 'hello',
    })
    const result = await ui.wait('result')
    expect(result).toMatchObject({ reqId: 'bad', ok: false, error: expect.stringContaining(gone) })
    expect(result.id).toBeUndefined()
    await sleep(50)
    expect(toasts()).toEqual([])
    // Without a reqId there is nobody to answer: the error is a toast, as before.
    ui.send({ t: 'meeting.end', meetingId: `r_${newMessageId().slice(2)}` })
    await ui.wait('toast', (f) => f.level === 'error' && f.text === 'unknown meeting')
    expect(results()).toHaveLength(1)
  })

  it('answer frames that do not parse when the reqId can be read', async () => {
    await setup()
    ui.ws.send(JSON.stringify({ t: 'operator.say', reqId: 'r1', to: 'everyone', text: 5 }))
    ui.ws.send(JSON.stringify({ t: 'no.such.frame', reqId: 'r2' }))
    for (const reqId of ['r1', 'r2']) {
      const result = await ui.wait('result', (f) => f.reqId === reqId)
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^Invalid request/) })
    }
    expect(toasts()).toEqual([])
    ui.ws.send(JSON.stringify({ t: 'no.such.frame', reqId: 7 }))
    await ui.wait('toast', (f) => f.text.startsWith('Invalid request'))
    expect(results()).toHaveLength(2)
  })

  it('answer frames dropped by the flood limit too', async () => {
    const agent = await setup()
    const total = 90
    for (let i = 0; i < total; i++) {
      ui.send({ t: 'agent.rename', reqId: `c${i}`, agentId: agent.agentId, name: 'api' })
    }
    await ui.wait('result', (f) => f.reqId === `c${total - 1}`)
    expect(results()).toHaveLength(total)
    const refused = results().filter((f) => f.t === 'result' && !f.ok)
    expect(refused.length).toBeGreaterThan(0)
    expect(refused[0]).toMatchObject({ error: 'Too many actions; slow down.' })
  })
})
