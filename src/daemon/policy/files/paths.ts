// Paths: how they are resolved, whether they lie in the project, and how a reason shows them. Works on text only;
// nothing here looks at the disk, so links are not followed.

import { posix } from 'node:path'
import { scrub } from '../scrub'
import { clipMiddle } from '../text'
import type { ClassifyContext, Ctx, Env, Installed, State } from '../types'

function canon(p: string): string {
  let s = posix.normalize(p)
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '')
}

const NOTHING_INSTALLED: Installed = { version: () => undefined, program: () => false }

export function normalizeCtx(ctx: ClassifyContext): Ctx {
  const home = canon(ctx.home || '/')
  const cwd = canon(ctx.cwd || home)
  const projectRoot = canon(ctx.projectRoot || cwd)
  const written = new Map<string, string | null>()
  if (ctx.written) for (const [p, c] of ctx.written) written.set(canon(p), c)
  const installed = ctx.installed ?? NOTHING_INSTALLED
  return { cwd, projectRoot, home, homeRooted: isInside(home, projectRoot), written, installed }
}

/**
 * Inside the project. A project root at or above home (a session started in ~ or /) covers only the plain
 * folders under home: dot-files, dot-folders and ~/Library hold shell, git and app configuration.
 */
export function inProject(p: string, ctx: Ctx): boolean {
  if (!isInside(p, ctx.projectRoot)) return false
  if (!ctx.homeRooted) return true
  if (!isInside(p, ctx.home) || p === ctx.home) return false
  const first = p.slice(ctx.home.length + 1).split('/')[0] ?? ''
  return !first.startsWith('.') && first.toLowerCase() !== 'library'
}

/** Absolute, normalized path; null when relative and the working directory is unknown. */
export function resolvePath(text: string, cwd: string | null, ctx: Ctx): string | null {
  let p = text
  if (p === '~' || p.startsWith('~/')) p = ctx.home + p.slice(1)
  else if (/^~[A-Za-z0-9._-]+/.test(p)) p = posix.join(posix.dirname(ctx.home), p.slice(1))
  if (p.startsWith('/')) return canon(p)
  if (cwd === null) return null
  return canon(posix.resolve(cwd, p))
}

export function isInside(p: string, root: string): boolean {
  return root === '/' || p === root || p.startsWith(`${root}/`)
}

export function isTempPath(p: string): boolean {
  return /^\/(?:tmp|var\/tmp|var\/folders|dev\/shm)(?:\/|$)/.test(p)
}

/**
 * Installed software that holds nothing private: system binaries, libraries and headers, Homebrew and Nix
 * packages, app bundles, device nodes such as /dev/null. Their configuration folders (/usr/local/etc,
 * /opt/homebrew/etc and var) are not included.
 */
export function isPublicSystemPath(abs: string): boolean {
  if (/^\/(?:usr\/local|opt\/homebrew)\/(?:etc|var)(?:\/|$)/.test(abs)) return false
  if (/^\/dev\/(?:k?mem|port)$/.test(abs)) return false
  return /^\/(?:usr|bin|sbin|lib|lib32|lib64|libx32|libexec|System|nix\/store|Applications|Library\/Developer|opt\/homebrew|dev)(?:\/|$)/.test(
    abs,
  )
}

/**
 * A place programs are installed to and settings are loaded from: the folders of the system, ~/.cargo and other hidden
 * folders of the home folder, and any folder for programs or packages. Changing one of them asks. Temporary folders
 * hold no installed software, whatever their names say.
 */
export function isInstalledSoftware(abs: string, ctx: Ctx): boolean {
  if (isTempPath(abs)) return false
  return (
    isPublicSystemPath(abs) ||
    /^\/(?:opt|etc|Library)\//.test(abs) ||
    abs.startsWith(`${ctx.home === '/' ? '' : ctx.home}/.`) ||
    /\/(?:s?bin|shims|libexec|node_modules|site-packages|(?:mini|ana)conda\d?|miniforge\d?|Library\/(?:pnpm|Python|Android))(?:\/|$)/.test(
      abs,
    )
  )
}

export const SAFE_DEVICES = /^\/dev\/(?:null|stdout|stderr|stdin|tty|zero|random|urandom|fd\/\d+)$/

export function display(p: string, ctx: Ctx): string {
  let s = p
  if (isInside(p, ctx.cwd) && p !== ctx.cwd) s = posix.relative(ctx.cwd, p)
  else if (isInside(p, ctx.home) && ctx.home !== '/') s = `~${p.slice(ctx.home.length)}`
  return clipMiddle(scrub(s).text, 60)
}

/** The folder is the session's own or one above it, where agent settings and shell files would land. */
export function coversSession(dir: string, env: Env, st: State): boolean {
  const { ctx } = st
  const abs = resolvePath(dir, env.cwd, ctx)
  return abs !== null && (isInside(ctx.cwd, abs) || isInside(ctx.projectRoot, abs))
}
