import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson } from '../shared/canonical'
import { writeJsonAtomic } from '../shared/config'
import { homePaths } from '../shared/paths'
import { MCP_SERVER_NAME } from './claude-hooks'
import type { InstallPlan } from './self'
import { backupTimestamp, writeFileAtomic } from './setup-claude'
import { CliError } from './ui'

// `officemates setup codex` (experimental): an [mcp_servers.officemates] block in config.toml, inside
// marker comments so it can be removed exactly, and Claude-shaped command hooks in hooks.json (Codex
// reads the same JSON shape). Codex runs new hooks only after the user trusts them once in /hooks.

export const CODEX_BLOCK_BEGIN =
  '# >>> officemates (added by `officemates setup codex`; remove with `officemates uninstall codex`)'
export const CODEX_BLOCK_END = '# <<< officemates'

/** Codex events we hook, with timeouts in seconds (SessionEnd allows at most 3). */
export const CODEX_HOOK_EVENTS: Record<string, number> = {
  SessionStart: 30,
  SessionEnd: 3,
  UserPromptSubmit: 30,
  PreToolUse: 600,
  PermissionRequest: 600,
  PostToolUse: 30,
  Stop: 300,
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex')
}

/** POSIX shell quoting: Codex runs hook commands through a shell. */
export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`
}

const toml = (s: string) => JSON.stringify(s)

export function codexMcpBlock(plan: InstallPlan, home: string): string {
  return [
    CODEX_BLOCK_BEGIN,
    `[mcp_servers.${MCP_SERVER_NAME}]`,
    `command = ${toml(plan.mcp.command)}`,
    `args = [${plan.mcp.args.map(toml).join(', ')}]`,
    // Our calls are safe to run without a prompt; risky actions are gated by the hooks.
    'default_tools_approval_mode = "approve"',
    // Waits are capped at 45 s; Codex cuts tool calls off at this limit.
    'tool_timeout_sec = 60',
    `[mcp_servers.${MCP_SERVER_NAME}.env]`,
    // Codex gives MCP servers a minimal environment, so the home must be explicit.
    `OFFICEMATES_HOME = ${toml(home)}`,
    'OFFICEMATES_VENDOR = "codex"',
    CODEX_BLOCK_END,
  ].join('\n')
}

/** Removes our marked block (and the blank line we put before it). */
export function stripCodexBlock(text: string): { text: string; found: boolean } {
  const start = text.indexOf(CODEX_BLOCK_BEGIN)
  if (start < 0) return { text, found: false }
  const endMarker = text.indexOf(CODEX_BLOCK_END, start)
  if (endMarker < 0) return { text, found: false }
  let end = endMarker + CODEX_BLOCK_END.length
  if (text[end] === '\n') end++
  let begin = start
  if (begin >= 2 && text.slice(begin - 2, begin) === '\n\n') begin -= 1
  return { text: text.slice(0, begin) + text.slice(end), found: true }
}

/** A table for our server defined by hand (outside the managed block). */
export function hasForeignServerTable(text: string): boolean {
  const outside = stripCodexBlock(text).text
  return new RegExp(`^\\s*\\[\\s*mcp_servers\\.("?)${MCP_SERVER_NAME}\\1\\s*\\]`, 'm').test(outside)
}

interface CodexHandler {
  type: 'command'
  command: string
  timeout: number
}
interface CodexGroup {
  hooks: CodexHandler[]
}

export function codexHookGroups(plan: InstallPlan): Record<string, CodexGroup[]> {
  const out: Record<string, CodexGroup[]> = {}
  for (const [event, timeout] of Object.entries(CODEX_HOOK_EVENTS)) {
    const spec = plan.hook(event)
    const command = [spec.command, ...spec.args, '--vendor', 'codex'].map(shellQuote).join(' ')
    out[event] = [{ hooks: [{ type: 'command', command, timeout }] }]
  }
  return out
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
function same(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a ?? null) === canonicalJson(b ?? null)
  } catch {
    return JSON.stringify(a) === JSON.stringify(b)
  }
}

export interface CodexManifest {
  version: 1
  installedAt: number
  configPath: string
  hooksPath: string
  createdConfig: boolean
  createdHooks: boolean
  hooksOriginalText?: string
  /** Copies made before the first change (config.toml, hooks.json). */
  backupPaths?: string[]
  groups: Record<string, CodexGroup[]>
  createdEvents: string[]
}

export function codexManifestPath(home: string): string {
  return join(homePaths(home).home, 'setup', 'codex.json')
}

function readCodexManifest(home: string): CodexManifest | undefined {
  try {
    const m = JSON.parse(readFileSync(codexManifestPath(home), 'utf8')) as CodexManifest
    return m.version === 1 ? m : undefined
  } catch {
    return undefined
  }
}

export interface CodexSetupPlan {
  configPath: string
  hooksPath: string
  configExists: boolean
  hooksExists: boolean
  block: string
  groups: Record<string, CodexGroup[]>
}

export function planCodexSetup(
  plan: InstallPlan,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): CodexSetupPlan {
  const dir = codexHome(env)
  const configPath = join(dir, 'config.toml')
  const hooksPath = join(dir, 'hooks.json')
  return {
    configPath,
    hooksPath,
    configExists: existsSync(configPath),
    hooksExists: existsSync(hooksPath),
    block: codexMcpBlock(plan, home),
    groups: codexHookGroups(plan),
  }
}

export function describeCodexSetup(p: CodexSetupPlan, display: (path: string) => string = (x) => x): string {
  const backups = [p.configExists ? p.configPath : undefined, p.hooksExists ? p.hooksPath : undefined].filter(
    (x): x is string => x !== undefined,
  )
  let n = 1
  const lines = ['officemates setup codex (experimental) will make these changes:', '']
  if (backups.length > 0) {
    lines.push(
      `  ${n++}. Back up ${backups.map(display).join(' and ')} (copies named <file>.officemates-backup-<time>).`,
    )
  }
  return [
    ...lines,
    `  ${n++}. Add this block to ${display(p.configPath)}:`,
    ...p.block.split('\n').map((l) => `       ${l}`),
    `  ${n++}. Add Officemates hooks to ${display(p.hooksPath)} for ${Object.keys(p.groups).join(', ')}.`,
    '',
    'Codex runs new hooks only after you trust them: open /hooks in Codex once and trust the officemates hooks.',
    'Undo it at any time with: officemates uninstall codex',
  ].join('\n')
}

function readHooksJson(path: string): { text?: string; json: Record<string, unknown> } {
  if (!existsSync(path)) return { json: {} }
  const text = readFileSync(path, 'utf8')
  if (!text.trim()) return { text, json: {} }
  try {
    const json = JSON.parse(text) as unknown
    if (!isRecord(json)) throw new Error('not an object')
    return { text, json }
  } catch (e) {
    throw new CliError(`${path} is not a valid hooks file (${e instanceof Error ? e.message : String(e)})`)
  }
}

export function applyCodexSetup(p: CodexSetupPlan, home: string): void {
  const configText = existsSync(p.configPath) ? readFileSync(p.configPath, 'utf8') : undefined
  if (configText !== undefined && hasForeignServerTable(configText)) {
    throw new CliError(
      `${p.configPath} already defines [mcp_servers.${MCP_SERVER_NAME}]; remove it first or keep your own setup`,
    )
  }
  const prev = readCodexManifest(home)
  const { text: hooksText, json } = readHooksJson(p.hooksPath)
  // Before the first change, keep exact copies of both files (setup claude does the same).
  const backupPaths = prev?.backupPaths ? [...prev.backupPaths] : []
  if (!prev) {
    const stamp = backupTimestamp()
    for (const [path, text] of [
      [p.configPath, configText],
      [p.hooksPath, hooksText],
    ] as const) {
      if (text === undefined) continue
      const backup = `${path}.officemates-backup-${stamp}`
      writeFileSync(backup, text, { mode: 0o600, flag: 'wx' })
      backupPaths.push(backup)
    }
  }
  const base = stripCodexBlock(configText ?? '').text.replace(/\n*$/, '')
  writeFileAtomic(p.configPath, `${base ? `${base}\n\n` : ''}${p.block}\n`, 0o600)

  const cleaned = prev ? stripCodexHooks(json, prev.groups, prev.createdEvents) : json
  const hooks: Record<string, unknown> = isRecord(cleaned.hooks) ? cleaned.hooks : {}
  const createdEvents = prev ? [...prev.createdEvents] : []
  for (const [event, groups] of Object.entries(p.groups)) {
    if (!Array.isArray(hooks[event])) {
      hooks[event] = []
      if (!createdEvents.includes(event)) createdEvents.push(event)
    }
    const list = hooks[event] as unknown[]
    for (const g of groups) if (!list.some((x) => same(x, g))) list.push(g)
  }
  cleaned.hooks = hooks
  writeFileAtomic(p.hooksPath, `${JSON.stringify(cleaned, null, 2)}\n`, 0o600)

  const manifest: CodexManifest = {
    version: 1,
    installedAt: prev?.installedAt ?? Date.now(),
    configPath: p.configPath,
    hooksPath: p.hooksPath,
    createdConfig: prev ? prev.createdConfig : configText === undefined,
    createdHooks: prev ? prev.createdHooks : hooksText === undefined,
    ...(prev
      ? prev.hooksOriginalText !== undefined
        ? { hooksOriginalText: prev.hooksOriginalText }
        : {}
      : hooksText !== undefined
        ? { hooksOriginalText: hooksText }
        : {}),
    ...(backupPaths.length > 0 ? { backupPaths } : {}),
    groups: p.groups,
    createdEvents,
  }
  writeJsonAtomic(codexManifestPath(home), manifest)
}

function stripCodexHooks(
  json: Record<string, unknown>,
  groups: Record<string, CodexGroup[]>,
  createdEvents: string[],
): Record<string, unknown> {
  const out = structuredClone(json)
  if (!isRecord(out.hooks)) return out
  const hooks = out.hooks
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue
    const ours = groups[event] ?? []
    const kept = list.filter((g) => !ours.some((o) => same(o, g)))
    if (kept.length === 0 && createdEvents.includes(event)) delete hooks[event]
    else hooks[event] = kept
  }
  if (Object.keys(hooks).length === 0) delete out.hooks
  return out
}

export interface CodexUninstallResult {
  hadManifest: boolean
  configChanged: boolean
  hooksChanged: boolean
}

export function uninstallCodex(home: string, env: NodeJS.ProcessEnv = process.env): CodexUninstallResult {
  const manifest = readCodexManifest(home)
  const dir = codexHome(env)
  const configPath = manifest?.configPath ?? join(dir, 'config.toml')
  const hooksPath = manifest?.hooksPath ?? join(dir, 'hooks.json')
  const result: CodexUninstallResult = { hadManifest: !!manifest, configChanged: false, hooksChanged: false }
  if (existsSync(configPath)) {
    const text = readFileSync(configPath, 'utf8')
    const stripped = stripCodexBlock(text)
    if (stripped.found) {
      result.configChanged = true
      if (manifest?.createdConfig && !stripped.text.trim()) rmSync(configPath, { force: true })
      else writeFileAtomic(configPath, stripped.text, 0o600)
    }
  }
  if (manifest && existsSync(hooksPath)) {
    const { json } = readHooksJson(hooksPath)
    const cleaned = stripCodexHooks(json, manifest.groups, manifest.createdEvents)
    if (!same(cleaned, json)) {
      result.hooksChanged = true
      let original: unknown
      try {
        original =
          manifest.hooksOriginalText !== undefined
            ? JSON.parse(manifest.hooksOriginalText || '{}')
            : undefined
      } catch {}
      if (manifest.hooksOriginalText !== undefined && same(cleaned, original)) {
        writeFileSync(hooksPath, manifest.hooksOriginalText)
      } else if (manifest.createdHooks && Object.keys(cleaned).length === 0) {
        rmSync(hooksPath, { force: true })
      } else {
        writeFileAtomic(hooksPath, `${JSON.stringify(cleaned, null, 2)}\n`, 0o600)
      }
    }
  }
  rmSync(codexManifestPath(home), { force: true })
  return result
}
