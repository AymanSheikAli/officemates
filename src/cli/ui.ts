import { createInterface } from 'node:readline'

// Terminal output helpers for human-facing commands. `mcp` and `hook` never use these: their stdout
// belongs to a protocol.

const useColor = (stream: NodeJS.WriteStream): boolean =>
  stream.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== 'dumb'

function stylesFor(stream: () => NodeJS.WriteStream) {
  const wrap = (open: number, close: number) => (text: string) =>
    useColor(stream()) ? `\u001b[${open}m${text}\u001b[${close}m` : text
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    red: wrap(31, 39),
    cyan: wrap(36, 39),
  }
}

/** For text that goes to out(). */
export const style = stylesFor(() => process.stdout)
/** For text that goes to err(): one of the two can be a file while the other is a terminal. */
export const errStyle = stylesFor(() => process.stderr)

/**
 * `officemates up | head -1`: when nobody reads the output any more, the command still finishes what it is
 * doing, without the output.
 */
export function ignoreClosedPipes(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE') throw e
    })
  }
}

export function out(text = ''): void {
  process.stdout.write(`${text}\n`)
}

export function err(text = ''): void {
  process.stderr.write(`${text}\n`)
}

/** A failure the user can act on: printed without a stack trace. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly hint?: string,
  ) {
    super(message)
    this.name = 'CliError'
  }
}

/** Wrong arguments: exit code 2 and a pointer to the command's help. */
export class UsageError extends CliError {
  constructor(message: string, command?: string) {
    super(message, 2, `Run: officemates ${command ? `${command} ` : ''}--help`)
    this.name = 'UsageError'
  }
}

export function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

/** Reads one line from the terminal. Ctrl-C or the end of the input gives undefined. */
export async function ask(prompt: string): Promise<string | undefined> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await new Promise((resolve) => {
      rl.once('close', () => resolve(undefined))
      rl.question(prompt, (answer) => resolve(answer.trim()))
    })
  } finally {
    rl.close()
  }
}

/**
 * Asks a yes/no question on the terminal; Enter gives `byDefault`. Non-interactive sessions get `false`
 * without blocking, and so does somebody who closes the question instead of answering it.
 */
export async function confirm(question: string, byDefault = false): Promise<boolean> {
  if (!isInteractive()) return false
  const answer = await ask(`${question} ${byDefault ? '[Y/n]' : '[y/N]'} `)
  if (answer === undefined) {
    out()
    return false
  }
  return answer === '' ? byDefault : /^y(es)?$/i.test(answer)
}

/** Left-aligned columns, two spaces apart. */
export function table(rows: string[][]): string {
  const widths: number[] = []
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, visibleLength(cell))
    })
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) =>
          i === row.length - 1 ? cell : cell + ' '.repeat((widths[i] ?? 0) - visibleLength(cell)),
        )
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI color codes
const ANSI = /\u001b\[[0-9;]*m/g
function visibleLength(text: string): number {
  return text.replace(ANSI, '').length
}

export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

/** Shortens the home directory to ~ for display. */
export function tildify(path: string, home = process.env.HOME): string {
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
}
