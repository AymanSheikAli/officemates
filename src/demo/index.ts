import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type HubHandle, startHub } from '../hub'
import type { HubCore } from '../hub/core'
import { errorMessage, isOfficematesError } from '../shared/errors'
import { DEFAULTS } from '../shared/limits'
import { createLogger, type Logger } from '../shared/log'
import { OPENAPI_MIME, OPENAPI_NAME, ordersOpenApi } from './artifacts'
import { AGENTS, type AgentName, MACHINES } from './cast'
import { approvalWindowMs, LiveStage } from './live'
import { openBrowser } from './open'
import { createRng, type Rng, randomSeed } from './rng'
import { SCENARIOS, scenarioOrder } from './scenarios'
import { type HubAccess, type SimAgent, SimMachine } from './sim'
import { PHRASINGS, type ScenarioId } from './stage'
import { isAborted } from './time'
import { World } from './world'

export interface DemoOptions {
  /** Default 7777, falling back to a free port when it is taken. An explicit port is used as given. */
  port?: number
  /** Default 127.0.0.1. */
  host?: string
  /** Allow plain http on an address other machines can reach (see StartHubOptions.insecure). */
  insecure?: boolean
  /** Open the login link in the default browser. Default false (the CLI turns it on). */
  open?: boolean
  /** Compresses every duration (about 16x) for tests and screenshots; the approval window stays 2 s. */
  fast?: boolean
  /** Same seed, same story choices (timings still depend on the machine). Random by default. */
  seed?: number
  logger?: Logger
}

export interface DemoHandle {
  /** Base URL of the demo hub. */
  url: string
  /** One-time sign-in link; the token travels in the fragment. Show it, never log it. */
  loginUrl: string
  /** The seed in use, so a run can be replayed. */
  seed: number
  close(): Promise<void>
}

/** Duration multiplier in fast mode: a ~70 s scenario plays in about 4 s. */
export const FAST_SCALE = 0.06
const DEMO_HUB_NAME = 'Demo office'

function defaultLogger(): Logger {
  // Quiet by default: the CLI prints what matters. OFFICEMATES_LOG=info|debug shows the hub's chatter.
  return process.env.OFFICEMATES_LOG ? createLogger('demo') : createLogger('demo', { level: 'warn' })
}

async function startDemoHub(opts: DemoOptions, log: Logger): Promise<{ hub: HubHandle; dataDir: string }> {
  const host = opts.host ?? DEFAULTS.HUB_HOST
  const ports = opts.port === undefined ? [DEFAULTS.HUB_PORT, 0] : [opts.port]
  for (const [i, port] of ports.entries()) {
    // A fresh, private directory per attempt (mkdtemp makes it 0700).
    const dataDir = mkdtempSync(join(tmpdir(), 'officemates-demo-'))
    try {
      const hub = await startHub({
        port,
        host,
        dataDir,
        demo: true,
        name: DEMO_HUB_NAME,
        logger: log.child('hub'),
        ...(opts.insecure ? { insecure: true } : {}),
      })
      return { hub, dataDir }
    } catch (e) {
      rmSync(dataDir, { recursive: true, force: true })
      const busy = isOfficematesError(e) && e.code === 'unavailable'
      if (!busy || i === ports.length - 1) throw e
      log.info(`port ${port} is in use; the demo picks a free one`)
    }
  }
  throw new Error('no port to start the demo hub on')
}

const attr = (v: string): string => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/**
 * A page in the demo's private data dir that forwards to the sign-in link. The browser opens this page,
 * so the token never shows in the opener's command line, which other users of this computer can list.
 */
function writeOpener(dataDir: string, loginUrl: string): string {
  const file = join(dataDir, 'open-demo.html')
  const url = attr(loginUrl)
  writeFileSync(
    file,
    '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
      `<meta http-equiv="refresh" content="0; url=${url}"><title>Officemates demo</title>` +
      `<p><a href="${url}">Open the demo office</a></p>\n`,
    { mode: 0o600 },
  )
  return pathToFileURL(file).href
}

/** Waits for `p` at most `ms`, without leaving a timer behind. */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    p.then(
      () => {},
      () => {},
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ])
  clearTimeout(timer)
}

async function runScenarios(stage: LiveStage, rng: Rng, log: Logger): Promise<void> {
  await stage.wait(1_500, 3_000)
  // Seeded starting points so two demos rarely tell the same variant in the same words. The opening story
  // is always the Orders API money change, the one SPEC 10 describes.
  const rounds = new Map<ScenarioId, number>()
  for (const s of SCENARIOS) {
    const span = s.variants * PHRASINGS
    rounds.set(s.id, s.id === 'contract' ? rng.int(0, PHRASINGS - 1) * s.variants : rng.int(0, span - 1))
  }
  let n = 0
  for (const scenario of scenarioOrder(rng.fork('order'))) {
    const round = rounds.get(scenario.id) ?? 0
    rounds.set(scenario.id, round + 1)
    log.debug('scenario', { id: scenario.id, round })
    try {
      await scenario.run({ stage, rng: rng.fork(`${scenario.id}:${n++}`), round })
      await stage.team.askNext()
    } catch (e) {
      if (isAborted(e)) throw e
      // A machine the operator revoked (or that is reconnecting) makes its scenarios fail fast; that is
      // expected while exploring the UI, so it is not worth a warning every loop.
      const expected = isOfficematesError(e) && (e.code === 'unavailable' || e.code === 'timeout')
      log[expected ? 'debug' : 'warn']('demo scenario failed; moving on', {
        scenario: scenario.id,
        error: errorMessage(e),
      })
    } finally {
      stage.releaseAll()
    }
    // Short breather: the aftermath of each scenario already shows everyone back at work.
    await stage.wait(3_000, 6_000)
  }
}

/** Opening state: everyone busy with something, the current contract already in the artifact list. */
async function openOffice(stage: LiveStage, agents: readonly SimAgent[]): Promise<void> {
  const first: Record<AgentName, Parameters<SimAgent['setStatus']>> = {
    frontend: ['working', { kind: 'edit', label: 'src/pages/orders/OrderDetail.tsx' }],
    designer: ['working', { kind: 'edit', label: 'src/components/Button/Button.stories.tsx' }],
    backend: ['working', { kind: 'bash', label: 'go test ./internal/orders/... -count=1' }],
    'db-migrator': ['idle'],
    reviewer: ['working', { kind: 'bash', label: 'gh pr diff 477' }],
  }
  for (const a of agents) {
    a.setStatus(...first[a.spec.name])
    stage.usage(a.spec.name)
  }
  await stage.publish('backend', {
    name: OPENAPI_NAME,
    mime: OPENAPI_MIME,
    content: ordersOpenApi({ version: 1, features: new Set() }),
    note: 'Current contract: integer cents, no currency',
  })
}

/**
 * `officemates demo`: a throwaway hub in demo mode with three simulated machines and five agents that act
 * out looping scenarios through the real device protocol, so the office UI has something real to show.
 */
export async function startDemo(opts: DemoOptions = {}): Promise<DemoHandle> {
  const log = opts.logger ?? defaultLogger()
  const seed = (opts.seed ?? randomSeed()) >>> 0
  const rng = createRng(seed)
  const scale = opts.fast ? FAST_SCALE : 1
  const { hub, dataDir } = await startDemoHub(opts, log)
  const core = hub.core as HubCore
  const controller = new AbortController()
  const machines: SimMachine[] = []
  const tasks: Promise<void>[] = []

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      controller.abort()
      await settleWithin(Promise.allSettled(tasks), 3_000)
      await Promise.allSettled(machines.map((m) => m.stop()))
      try {
        await hub.close()
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })()
    return closing
  }

  try {
    const link = hub.loginLink ?? hub.createLoginLink()
    // The 127.0.0.1 origin keeps the demo's session cookie apart from a real hub's on localhost.
    const loginUrl = `${hub.url}/login#t=${encodeURIComponent(link.token)}`
    // Fast mode runs the story about 16x faster than the default per-agent message budget allows.
    if (opts.fast) core.policy.patch({ rate: { perAgentPerMinute: 600 } }, 'demo')

    const access: HubAccess = {
      url: hub.url,
      hubId: hub.hubId,
      hubPublicKey: hub.hubPublicKey,
      invite: () => hub.createInvite({ autoApprove: true }).display,
    }
    // Sequential pairing keeps the machines in a stable order in the office (pods sort by pairing time).
    for (const spec of MACHINES) {
      const machine = new SimMachine(spec, access, log.child(spec.name))
      machines.push(machine)
      await machine.join()
    }
    const agents: SimAgent[] = []
    for (const spec of AGENTS) {
      const machine = machines.find((m) => m.spec.name === spec.machine)
      if (!machine) throw new Error(`demo machine ${spec.machine} is missing`)
      agents.push(await machine.addAgent(spec))
    }

    const windowS = Math.round(approvalWindowMs(scale) / 100) / 10
    const stage = new LiveStage({
      agents,
      machines,
      world: new World(rng.fork('world')),
      rng: rng.fork('stage'),
      scale,
      signal: controller.signal,
      log,
      autoApprove: (approvalId, summary) => {
        try {
          if (core.db.getApproval(approvalId)?.status !== 'pending') return false
          core.approvals.decide(approvalId, 'allow', core.now())
          core.toast(
            'info',
            `The demo allowed "${summary.slice(0, 160)}" by itself: nobody answered within ${windowS} s.`,
          )
          return true
        } catch (e) {
          log.debug('auto-approval skipped', { error: errorMessage(e) })
          return false
        }
      },
    })
    await openOffice(stage, agents)

    const keep = (p: Promise<void>, what: string): Promise<void> =>
      p.catch((e: unknown) => {
        if (!isAborted(e)) log.warn(`demo ${what} stopped`, { error: errorMessage(e) })
      })
    for (const a of agents) tasks.push(keep(stage.ambient(a.spec.name), `ambient work for ${a.spec.name}`))
    tasks.push(keep(runScenarios(stage, rng.fork('story'), log), 'story'))

    if (opts.open) openBrowser(writeOpener(dataDir, loginUrl), log)
    log.info('demo office running', { url: hub.url, seed, fast: opts.fast ?? false })
    return { url: hub.url, loginUrl, seed, close }
  } catch (e) {
    await close()
    throw e
  }
}
