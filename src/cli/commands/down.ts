import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { hubDataDir, officematesHome } from '../../shared/paths'
import { parseCommandArgs } from '../args'
import { stopDaemon } from '../daemon-control'
import { stopHub } from '../hub-control'
import { hubDataExists, readHubState } from '../hub-state'
import { row } from '../onboarding'
import { DOWN_COMMAND, writeStopMarker } from '../stop-marker'
import { CliError, out, style } from '../ui'

const HELP = `Usage: officemates down

Stops what \`officemates up\` started on this computer: the daemon, which connects it to the office, and the
office itself when it runs here in the background. Agent sessions keep running; they are not in the office
until you run \`officemates up\` again. Nothing is deleted.`

async function stopDaemonRow(home: string): Promise<boolean> {
  // First the marker: an agent session must not start the daemon again in between.
  if (existsSync(home)) writeStopMarker(home, DOWN_COMMAND)
  const outcome = await stopDaemon(home)
  if (outcome === 'stopped') row('This computer', 'disconnected from the office')
  else if (outcome === 'not-running') row('This computer', 'was not connected')
  else row('This computer', style.red('the daemon did not stop'))
  return outcome !== 'still-running'
}

async function stopHubRow(dataDir: string): Promise<boolean> {
  const hub = readHubState(dataDir)
  const outcome = await stopHub(dataDir)
  if (outcome === 'stopped') row('Office', 'stopped')
  else if (outcome === 'foreground')
    row('Office', `still runs in a terminal or as a service (pid ${hub?.pid}). Stop it there.`)
  else if (outcome === 'unknown')
    row('Office', style.red(`still answers at ${hub?.url}. To stop it: kill ${hub?.pid}`))
  else if (outcome === 'still-running') row('Office', style.red('did not stop'))
  else if (hubDataExists(dataDir)) row('Office', 'was not running')
  return outcome !== 'still-running' && outcome !== 'unknown'
}

export async function run(argv: string[]): Promise<number> {
  const { help } = parseCommandArgs('down', argv, {}, { maxPositionals: 0 })
  if (help) {
    out(HELP)
    return 0
  }
  const daemonStopped = await stopDaemonRow(officematesHome())
  const hubStopped = await stopHubRow(resolve(hubDataDir()))
  if (!daemonStopped || !hubStopped)
    throw new CliError('something did not stop in time', 1, 'Run officemates down again in a moment.')
  out(style.dim('Start again with: officemates up'))
  return 0
}
