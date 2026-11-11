import { type WriteStream, createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void
  info(msg: string, data?: Record<string, unknown>): void
  warn(msg: string, data?: Record<string, unknown>): void
  error(msg: string, data?: Record<string, unknown>): void
  child(name: string): Logger
}

export interface LoggerOptions {
  /** Append log lines to this file as well. */
  file?: string
  /** Defaults to env OFFICEMATES_LOG or 'info'. */
  level?: LogLevel
  /** Write to stderr (never stdout: stdout is reserved for MCP and hook protocols). Default true. */
  stderr?: boolean
}

function envLevel(): LogLevel {
  const v = process.env.OFFICEMATES_LOG
  return v === 'debug' || v === 'info' || v === 'warn' || v === 'error' ? v : 'info'
}

export function createLogger(name: string, opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? envLevel()
  const toStderr = opts.stderr ?? true
  let stream: WriteStream | undefined
  if (opts.file) {
    try {
      mkdirSync(dirname(opts.file), { recursive: true, mode: 0o700 })
      stream = createWriteStream(opts.file, { flags: 'a', mode: 0o600 })
      stream.on('error', () => {
        stream = undefined
      })
    } catch {
      stream = undefined
    }
  }
  const make = (scope: string): Logger => {
    const write = (lvl: LogLevel, msg: string, data?: Record<string, unknown>) => {
      if (ORDER[lvl] < ORDER[level]) return
      let extra = ''
      if (data && Object.keys(data).length > 0) {
        try {
          extra = ` ${JSON.stringify(data)}`
        } catch {
          extra = ' [unserializable]'
        }
      }
      const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} [${scope}] ${msg}${extra}\n`
      if (toStderr) process.stderr.write(line)
      stream?.write(line)
    }
    return {
      debug: (m, d) => write('debug', m, d),
      info: (m, d) => write('info', m, d),
      warn: (m, d) => write('warn', m, d),
      error: (m, d) => write('error', m, d),
      child: (sub) => make(`${scope}:${sub}`),
    }
  }
  return make(name)
}

/** A logger that drops everything (tests, hook client). */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
}
