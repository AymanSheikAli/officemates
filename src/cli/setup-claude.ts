import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson } from '../shared/canonical'
import { writeJsonAtomic } from '../shared/config'
import { homePaths } from '../shared/paths'
import {
  ALLOW_RULE,
  buildClaudeHooks,
  DENY_HOOK_RULE,
  type HookGroup,
  isOfficematesHandler,
  MCP_SERVER_NAME,
} from './claude-hooks'
import type { InstallPlan } from './self'
import { CliError } from './ui'

// `officemates setup claude` / `uninstall claude`: the opt-in global install. Hooks and permission rules
// go into the user's Claude Code settings.json (backed up first, written atomically), the MCP server is
// registered with `claude mcp add --scope user`, and a manifest records exactly what was added so the
// uninstall removes that and nothing else.

export const MANIFEST_VERSION = 1

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude')
}

export interface ClaudeManifest {
  version: 1
  installedAt: number
  settingsPath: string
  /** The settings file did not exist before the first setup. */
  createdSettings: boolean
  /** Exact text before the first setup, to restore byte for byte when nothing else changed. */
  originalText?: string
  backupPath?: string
  hooks: Record<string, HookGroup[]>
  /** Event keys the setup created (removed again when empty). */
  createdEvents: string[]
  /**
   * Containers the setup created ('hooks', 'permissions', 'permissions.allow', 'permissions.deny'), removed
   * again when empty. Containers the user had stay, empty or not. Absent in manifests of older versions.
   */
  createdContainers?: string[]
  allow: string[]
  deny: string[]
  mcp: { registered: boolean; scope: 'user'; command: string; args: string[]; env: Record<string, string> }
}

export function manifestPath(home: string): string {
  return join(homePaths(home).home, 'setup', 'claude.json')
}

export function readManifest(home: string): ClaudeManifest | undefined {
  try {
    const m = JSON.parse(readFileSync(manifestPath(home), 'utf8')) as ClaudeManifest
    return m.version === MANIFEST_VERSION ? m : undefined
  } catch {
    return undefined
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
/** Deep equality that ignores key order (settings files get reformatted by hand and by tools). */
function same(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a ?? null) === canonicalJson(b ?? null)
  } catch {
    return JSON.stringify(a) === JSON.stringify(b)
  }
}

function readSettings(path: string): { text?: string; json: Record<string, unknown> } {
  if (!existsSync(path)) return { json: {} }
  const text = readFileSync(path, 'utf8')
  if (!text.trim()) return { text, json: {} }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (e) {
    throw new CliError(
      `${path} is not valid JSON (${e instanceof Error ? e.message : String(e)}); fix it before running setup`,
    )
  }
  if (!isRecord(json))
    throw new CliError(`${path} does not contain a JSON object; fix it before running setup`)
  return { text, json }
}

/** Writes through a temp file + rename, keeping the original file mode. */
export function writeFileAtomic(path: string, text: string, fallbackMode = 0o644): void {
  let mode = fallbackMode
  try {
    mode = statSync(path).mode & 0o777
  } catch {}
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.officemates-tmp-${process.pid}`
  writeFileSync(tmp, text, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, path)
}

export function backupTimestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export interface ClaudeSetupPlan {
  settingsPath: string
  settingsExists: boolean
  hooks: Record<string, HookGroup[]>
  allow: string[]
  deny: string[]
  mcp: { command: string; args: string[]; env: Record<string, string> }
  /** `claude mcp add` arguments (after the claude binary). */
  mcpAddArgs: string[]
  previous?: ClaudeManifest
}

export function planClaudeSetup(opts: {
  plan: InstallPlan
  home: string
  env?: NodeJS.ProcessEnv
  allowTools?: boolean
}): ClaudeSetupPlan {
  const env = opts.env ?? process.env
  const settingsPath = join(claudeConfigDir(env), 'settings.json')
  const hooks = buildClaudeHooks({ mcpServer: MCP_SERVER_NAME, hookCommand: opts.plan.hook, listener: true })
  const mcpEnv: Record<string, string> = env.OFFICEMATES_HOME ? { OFFICEMATES_HOME: opts.home } : {}
  const envArgs = Object.entries(mcpEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`])
  const previous = readManifest(opts.home)
  return {
    settingsPath,
    settingsExists: existsSync(settingsPath),
    hooks,
    allow: opts.allowTools === false ? [] : [ALLOW_RULE],
    deny: [DENY_HOOK_RULE],
    mcp: { command: opts.plan.mcp.command, args: opts.plan.mcp.args, env: mcpEnv },
    mcpAddArgs: [
      'mcp',
      'add',
      '--scope',
      'user',
      MCP_SERVER_NAME,
      ...envArgs,
      '--',
      opts.plan.mcp.command,
      ...opts.plan.mcp.args,
    ],
    ...(previous ? { previous } : {}),
  }
}

/** The consent screen. */
export function describeClaudeSetup(
  p: ClaudeSetupPlan,
  display: (path: string) => string = (x) => x,
): string {
  const events = Object.keys(p.hooks)
  const lines = [
    'officemates setup claude will make these changes:',
    '',
    p.settingsExists
      ? `  1. Back up ${display(p.settingsPath)} (a copy named settings.json.officemates-backup-<time>).`
      : `  1. Create ${display(p.settingsPath)} (it does not exist yet).`,
    `  2. Add Officemates hooks to it for ${events.length} events (${events.join(', ')}).`,
    "     They report what your sessions do to the office, deliver colleagues' messages and ask before",
    '     risky actions a colleague triggered. A background listener wakes idle sessions for new messages.',
  ]
  let n = 3
  if (p.allow.length > 0) {
    lines.push(`  ${n++}. Allow the officemates tools without a prompt each time (${p.allow.join(', ')}).`)
  }
  lines.push(`  ${n++}. Hide the internal hook tool from the model (${p.deny.join(', ')}).`)
  lines.push(
    `  ${n++}. Register the MCP server for every project:`,
    `       claude ${p.mcpAddArgs.join(' ')}`,
  )
  lines.push(
    '',
    'Undo it at any time with: officemates uninstall claude',
    'Hooks run in a folder only after you trust it in Claude Code.',
  )
  return lines.join('\n')
}

export type RunClaude = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

export function runClaudeWith(bin: string, env: NodeJS.ProcessEnv = process.env): RunClaude {
  return (args) =>
    new Promise((resolve) => {
      execFile(bin, args, { env, timeout: 60_000, encoding: 'utf8' }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      })
    })
}

const CONTAINERS = ['hooks', 'permissions', 'permissions.allow', 'permissions.deny'] as const

/** Which of CONTAINERS `json` lacks: the ones a setup on top of it creates. */
function missingContainers(json: Record<string, unknown>): string[] {
  const perms = isRecord(json.permissions) ? json.permissions : undefined
  return CONTAINERS.filter((c) => {
    if (c === 'hooks') return !isRecord(json.hooks)
    if (c === 'permissions') return !perms
    return !Array.isArray(perms?.[c === 'permissions.allow' ? 'allow' : 'deny'])
  })
}

/**
 * Containers a manifest's setup created. Older manifests did not record them: they are the ones the
 * original text lacked (all of them when there was no settings file).
 */
function createdContainersOf(m: ClaudeManifest): string[] | undefined {
  if (m.createdContainers) return m.createdContainers
  if (m.originalText === undefined) return [...CONTAINERS]
  try {
    const original: unknown = JSON.parse(m.originalText || '{}')
    return isRecord(original) ? missingContainers(original) : undefined
  } catch {
    return undefined
  }
}

/**
 * Removes the given groups (or, without a manifest, every Officemates handler) from settings JSON. Emptied
 * containers go only when the setup created them (`created`; without that record, all emptied ones go).
 */
function stripOurs(
  json: Record<string, unknown>,
  groups: Record<string, HookGroup[]> | undefined,
  rules: { allow: string[]; deny: string[] },
  createdEvents: string[],
  created?: readonly string[],
): Record<string, unknown> {
  const removable = (c: string) => created === undefined || created.includes(c)
  const out = structuredClone(json)
  if (isRecord(out.hooks)) {
    const hooks = out.hooks
    for (const [event, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue
      const ours = groups?.[event] ?? []
      const kept = list.filter((g) => {
        if (ours.some((o) => same(o, g))) return false
        if (!groups && isRecord(g) && Array.isArray(g.hooks) && g.hooks.length > 0) {
          return !g.hooks.every((h) => isOfficematesHandler(h))
        }
        return true
      })
      if (kept.length === 0 && (createdEvents.includes(event) || !groups)) delete hooks[event]
      else hooks[event] = kept
    }
    if (Object.keys(hooks).length === 0 && removable('hooks')) delete out.hooks
  }
  if (isRecord(out.permissions)) {
    const perms = out.permissions
    for (const key of ['allow', 'deny'] as const) {
      if (!Array.isArray(perms[key])) continue
      const list = (perms[key] as unknown[]).filter((r) => !rules[key].includes(r as string))
      if (list.length === 0 && removable(`permissions.${key}`)) delete perms[key]
      else perms[key] = list
    }
    if (Object.keys(perms).length === 0 && removable('permissions')) delete out.permissions
  }
  return out
}

/** What a manifest-less (forced) uninstall would remove, for the user to confirm. */
function describeMarkerCleanup(settingsPath: string): string[] {
  const out: string[] = []
  try {
    const { json } = readSettings(settingsPath)
    if (isRecord(json.hooks)) {
      for (const [event, list] of Object.entries(json.hooks)) {
        if (!Array.isArray(list)) continue
        const n = list.filter(
          (g) =>
            isRecord(g) &&
            Array.isArray(g.hooks) &&
            g.hooks.length > 0 &&
            g.hooks.every((h) => isOfficematesHandler(h)),
        ).length
        if (n > 0) out.push(`${n} Officemates hook group(s) on ${event} in ${settingsPath}`)
      }
    }
    if (isRecord(json.permissions)) {
      for (const [key, rule] of [
        ['allow', ALLOW_RULE],
        ['deny', DENY_HOOK_RULE],
      ] as const) {
        const list = json.permissions[key]
        if (Array.isArray(list) && list.includes(rule))
          out.push(`the permission rule ${rule} (permissions.${key})`)
      }
    }
  } catch {}
  out.push(
    `the user-scope MCP server named ${MCP_SERVER_NAME} (claude mcp remove --scope user ${MCP_SERVER_NAME})`,
  )
  return out
}

export interface SetupResult {
  backupPath?: string
  mcpRegistered: boolean
  mcpNote?: string
  updated: boolean
}

export async function applyClaudeSetup(
  p: ClaudeSetupPlan,
  home: string,
  runClaude: RunClaude,
): Promise<SetupResult> {
  const { text, json } = readSettings(p.settingsPath)
  const prev = p.previous
  // Re-running setup replaces what the previous run added (paths may have moved after an upgrade).
  const base = prev ? stripOurs(json, prev.hooks, prev, prev.createdEvents, createdContainersOf(prev)) : json
  const createdEvents = prev ? [...prev.createdEvents] : []
  const missingBefore = missingContainers(base)
  const next = structuredClone(base)
  const hooks: Record<string, unknown> = isRecord(next.hooks) ? next.hooks : {}
  for (const [event, groups] of Object.entries(p.hooks)) {
    if (!Array.isArray(hooks[event])) {
      hooks[event] = []
      if (!createdEvents.includes(event)) createdEvents.push(event)
    }
    const list = hooks[event] as unknown[]
    for (const g of groups) if (!list.some((x) => same(x, g))) list.push(g)
  }
  next.hooks = hooks
  const perms: Record<string, unknown> = isRecord(next.permissions) ? next.permissions : {}
  const addedRules = { allow: [] as string[], deny: [] as string[] }
  for (const key of ['allow', 'deny'] as const) {
    const list: unknown[] = Array.isArray(perms[key]) ? (perms[key] as unknown[]) : []
    for (const rule of p[key]) {
      if (!list.includes(rule)) {
        list.push(rule)
        addedRules[key].push(rule)
      } else if (prev?.[key].includes(rule)) {
        addedRules[key].push(rule)
      }
    }
    if (list.length > 0) perms[key] = list
  }
  next.permissions = perms
  const missingAfter = missingContainers(next)
  const createdContainers = missingBefore.filter((c) => !missingAfter.includes(c))

  const unchanged = same(next, json)
  let backupPath = prev?.backupPath
  if (!unchanged) {
    if (text !== undefined && !prev) {
      backupPath = `${p.settingsPath}.officemates-backup-${backupTimestamp()}`
      writeFileSync(backupPath, text, { mode: 0o600, flag: 'wx' })
    }
    writeFileAtomic(p.settingsPath, `${JSON.stringify(next, null, 2)}\n`)
  }

  let mcpRegistered = prev?.mcp.registered ?? false
  let mcpNote: string | undefined
  const sameMcp = prev && same(prev.mcp.args, p.mcp.args) && prev.mcp.command === p.mcp.command
  if (!(prev?.mcp.registered && sameMcp)) {
    if (prev?.mcp.registered) await runClaude(['mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME])
    const res = await runClaude(p.mcpAddArgs)
    if (res.code === 0) mcpRegistered = true
    else {
      mcpRegistered = false
      const why = (res.stderr || res.stdout).trim().split('\n')[0] ?? ''
      mcpNote = /already exists/i.test(why)
        ? 'An MCP server named officemates already exists in your user config; it was left as it is.'
        : `claude mcp add failed: ${why || `exit code ${res.code}`}`
    }
  }

  const manifest: ClaudeManifest = {
    version: 1,
    installedAt: prev?.installedAt ?? Date.now(),
    settingsPath: p.settingsPath,
    createdSettings: prev ? prev.createdSettings : text === undefined,
    ...(prev
      ? prev.originalText !== undefined
        ? { originalText: prev.originalText }
        : {}
      : text !== undefined
        ? { originalText: text }
        : {}),
    ...(backupPath ? { backupPath } : {}),
    hooks: p.hooks,
    createdEvents,
    createdContainers,
    allow: addedRules.allow,
    deny: addedRules.deny,
    mcp: {
      registered: mcpRegistered,
      scope: 'user',
      command: p.mcp.command,
      args: p.mcp.args,
      env: p.mcp.env,
    },
  }
  writeJsonAtomic(manifestPath(home), manifest)
  return {
    ...(backupPath ? { backupPath } : {}),
    mcpRegistered,
    ...(mcpNote ? { mcpNote } : {}),
    updated: !unchanged,
  }
}

export interface UninstallResult {
  settingsChanged: boolean
  restoredOriginal: boolean
  removedFile: boolean
  mcpRemoved: boolean
  mcpNote?: string
  hadManifest: boolean
  /** No manifest and no --force: nothing was changed; `wouldRemove` lists what a forced run removes. */
  needsForce?: boolean
  wouldRemove?: string[]
}

export async function uninstallClaude(
  home: string,
  runClaude: RunClaude | undefined,
  env: NodeJS.ProcessEnv = process.env,
  opts: { force?: boolean } = {},
): Promise<UninstallResult> {
  const manifest = readManifest(home)
  const settingsPath = manifest?.settingsPath ?? join(claudeConfigDir(env), 'settings.json')
  const result: UninstallResult = {
    settingsChanged: false,
    restoredOriginal: false,
    removedFile: false,
    mcpRemoved: false,
    hadManifest: !!manifest,
  }
  if (!manifest && !opts.force) {
    // Without a record of what setup added, anything we would remove might be the user's own setup.
    result.needsForce = true
    result.wouldRemove = describeMarkerCleanup(settingsPath)
    return result
  }
  if (existsSync(settingsPath)) {
    const { json } = readSettings(settingsPath)
    const rules = manifest
      ? { allow: manifest.allow, deny: manifest.deny }
      : { allow: [ALLOW_RULE], deny: [DENY_HOOK_RULE] }
    const cleaned = stripOurs(
      json,
      manifest?.hooks,
      rules,
      manifest?.createdEvents ?? [],
      manifest ? createdContainersOf(manifest) : undefined,
    )
    let original: unknown
    try {
      original = manifest?.originalText !== undefined ? JSON.parse(manifest.originalText || '{}') : undefined
    } catch {}
    if (!same(cleaned, json)) {
      result.settingsChanged = true
      if (manifest?.originalText !== undefined && same(cleaned, original)) {
        writeFileAtomic(settingsPath, manifest.originalText)
        result.restoredOriginal = true
      } else if (manifest?.createdSettings && Object.keys(cleaned).length === 0) {
        rmSync(settingsPath, { force: true })
        result.removedFile = true
      } else {
        writeFileAtomic(settingsPath, `${JSON.stringify(cleaned, null, 2)}\n`)
      }
    }
  }
  const shouldRemoveMcp = manifest ? manifest.mcp.registered : true
  if (shouldRemoveMcp && runClaude) {
    const res = await runClaude(['mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME])
    if (res.code === 0) result.mcpRemoved = true
    else if (manifest) {
      const why = (res.stderr || res.stdout).trim().split('\n')[0] ?? ''
      result.mcpNote = `claude mcp remove failed: ${why || `exit code ${res.code}`}`
    }
  } else if (shouldRemoveMcp && manifest) {
    result.mcpNote = `Claude Code was not found; remove the server yourself: claude mcp remove --scope user ${MCP_SERVER_NAME}`
  }
  rmSync(manifestPath(home), { force: true })
  return result
}
