import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadMachineConfig, type MachineConfig } from '../../shared/config'
import { deviceIdFor, loadPrivateKey, publicKeyFromPrivate } from '../../shared/crypto'
import { errorMessage } from '../../shared/errors'
import { homePaths, hubDataDir } from '../../shared/paths'
import { VERSION } from '../../shared/version'
import { oldNode } from '../node-version'
import { isPrivate } from '../private-folder'
import { installPlan } from '../self'
import { shellQuote } from '../setup-codex'
import { tildify } from '../ui'
import { type Check, JOIN_AGAIN } from './check'

// Checks of this computer alone: Node, the installed files, our folders and the device key.

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return undefined
  }
}

function checkNode(): Check {
  const trouble = oldNode()
  if (trouble) return { id: 'node', status: 'fail', ...trouble }
  return { id: 'node', status: 'ok', message: `Node.js ${process.versions.node}` }
}

function checkBuild(env: NodeJS.ProcessEnv): Check {
  const plan = installPlan(env)
  const where = tildify(plan.cliScript)
  if (plan.bundled) return { id: 'build', status: 'ok', message: `officemates ${VERSION} (${where})` }
  return {
    id: 'build',
    status: 'warn',
    message: `running from source (${where})`,
    hint: 'Run `npm run build` so hooks start fast.',
  }
}

function checkFolder(id: string, dir: string): Check | undefined {
  const mode = modeOf(dir)
  if (mode === undefined) return undefined
  if (isPrivate(mode))
    return { id, status: 'ok', message: `${tildify(dir)} is private (${mode.toString(8)})` }
  const message = `${tildify(dir)} is open to other users (${mode.toString(8)})`
  return { id, status: 'warn', message, hint: `chmod 700 ${shellQuote(dir)}` }
}

/** The folders that hold keys and messages: of this computer, and of an office kept on it. */
function checkFolders(home: string, env: NodeJS.ProcessEnv): Check[] {
  const ours = checkFolder('home', home) ?? {
    id: 'home',
    status: 'info',
    message: `${tildify(home)} does not exist yet`,
  }
  const office = checkFolder('hub-data', resolve(hubDataDir(env)))
  return [ours, ...(office ? [office] : [])]
}

function checkConfig(path: string): { check: Check; config?: MachineConfig } {
  if (!existsSync(path)) {
    return {
      check: {
        id: 'config',
        status: 'fail',
        message: 'this computer has not joined an office',
        hint: 'Run: officemates up, or officemates join <address> <code>',
      },
    }
  }
  try {
    const config = loadMachineConfig(path)
    return {
      check: { id: 'config', status: 'ok', message: `computer '${config.name}', office ${config.hubUrl}` },
      config,
    }
  } catch (e) {
    const message = `${tildify(path)} is invalid: ${errorMessage(e)}`
    return { check: { id: 'config', status: 'fail', message, hint: JOIN_AGAIN } }
  }
}

function checkKey(path: string, config: MachineConfig | undefined): Check | undefined {
  const mode = modeOf(path)
  const broken = (message: string): Check => ({ id: 'key', status: 'fail', message, hint: JOIN_AGAIN })
  if (mode === undefined) return config ? broken('device key is missing') : undefined
  try {
    const publicKey = publicKeyFromPrivate(loadPrivateKey(readFileSync(path, 'utf8')))
    if (config && deviceIdFor(publicKey) !== config.deviceId)
      return broken('device key does not match the paired device')
  } catch {
    return broken('device key cannot be read')
  }
  if (isPrivate(mode)) return { id: 'key', status: 'ok', message: `device key ${mode.toString(8)}` }
  return {
    id: 'key',
    status: 'warn',
    message: `device key is readable by others (${mode.toString(8)})`,
    hint: `chmod 600 ${shellQuote(path)}`,
  }
}

export function checkComputer(
  home: string,
  env: NodeJS.ProcessEnv,
): { checks: Check[]; config?: MachineConfig } {
  const paths = homePaths(home)
  const { check, config } = checkConfig(paths.config)
  const key = checkKey(paths.key, config)
  return {
    checks: [checkNode(), checkBuild(env), ...checkFolders(home, env), check, ...(key ? [key] : [])],
    ...(config ? { config } : {}),
  }
}
