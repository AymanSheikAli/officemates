import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const ROOT = resolve(__dirname, '../..')
export const CLI = join(ROOT, 'src/cli/main.ts')

/** Environment without anything from an agent session the tests may run in. */
export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(CLAUDE|OFFICEMATES_|AI_AGENT|CURSOR_|CODEX_)/.test(k) || k === 'CLAUDECODE') continue
    env[k] = v
  }
  env.NO_COLOR = '1'
  // Never start a real daemon from CLI tests unless a test opts in.
  env.OFFICEMATES_SELF = JSON.stringify([process.execPath, '-e', 'process.exit(1)'])
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

export interface CliRun {
  code: number | null
  stdout: string
  stderr: string
}

export function runCli(
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv
    cwd?: string
    input?: string
    timeoutMs?: number
    /** A built cli.mjs to run instead of the source (it starts much faster). */
    bundle?: string
  } = {},
): Promise<CliRun> {
  return new Promise((resolvePromise, reject) => {
    const program = opts.bundle ? [opts.bundle] : ['--import', 'tsx', CLI]
    const child = spawn(process.execPath, [...program, ...args], {
      cwd: opts.cwd ?? ROOT,
      env: opts.env ?? cleanEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString()
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString()
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`officemates ${args.join(' ')} timed out\n${stdout}\n${stderr}`))
    }, opts.timeoutMs ?? 30_000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    })
    child.stdin.end(opts.input ?? '')
  })
}

/**
 * A stand-in `claude` executable: keeps user-scope MCP servers in ~/.claude.json like the real one, records
 * its argv, cwd, selected env and (for `--settings=`/`--mcp-config=` files) their contents into
 * $FAKE_CLAUDE_LOG, then exits with $FAKE_CLAUDE_EXIT.
 */
export function writeFakeClaude(dir: string): string {
  const path = join(dir, 'claude')
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const files = {}
for (const a of args) {
  const m = /^--(settings|mcp-config)=(.*)$/.exec(a)
  if (m) { try { files[m[1]] = JSON.parse(fs.readFileSync(m[2], 'utf8')) } catch { files[m[1]] = null } }
}
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd(), files, home: process.env.OFFICEMATES_HOME }) + '\\n')
if (args[0] === 'mcp') {
  const path = require('node:path').join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, '.claude.json')
  const config = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : {}
  const servers = (config.mcpServers ??= {})
  const name = args[4]
  const [command, ...rest] = args.slice(args.indexOf('--') + 1)
  if ((args[1] === 'add') === (name in servers)) {
    console.error(args[1] === 'add' ? 'MCP server ' + name + ' already exists in user config' : 'No such server')
    process.exit(1)
  }
  if (args[1] === 'add') servers[name] = { type: 'stdio', command, args: rest }
  else delete servers[name]
  fs.writeFileSync(path, JSON.stringify(config))
}
process.exit(Number(process.env.FAKE_CLAUDE_EXIT || 0))
`,
  )
  chmodSync(path, 0o755)
  return path
}

export interface TestComputer {
  /** HOME of this pretend computer. */
  root: string
  /** ~/.officemates */
  home: string
  /** ~/.officemates-hub */
  hubData: string
  env: NodeJS.ProcessEnv
  /** What the browser was asked to open, one address per line. */
  opened(): string[]
}

/**
 * A computer of its own: a temp HOME, stand-ins for `claude` and the program that opens a browser, and real
 * hub and daemon processes.
 */
export function testComputer(root: string, extra: Record<string, string | undefined> = {}): TestComputer {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFakeClaude(bin)
  const opens = join(root, 'opened.log')
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$1" >> '${opens}'\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return {
    root,
    home: join(root, '.officemates'),
    hubData: join(root, '.officemates-hub'),
    env: cleanEnv({
      HOME: root,
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_CLAUDE_LOG: join(root, 'claude.log'),
      OFFICEMATES_SELF: undefined,
      SSH_CONNECTION: undefined,
      DISPLAY: ':0',
      ...extra,
    }),
    opened: () => (existsSync(opens) ? readFileSync(opens, 'utf8').trim().split('\n') : []),
  }
}
