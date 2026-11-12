import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { type ProjectConfig, ProjectConfigSchema } from '../shared/config'
import { NAME_PATTERN, sanitizeName } from '../shared/ids'
import { LIMITS } from '../shared/limits'

// Agent naming: a project's .officemates.json, then the explicit hint, then the git root (or cwd)
// basename. Names are sanitized and made unique among this machine's live agents with -2, -3 suffixes.

export interface FsProbe {
  exists(path: string): boolean
  readFile(path: string): string | undefined
  realpath(path: string): string
}

export const nodeFs: FsProbe = {
  exists: (p) => existsSync(p),
  readFile: (p) => {
    try {
      return statSync(p).isFile() ? readFileSync(p, 'utf8') : undefined
    } catch {
      return undefined
    }
  },
  realpath: (p) => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  },
}

/** Nearest ancestor (inclusive) holding a .git entry; undefined outside a repository. */
export function findGitRoot(start: string, fs: FsProbe = nodeFs): string | undefined {
  let dir = resolve(start)
  for (let i = 0; i < 64; i++) {
    if (fs.exists(join(dir, '.git'))) return dir
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  return undefined
}

export interface ProjectConfigHit {
  path: string
  config: ProjectConfig
}

/** .officemates.json from cwd up to the git root (inclusive), or up to home (exclusive) outside a repo. */
export function findProjectConfig(
  cwd: string,
  opts: { gitRoot?: string; home: string },
  fs: FsProbe = nodeFs,
  onInvalid?: (path: string) => void,
): ProjectConfigHit | undefined {
  let dir = resolve(cwd)
  const stop = opts.gitRoot ? resolve(opts.gitRoot) : undefined
  const home = resolve(opts.home)
  for (let i = 0; i < 64; i++) {
    if (!stop && dir === home) return undefined
    const path = join(dir, '.officemates.json')
    const raw = fs.readFile(path)
    if (raw !== undefined) {
      try {
        const parsed = ProjectConfigSchema.safeParse(JSON.parse(raw))
        if (parsed.success) return { path, config: parsed.data }
      } catch {}
      onInvalid?.(path)
      return undefined
    }
    if (stop && dir === stop) return undefined
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  return undefined
}

export interface NameInput {
  cwd: string
  home: string
  /** Explicit name: OFFICEMATES_AGENT_NAME from the MCP server, or `resident --name`. */
  nameHint?: string
  /** A resident's --name beats the project file; for interactive sessions the project file wins. */
  hintWins?: boolean
  roleHint?: string
}

export interface ResolvedName {
  name: string
  role?: string
  level?: ProjectConfig['level']
  projectRoot: string
  project: string
  /** realpath of the directory the stable id is keyed on. */
  dir: string
  marked: boolean
}

export function resolveAgentName(
  input: NameInput,
  fs: FsProbe = nodeFs,
  onInvalid?: (path: string) => void,
): ResolvedName {
  const cwd = fs.realpath(input.cwd)
  const gitRoot = findGitRoot(cwd, fs)
  const hit = findProjectConfig(cwd, { home: input.home, ...(gitRoot ? { gitRoot } : {}) }, fs, onInvalid)
  const projectRoot = gitRoot ?? cwd
  const fromFile = hit?.config.name
  const raw = input.hintWins ? (input.nameHint ?? fromFile) : (fromFile ?? input.nameHint)
  const name = sanitizeName(raw ?? basename(projectRoot), 'agent')
  const out: ResolvedName = {
    name,
    projectRoot,
    project: basename(projectRoot).slice(0, 200),
    dir: cwd,
    marked: hit !== undefined,
  }
  const role = (
    input.hintWins ? (input.roleHint ?? hit?.config.role) : (hit?.config.role ?? input.roleHint)
  )?.trim()
  if (role) out.role = role.slice(0, LIMITS.ROLE_MAX)
  if (hit?.config.level) out.level = hit.config.level
  return out
}

/** Appends -2, -3, ... (trimming the base so the result stays a valid name). */
export function uniqueAgentName(desired: string, taken: (name: string) => boolean): string {
  if (!taken(desired)) return desired
  for (let i = 2; i < 10_000; i++) {
    const suffix = `-${i}`
    const base = desired.slice(0, LIMITS.NAME_MAX - suffix.length).replace(/[-._]+$/, '')
    const candidate = `${base || 'x'}${suffix}`
    if (NAME_PATTERN.test(candidate) && !taken(candidate)) return candidate
  }
  return `${desired.slice(0, 40)}-${Date.now() % 100_000}`
}
