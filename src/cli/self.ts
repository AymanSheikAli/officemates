import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** A program plus its leading arguments. */
export interface LaunchSpec {
  command: string
  args: string[]
}

/**
 * How generated configs start our MCP server and hook client. Bundled installs point at
 * dist/cli.mjs and dist/hook.mjs; a source checkout run through tsx re-runs the CLI entry.
 */
export interface InstallPlan {
  node: string
  bundled: boolean
  /** Starts `officemates mcp`. */
  mcp: LaunchSpec
  /** Starts the command-hook client for an event ('SessionStart', 'SessionEnd', 'listen', ...). */
  hook(event: string): LaunchSpec
  /** The CLI itself (for `daemon`, `join`, ...). */
  cli: LaunchSpec
  /** Absolute dist/hook.mjs when bundled. */
  hookScript?: string
  cliScript: string
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Where system-wide Node installs put a path that survives updates. */
const NODE_LINKS = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/home/linuxbrew/.linuxbrew/bin/node']

/**
 * The Node that runs this, by a path to write into settings. Homebrew's Node knows itself by a path with its
 * version in it, which the next `brew upgrade` deletes along with every hook that starts it.
 */
export function stableNode(execPath: string = process.execPath, links: string[] = NODE_LINKS): string {
  const real = realpathOr(execPath)
  return links.find((link) => existsSync(link) && realpathOr(link) === real) ?? execPath
}

/** The script this process runs (dist/cli.mjs, or src/cli/main.ts under tsx). */
export function entryScript(argv: string[] = process.argv): string {
  return realpathOr(argv[1] ?? '')
}

const LOADER_FLAGS = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader'])

/** A bare specifier (`tsx`) resolves against the child's cwd; pin it to the package we run from. */
function absoluteSpecifier(spec: string): string {
  if (spec.startsWith('.')) return resolve(spec)
  if (/^(\/|file:|data:|node:)/.test(spec)) return spec
  try {
    return import.meta.resolve(spec)
  } catch {
    return spec
  }
}

/**
 * Node flags worth passing on to a child that re-runs us (tsx loaders); inspector flags are dropped.
 * Loader specifiers become absolute because children (hooks, MCP servers) run in other directories.
 */
export function loaderArgs(execArgv: string[] = process.execArgv): string[] {
  const out: string[] = []
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i] as string
    if (arg.startsWith('--inspect') || arg.startsWith('--debug')) continue
    const eq = arg.indexOf('=')
    const flag = eq > 0 ? arg.slice(0, eq) : arg
    if (LOADER_FLAGS.has(flag)) {
      if (eq > 0) {
        out.push(`${flag}=${absoluteSpecifier(arg.slice(eq + 1))}`)
      } else if (i + 1 < execArgv.length) {
        out.push(arg, absoluteSpecifier(execArgv[++i] as string))
      } else {
        out.push(arg)
      }
      continue
    }
    out.push(arg)
  }
  return out
}

function parseSelfOverride(raw: string): LaunchSpec | undefined {
  try {
    const arr: unknown = JSON.parse(raw)
    if (Array.isArray(arr) && arr.length > 0 && arr.every((x) => typeof x === 'string')) {
      return { command: arr[0] as string, args: arr.slice(1) as string[] }
    }
  } catch {}
  return undefined
}

/**
 * How to run this CLI again in a child process (daemon auto-start, generated configs).
 * OFFICEMATES_SELF (a JSON array: command then args) overrides it, which tests use.
 */
export function selfLaunch(env: NodeJS.ProcessEnv = process.env): LaunchSpec {
  const override = env.OFFICEMATES_SELF ? parseSelfOverride(env.OFFICEMATES_SELF) : undefined
  if (override) return override
  return { command: process.execPath, args: [...loaderArgs(), entryScript()] }
}

/** Walks up from `start` to the officemates package root (source checkouts). */
export function packageRoot(start: string): string | undefined {
  let dir = dirname(start)
  for (let i = 0; i < 8; i++) {
    const pkg = join(dir, 'package.json')
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: unknown }
        if (parsed.name === 'officemates') return dir
      } catch {}
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return undefined
}

/**
 * Resolves the install plan. Order: explicit OFFICEMATES_CLI_PATH (a built cli.mjs), the running
 * bundle, the checkout's dist/ when it was built, else the source entry under the current loader.
 */
export function installPlan(env: NodeJS.ProcessEnv = process.env): InstallPlan {
  const node = env.OFFICEMATES_NODE || stableNode()
  const entry = entryScript()
  let cliScript: string | undefined = env.OFFICEMATES_CLI_PATH ? resolve(env.OFFICEMATES_CLI_PATH) : undefined
  if (!cliScript && /\.mjs$/.test(entry)) cliScript = entry
  if (!cliScript) {
    const root = packageRoot(entry)
    const built = root ? join(root, 'dist', 'cli.mjs') : undefined
    if (built && existsSync(built)) cliScript = built
  }
  if (cliScript) {
    const hookScript = env.OFFICEMATES_HOOK_PATH
      ? resolve(env.OFFICEMATES_HOOK_PATH)
      : join(dirname(cliScript), 'hook.mjs')
    return {
      node,
      bundled: true,
      cliScript,
      hookScript,
      cli: { command: node, args: [cliScript] },
      mcp: { command: node, args: [cliScript, 'mcp'] },
      hook: (event) => ({ command: node, args: [hookScript, event] }),
    }
  }
  // Source checkout without a build: re-run the entry through the same loader (slower, dev only).
  const self = selfLaunch(env)
  return {
    node: self.command,
    bundled: false,
    cliScript: entry,
    cli: self,
    mcp: { command: self.command, args: [...self.args, 'mcp'] },
    hook: (event) => ({ command: self.command, args: [...self.args, 'hook', event] }),
  }
}

/** Variables that tie a process to the agent session that launched it. */
export const SESSION_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_PID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_ENV_FILE',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
  'AI_AGENT',
] as const

/** A copy of env for long-lived children (the daemon, residents) that outlive the launching session. */
export function withoutSessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const key of SESSION_ENV_VARS) delete out[key]
  return out
}
