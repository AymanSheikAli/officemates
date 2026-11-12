import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENTS, type AgentName, MACHINES, type MachineName } from '../../src/demo/cast'
import { type DeliverFrame, type HubAccess, SimMachine } from '../../src/demo/sim'
import { startHub } from '../../src/hub'
import type { HubCore } from '../../src/hub/core'
import { silentLogger } from '../../src/shared/log'

const machineSpec = (name: MachineName) => MACHINES.find((m) => m.name === name)!
const agentSpec = (name: AgentName) => AGENTS.find((a) => a.name === name)!

async function until(fn: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('simulated machines on the real hub', () => {
  it('pair with real keys, sign what they send, acknowledge deliveries and recover after a drop', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'om-demo-sim-'))
    const hub = await startHub({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      logger: silentLogger,
      webDir: join(dataDir, 'no-web'),
    })
    const core = hub.core as HubCore
    const access: HubAccess = {
      url: hub.url,
      hubId: hub.hubId,
      hubPublicKey: hub.hubPublicKey,
      invite: () => hub.createInvite({ autoApprove: true }).display,
    }
    const mac = new SimMachine(machineSpec('macbook-pro'), access, silentLogger)
    const fra = new SimMachine(machineSpec('frankfurt-api'), access, silentLogger)
    try {
      await mac.join()
      await fra.join()
      expect(core.db.getDevice(mac.deviceId)).toMatchObject({ name: 'macbook-pro', status: 'approved' })
      expect(core.db.getDevice(fra.deviceId)?.publicKey).toBe(fra.publicKey)

      const frontend = await mac.addAgent(agentSpec('frontend'))
      const designer = await mac.addAgent(agentSpec('designer'))
      const backend = await fra.addAgent(agentSpec('backend'))
      expect(frontend.info).toMatchObject({ handle: 'frontend@macbook-pro', seat: 0, vendor: 'claude-code' })
      expect(designer.info?.seat).toBe(1)

      // A signed ask goes through, arrives once, and is acknowledged so the hub never redelivers it.
      const arrived = new Promise<DeliverFrame>((resolve) => fra.once('deliver', resolve))
      const ask = frontend.envelope({ kind: 'agent', agentId: backend.agentId }, 'ask', 'Is total in cents?')
      expect(await frontend.send(ask)).toMatchObject({ deliveredTo: 1 })
      expect((await arrived).envelope).toEqual(ask)
      await until(() => core.db.listUndelivered(fra.deviceId, { onlyUnsent: false }).length === 0)

      // Artifact uploads carry a device signature the hub checks.
      const meta = await backend.putArtifact({
        name: 'notes.md',
        mime: 'text/markdown',
        content: '# Notes\n',
      })
      expect(meta).toMatchObject({
        name: 'notes.md',
        version: 1,
        by: { kind: 'agent', agentId: backend.agentId },
      })

      // The hub drops the socket: agents go offline, then the machine reconnects and restores them.
      frontend.setStatus('working', { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' }, 'totals')
      await until(() => core.db.getAgent(frontend.agentId)?.status.note === 'totals')
      core.devices.get(mac.deviceId)?.close(4408, 'test drop')
      await until(() => core.db.getAgent(frontend.agentId)?.online === false)
      await until(() => core.db.getAgent(frontend.agentId)?.status.note === 'totals', 8_000)
      expect(core.db.getAgent(frontend.agentId)).toMatchObject({
        online: true,
        status: { state: 'working', activity: { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' } },
      })
      expect(core.db.getAgent(designer.agentId)?.online).toBe(true)
    } finally {
      await mac.stop()
      await fra.stop()
      await hub.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
