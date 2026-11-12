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
import { CliError, out, style, tildify, UsageError } from '../ui'

const HELP = `Usage: officemates daemon [run|start|stop|status]

The daemon is the one process per machine that holds the device key and the hub connection. Agent
sessions start it automatically when they need it.

  officemates daemon          run in the foreground (logs to the terminal and ~/.officemates/logs)
  officemates daemon start    start it in the background (does nothing when it already runs)
  officemates daemon stop     stop it (running agents start it again when they need it)
  officemates daemon status   show whether it runs and is connected to the hub [--json]`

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
      'this machine has not joined a hub yet',
      1,
      'Run: officemates join <hub-url> <invite-code>   (get the code with `officemates invite` on the hub)',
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

async function start(home: string, quiet: boolean): Promise<number> {
  if (!isJoined(home)) {
    if (quiet) return 1
    throw new CliError(
      'this machine has not joined a hub yet',
      1,
      'Run: officemates join <hub-url> <invite-code>',
    )
  }
  try {
    const result = await startDaemonDetached(home)
    if (!quiet) {
      if (result.status === 'running') out(`The daemon is already running (machine ${result.hello.machine}).`)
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
  const outcome = await stopDaemon(home)
  if (outcome === 'not-running') out('The daemon is not running.')
  else if (outcome === 'stopped') out('Daemon stopped. Agent sessions start it again when they need it.')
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
  if (json) {
    out(JSON.stringify({ running: !!hello, hello: hello ?? null, status: detail ?? null }, null, 2))
    return hello ? 0 : 3
  }
  if (!hello) {
    out(
      `Daemon: ${style.yellow('not running')}${isJoined(home) ? '  (start it with: officemates daemon start)' : ''}`,
    )
    return 3
  }
  out(
    `Daemon: ${style.green('running')} ${hello.daemonVersion}, machine ${hello.machine}, hub ${hello.hubUrl} ${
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
