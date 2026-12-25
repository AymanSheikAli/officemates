import { afterEach, describe, expect, it } from 'vitest'
import type WebSocket from 'ws'
import type { AgentInfo, HubToDeviceFrame, LocalPolicy } from '../../src/shared/protocol'
import { TEAM_ROOM_ID } from '../../src/shared/protocol'
import { HubToDeviceFrameSchema as Frames01 } from './fixtures/protocol-0.1'
import { authedRawSocket, type FrameLog, startTestHub, TestDevice, type TestHub } from './helpers'

// Machines on 0.1 stay in an office whose hub was updated. They refuse frames with fields they do not know,
// and they have no trust setting of their own.

let hub: TestHub
const sockets: WebSocket[] = []
const devices: TestDevice[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close()
  for (const d of devices.splice(0)) await d.disconnect()
  await hub.stop()
})

const LOOSE: LocalPolicy = { maxLevel: 'trusted', operatorTrust: 'user', remoteApprovals: 'on' }

/** A machine whose frames are kept exactly as the hub wrote them. */
async function rawMachine(name: string, version: string, localPolicy?: LocalPolicy) {
  const dev = new TestDevice(hub, name, version)
  await dev.pair()
  const { ws, log } = await authedRawSocket(hub, dev, localPolicy ? { localPolicy } : {})
  sockets.push(ws)
  return { dev, log }
}

const refused = (log: FrameLog<Record<string, unknown>>) =>
  log.items.flatMap((f) => {
    const parsed = Frames01.safeParse(f)
    return parsed.success ? [] : [`${f.t}: ${parsed.error.issues.map((i) => i.message).join('; ')}`]
  })

const frame = <T extends HubToDeviceFrame['t']>(
  log: FrameLog<Record<string, unknown>>,
  t: T,
  pred: (f: Extract<HubToDeviceFrame, { t: T }>) => boolean = () => true,
) =>
  log.wait(
    (f) => f.t === t && pred(f as Extract<HubToDeviceFrame, { t: T }>),
    3000,
    t,
  ) as Promise<unknown> as Promise<Extract<HubToDeviceFrame, { t: T }>>

describe('a machine on 0.1', () => {
  it('can read every frame the hub sends it while newer machines come, talk and go', async () => {
    hub = await startTestHub()
    const newer = await rawMachine('mac', '0.2.0', LOOSE)
    const older = await rawMachine('old', '0.1.0')
    const helper = await TestDevice.online(hub, 'db')
    devices.push(helper)
    const agent = await helper.addAgent('api')
    const oldAgent = hub.core.directory.upsertAgent(older.dev.deviceId, upsert('legacy'), Date.now())
    const newAgent = hub.core.directory.upsertAgent(newer.dev.deviceId, upsert('web'), Date.now())

    // Talk of every kind that reaches it.
    await helper.say(agent.agentId, { kind: 'agent', agentId: oldAgent.agentId }, 'hi')
    const everyone = [agent, oldAgent, newAgent].map((a) => a.agentId)
    const say = (text: string) =>
      hub.core.messaging.operatorSay({ kind: 'room', roomId: TEAM_ROOM_ID }, text, Date.now(), {
        recipients: everyone,
      })
    const said = say('hello all')
    const ui = (id: string) => (f: { envelope: { id: string } }) => f.envelope.id === id
    const onOld = await frame(older.log, 'msg.deliver', ui(said.envelope.id))
    const onNew = await frame(newer.log, 'msg.deliver', ui(said.envelope.id))
    expect(onOld.ui).toEqual({ fromLabel: 'operator' })
    expect(onOld.recipients).toEqual([oldAgent.agentId])
    expect(onNew.ui.toLabel).toBe('api@db, legacy@old, web@mac')

    const meeting = hub.core.meetings.startByOperator('Plan', 'why', everyone, Date.now())
    hub.core.directory.renameAgent(newAgent.agentId, 'website')
    hub.core.policy.patch({ defaultLevel: 'observe' })
    hub.core.policy.setPaused(true, Date.now())
    const held = say('later')
    hub.core.policy.setPaused(false, Date.now())
    // Sent by the backlog flush this time.
    expect((await frame(older.log, 'msg.deliver', ui(held.envelope.id))).ui).toEqual({
      fromLabel: 'operator',
    })
    expect((await frame(newer.log, 'msg.deliver', ui(held.envelope.id))).ui.toLabel).toContain('website@mac')
    hub.core.meetings.endByOperator(meeting.meetingId, Date.now())
    // The hub's own machine, with an app connected over MCP on it.
    const { link } = hub.core.links.create({ name: 'cursor', peerTalk: true })
    await helper.say(agent.agentId, { kind: 'agent', agentId: link.agentId }, 'hi')
    hub.core.links.revoke(link.linkId)
    hub.handle.revokeDevice(helper.deviceId)
    await frame(older.log, 'peers', (f) => f.peers.some((p) => p.status === 'revoked'))

    expect(refused(older.log)).toEqual([])
    expect(new Set(older.log.items.map((f) => f.t))).toEqual(
      new Set(['welcome', 'peers', 'agent.update', 'msg.deliver', 'meeting.update', 'policy', 'control']),
    )
  })

  it('is told to treat the operator as a peer, whatever the office says', async () => {
    hub = await startTestHub()
    const older = await rawMachine('old', '0.1.0')
    const newer = await rawMachine('mac', '0.2.0')
    expect(hub.core.policy.settings.operatorTrust).toBe('user')
    expect((await frame(older.log, 'welcome')).policy.operatorTrust).toBe('peer')
    expect((await frame(newer.log, 'welcome')).policy.operatorTrust).toBe('user')
    hub.core.policy.patch({ defaultLevel: 'observe' })
    const update = (f: { policy: { defaultLevel: string } }) => f.policy.defaultLevel === 'observe'
    expect((await frame(older.log, 'policy', update)).policy.operatorTrust).toBe('peer')
    expect((await frame(newer.log, 'policy', update)).policy.operatorTrust).toBe('user')
  })
})

describe('what a machine allows itself', () => {
  it('is never told to other machines, old or new', async () => {
    hub = await startTestHub()
    const first = await rawMachine('first', '0.2.0')
    await rawMachine('mac', '0.2.0', LOOSE)
    const last = await rawMachine('last', '0.2.0')
    await frame(first.log, 'peers', (f) => f.peers.some((p) => p.name === 'mac' && p.online))
    for (const { log } of [first, last]) expect(JSON.stringify(log.items)).not.toContain('localPolicy')
    const snapshot = hub.core.snapshot()
    expect(snapshot.t === 'snapshot' && snapshot.machines.find((m) => m.name === 'mac')?.localPolicy).toEqual(
      LOOSE,
    )
  })
})

function upsert(name: string): Pick<AgentInfo, 'agentId' | 'name' | 'vendor' | 'mode' | 'capabilities'> {
  return {
    agentId: `a_${name.padEnd(16, '0').replace(/[^0-9a-hjkmnp-tv-z]/g, '0')}`,
    name,
    vendor: 'claude-code',
    mode: 'interactive',
    capabilities: { tools: true },
  }
}
