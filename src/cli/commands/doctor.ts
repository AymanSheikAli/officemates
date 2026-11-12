import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { hubIdFor } from '../../hub/identity'
import { loadMachineConfig, type MachineConfig } from '../../shared/config'
import { deviceIdFor, loadPrivateKey, publicKeyFromPrivate } from '../../shared/crypto'
import { homePaths, officematesHome } from '../../shared/paths'
import { VERSION } from '../../shared/version'
import { parseCommandArgs } from '../args'
import { isOfficematesHandler, MCP_SERVER_NAME, PLUGIN_NAME } from '../claude-hooks'
import { probeDaemon } from '../daemon-control'
import { claudeBin, codexBin, versionOf } from '../detect'
import { isPrivateHost, isTrustedHttpHost } from '../join'
import { installPlan } from '../self'
import { claudeConfigDir, readManifest } from '../setup-claude'
import { CODEX_BLOCK_BEGIN, codexHome } from '../setup-codex'
import { out, style, tildify } from '../ui'

const HELP = `Usage: officemates doctor [--json]

Checks this machine's Officemates installation and says what to fix: Node, file permissions, the
device key, the daemon, the hub (reachability, TLS, identity) and the Claude Code / Codex setup.`

type Level = 'ok' | 'warn' | 'fail' | 'info'
export interface Check {
  id: string
  status: Level
  message: string
  hint?: string
}

const MIN_NODE = [22, 13] as const

function nodeOk(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return undefined
  }
}

async function fetchJson(url: string, timeoutMs = 5_000): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  let body: unknown
  try {
    body = await res.json()
  } catch {}
  return { status: res.status, body }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Where this user's Claude Code gets Officemates from: the plugin, `setup claude`, or neither. */
function claudeInstall(env: NodeJS.ProcessEnv, home: string) {
  const dir = claudeConfigDir(env)
  const settings = readJson(join(dir, 'settings.json')) as Record<string, unknown> | undefined
  const enabled = settings?.enabledPlugins as Record<string, unknown> | undefined
  const installed = readJson(join(dir, 'plugins', 'installed_plugins.json'))
  const plugin =
    Object.entries(enabled ?? {}).some(([k, v]) => k.startsWith(`${PLUGIN_NAME}@`) && v !== false) ||
    JSON.stringify(installed ?? {}).includes(`"${PLUGIN_NAME}@`)
  const hooks = settings?.hooks as Record<string, unknown> | undefined
  const settingsHooks = Object.values(hooks ?? {}).some(
    (groups) =>
      Array.isArray(groups) &&
      groups.some(
        (g) =>
          Array.isArray((g as { hooks?: unknown }).hooks) &&
          (g as { hooks: unknown[] }).hooks.some((h) => isOfficematesHandler(h)),
      ),
  )
  const claudeJson = readJson(join(env.HOME ?? '', '.claude.json')) as
    | { mcpServers?: Record<string, unknown> }
    | undefined
  const userMcp = !!claudeJson?.mcpServers?.[MCP_SERVER_NAME]
  return { plugin, settingsHooks, userMcp, manifest: !!readManifest(home) }
}

export async function runChecks(env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const checks: Check[] = []
  const add = (c: Check) => checks.push(c)
  const home = officematesHome(env)
  const paths = homePaths(home)

  add(
    nodeOk()
      ? { id: 'node', status: 'ok', message: `Node ${process.versions.node}` }
      : {
          id: 'node',
          status: 'fail',
          message: `Node ${process.versions.node} is too old`,
          hint: 'Install Node 22.13 or newer.',
        },
  )
  const plan = installPlan(env)
  add({
    id: 'build',
    status: plan.bundled ? 'ok' : 'warn',
    message: plan.bundled
      ? `officemates ${VERSION} (${tildify(plan.cliScript)})`
      : `running from source (${tildify(plan.cliScript)})`,
    ...(plan.bundled ? {} : { hint: 'Run `npm run build` so hooks start fast.' }),
  })

  const homeMode = modeOf(home)
  if (homeMode === undefined) {
    add({ id: 'home', status: 'info', message: `${tildify(home)} does not exist yet` })
  } else {
    add(
      (homeMode & 0o077) === 0
        ? { id: 'home', status: 'ok', message: `${tildify(home)} is private (${homeMode.toString(8)})` }
        : {
            id: 'home',
            status: 'warn',
            message: `${tildify(home)} is readable by others (${homeMode.toString(8)})`,
            hint: `chmod 700 ${home}`,
          },
    )
  }

  let config: MachineConfig | undefined
  if (!existsSync(paths.config)) {
    add({
      id: 'config',
      status: 'fail',
      message: 'not joined to a hub',
      hint: 'officemates join <hub-url> <invite-code>',
    })
  } else {
    try {
      config = loadMachineConfig(paths.config)
      add({ id: 'config', status: 'ok', message: `machine '${config.name}', hub ${config.hubUrl}` })
    } catch (e) {
      add({
        id: 'config',
        status: 'fail',
        message: `${tildify(paths.config)} is invalid: ${e instanceof Error ? e.message : String(e)}`,
        hint: 'Join again with --force.',
      })
    }
  }

  const keyMode = modeOf(paths.key)
  if (keyMode === undefined) {
    if (config)
      add({ id: 'key', status: 'fail', message: 'device key is missing', hint: 'Join again with --force.' })
  } else {
    let keyMsg: Check = { id: 'key', status: 'ok', message: `device key ${keyMode.toString(8)}` }
    try {
      const pub = publicKeyFromPrivate(loadPrivateKey(readFileSync(paths.key, 'utf8')))
      if (config && deviceIdFor(pub) !== config.deviceId) {
        keyMsg = {
          id: 'key',
          status: 'fail',
          message: 'device key does not match the paired device',
          hint: 'Join again with --force.',
        }
      }
    } catch {
      keyMsg = {
        id: 'key',
        status: 'fail',
        message: 'device key cannot be read',
        hint: 'Join again with --force.',
      }
    }
    if (keyMsg.status === 'ok' && (keyMode & 0o077) !== 0) {
      keyMsg = {
        id: 'key',
        status: 'warn',
        message: `device key is readable by others (${keyMode.toString(8)})`,
        hint: `chmod 600 ${paths.key}`,
      }
    }
    add(keyMsg)
  }

  if (config) {
    const hello = await probeDaemon(home)
    if (!hello) {
      add({
        id: 'daemon',
        status: 'warn',
        message: 'daemon is not running',
        hint: 'Agents start it when needed, or: officemates daemon start',
      })
    } else {
      add({
        id: 'daemon',
        status: hello.connected ? 'ok' : 'warn',
        message: `daemon ${hello.daemonVersion} running, ${hello.connected ? 'connected to the hub' : 'not connected to the hub'}`,
        ...(hello.connected
          ? {}
          : { hint: 'See ~/.officemates/logs/daemon.log; the machine may still wait for approval.' }),
      })
      if (hello.daemonVersion !== VERSION) {
        add({
          id: 'daemon-version',
          status: 'warn',
          message: `daemon runs ${hello.daemonVersion}, this CLI is ${VERSION}`,
          hint: 'officemates daemon stop && officemates daemon start',
        })
      }
    }
    const url = new URL(config.hubUrl)
    if (url.protocol === 'https:') add({ id: 'tls', status: 'ok', message: 'hub uses https' })
    else if (isTrustedHttpHost(url.hostname))
      add({ id: 'tls', status: 'ok', message: 'plain http over loopback or Tailscale' })
    else if (isPrivateHost(url.hostname))
      add({
        id: 'tls',
        status: 'warn',
        message: 'plain http on a local network: devices on it could read or change the traffic',
        hint: 'Put the hub behind TLS or reach it over Tailscale, and join again.',
      })
    else
      add({
        id: 'tls',
        status: 'warn',
        message: 'plain http to a public address: traffic is not encrypted',
        hint: 'Put the hub behind TLS and join again.',
      })
    try {
      const health = await fetchJson(new URL('/healthz', config.hubUrl).toString())
      const version = (health.body as { version?: string } | undefined)?.version
      add(
        health.status === 200
          ? { id: 'hub', status: 'ok', message: `hub reachable${version ? ` (${version})` : ''}` }
          : { id: 'hub', status: 'fail', message: `hub answered HTTP ${health.status}` },
      )
      const session = await fetchJson(new URL('/api/session', config.hubUrl).toString())
      const hubId = (session.body as { hub?: { id?: string } } | undefined)?.hub?.id
      const pinned = hubIdFor(config.hubPublicKey) === config.hubId
      if (!pinned)
        add({
          id: 'hub-key',
          status: 'fail',
          message: 'the pinned hub key does not match the hub id in the config',
        })
      else if (hubId && hubId !== config.hubId) {
        add({
          id: 'hub-key',
          status: 'fail',
          message: `this address now serves a different hub (${hubId})`,
          hint: 'If that is expected, join it again with --force.',
        })
      } else add({ id: 'hub-key', status: 'ok', message: 'hub identity matches the pinned key' })
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code
      add({
        id: 'hub',
        status: 'fail',
        message: `hub not reachable at ${config.hubUrl}${cause ? ` (${cause})` : ''}`,
        hint: 'Is the hub running and the address right?',
      })
    }
  }

  const claude = claudeBin(env)
  if (!claude) {
    add({ id: 'claude', status: 'info', message: 'Claude Code not found on PATH' })
  } else {
    const version = await versionOf(claude, env)
    add({ id: 'claude', status: 'ok', message: `Claude Code ${version ?? '(version unknown)'}` })
    const inst = claudeInstall(env, home)
    if (inst.plugin && (inst.settingsHooks || inst.manifest)) {
      add({
        id: 'claude-setup',
        status: 'warn',
        message: 'Officemates is installed twice (plugin and `setup claude`): every hook runs twice',
        hint: 'Keep one: officemates uninstall claude, or uninstall the plugin.',
      })
    } else if (inst.plugin) {
      add({ id: 'claude-setup', status: 'ok', message: 'installed as the Claude Code plugin' })
    } else if (inst.settingsHooks || inst.manifest) {
      add({
        id: 'claude-setup',
        status: inst.userMcp ? 'ok' : 'warn',
        message: inst.userMcp
          ? 'installed in your Claude Code user settings'
          : 'hooks installed but the MCP server is not registered',
        ...(inst.userMcp ? {} : { hint: 'Run officemates setup claude again.' }),
      })
    } else {
      add({
        id: 'claude-setup',
        status: 'info',
        message:
          'not installed for every session (use `officemates claude`, the plugin or `officemates setup claude`)',
      })
    }
    add({
      id: 'claude-trust',
      status: 'info',
      message:
        'interactive Claude Code runs hooks only in folders you trusted (accept the trust prompt once per project)',
    })
  }

  const codex = codexBin(env)
  const codexConfig = join(codexHome(env), 'config.toml')
  const codexSetUp = existsSync(codexConfig) && readFileSync(codexConfig, 'utf8').includes(CODEX_BLOCK_BEGIN)
  if (codex || codexSetUp) {
    add({
      id: 'codex',
      status: codexSetUp ? 'ok' : 'info',
      message: codexSetUp
        ? 'Codex is set up (experimental); trust the hooks once in /hooks'
        : 'Codex found; `officemates setup codex` connects it (experimental)',
    })
  }
  return checks
}

const LABEL: Record<Level, (s: string) => string> = {
  ok: (s) => style.green(s),
  warn: (s) => style.yellow(s),
  fail: (s) => style.red(s),
  info: (s) => style.dim(s),
}

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'doctor',
    argv,
    { json: { type: 'boolean' } },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const checks = await runChecks()
  const failed = checks.some((c) => c.status === 'fail')
  if (values.json === true) {
    out(JSON.stringify({ ok: !failed, checks }, null, 2))
    return failed ? 1 : 0
  }
  for (const c of checks) {
    out(`${LABEL[c.status](c.status.toUpperCase().padEnd(4))}  ${c.message}`)
    if (c.hint && c.status !== 'ok') out(`      ${style.dim(c.hint)}`)
  }
  out('')
  out(failed ? style.red('Some checks failed.') : style.green('No problems found.'))
  return failed ? 1 : 0
}
