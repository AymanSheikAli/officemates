import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STALL_MS } from '../../src/hub/delivery'
import { revokeLinkInDataDir } from '../../src/hub/link-store'
import { LOOP_PAUSE_TEXT } from '../../src/hub/meetings'
import type { AgentInfo } from '../../src/shared/protocol'
import { startTestHub, TestDevice, type TestHub } from './helpers'
import { Operator } from './link-helpers'

// A message nobody will ever read is settled, and the operator must not take it for read.

let hub: TestHub
let operator: Operator
const devices: TestDevice[] = []

beforeEach(async () => {
  hub = await startTestHub()
  operator = await Operator.signedIn(hub)
})

afterEach(async () => {
  for (const d of devices.splice(0)) {
    expect(d.invalidFrames).toEqual([])
    await d.disconnect()
  }
  expect(operator.ui.invalid).toEqual([])
  operator.ui.close()
  await hub.stop()
})

async function machine(name: string): Promise<TestDevice> {
  const device = await TestDevice.online(hub, name)
  devices.push(device)
  return device
}

/** An agent whose machine is away. */
async function agentAway(name = 'api'): Promise<{ device: TestDevice; agent: AgentInfo }> {
  const device = await machine(`${name}-box`)
  const agent = await device.addAgent(name)
  await device.disconnect()
  return { device, agent }
}

/** What browsers are told last about a message to one agent. */
const shown = (messageId: string, agentId: string) =>
  operator.ui.wait(
    'message.delivery',
    (f) => f.id === messageId && f.recipients?.some((r) => r.agentId === agentId && r.stalled) === true,
  )

const notDelivered = (agentId: string) => ({
  delivery: { state: 'queued', recipients: 1, delivered: 0, acked: 0, stalled: true },
  recipients: [{ agentId, state: 'queued', stalled: true }],
})

describe('an unread message is shown as not delivered', () => {
  it('when its link is removed in the browser', async () => {
    const { link } = await operator.addLink('cursor')
    const id = operator.say('did you get it?', link.agentId)
    await operator.post(`/api/links/${link.linkId}/revoke`, {})
    // The hub had handed it to its own machine, but no app ever asked for it.
    expect(await shown(id, link.agentId)).toMatchObject({
      delivery: { state: 'delivered', acked: 0, stalled: true },
      recipients: [{ agentId: link.agentId, state: 'delivered', stalled: true }],
    })
    expect(operator.deliveryState(id)).toBe('delivered')
  })

  it('when its link is removed on the command line', async () => {
    const { link } = await operator.addLink('cursor')
    const id = operator.say('did you get it?', link.agentId)
    expect(revokeLinkInDataDir(hub.dataDir, 'cursor')).toBe(true)
    hub.core.tick()
    await shown(id, link.agentId)
  })

  it('when its agent is taken off the list, and no toast names the agent by its id later', async () => {
    const { agent } = await agentAway()
    const id = operator.say('are you there?', agent.agentId)
    hub.core.directory.forgetOffline(agent.agentId, Date.now())
    expect(await shown(id, agent.agentId)).toMatchObject(notDelivered(agent.agentId))
    hub.core.delivery.checkStalled(Date.now() + STALL_MS + 1000)
    expect(operator.ui.frames.find((f) => f.t === 'toast')).toBeUndefined()
  })

  it('when the queue of its machine is cleared', async () => {
    const { device, agent } = await agentAway()
    const id = operator.say('old news', agent.agentId)
    hub.core.delivery.clearQueue(device.deviceId, 'operator')
    expect(await shown(id, agent.agentId)).toMatchObject(notDelivered(agent.agentId))
  })

  it('when its machine is revoked', async () => {
    const { device, agent } = await agentAway()
    const id = operator.say('never mind', agent.agentId)
    hub.handle.revokeDevice(device.deviceId)
    expect(await shown(id, agent.agentId)).toMatchObject(notDelivered(agent.agentId))
  })

  it('when a full queue drops it', async () => {
    const { agent } = await agentAway()
    hub.core.limits.queuedPerAgent = 2
    const [first = ''] = ['one', 'two', 'three'].map((text) => operator.say(text, agent.agentId))
    expect(await shown(first, agent.agentId)).toMatchObject(notDelivered(agent.agentId))
  })
})

it('counts one recipient that gave up apart from those that have read the message', async () => {
  const { agent: away } = await agentAway()
  const here = await machine('mac')
  const web = await here.addAgent('web')
  const id = operator.say('both of you', web.agentId, away.agentId)
  here.ack([id])
  await operator.ui.wait('message.delivery', (f) => f.id === id && f.delivery.acked === 1)
  hub.core.directory.forgetOffline(away.agentId, Date.now())
  expect(await shown(id, away.agentId)).toMatchObject({
    delivery: { state: 'queued', recipients: 2, delivered: 1, acked: 1, stalled: true },
    recipients: [
      { agentId: web.agentId, state: 'acked' },
      { agentId: away.agentId, state: 'queued', stalled: true },
    ],
  })
})

it('shows a message as read after all when the machine had it and acknowledges it late', async () => {
  const mac = await machine('mac')
  const web = await mac.addAgent('web')
  const id = operator.say('hello', web.agentId)
  await mac.waitDeliver((f) => f.envelope.id === id)
  hub.core.delivery.clearQueue(mac.deviceId, 'operator')
  await shown(id, web.agentId)
  mac.ack([id])
  await operator.ui.wait('message.delivery', (f) => f.id === id && f.delivery.state === 'acked')
  expect(hub.core.delivery.progressOf([id]).get(id)?.recipients).toEqual([
    { agentId: web.agentId, state: 'acked' },
  ])
})

it('tells browsers about chatter a paused meeting held when it ends', async () => {
  const mac = await machine('mac')
  const box = await machine('box')
  const web = await mac.addAgent('web')
  const api = await box.addAgent('api')
  const { meeting } = await mac.request<{ meeting: { meetingId: string } }>({
    t: 'meeting.start',
    by: web.agentId,
    topic: 'API',
    invite: [api.agentId],
  })
  const room = { kind: 'room' as const, roomId: meeting.meetingId }
  await mac.say(web.agentId, room, 'thanks')
  await box.say(api.agentId, room, 'thank you')
  await mac.say(web.agentId, room, 'cheers')
  await box.waitDeliver((f) => f.envelope.text === LOOP_PAUSE_TEXT)
  const held = box.envelope(api.agentId, room, 'One more field: tax')
  expect(await box.sendEnvelope(held)).toMatchObject({ queued: 1 })
  operator.ui.send({ t: 'meeting.end', meetingId: meeting.meetingId })
  const { delivery } = await operator.ui.wait('message.delivery', (f) => f.id === held.id)
  expect(delivery).toEqual({ state: 'queued', recipients: 1, delivered: 0, acked: 0, stalled: true })
})
