import { existsSync } from 'node:fs'
import { z } from 'zod'
import { listResidentStates, type ResidentState } from '../../resident/state'
import { loadMachineConfig, type MachineConfig } from '../../shared/config'
import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { connectDaemon, probeDaemon } from '../daemon-control'
import { pidAlive } from '../lock'
import { ago, out, style, table } from '../ui'

const HELP = `Usage: officemates status [--json]

Shows this machine's hub, whether the daemon runs and is connected, the agents on this machine
and any resident agents.`

/** The parts of the daemon's status report this command shows (the rest is passed through in --json). */
const StatusSchema = z
  .object({
    daemonVersion: z.string().optional(),
    pid: z.number().optional(),
    connected: z.boolean().optional(),
    awaitingApproval: z.boolean().optional(),
    fatal: z.unknown().optional(),
    approvalsWaiting: z.number().optional(),
    agents: z
      .array(
        z
          .object({
            name: z.string(),
            handle: z.string().optional(),
            vendor: z.string().optional(),
            mode: z.string().optional(),
            online: z.boolean().optional(),
            state: z.string().optional(),
            level: z.string().optional(),
            inbox: z.object({ pending: z.number().optional() }).loose().optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose()

export function describeAuth(source: string | undefined): string {
  if (!source) return 'unknown until its first turn'
  if (source === 'none') return 'claude.ai login'
  return `API key (${source})`
}

function residentLine(r: ResidentState): string[] {
  const live = r.pid !== undefined && pidAlive(r.pid)
  return [
    r.name,
    live ? style.green(`running (pid ${r.pid})`) : style.dim('stopped'),
    `${r.turns} turns, $${r.costUsd.toFixed(2)}`,
    `auth: ${describeAuth(r.apiKeySource)}`,
    r.lastResultAt ? `last turn ${ago(r.lastResultAt)}` : '',
  ]
}

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'status',
    argv,
    { json: { type: 'boolean' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const home = officematesHome()
  const paths = homePaths(home)
  let config: MachineConfig | undefined
  let configError: string | undefined
  if (existsSync(paths.config)) {
    try {
      config = loadMachineConfig(paths.config)
    } catch (e) {
      configError = e instanceof Error ? e.message : String(e)
    }
  }
  const hello = config ? await probeDaemon(home) : undefined
  let report: unknown
  if (hello) {
    try {
      const { ipc } = await connectDaemon(home, 'cli')
      try {
        report = await ipc.call('status', {}, 5_000)
      } finally {
        ipc.close()
      }
    } catch {}
  }
  const residents = listResidentStates(home)

  if (values.json === true) {
    out(
      JSON.stringify(
        {
          joined: !!config,
          home,
          ...(config
            ? {
                machine: config.name,
                deviceId: config.deviceId,
                hub: { url: config.hubUrl, id: config.hubId, name: config.hubName },
              }
            : {}),
          ...(configError ? { configError } : {}),
          daemon: { running: !!hello, ...(hello ?? {}), status: report ?? null },
          residents,
        },
        null,
        2,
      ),
    )
    return 0
  }

  if (!config) {
    out(
      configError
        ? `${style.red('Config is invalid:')} ${configError}`
        : 'This machine has not joined a hub yet.',
    )
    out('Join one with: officemates join <hub-url> <invite-code>')
    return configError ? 1 : 0
  }
  out(
    `Machine  ${style.bold(config.name)} (${config.deviceId}), joined '${config.hubName ?? config.hubId}' at ${config.hubUrl} ${ago(config.pairedAt)}`,
  )
  if (!hello) {
    out(
      `Daemon   ${style.yellow('not running')}  (agents start it when needed; or: officemates daemon start)`,
    )
  } else {
    const s = StatusSchema.safeParse(report)
    const st = s.success ? s.data : undefined
    const conn = hello.connected
      ? style.green('connected to the hub')
      : st?.awaitingApproval
        ? style.yellow('waiting for the operator to approve this machine')
        : style.yellow('not connected to the hub (retrying)')
    out(`Daemon   running ${hello.daemonVersion}, ${conn}`)
    if (st?.fatal) out(style.red(`         hub connection stopped: ${JSON.stringify(st.fatal)}`))
    if (st?.approvalsWaiting)
      out(style.yellow(`         ${st.approvalsWaiting} approval(s) waiting in the office`))
    const agents = st?.agents ?? []
    out('')
    if (agents.length === 0) out('No agents on this machine right now.')
    else {
      out('Agents on this machine:')
      out(
        table([
          ['  NAME', 'TOOL', 'MODE', 'STATE', 'LEVEL', 'UNREAD'].map((h) => style.dim(h)),
          ...agents.map((a) => [
            `  ${a.handle ?? a.name}`,
            a.vendor ?? '',
            a.mode ?? '',
            a.online === false ? style.dim('offline') : (a.state ?? ''),
            a.level ?? '',
            String(a.inbox?.pending ?? 0),
          ]),
        ]),
      )
    }
  }
  if (residents.length > 0) {
    out('')
    out('Residents:')
    out(table(residents.map((r) => [`  ${r.name}`, ...residentLine(r).slice(1)])))
  }
  return 0
}
