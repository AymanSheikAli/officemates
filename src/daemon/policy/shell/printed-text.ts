// What echo, printf and cat <<EOF print, when that follows from their arguments alone. Used to follow text into a
// script (echo .. > x.sh), a pipe (echo .. | sh) or a word $(echo ..).

import type { CmdInfo, IO } from '../types'
import { decodeEscapes } from './escapes'
import { words } from './words'

/** The text echo prints for these arguments, and whether a line break follows it. */
export function echoText(args: string[]): { text: string; newline: boolean } {
  let escapes = false
  let newline = true
  let i = 0
  for (; /^-[neE]+$/.test(args[i] ?? ''); i++) {
    if (args[i]?.includes('e')) escapes = true
    if (args[i]?.includes('n')) newline = false
  }
  const text = args.slice(i).join(' ')
  return { text: escapes ? decodeEscapes(text, true) : text, newline }
}

/** The text printf prints: its format with the arguments filled in, or undefined without a format. */
export function printfText([format, ...args]: string[]): string | undefined {
  if (format === undefined) return undefined
  let k = 0
  return decodeEscapes(format).replace(/%(%|[-0-9.]*[sbdiqc])/g, (_m, spec: string) => {
    if (spec === '%') return '%'
    const value = args[k++] ?? ''
    return spec.endsWith('b') ? decodeEscapes(value, true) : value
  })
}

/** What a command prints when that follows from its arguments alone (echo, printf, cat <<EOF). */
export function knownOutput(info: CmdInfo, io: IO): string | undefined {
  if (info.args.some((a) => a.dyn || a.sub)) return undefined
  const args = words(info.args)
  if (info.name === 'echo') {
    const { text, newline } = echoText(args)
    return newline ? `${text}\n` : text
  }
  if (info.name === 'printf') return printfText(args)
  if ((info.name === 'cat' || info.name === 'tee') && io.stdinText !== undefined && !io.piped) {
    const files = info.name === 'cat' ? args.filter((a) => a !== '-') : []
    if (files.length === 0) return `${io.stdinText}\n`
  }
  return undefined
}
