import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../shared/config'
import { homePaths } from '../shared/paths'
import { ALLOW_RULE, buildClaudeHooks, DENY_HOOK_RULE, type HookGroup, MCP_SERVER_NAME } from './claude-hooks'
import {
  REMOVE_COMMAND,
  type RunClaude,
  registerServer,
  type ServerOwner,
  serverOwner,
  unregisterServer,
} from './claude-mcp'
import {
  type Added,
  backUp,
  CONTAINERS,
  hasHooks,
  isOurGroup,
  isRecord,
  missingContainers,
  readSettings,
  removeFile,
  same,
  stripOurs,
  writeFileAtomic,
} from './claude-settings'
import type { InstallPlan } from './self'

// `officemates setup claude` / `uninstall claude`: the opt-in global install. Hooks and permission rules
// go into the user's Claude Code settings.json (backed up first, written atomically), the MCP server is
// registered with `claude mcp add --scope user`, and a manifest records exactly what was added so the
// uninstall removes that and nothing else. Callers hold the setup lock (setup-lock.ts).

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

export interface ClaudeSetupPlan {
  settingsPath: string
  settingsExists: boolean
  hooks: Record<string, HookGroup[]>
  allow: string[]
  deny: string[]
  mcp: { command: string; args: string[]; env: Record<string, string> }
  /** `claude mcp add` arguments (after the claude binary). */
  mcpAddArgs: string[]
  /** Who has registered an MCP server under our name. */
  server: ServerOwner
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
  const known = previous ? [previous.mcp, opts.plan.mcp] : [opts.plan.mcp]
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
    server: serverOwner(env, previous?.mcp.registered === true, known),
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
    '     They tell the office what your sessions do, deliver messages, and ask before risky steps that',
    '     a message leads to. A background listener wakes idle sessions for new messages.',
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

/** What the setup of a manifest added. */
function addedBy(m: ClaudeManifest): Added {
  const createdContainers = createdContainersOf(m)
  return {
    isOurs: (event, group) => (m.hooks[event] ?? []).some((ours) => same(ours, group)),
    rules: { allow: m.allow, deny: m.deny },
    createdEvents: m.createdEvents,
    ...(createdContainers ? { createdContainers } : {}),
  }
}

/** Without a manifest: what our setups add, wherever they were started from. */
const ADDED_UNRECORDED: Added = {
  isOurs: (_event, group) => isOurGroup(group),
  rules: { allow: [ALLOW_RULE], deny: [DENY_HOOK_RULE] },
}

/** What a manifest-less (forced) uninstall would remove, for the user to confirm. */
function describeMarkerCleanup(settingsPath: string, env: NodeJS.ProcessEnv): string[] {
  const out: string[] = []
  try {
    const { json } = readSettings(settingsPath)
    for (const [event, list] of Object.entries(isRecord(json.hooks) ? json.hooks : {})) {
      const n = Array.isArray(list) ? list.filter(isOurGroup).length : 0
      if (n > 0) out.push(`${n} Officemates hook group(s) on ${event} in ${settingsPath}`)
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
  if (serverOwner(env, false, []) !== 'none')
    out.push(`the user-scope MCP server named ${MCP_SERVER_NAME} (${REMOVE_COMMAND})`)
  return out
}

/** Whether an earlier setup is still in place and starts the same programs as this plan would. */
export function isSetupCurrent(p: ClaudeSetupPlan): boolean {
  if (!isRegistered(p)) return false
  try {
    return hasHooks(readSettings(p.settingsPath).json, p.hooks)
  } catch {
    return false
  }
}

/** Whether the server is registered and recorded, with the command of this plan. */
function isRegistered(p: ClaudeSetupPlan): boolean {
  const mcp = p.previous?.mcp
  if (p.server !== 'ours' || !mcp?.registered) return false
  return mcp.command === p.mcp.command && same(mcp.args, p.mcp.args)
}

/**
 * The settings without what an earlier setup added. Its record can be lost (somebody deleted
 * ~/.officemates, or stopped a setup half way); what looks like ours is not the user's own then either.
 */
function withoutEarlierSetup(json: Record<string, unknown>, p: ClaudeSetupPlan): Record<string, unknown> {
  if (p.previous) return stripOurs(json, addedBy(p.previous))
  const planned: Record<string, unknown[]> = p.hooks
  return stripOurs(json, {
    ...ADDED_UNRECORDED,
    isOurs: (event, group) => isOurGroup(group) || (planned[event] ?? []).some((ours) => same(ours, group)),
  })
}

const union = (a: string[] = [], b: string[] = []): string[] => [...new Set([...a, ...b])]

interface Addition {
  settings: Record<string, unknown>
  /** What had to be added or created for it, for the manifest. */
  added: Pick<ClaudeManifest, 'createdEvents' | 'createdContainers' | 'allow' | 'deny'>
}

/** The settings with our hooks and rules on top of what the user has. */
function withOurs(base: Record<string, unknown>, p: ClaudeSetupPlan): Addition {
  const settings = structuredClone(base)
  const createdEvents: string[] = []
  const hooks: Record<string, unknown> = isRecord(settings.hooks) ? settings.hooks : {}
  for (const [event, groups] of Object.entries(p.hooks)) {
    const list: unknown[] = Array.isArray(hooks[event]) ? hooks[event] : []
    if (hooks[event] !== list) createdEvents.push(event)
    list.push(...groups.filter((g) => !list.some((x) => same(x, g))))
    hooks[event] = list
  }
  settings.hooks = hooks
  const perms: Record<string, unknown> = isRecord(settings.permissions) ? settings.permissions : {}
  const rules = { allow: [] as string[], deny: [] as string[] }
  for (const key of ['allow', 'deny'] as const) {
    const list: unknown[] = Array.isArray(perms[key]) ? perms[key] : []
    rules[key] = p[key].filter((rule) => !list.includes(rule))
    list.push(...rules[key])
    if (list.length > 0) perms[key] = list
  }
  settings.permissions = perms
  const stillMissing = missingContainers(settings)
  const createdContainers = missingContainers(base).filter((c) => !stillMissing.includes(c))
  return { settings, added: { createdEvents, createdContainers, ...rules } }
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
  const base = withoutEarlierSetup(json, p)
  const { settings, added } = withOurs(base, p)
  if (prev) {
    // Something the user put into a list we created keeps it alive; it still goes once it is empty.
    added.createdEvents = union(prev.createdEvents, added.createdEvents)
    added.createdContainers = union(createdContainersOf(prev), added.createdContainers)
  }
  const updated = !same(settings, json)
  const before: Pick<ClaudeManifest, 'createdSettings' | 'originalText' | 'backupPath'> = prev ?? {
    createdSettings: text === undefined,
    ...(text === undefined
      ? {}
      : { originalText: same(base, json) ? text : `${JSON.stringify(base, null, 2)}\n` }),
    ...(text !== undefined && updated ? { backupPath: backUp(p.settingsPath, text) } : {}),
  }
  const record = (registered: boolean) => {
    const manifest: ClaudeManifest = {
      version: MANIFEST_VERSION,
      installedAt: prev?.installedAt ?? Date.now(),
      settingsPath: p.settingsPath,
      createdSettings: before.createdSettings,
      ...(before.originalText !== undefined ? { originalText: before.originalText } : {}),
      ...(before.backupPath ? { backupPath: before.backupPath } : {}),
      hooks: p.hooks,
      ...added,
      mcp: { registered, scope: 'user', ...p.mcp },
    }
    writeJsonAtomic(manifestPath(home), manifest)
  }

  if (updated) writeFileAtomic(p.settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  const keepsServer = isRegistered(p)
  // Recorded before Claude Code runs, which takes a moment: stopped there, this can still be undone.
  record(keepsServer)
  let mcpNote: string | undefined
  if (!keepsServer) {
    mcpNote = await registerServer(p.mcpAddArgs, p.server === 'ours', runClaude)
    if (!mcpNote) record(true)
  }
  return {
    ...(before.backupPath ? { backupPath: before.backupPath } : {}),
    mcpRegistered: !mcpNote,
    ...(mcpNote ? { mcpNote } : {}),
    updated,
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
    const wouldRemove = describeMarkerCleanup(settingsPath, env)
    return wouldRemove.length > 0 ? { ...result, needsForce: true, wouldRemove } : result
  }
  if (existsSync(settingsPath)) {
    const { json } = readSettings(settingsPath)
    const cleaned = stripOurs(json, manifest ? addedBy(manifest) : ADDED_UNRECORDED)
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
        removeFile(settingsPath)
        result.removedFile = true
      } else {
        writeFileAtomic(settingsPath, `${JSON.stringify(cleaned, null, 2)}\n`)
      }
    }
  }
  const shouldRemoveMcp = !manifest || serverOwner(env, manifest.mcp.registered, [manifest.mcp]) === 'ours'
  if (shouldRemoveMcp && runClaude) {
    const failure = await unregisterServer(runClaude)
    if (!failure) result.mcpRemoved = true
    else if (manifest) result.mcpNote = failure
  } else if (shouldRemoveMcp && manifest) {
    result.mcpNote = `Claude Code was not found; remove the server yourself: ${REMOVE_COMMAND}`
  }
  rmSync(manifestPath(home), { force: true })
  return result
}
