import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { listResidentStates, type ResidentState, residentDir, residentFiles } from '../../resident/state'
import { allowModeOf, loadMachineConfig, type MachineConfig, samePolicy } from '../../shared/config'
import { errorMessage } from '../../shared/errors'
import { lockOwner } from '../../shared/lock'
import { homePaths, hubDataDir, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { type AgentReport, cannotBeWoken, type DaemonView, linkState, readDaemon } from '../daemon-status'
import { type LiveHub, probeHub, startHint } from '../hub-control'
import { type HubRunState, hubDataExists, hubLoginBase, readHubState } from '../hub-state'
import { describeAllow, OFFICE_STRICTER, officeIsStricter, RESTART_TO_APPLY } from '../local-policy'
import { readStopMarker, type StopMarker } from '../stop-marker'
import { ago, out, style, table } from '../ui'

const HELP = `Usage: officemates status [--json]

Shows the office this computer belongs to, whether it is connected, what messages may do here
(\`officemates allow\`), and the agents on this computer.`

interface Status {
  home: string
  config?: MachineConfig
  configError?: string
  /** Whether the data of an office is on this computer, and the hub that serves it when it runs. */
  officeHere: boolean
  hub?: LiveHub
  /** How that hub ran last, while it does not run. */
  stoppedHub?: HubRunState
  daemon?: DaemonView
  stopped?: StopMarker
  residents: ResidentState[]
}

export function describeAuth(source: string | undefined): string {
  if (!source) return 'unknown until its first turn'
  if (source === 'none') return 'claude.ai login'
  return `API key (${source})`
}

async function collect(home: string): Promise<Status> {
  const dataDir = resolve(hubDataDir())
  const status: Status = { home, officeHere: hubDataExists(dataDir), residents: listResidentStates(home) }
  const path = homePaths(home).config
  if (existsSync(path)) {
    try {
      status.config = loadMachineConfig(path)
    } catch (e) {
      status.configError = errorMessage(e)
    }
  }
  const [hub, daemon] = await Promise.all([probeHub(dataDir), status.config && readDaemon(home)])
  const saved = hub ? undefined : readHubState(dataDir)
  if (hub) status.hub = hub
  if (saved) status.stoppedHub = saved
  if (daemon) status.daemon = daemon
  const stopped = daemon ? undefined : readStopMarker(home)
  if (stopped) status.stopped = stopped
  return status
}

function asJson(s: Status): unknown {
  const { config, hub, daemon } = s
  return {
    joined: config !== undefined,
    home: s.home,
    ...(config
      ? {
          machine: config.name,
          deviceId: config.deviceId,
          hub: { url: config.hubUrl, id: config.hubId, name: config.hubName },
          allow: allowModeOf(config.policy),
          localPolicy: config.policy,
        }
      : {}),
    ...(s.configError ? { configError: s.configError } : {}),
    /** The office that runs on this computer, if one does. */
    office: hub ? { url: hub.state.url, id: hub.hubId, pid: hub.state.pid } : null,
    daemon: {
      running: daemon !== undefined,
      ...daemon?.hello,
      status: daemon?.report ?? null,
      stoppedAt: s.stopped?.at ?? null,
    },
    residents: s.residents,
  }
}

const line = (label: string, text: string): void => out(`${label.padEnd(10)}${text}`)

function printOffice(s: Status, config: MachineConfig): void {
  const here = s.hub?.hubId === config.hubId ? s.hub : undefined
  const stopped = s.stoppedHub?.hubId === config.hubId ? s.stoppedHub : undefined
  const ownHub = here?.state ?? stopped
  const url = ownHub ? hubLoginBase(ownHub) : config.hubUrl
  line('Office', `'${config.hubName ?? config.hubId}' at ${url}, joined ${ago(config.pairedAt)}`)
  if (s.hub && !here)
    line('', style.dim(`Another office runs on this computer, at ${hubLoginBase(s.hub.state)}.`))
  if (here) {
    const how = here.state.background ? 'in the background' : 'in a terminal or as a service'
    line('', `runs on this computer ${how} (pid ${here.state.pid})`)
  }
  if (stopped) line('', style.yellow(`is on this computer, and does not run. ${startHint(stopped)}`))
}

function connection(s: Status): string {
  if (!s.daemon) {
    if (!s.stopped)
      return `${style.yellow('not connected')}, the daemon is not running. Start it: officemates up`
    const when = s.stopped.at > 0 ? ` ${ago(s.stopped.at)}` : ''
    return `${style.yellow('stopped')} with \`${s.stopped.by}\`${when}. Start again: officemates up`
  }
  const { hello, report } = s.daemon
  switch (linkState(s.daemon)) {
    case 'connected':
      return `${style.green('connected to the office')}, daemon ${hello.daemonVersion}`
    case 'refused':
      return `${style.red(`cannot connect to the office: ${report?.fatal}`)}. What to do: officemates doctor`
    case 'pending':
      return style.yellow('waiting for approval: in the office, open Settings, then Computers')
    case 'offline':
      return style.yellow('not connected to the office, it keeps trying')
  }
}

function printAllow(s: Status, config: MachineConfig): void {
  const report = s.daemon?.report
  const inForce = report?.localPolicy ?? config.policy
  line('Allow', describeAllow(inForce))
  if (officeIsStricter(inForce, report)) line('', style.dim(OFFICE_STRICTER))
  if (!samePolicy(inForce, config.policy)) {
    line('', style.yellow(`config.json holds other values than the daemon enforces. ${RESTART_TO_APPLY}`))
  }
  if (report?.approvalsWaiting) {
    const where = inForce.remoteApprovals === 'on' ? 'in the office or with' : 'on this computer with'
    line(
      '',
      style.yellow(`${report.approvalsWaiting} approval(s) waiting, decide ${where}: officemates approvals`),
    )
  }
}

/** Whether a message reaches the agent while it is idle, and since when it listens. */
function wakes(a: AgentReport): string {
  if (a.online === false) return ''
  if (cannotBeWoken(a)) return style.yellow('no')
  if (!a.listening) return ''
  return a.listeningSince ? `yes, since ${ago(a.listeningSince)}` : 'yes'
}

function printAgents(agents: AgentReport[]): void {
  out()
  if (agents.length === 0) {
    out('No agents on this computer right now.')
    return
  }
  out('Agents on this computer:')
  out(
    table([
      ['  NAME', 'TOOL', 'MODE', 'STATE', 'LEVEL', 'UNREAD', 'WAKES'].map((h) => style.dim(h)),
      ...agents.map((a) => [
        `  ${a.handle ?? a.name}`,
        a.vendor ?? '',
        a.mode ?? '',
        a.online === false ? style.dim('offline') : (a.state ?? ''),
        a.level ?? '',
        String(a.inbox?.pending ?? 0),
        wakes(a),
      ]),
    ]),
  )
  if (agents.some(cannotBeWoken)) {
    out(
      style.dim('  WAKES no: a message waits until you type there. A session listens after its first turn.'),
    )
  }
}

function residentLine(home: string, r: ResidentState): string[] {
  const running = lockOwner(residentFiles(residentDir(home, r.name)).lock)
  return [
    `  ${r.name}`,
    running ? style.green(`running (pid ${running.pid})`) : style.dim('stopped'),
    `${r.turns} turns, $${r.costUsd.toFixed(2)}`,
    `auth: ${describeAuth(r.apiKeySource)}`,
    r.lastResultAt ? `last turn ${ago(r.lastResultAt)}` : '',
  ]
}

function printNotJoined(s: Status): number {
  if (s.configError) out(`${style.red('Config is invalid:')} ${s.configError}`)
  else out('This computer has not joined an office yet.')
  if (s.hub) out(`An office runs here at ${hubLoginBase(s.hub.state)}.`)
  else if (s.officeHere) out('There is an office on this computer, and it is not running.')
  out('Set everything up:             officemates up')
  out('Join an office elsewhere:      officemates join <address> <code>')
  return s.configError ? 1 : 0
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
  const s = await collect(officematesHome())
  if (values.json === true) {
    out(JSON.stringify(asJson(s), null, 2))
    return 0
  }
  if (!s.config) return printNotJoined(s)
  printOffice(s, s.config)
  line('Computer', `${style.bold(s.config.name)}, ${connection(s)}`)
  printAllow(s, s.config)
  if (s.daemon) printAgents(s.daemon.report?.agents ?? [])
  if (s.residents.length > 0) {
    out()
    out('Residents:')
    out(table(s.residents.map((r) => residentLine(s.home, r))))
  }
  return 0
}
