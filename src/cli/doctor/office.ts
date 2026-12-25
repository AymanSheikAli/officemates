import { hubIdFor } from '../../hub/identity'
import { allowModeOf, type MachineConfig, samePolicy } from '../../shared/config'
import { isPrivateHost, isTrustedHttpHost } from '../../shared/hosts'
import { INSTALL_COMMAND } from '../../shared/install'
import { homePaths } from '../../shared/paths'
import { CHAT_VERSION, isAtLeast, VERSION } from '../../shared/version'
import { type DaemonView, linkState } from '../daemon-status'
import { hubIdAt, startHint } from '../hub-control'
import type { HubRunState } from '../hub-state'
import {
  allowCommand,
  describeAllow,
  describeLocalPolicy,
  OFFICE_STRICTER,
  officeIsStricter,
  RESTART_TO_APPLY,
} from '../local-policy'
import { DOWN_COMMAND, readStopMarker, STOP_COMMAND } from '../stop-marker'
import { tildify } from '../ui'
import { type Check, JOIN_AGAIN, RESTART_DAEMON } from './check'

// Checks of the way to the office: the daemon, what messages may do here, and the hub itself.

function checkDaemon(home: string, daemon: DaemonView | undefined): Check[] {
  if (!daemon) {
    const stopped = readStopMarker(home)
    if (stopped) {
      const message = `the daemon was stopped with \`${stopped.by}\`; agent sessions will not start it`
      return [{ id: 'daemon', status: 'info', message, hint: 'Start it again: officemates up' }]
    }
    const hint = `Agents start it when they need it, or: ${STOP_COMMAND}`
    return [{ id: 'daemon', status: 'warn', message: 'the daemon is not running', hint }]
  }
  const { hello } = daemon
  // Waiting for approval and being refused are checks of their own, with a better hint than the log.
  const offline = linkState(daemon) === 'offline'
  const connected = hello.connected ? 'connected to the office' : 'not connected to the office'
  const checks: Check[] = [
    {
      id: 'daemon',
      status: offline ? 'warn' : 'ok',
      message: `daemon ${hello.daemonVersion} running, ${connected}`,
      ...(offline ? { hint: `Its log: ${tildify(homePaths(home).daemonLog)}` } : {}),
    },
  ]
  if (hello.daemonVersion !== VERSION) {
    const message = `the daemon runs ${hello.daemonVersion}, this is ${VERSION}`
    checks.push({ id: 'daemon-version', status: 'warn', message, hint: RESTART_DAEMON })
  }
  return checks
}

function checkApproval(daemon: DaemonView): Check | undefined {
  const id = 'approved'
  switch (linkState(daemon)) {
    case 'connected':
      return { id, status: 'ok', message: 'the office approved this computer' }
    case 'refused': {
      const message = `this computer cannot connect to the office: ${daemon.report?.fatal}`
      return { id, status: 'fail', message, hint: JOIN_AGAIN }
    }
    case 'pending': {
      const hint = 'In the office, open Settings, then Computers, and let it in.'
      return { id, status: 'fail', message: 'this computer waits for approval', hint }
    }
    case 'offline':
      return undefined
  }
}

function checkAllow(config: MachineConfig, daemon: DaemonView | undefined): Check[] {
  const inForce = daemon?.report?.localPolicy ?? config.policy
  const mode = allowModeOf(inForce)
  const loosened = describeLocalPolicy(inForce).some((l) => l.loosened)
  const checks: Check[] = [
    {
      id: 'allow',
      status: mode === 'read' ? 'ok' : inForce.maxLevel === 'trusted' ? 'warn' : 'info',
      message: `allow is set to ${describeAllow(inForce)}`,
      ...(loosened ? { hint: `To be asked before anything changes here: ${allowCommand('read')}` } : {}),
    },
  ]
  if (officeIsStricter(inForce, daemon?.report))
    checks.push({ id: 'office-trust', status: 'info', message: OFFICE_STRICTER })
  if (!samePolicy(inForce, config.policy)) {
    const message = 'the daemon enforces other safety settings than config.json holds'
    checks.push({ id: 'policy-applied', status: 'warn', message, hint: RESTART_TO_APPLY })
  }
  return checks
}

function checkTransport(url: URL): Check {
  const id = 'tls'
  if (url.protocol === 'https:') return { id, status: 'ok', message: 'the office uses https' }
  if (isTrustedHttpHost(url.hostname))
    return {
      id,
      status: 'ok',
      message: 'plain http, which is safe here: it stays on this computer or inside Tailscale',
    }
  if (isPrivateHost(url.hostname)) {
    return {
      id,
      status: 'warn',
      message: 'plain http on a local network: devices on it could read or change the traffic',
      hint: 'Give the office https or reach it over Tailscale, and join again.',
    }
  }
  return {
    id,
    status: 'warn',
    message: 'plain http to a public address: traffic is not encrypted',
    hint: 'Give the office https, and join again.',
  }
}

/** An office kept on this computer that does not run. After `officemates down` that is how it should be. */
function checkStopped(home: string, office: HubRunState): Check {
  const deliberate = readStopMarker(home)?.by === DOWN_COMMAND
  const message = `the office on this computer ${deliberate ? 'is stopped' : 'is not running'}`
  return { id: 'hub', status: deliberate ? 'info' : 'fail', message, hint: startHint(office) }
}

async function checkHub(
  home: string,
  config: MachineConfig,
  here: HubRunState | undefined,
): Promise<Check[]> {
  const id = await hubIdAt(config.hubUrl, 5_000)
  if (!id && here?.hubId === config.hubId) return [checkStopped(home, here)]
  if (!id) {
    const message = `no office answers at ${config.hubUrl}`
    const hint = isTrustedHttpHost(new URL(config.hubUrl).hostname)
      ? 'If it runs on this computer: officemates up. Otherwise start it where it runs.'
      : 'Is it running, and is the address right?'
    return [{ id: 'hub', status: 'fail', message, hint }]
  }
  const reachable: Check = { id: 'hub', status: 'ok', message: 'the office answers' }
  if (hubIdFor(config.hubPublicKey) !== config.hubId) {
    const message = 'the key of the office in config.json does not match its id there'
    return [reachable, { id: 'hub-key', status: 'fail', message, hint: JOIN_AGAIN }]
  }
  if (id !== config.hubId) {
    const message = `another office answers at this address now (${id})`
    return [
      reachable,
      { id: 'hub-key', status: 'fail', message, hint: `If you expected that: ${JOIN_AGAIN}` },
    ]
  }
  return [reachable, { id: 'hub-key', status: 'ok', message: 'it is the office this computer joined' }]
}

function checkHubVersion(version: string | undefined): Check[] {
  if (!version) return []
  const id = 'hub-version'
  if (!isAtLeast(version, CHAT_VERSION)) {
    const message = `the office runs ${version}, which cannot show you what agents answer`
    return [{ id, status: 'warn', message, hint: `On the computer it runs on: ${INSTALL_COMMAND}` }]
  }
  if (version === VERSION)
    return [{ id, status: 'ok', message: `the office and this computer both run ${VERSION}` }]
  const message = `the office runs ${version}, this computer ${VERSION}`
  return [{ id, status: 'info', message, hint: 'Both work together. Update the older one when you can.' }]
}

export async function checkOffice(
  home: string,
  config: MachineConfig,
  daemon: DaemonView | undefined,
  hubVersion: string | undefined,
  /** How the office kept on this computer ran last, if there is one. */
  here: HubRunState | undefined,
): Promise<Check[]> {
  const approval = daemon && checkApproval(daemon)
  return [
    checkTransport(new URL(config.hubUrl)),
    ...(await checkHub(home, config, here)),
    ...checkHubVersion(hubVersion),
    ...checkDaemon(home, daemon),
    ...(approval ? [approval] : []),
    ...checkAllow(config, daemon),
  ]
}
