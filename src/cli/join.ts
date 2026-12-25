import type { KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname as osHostname, platform } from 'node:os'
import { join } from 'node:path'
import { hubIdFor } from '../hub/identity'
import {
  DEFAULT_LOCAL_POLICY,
  loadMachineConfig,
  type MachineConfig,
  saveMachineConfig,
} from '../shared/config'
import {
  deviceIdFor,
  fingerprint,
  generateKeyPair,
  isPublicKey,
  loadPrivateKey,
  publicKeyFromPrivate,
} from '../shared/crypto'
import { errorMessage, isOfficematesError } from '../shared/errors'
import { isLoopbackHost, isTrustedHttpHost, joinCommandFor } from '../shared/hosts'
import { formatInviteCode, normalizeInviteCode, sanitizeName } from '../shared/ids'
import { pairDevice, pairStatus } from '../shared/pair-client'
import { homePaths } from '../shared/paths'
import type { HubInfo, LocalPolicy } from '../shared/protocol'
import { VERSION } from '../shared/version'
import { hubIdAt } from './hub-control'
import { makePrivate } from './private-folder'
import { CliError, UsageError } from './ui'

// `officemates join`: pairs this machine with a hub using an invite code, pins the hub key and writes
// ~/.officemates/config.json for the daemon.

export { isPrivateHost, isTrustedHttpHost } from '../shared/hosts'

export interface CheckedHubUrl {
  /** Origin only: the device protocol lives at fixed paths. */
  url: string
  /** Plain http to a public host (allowed only with --insecure). */
  insecure: boolean
}

/** Without a scheme it is http where that is safe, because the office has no HTTPS there, and https elsewhere. */
function withScheme(input: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) return input
  return `${isTrustedHttpHost(new URL(`http://${input}`).hostname) ? 'http' : 'https'}://${input}`
}

export function checkHubUrl(input: string, allowInsecure: boolean): CheckedHubUrl {
  let u: URL
  try {
    u = new URL(withScheme(input))
  } catch {
    throw new UsageError(
      `'${input}' is not the address of an office (example: https://office.example.com)`,
      'join',
    )
  }
  if (u.protocol === 'https:') return { url: u.origin, insecure: false }
  if (u.protocol !== 'http:')
    throw new UsageError(`unsupported URL scheme ${u.protocol} (use https://)`, 'join')
  if (isTrustedHttpHost(u.hostname)) return { url: u.origin, insecure: false }
  if (!allowInsecure) {
    throw new CliError(
      `refusing plain http to ${u.hostname}: use https (others on the network could read and change what goes over plain http)`,
      2,
      'Use the https:// address of the office (or a Tailscale address). If you really mean it, for example on a trusted lab network, add --insecure.',
    )
  }
  return { url: u.origin, insecure: true }
}

export function defaultMachineName(): string {
  return sanitizeName(osHostname().replace(/\.(local|lan|home|localdomain)$/i, ''), 'machine')
}

export interface JoinRequest {
  home: string
  hubUrl: string
  code: string
  name?: string
  insecure?: boolean
  /** Pair again with a fresh key even though this computer already joined a hub. */
  force?: boolean
  /** What this machine lets messages do (default: the strictest setting). */
  policy?: Readonly<LocalPolicy>
}

export interface JoinResult {
  config: MachineConfig
  status: 'approved' | 'pending'
  hub: HubInfo
  deviceFingerprint: string
  key: KeyObject
  /** The config this join replaced (--force): a daemon may still run with it. */
  replaced?: { deviceId: string; hubId: string }
}

interface DeviceKey {
  key: KeyObject
  /** Writes a new key; one that was there before is kept aside. */
  save(): void
}

function loadOrCreateKey(path: string, fresh: boolean): DeviceKey {
  if (!fresh && existsSync(path)) {
    try {
      return { key: loadPrivateKey(readFileSync(path, 'utf8')), save: () => {} }
    } catch {
      // Unreadable key: keep it aside and make a new one below.
    }
  }
  const { privateKeyPem } = generateKeyPair()
  return {
    key: loadPrivateKey(privateKeyPem),
    save() {
      if (existsSync(path)) renameSync(path, `${path}.replaced-${Date.now()}`)
      writeFileSync(path, privateKeyPem, { mode: 0o600, flag: 'wx' })
    },
  }
}

/** What a TLS client reports when the other side speaks plain http. */
const NO_HTTPS = /^(ERR_SSL_(WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG)|EPROTO)$/

function withoutHttpsError(hubUrl: string, code: string): CliError {
  const http = new URL(hubUrl.replace(/^https:/, 'http:'))
  const command = joinCommandFor(http.origin, formatInviteCode(code))
  return new CliError(
    `${hubUrl} answers without HTTPS`,
    1,
    isTrustedHttpHost(http.hostname)
      ? `Try: ${command}`
      : `Others on the network can read and change plain http. If you trust everybody on it: ${command} --insecure`,
  )
}

const CHECK_ADDRESS = 'Check the address. `officemates invite` prints it, on the computer the office runs on.'

function pairingError(e: unknown, hubUrl: string, inviteCode: string): CliError {
  if (isOfficematesError(e)) {
    switch (e.code) {
      case 'unauthorized':
        return new CliError(
          'the office did not accept this code',
          1,
          'Check the code, or make a new one in the office: Connect an AI.',
        )
      case 'expired':
        return new CliError(e.message, 1, 'Make a new one in the office: Connect an AI.')
      case 'conflict':
        return new CliError(
          e.message,
          1,
          'Run the same command again with --force, which gives this computer a new key.',
        )
      case 'rate_limited':
        return new CliError('too many failed attempts from this address; wait a few minutes and try again')
      default:
        return new CliError(`could not join ${hubUrl}: ${e.message}`, 1, CHECK_ADDRESS)
    }
  }
  const cause = (e as { cause?: { code?: string; message?: string } })?.cause
  // The request went through, and what came back could not be understood.
  if (!cause) return new CliError(`${hubUrl} does not answer like an office`, 1, CHECK_ADDRESS)
  if (cause.code && NO_HTTPS.test(cause.code)) return withoutHttpsError(hubUrl, inviteCode)
  const detail = cause.code ?? cause.message ?? errorMessage(e)
  return new CliError(
    `could not reach the office at ${hubUrl} (${detail})`,
    1,
    'Check the address, and that the office is running.',
  )
}

function readConfig(home: string): MachineConfig | undefined {
  try {
    return loadMachineConfig(homePaths(home).config)
  } catch {
    return undefined
  }
}

/** Two addresses of one server: the same one, or two names of this computer with the same port. */
function sameServer(a: string, b: string): boolean {
  const [x, y] = [new URL(a), new URL(b)]
  if (x.origin === y.origin) return true
  return isLoopbackHost(x.hostname) && isLoopbackHost(y.hostname) && x.port === y.port
}

export interface Membership {
  config: MachineConfig
  /** What the office says about this computer, or 'unreachable' when it does not answer. */
  status: 'approved' | 'pending' | 'revoked' | 'unreachable'
}

/**
 * Whether the office at this address is the one this computer is in already. The id of the office decides,
 * because one office has many addresses. An office that does not answer is told by its address.
 */
export async function membershipAt(home: string, url: string): Promise<Membership | undefined> {
  const config = readConfig(home)
  if (!config) return undefined
  let at = url
  let answering = await hubIdAt(at)
  if (!answering && sameServer(url, config.hubUrl)) {
    // Its own address in a form that cannot work, such as https:// on this computer: ask the one it uses.
    at = config.hubUrl
    if (url !== at) answering = await hubIdAt(at)
    if (!answering) return { config, status: 'unreachable' }
  }
  return answering === config.hubId ? { config, status: await statusAt(home, at, config) } : undefined
}

async function statusAt(home: string, url: string, config: MachineConfig): Promise<Membership['status']> {
  let key: KeyObject
  try {
    key = loadPrivateKey(readFileSync(homePaths(home).key, 'utf8'))
  } catch {
    // Without its key it can only join again, like a computer that was turned away.
    return 'revoked'
  }
  try {
    return await pairStatus(url, config.deviceId, key)
  } catch (e) {
    return isOfficematesError(e) && e.code === 'not_found' ? 'revoked' : 'approved'
  }
}

/** Refuses what cannot work, before anything is asked or sent. */
export function checkJoin(req: JoinRequest): CheckedHubUrl & { code: string } {
  const checked = checkHubUrl(req.hubUrl, req.insecure === true)
  const code = normalizeInviteCode(req.code)
  const config = homePaths(req.home).config
  if (!code)
    throw new UsageError(`'${req.code}' is not a code from an office (it looks like ABCD-EFGH-JK)`, 'join')
  if (existsSync(config) && !req.force) {
    let current = 'an office'
    try {
      current = (JSON.parse(readFileSync(config, 'utf8')) as { hubUrl?: string }).hubUrl ?? current
    } catch {}
    throw new CliError(
      `this computer already joined ${current}`,
      1,
      'To join again, for example another office, run the same command with --force.',
    )
  }
  return { ...checked, code }
}

export async function joinHub(req: JoinRequest): Promise<JoinResult> {
  const paths = homePaths(req.home)
  const checked = checkJoin(req)
  let replaced: JoinResult['replaced']
  const joinedBefore = existsSync(paths.config)
  if (joinedBefore) {
    try {
      const old = JSON.parse(readFileSync(paths.config, 'utf8')) as { deviceId?: unknown; hubId?: unknown }
      if (typeof old.deviceId === 'string' && typeof old.hubId === 'string')
        replaced = { deviceId: old.deviceId, hubId: old.hubId }
    } catch {}
  }
  mkdirSync(req.home, { recursive: true, mode: 0o700 })
  makePrivate(req.home)
  const { key, save } = loadOrCreateKey(paths.key, req.force === true)
  // The key of the office it is in stays until the new one took this computer: a mistyped code must not
  // cost it both. A first key is kept from the start, so that a second try is the same computer.
  if (!joinedBefore) save()
  const publicKey = publicKeyFromPrivate(key)
  const name = sanitizeName(req.name ?? defaultMachineName(), 'machine')
  let res: Awaited<ReturnType<typeof pairDevice>>
  try {
    res = await pairDevice({
      hubUrl: checked.url,
      code: checked.code,
      publicKey,
      name,
      hostname: osHostname().slice(0, 255),
      platform: platform(),
      version: VERSION,
    })
  } catch (e) {
    throw pairingError(e, checked.url, checked.code)
  }
  if (!isPublicKey(res.hub.publicKey)) throw new CliError('the office sent a key that is not valid')
  if (hubIdFor(res.hub.publicKey) !== res.hub.id) {
    throw new CliError("the office's key does not match its id, so this computer does not trust it")
  }
  if (res.deviceId !== deviceIdFor(publicKey))
    throw new CliError('the office answered for the key of another computer')
  const config: MachineConfig = {
    version: 1,
    hubUrl: checked.url,
    hubId: res.hub.id,
    hubName: res.hub.name,
    hubPublicKey: res.hub.publicKey,
    deviceId: res.deviceId,
    // The hub makes machine names unique (a second 'mac' becomes 'mac-2'): keep the name it gave.
    name: res.name ?? name,
    pairedAt: Date.now(),
    policy: { ...(req.policy ?? DEFAULT_LOCAL_POLICY) },
    shareActivity: 'full',
    autoJoin: 'all',
    insecure: checked.insecure,
  }
  if (joinedBefore) save()
  saveMachineConfig(paths.config, config)
  return {
    config,
    status: res.status,
    hub: res.hub,
    deviceFingerprint: fingerprint(publicKey),
    key,
    ...(replaced ? { replaced } : {}),
  }
}

/**
 * What a daemon learned from a hub this machine no longer belongs to: its machines and meetings. Call it
 * once no daemon runs (a running one writes these files when it stops).
 */
export function forgetHubState(home: string): void {
  const paths = homePaths(home)
  for (const file of [
    paths.peers,
    join(paths.stateDir, 'meetings.json'),
    join(paths.stateDir, 'seen-ids.json'),
  ]) {
    try {
      rmSync(file, { force: true })
    } catch {}
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Polls until somebody lets the machine in (or turns it away). */
export async function waitForApproval(
  hubUrl: string,
  deviceId: string,
  key: KeyObject,
  opts: { timeoutMs: number; intervalMs?: number; signal?: AbortSignal },
): Promise<'approved' | 'revoked' | 'timeout' | 'aborted'> {
  const deadline = Date.now() + opts.timeoutMs
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return 'aborted'
    try {
      const status = await pairStatus(hubUrl, deviceId, key)
      if (status === 'approved' || status === 'revoked') return status
    } catch {
      // Transient network trouble: keep polling until the deadline.
    }
    await sleep(opts.intervalMs ?? 3_000)
  }
  return 'timeout'
}
