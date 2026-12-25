import { Socket } from 'node:net'
import { tableProcessSource } from '../../src/daemon/ancestry'
import {
  DaemonCore,
  type DaemonDeps,
  type DaemonTunables,
  DEFAULT_TUNABLES,
  defaultDeps,
} from '../../src/daemon/core'
import { HookHandlers } from '../../src/daemon/hooks'
import { IpcConn } from '../../src/daemon/ipc-server'
import type { LocalAgent } from '../../src/daemon/registry'
import { ToolHandlers } from '../../src/daemon/tools'
import type { InboxItem } from '../../src/daemon/types'
import type { MachineConfig } from '../../src/shared/config'
import { deviceIdFor, generateKeyPair, loadPrivateKey } from '../../src/shared/crypto'
import { newMessageId } from '../../src/shared/ids'
import { homePaths } from '../../src/shared/paths'
import type { Envelope, Level } from '../../src/shared/protocol'
import { MemoryLogger, tempDir } from './helpers'

// A DaemonCore that never connects to a hub: enough to drive hook handlers and the ledger in unit tests.

export interface UnitCore {
  core: DaemonCore
  hooks: HookHandlers
  tools: ToolHandlers
  conn: IpcConn
  log: MemoryLogger
  home: string
}

export function unitCore(
  o: {
    deps?: Partial<DaemonDeps>
    tunables?: Partial<DaemonTunables>
    maxLevel?: Level
    shareActivity?: MachineConfig['shareActivity']
    /** Machine-local settings; default to what a new machine gets (peer, off). */
    operatorTrust?: MachineConfig['policy']['operatorTrust']
    remoteApprovals?: MachineConfig['policy']['remoteApprovals']
  } = {},
): UnitCore {
  const home = tempDir('omu-')
  const kp = generateKeyPair()
  const hub = generateKeyPair()
  const deviceId = deviceIdFor(kp.publicKey)
  const config: MachineConfig = {
    version: 1,
    hubUrl: 'http://127.0.0.1:9',
    hubId: 'h_test',
    hubPublicKey: hub.publicKey,
    deviceId,
    name: 'box',
    pairedAt: 0,
    policy: {
      maxLevel: o.maxLevel ?? 'collaborate',
      operatorTrust: o.operatorTrust ?? 'peer',
      remoteApprovals: o.remoteApprovals ?? 'off',
    },
    shareActivity: o.shareActivity ?? 'full',
    autoJoin: 'all',
    insecure: false,
  }
  const log = new MemoryLogger()
  const core = new DaemonCore(
    homePaths(home),
    { config, privateKey: loadPrivateKey(kp.privateKeyPem), publicKey: kp.publicKey, deviceId },
    log,
    { ...defaultDeps(tableProcessSource([])), userHome: home, ...o.deps },
    { ...DEFAULT_TUNABLES, statusThrottleMs: 0, ...o.tunables },
  )
  return {
    core,
    hooks: new HookHandlers(core),
    tools: new ToolHandlers(core),
    conn: new IpcConn(1, new Socket()),
    log,
    home,
  }
}

export async function unitAgent(
  u: UnitCore,
  o: { mode?: 'interactive' | 'resident'; sessionId?: string; pid?: number } = {},
): Promise<LocalAgent> {
  const agent = u.core.createAgent({
    vendor: 'claude-code',
    cwd: u.home,
    tools: true,
    mode: o.mode ?? 'interactive',
    runtimePid: o.pid ?? 4242,
    sessionId: o.sessionId ?? 'sess-1',
  })
  // Like a real session: the agent's own MCP server registered it (and runs its gate).
  u.conn.client = 'mcp'
  agent.owners.add(u.conn)
  await u.core.goOnline(agent)
  return agent
}

let n = 0
export function inject(
  u: UnitCore,
  agent: LocalAgent,
  over: Partial<Envelope> = {},
  label = 'peer@other',
): InboxItem {
  const env: Envelope = {
    v: 1,
    id: newMessageId(),
    ts: Date.now(),
    from: { kind: 'agent', agentId: 'a_0123456789abcdef', deviceId: 'd_0123456789abcdef' },
    to: { kind: 'agent', agentId: agent.agentId },
    type: 'chat',
    text: `message ${++n}`,
    sig: 'a'.repeat(86),
    ...over,
  }
  const item = u.core.inbox.add(agent.agentId, {
    envelope: env,
    ui: { fromLabel: label },
    receivedAt: Date.now(),
    state: 'pending',
    fromLabel: env.from.kind === 'operator' ? 'operator (hub)' : label,
    fromVendor: 'claude-code',
  })
  u.core.notify(agent.agentId)
  return item
}
