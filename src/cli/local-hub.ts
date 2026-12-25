import { hubExposure } from '../shared/hosts'
import { DEFAULTS } from '../shared/limits'
import { VERSION } from '../shared/version'
import { freePort, type LiveHub, recordedHubProcess, startHubDetached, stopHub } from './hub-control'
import { type HubRunState, hubLoginBase, isLocalOnly, readHubState } from './hub-state'
import { reachableOfficeNote } from './local-policy'
import { row } from './onboarding'
import { CliError, style } from './ui'
import type { Situation } from './up-plan'

// The step of `officemates up` that gets the office of this computer running: use the hub that is there,
// replace one of another version, or start it at the address it had before.

/** The hub that runs here, checked against what was asked for, or undefined when one has to start. */
async function usableHub(s: Situation, port: number | undefined): Promise<LiveHub | undefined> {
  const recorded = recordedHubProcess(s.dataDir)
  if (!s.hub) {
    if (!recorded) return undefined
    const fix = recorded.background ? 'officemates down, then officemates up' : `kill ${recorded.pid}`
    throw new CliError(`the office is running (pid ${recorded.pid}) but does not answer`, 1, `Try: ${fix}`)
  }
  const { state } = s.hub
  if (state.version !== VERSION && state.background) {
    const outcome = await stopHub(s.dataDir)
    if (outcome === 'stopped' || outcome === 'not-running') return undefined
    throw new CliError(
      `version ${state.version} of the office does not stop`,
      1,
      `Try: kill ${state.pid}, then: officemates up`,
    )
  }
  return asWanted(s.hub, port)
}

/** The hub that runs, unless it is another version or on another port than the person asked for. */
function asWanted(hub: LiveHub, port: number | undefined): LiveHub {
  const { state } = hub
  if (state.version !== VERSION) {
    throw new CliError(
      `the office running here is version ${state.version ?? '0.1'}, and this is ${VERSION}`,
      1,
      `Stop it where it was started (pid ${state.pid}), then run: officemates up`,
    )
  }
  if (port && port !== state.port) {
    const move = `officemates down, then officemates up --port ${port}`
    throw new CliError(`the office already runs on port ${state.port}`, 1, `To move it: ${move}`)
  }
  return hub
}

async function choosePort(saved: HubRunState | undefined, wanted: number | undefined): Promise<number> {
  const first = wanted ?? saved?.port ?? DEFAULTS.HUB_PORT
  const port = await freePort(first)
  // Others know this address (or a proxy does), so moving the office would cut them off.
  const fixed = saved !== undefined && !isLocalOnly(saved)
  if (port !== first && (wanted !== undefined || fixed)) {
    throw new CliError(
      `port ${first} is used by another program`,
      1,
      fixed ? 'Stop that program, then run: officemates up' : 'Choose another one: officemates up --port <n>',
    )
  }
  return port
}

function runningRow(hub: LiveHub): LiveHub {
  row('Office', `running at ${hubLoginBase(hub.state)}`)
  return hub
}

/** Makes sure the office of this computer runs, in this version, and says where. */
export async function bringUpHub(s: Situation, wantedPort: number | undefined): Promise<LiveHub> {
  const running = await usableHub(s, wantedPort)
  if (running) return runningRow(running)
  const saved = readHubState(s.dataDir)
  if (saved && !hubExposure(saved.host, saved.publicUrl).ok) {
    throw new CliError(
      'the office last ran with --insecure, where others on the network can read it',
      1,
      `To run it that way again: officemates hub --host ${saved.host} --port ${saved.port} --insecure`,
    )
  }
  const port = await choosePort(saved, wantedPort)
  const { status, answer } = await startHubDetached(s.dataDir, { port, ...(saved ? { saved } : {}) })
  // Somebody else started it in the meantime, maybe in another version or on another port.
  if (status === 'running') return runningRow(asWanted(answer, wantedPort))
  row('Office', `started at ${hubLoginBase(answer.state)}, runs in the background`)
  const before = saved?.port ?? DEFAULTS.HUB_PORT
  if (wantedPort === undefined && answer.state.port !== before) {
    row('', `Another program uses port ${before}, so the office took ${answer.state.port}.`)
    if (s.officeId) row('', 'Apps connected with a link need the new address.')
  }
  const note = isLocalOnly(answer.state) ? undefined : reachableOfficeNote(s.home, answer.hubId)
  if (note) row('', style.yellow(note))
  return answer
}
