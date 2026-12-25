import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { loadMachineConfig } from '../shared/config'
import { deviceIdFor, loadPrivateKey, publicKeyFromPrivate } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import type { Logger } from '../shared/log'
import type { HomePaths } from '../shared/paths'
import type { DaemonIdentity } from './core'

/** Machine config plus the device key. The key must hash to the configured device id. */
export function loadIdentity(paths: HomePaths, log: Logger): DaemonIdentity {
  if (!existsSync(paths.config)) {
    throw new OfficematesError(
      'not_found',
      'this computer has not joined an office yet; run: officemates join <address> <code>',
    )
  }
  let config: DaemonIdentity['config']
  try {
    config = loadMachineConfig(paths.config)
  } catch (e) {
    throw new OfficematesError(
      'bad_request',
      `config.json is invalid: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  if (!existsSync(paths.key))
    throw new OfficematesError('not_found', 'device.key is missing; join the hub again')
  const mode = statSync(paths.key).mode & 0o777
  if ((mode & 0o077) !== 0) {
    chmodSync(paths.key, 0o600)
    log.warn('device.key was readable by other users; permissions tightened to 0600')
  }
  let privateKey: DaemonIdentity['privateKey']
  try {
    privateKey = loadPrivateKey(readFileSync(paths.key, 'utf8'))
  } catch (e) {
    throw new OfficematesError(
      'bad_request',
      `device.key is not a valid ed25519 key: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  const publicKey = publicKeyFromPrivate(privateKey)
  const deviceId = deviceIdFor(publicKey)
  if (deviceId !== config.deviceId) {
    throw new OfficematesError(
      'conflict',
      'device.key does not belong to the device in config.json; join the hub again',
    )
  }
  return { config, privateKey, publicKey, deviceId }
}
