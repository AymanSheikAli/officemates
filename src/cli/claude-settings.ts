import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { canonicalJson } from '../shared/canonical'
import { type HookGroup, isOfficematesHandler } from './claude-hooks'
import { CliError } from './ui'

// Reading and editing somebody else's settings file: Claude Code's settings.json, which the user owns and
// other tools edit too.

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Deep equality that ignores key order (settings files get reformatted by hand and by tools). */
export function same(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a ?? null) === canonicalJson(b ?? null)
  } catch {
    return JSON.stringify(a) === JSON.stringify(b)
  }
}

export function readSettings(path: string): { text?: string; json: Record<string, unknown> } {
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

/**
 * The file behind a path. People keep their settings in a dotfiles folder and link to it; the link has to
 * stay, so the file it leads to is the one to replace or remove, also when that does not exist yet.
 */
export function realFile(path: string): string {
  try {
    return realpathSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  let target: string
  try {
    target = readlinkSync(path)
  } catch {
    return path
  }
  return realFile(resolve(realpathSync(dirname(path)), target))
}

/** Writes through a temp file + rename, keeping the original file mode and a link that leads to the file. */
export function writeFileAtomic(path: string, text: string, fallbackMode = 0o644): void {
  const file = realFile(path)
  let mode = fallbackMode
  try {
    mode = statSync(file).mode & 0o777
  } catch {}
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.officemates-tmp-${process.pid}`
  writeFileSync(tmp, text, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, file)
}

/** Removes the file, and leaves a link to it where it is. */
export function removeFile(path: string): void {
  rmSync(realFile(path), { force: true })
}

function backupTimestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Keeps an exact copy next to the file, readable by its owner only, and returns its path. */
export function backUp(path: string, text: string): string {
  const base = `${path}.officemates-backup-${backupTimestamp()}`
  for (let n = 1; ; n++) {
    const copy = n === 1 ? base : `${base}-${n}`
    try {
      writeFileSync(copy, text, { mode: 0o600, flag: 'wx' })
      return copy
    } catch (e) {
      // Setting up, undoing it and setting up again fits into one second.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

export const CONTAINERS = ['hooks', 'permissions', 'permissions.allow', 'permissions.deny'] as const

/** Which of CONTAINERS `json` lacks: the ones a setup on top of it creates. */
export function missingContainers(json: Record<string, unknown>): string[] {
  const perms = isRecord(json.permissions) ? json.permissions : undefined
  return CONTAINERS.filter((c) => {
    if (c === 'hooks') return !isRecord(json.hooks)
    if (c === 'permissions') return !perms
    return !Array.isArray(perms?.[c === 'permissions.allow' ? 'allow' : 'deny'])
  })
}

/** Whether every handler of a hook group is ours, told by what it starts. */
export function isOurGroup(group: unknown): boolean {
  return (
    isRecord(group) &&
    Array.isArray(group.hooks) &&
    group.hooks.length > 0 &&
    group.hooks.every((h) => isOfficematesHandler(h))
  )
}

/** What a setup added to a settings file, as far as it is known. */
export interface Added {
  isOurs: (event: string, group: unknown) => boolean
  rules: { allow: string[]; deny: string[] }
  /**
   * The event keys and CONTAINERS the setup created: they go when they are empty, others stay. Without that
   * record, the ones that get empty by taking our entries out go.
   */
  createdEvents?: string[]
  createdContainers?: string[]
}

/** The settings without what a setup added. */
export function stripOurs(json: Record<string, unknown>, added: Added): Record<string, unknown> {
  const { createdEvents, createdContainers } = added
  const out = structuredClone(json)
  const goes = (created: string[] | undefined, name: string, hadEntries: boolean) =>
    created ? created.includes(name) : hadEntries
  if (isRecord(out.hooks)) {
    const hooks = out.hooks
    const events = Object.entries(hooks)
    for (const [event, list] of events) {
      if (!Array.isArray(list)) continue
      const kept = list.filter((group) => !added.isOurs(event, group))
      if (kept.length === 0 && goes(createdEvents, event, list.length > 0)) delete hooks[event]
      else hooks[event] = kept
    }
    if (Object.keys(hooks).length === 0 && goes(createdContainers, 'hooks', events.length > 0))
      delete out.hooks
  }
  if (isRecord(out.permissions)) {
    const perms = out.permissions
    const hadEntries = Object.keys(perms).length > 0
    for (const key of ['allow', 'deny'] as const) {
      const list: unknown = perms[key]
      if (!Array.isArray(list)) continue
      const kept = list.filter((rule) => !added.rules[key].includes(rule))
      if (kept.length === 0 && goes(createdContainers, `permissions.${key}`, list.length > 0))
        delete perms[key]
      else perms[key] = kept
    }
    if (Object.keys(perms).length === 0 && goes(createdContainers, 'permissions', hadEntries))
      delete out.permissions
  }
  return out
}

/** Whether the settings hold every one of these hook groups, exactly. */
export function hasHooks(json: Record<string, unknown>, hooks: Record<string, HookGroup[]>): boolean {
  const present = isRecord(json.hooks) ? json.hooks : {}
  return Object.entries(hooks).every(([event, groups]) => {
    const list = present[event]
    return Array.isArray(list) && groups.every((g) => list.some((x) => same(x, g)))
  })
}
