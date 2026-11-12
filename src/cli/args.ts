import { parseArgs } from 'node:util'
import { UsageError } from './ui'

export interface OptionSpec {
  type: 'string' | 'boolean'
  short?: string
  multiple?: boolean
}
export type OptionSpecs = Record<string, OptionSpec>

type ValueOf<S extends OptionSpec> = S['type'] extends 'boolean'
  ? S['multiple'] extends true
    ? boolean[]
    : boolean
  : S['multiple'] extends true
    ? string[]
    : string

export type ParsedValues<S extends OptionSpecs> = { [K in keyof S]?: ValueOf<S[K]> }

export interface Parsed<S extends OptionSpecs> {
  values: ParsedValues<S>
  positionals: string[]
  help: boolean
}

/**
 * Strict parsing with friendly errors. `--help`/`-h` is always accepted. `maxPositionals` guards
 * against typos like `officemates invite now`.
 */
export function parseCommandArgs<S extends OptionSpecs>(
  command: string,
  argv: string[],
  options: S,
  opts: { maxPositionals?: number; minPositionals?: number } = {},
): Parsed<S> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: argv,
      options: { ...options, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
      strict: true,
    })
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e))
      .replace(/^TypeError \[[A-Z_]+\]: /, '')
      .replace(/\. To specify a positional argument.*$/s, '.')
    throw new UsageError(message, command)
  }
  const { help, ...values } = parsed.values as Record<string, unknown>
  const positionals = parsed.positionals
  if (!help) {
    if (opts.maxPositionals !== undefined && positionals.length > opts.maxPositionals) {
      throw new UsageError(`unexpected argument '${positionals[opts.maxPositionals]}'`, command)
    }
    if (opts.minPositionals !== undefined && positionals.length < opts.minPositionals) {
      throw new UsageError('missing arguments', command)
    }
  }
  return { values: values as ParsedValues<S>, positionals, help: help === true }
}

export function intOption(
  command: string,
  name: string,
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`--${name} must be a whole number between ${min} and ${max}`, command)
  }
  return n
}

export function numberOption(
  command: string,
  name: string,
  raw: string | undefined,
  min: number,
): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min)
    throw new UsageError(`--${name} must be a number of at least ${min}`, command)
  return n
}
