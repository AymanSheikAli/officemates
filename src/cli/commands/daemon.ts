import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homePaths, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import {
  connectDaemon,
  DAEMON_OUT_LOG,
  isJoined,
  probeDaemon,
  startDaemonDetached,
  stopDaemon,
} from '../daemon-control'
import { clearStopMarker, readStopMarker, STOP_COMMAND, writeStopMarker } from '../stop-marker'
import { ago, CliError, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates daemon [run|start|stop|status]

The daemon is the one program on each computer that holds its key and its connection to the office. Agent
sessions start it automatically when they need it, unless you stopped it with \`officemates daemon stop\`.

  officemates daemon          run in the foreground (logs to the terminal and ~/.officemates/logs)
  officemates daemon start    start it in the background (does nothing when it already runs)
  officemates daemon stop     stop it; agent sessions do not start it again until \`officemates daemon start\`
  officemates daemon status   show whether it runs and is connected to the office [--json]`

async function loadDaemonModule(): Promise<typeof import('../../daemon/index')> {
  try {
    return await import('../../daemon/index')
  } catch (e) {
    throw new CliError(`the daemon could not be loaded (${e instanceof Error ? e.message : String(e)})`)
  }
}

async function runForeground(home: string): Promise<number> {
  if (!isJoined(home)) {
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates join <address> <code>   (the office gives you both: Connect an AI)',
    )
  }
  const { startDaemon } = await loadDaemonModule()
  const handle = await startDaemon({ home })
  await new Promise<void>((resolve) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => resolve())
  })
  await handle.close()
  return 0
}

/**
 * `quiet` is what an agent session runs when it finds no daemon (MCP server autostart). It respects the
 * stop marker; an explicit `officemates daemon start` removes it.
 */
async function start(home: string, quiet: boolean): Promise<number> {
  if (!isJoined(home)) {
    if (quiet) return 1
    throw new CliError(
      'this computer has not joined an office yet',
      1,
      'Run: officemates join <address> <code>',
    )
  }
  if (quiet) {
    if (readStopMarker(home)) return 1
  } else {
    clearStopMarker(home)
  }
  try {
    const result = await startDaemonDetached(home)
    if (!quiet) {
      if (result.status === 'running') out(`The daemon is already running (as ${result.hello.machine}).`)
      else
        out(
          `Daemon started${result.pid ? ` (pid ${result.pid})` : ''}. Logs: ${tildify(homePaths(home).daemonLog)}`,
        )
    }
    return 0
  } catch (e) {
    if (quiet) return 1
    throw new CliError(
      `could not start the daemon: ${e instanceof Error ? e.message : String(e)}`,
      1,
      `See ${tildify(join(homePaths(home).logsDir, DAEMON_OUT_LOG))}, or run \`officemates daemon\` to watch it start.`,
    )
  }
}

async function stop(home: string): Promise<number> {
  // First the marker: an agent session must not start the daemon again between the stop and the marker.
  if (existsSync(home)) writeStopMarker(home)
  const outcome = await stopDaemon(home)
  const until = `Agent sessions will not start it again until you run: ${STOP_COMMAND}`
  if (outcome === 'not-running') out(`The daemon is not running. ${until}`)
  else if (outcome === 'stopped') out(`Daemon stopped. ${until}`)
  else
    throw new CliError('the daemon did not stop in time', 1, `Check: ps -p $(cat ${homePaths(home).pidFile})`)
  return 0
}

async function status(home: string, json: boolean): Promise<number> {
  const hello = await probeDaemon(home)
  let detail: unknown
  if (hello) {
    try {
      const { ipc } = await connectDaemon(home, 'cli')
      try {
        detail = await ipc.call('status', {}, 5_000)
      } finally {
        ipc.close()
      }
    } catch {}
  }
  const marker = readStopMarker(home)
  if (json) {
    out(
      JSON.stringify(
        { running: !!hello, hello: hello ?? null, status: detail ?? null, stoppedAt: marker?.at ?? null },
        null,
        2,
      ),
    )
    return hello ? 0 : 3
  }
  if (!hello) {
    if (marker) {
      const when = marker.at > 0 ? ` ${ago(marker.at)}` : ''
      out(
        `Daemon: ${style.yellow('not running')}, stopped with \`${marker.by}\`${when}. Agent sessions will not start it until you run: ${STOP_COMMAND}`,
      )
      return 3
    }
    out(`Daemon: ${style.yellow('not running')}${isJoined(home) ? `  (start it with: ${STOP_COMMAND})` : ''}`)
    return 3
  }
  out(
    `Daemon: ${style.green('running')} ${hello.daemonVersion}, computer ${hello.machine}, office ${hello.hubUrl} ${
      hello.connected ? style.green('(connected)') : style.yellow('(not connected)')
    }`,
  )
  return 0
}

export async function run(argv: string[]): Promise<number> {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'run'
  const rest = sub === argv[0] ? argv.slice(1) : argv
  const { values, help } = parseCommandArgs(
    'daemon',
    rest,
    { quiet: { type: 'boolean' }, json: { type: 'boolean' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const home = officematesHome()
  switch (sub) {
    case 'run':
      return runForeground(home)
    case 'start':
      return start(home, values.quiet === true)
    case 'stop':
      return stop(home)
    case 'status':
      return status(home, values.json === true)
    default:
      throw new UsageError(`unknown daemon command '${sub}'`, 'daemon')
  }
}
