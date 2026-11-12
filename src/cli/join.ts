import type { KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname as osHostname, platform } from 'node:os'
import { join } from 'node:path'
import { hubIdFor } from '../hub/identity'
import { type MachineConfig, saveMachineConfig } from '../shared/config'
import {
  deviceIdFor,
  fingerprint,
  generateKeyPair,
  isPublicKey,
  loadPrivateKey,
  publicKeyFromPrivate,
} from '../shared/crypto'
import { errorMessage, isOfficematesError } from '../shared/errors'
import { isTrustedHttpHost } from '../shared/hosts'
import { normalizeInviteCode, sanitizeName } from '../shared/ids'
import { pairDevice, pairStatus } from '../shared/pair-client'
import { homePaths } from '../shared/paths'
import type { HubInfo } from '../shared/protocol'
import { VERSION } from '../shared/version'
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

export function checkHubUrl(input: string, allowInsecure: boolean): CheckedHubUrl {
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`)
  } catch {
    throw new UsageError(`'${input}' is not a hub URL (example: https://hub.example.com)`, 'join')
  }
  if (u.protocol === 'https:') return { url: u.origin, insecure: false }
  if (u.protocol !== 'http:')
    throw new UsageError(`unsupported URL scheme ${u.protocol} (use https://)`, 'join')
  if (isTrustedHttpHost(u.hostname)) return { url: u.origin, insecure: false }
  if (!allowInsecure) {
    throw new CliError(
      `refusing plain http to ${u.hostname}: use https (anyone on the network path could read or change plain http traffic)`,
      2,
      'Use the https:// address of the hub (or a Tailscale address). If you really mean it, for example on a trusted lab network, add --insecure.',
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
  /** Pair again with a fresh key even though this machine already joined a hub. */
  force?: boolean
}

export interface JoinResult {
  config: MachineConfig
  status: 'approved' | 'pending'
  hub: HubInfo
  hubFingerprint: string
  deviceFingerprint: string
  key: KeyObject
  /** The config this join replaced (--force): a daemon may still run with it. */
  replaced?: { deviceId: string; hubId: string }
}

function loadOrCreateKey(path: string, fresh: boolean): KeyObject {
  if (!fresh && existsSync(path)) {
    try {
      return loadPrivateKey(readFileSync(path, 'utf8'))
    } catch {
      // Unreadable key: keep it aside and make a new one below.
    }
  }
  if (existsSync(path)) renameSync(path, `${path}.replaced-${Date.now()}`)
  const kp = generateKeyPair()
  writeFileSync(path, kp.privateKeyPem, { mode: 0o600, flag: 'wx' })
  return loadPrivateKey(kp.privateKeyPem)
}

function pairingError(e: unknown, hubUrl: string): CliError {
  if (isOfficematesError(e)) {
    switch (e.code) {
      case 'unauthorized':
        return new CliError(
          'the hub did not accept this invite code',
          1,
          'Check the code, or create a new one with `officemates invite`.',
        )
      case 'expired':
        return new CliError(e.message, 1, 'Create a new code on the hub machine: officemates invite')
      case 'conflict':
        return new CliError(
          e.message,
          1,
          'Run the same command again with --force to pair with a new device key.',
        )
      case 'rate_limited':
        return new CliError('too many failed attempts from this address; wait a few minutes and try again')
      default:
        return new CliError(`pairing failed: ${e.message}`)
    }
  }
  const cause = (e as { cause?: { code?: string; message?: string } })?.cause
  const detail = cause?.code ?? cause?.message ?? errorMessage(e)
  return new CliError(
    `could not reach the hub at ${hubUrl} (${detail})`,
    1,
    'Check the address and that the hub is running.',
  )
}

export async function joinHub(req: JoinRequest): Promise<JoinResult> {
  const paths = homePaths(req.home)
  const checked = checkHubUrl(req.hubUrl, req.insecure === true)
  const code = normalizeInviteCode(req.code)
  if (!code) throw new UsageError(`'${req.code}' is not an invite code (it looks like ABCD-EFGH-JK)`, 'join')
  if (existsSync(paths.config) && !req.force) {
    let current = 'a hub'
    try {
      current = (JSON.parse(readFileSync(paths.config, 'utf8')) as { hubUrl?: string }).hubUrl ?? current
    } catch {}
    throw new CliError(
      `this machine already joined ${current}`,
      1,
      'To join again (for example another hub), run the same command with --force.',
    )
  }
  let replaced: JoinResult['replaced']
  if (existsSync(paths.config)) {
    try {
      const old = JSON.parse(readFileSync(paths.config, 'utf8')) as { deviceId?: unknown; hubId?: unknown }
      if (typeof old.deviceId === 'string' && typeof old.hubId === 'string')
        replaced = { deviceId: old.deviceId, hubId: old.hubId }
    } catch {}
  }
  mkdirSync(req.home, { recursive: true, mode: 0o700 })
  const key = loadOrCreateKey(paths.key, req.force === true)
  const publicKey = publicKeyFromPrivate(key)
  const name = sanitizeName(req.name ?? defaultMachineName(), 'machine')
  let res: Awaited<ReturnType<typeof pairDevice>>
  try {
    res = await pairDevice({
      hubUrl: checked.url,
      code,
      publicKey,
      name,
      hostname: osHostname().slice(0, 255),
      platform: platform(),
      version: VERSION,
    })
  } catch (e) {
    throw pairingError(e, checked.url)
  }
  if (!isPublicKey(res.hub.publicKey)) throw new CliError('the hub sent an invalid public key')
  if (hubIdFor(res.hub.publicKey) !== res.hub.id) {
    throw new CliError('the hub identity does not match its key; refusing to pin it')
  }
  if (res.deviceId !== deviceIdFor(publicKey))
    throw new CliError('the hub answered for a different device key')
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
    policy: { maxLevel: 'collaborate' },
    shareActivity: 'full',
    autoJoin: 'all',
    insecure: checked.insecure,
  }
  saveMachineConfig(paths.config, config)
  return {
    config,
    status: res.status,
    hub: res.hub,
    hubFingerprint: fingerprint(res.hub.publicKey),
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

/** Polls until the operator approves (or revokes) the machine. */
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
