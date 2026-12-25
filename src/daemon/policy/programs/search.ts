// Reads the command lines of grep, rg, jq and find: what is a pattern or filter, and what names files. It gives no
// verdict.

import type { XWord } from '../types'

/** rg options with a value that is neither a pattern nor a file. */
const RG_TEXT_VALUE =
  /^(?:type(?:-not|-add|-clear)?|replace|max-(?:depth|count|columns|filesize)|(?:after-|before-)?context|color|colors|sortr?|threads|encoding|engine)$/

/** What a grep-like command searches for, and where. Unknown options leave more words in `files`. */
export function grepOperands(name: string, args: XWord[]): { files: XWord[]; recursive: boolean } {
  const grep = /grep$/.test(name)
  const files: XWord[] = []
  let recursive = !grep
  let hasPattern = false
  let end = false
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const t = w.text
    if (end || !t.startsWith('-') || t === '-') files.push(w)
    else if (t === '--') end = true
    else if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      const key = eq > 0 ? t.slice(2, eq) : t.slice(2)
      const value = (): XWord | undefined => (eq > 0 ? { ...w, text: t.slice(eq + 1) } : args[++i])
      if (/^(?:dereference-)?recursive$/.test(key)) recursive = true
      else if (key === 'files' && !grep) hasPattern = true
      else if (name === 'rg' && RG_TEXT_VALUE.test(key)) value()
      else if (key === 'regexp') {
        value()
        hasPattern = true
      } else if (key === 'file') {
        const v = value()
        if (v) files.push(v)
        hasPattern = true
      } else if (/^i?glob$|^include$/.test(key)) {
        const v = value()
        if (v && !v.text.startsWith('!')) files.push(v)
      } else if (/^exclude(?:-dir|-from)?$/.test(key)) value()
    } else {
      for (let k = 1; k < t.length; k++) {
        const c = t[k] ?? ''
        if (grep && /[rR]/.test(c)) recursive = true
        if (name === 'rg' && /[tTrjMdE]/.test(c)) {
          if (k + 1 === t.length) i++
          break
        }
        if (!(c === 'e' || c === 'f' || (c === 'g' && !grep) || (/[ABCm]/.test(c) && k === t.length - 1)))
          continue
        if (/[ABCm]/.test(c)) {
          if (/^\d+$/.test(args[i + 1]?.text ?? '')) i++
          break
        }
        const v = k + 1 < t.length ? { ...w, text: t.slice(k + 1) } : args[++i]
        if (c !== 'g') hasPattern = true
        if (v && (c === 'f' || (c === 'g' && !v.text.startsWith('!')))) files.push(v)
        break
      }
    }
  }
  if (!hasPattern) {
    const first = files.findIndex((w) => args.includes(w))
    if (first >= 0) files.splice(first, 1)
  }
  return { files, recursive }
}

/** jq: the filter, and the words that name files (--arg and --args values are plain text). */
export function jqOperands(args: XWord[]): { filter?: XWord; files: XWord[] } {
  const files: XWord[] = []
  let filter: XWord | undefined
  let fromFile = false
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    if (/^--arg(?:json)?$/.test(w.text)) i += 2
    else if (/^--(?:slurpfile|rawfile)$/.test(w.text)) {
      const file = args[i + 2]
      if (file) files.push(file)
      i += 2
    } else if (/^--(?:indent|tab)$/.test(w.text)) {
      if (/^\d+$/.test(args[i + 1]?.text ?? '')) i++
    } else if (/^(?:-[a-zA-Z]*f|--from-file)$/.test(w.text)) fromFile = true
    else if (w.text.startsWith('-') && w.text !== '-') files.push(w)
    else if (!filter && !fromFile) filter = w
    else files.push(w)
  }
  return filter ? { filter, files } : { files }
}

/** Where find looks: its folders, and names or paths it must match (-name CLAUDE.md) as if they were files. */
export function findPlaces(args: XWord[]): { roots: XWord[]; matches: XWord[] } {
  let start = 0
  while (/^-(?:[HLPEXdsx]+|O\d|D)$/.test(args[start]?.text ?? '')) start += args[start]?.text === '-D' ? 2 : 1
  const rootEnd = args.findIndex((w, k) => k >= start && /^[-(!]/.test(w.text))
  const roots = args.slice(start, rootEnd < 0 ? args.length : rootEnd).filter((w) => w.text !== '-f')
  const matches = args
    .filter(
      (_, i) =>
        /^-i?(?:name|path|wholename)$/.test(args[i - 1]?.text ?? '') &&
        !/^(?:!|-not)$/.test(args[i - 2]?.text ?? ''),
    )
    .map((w) => ({ ...w, text: w.text.replace(/^\*+\/?/, './').replace(/\*/g, 'x') }))
  return { roots, matches }
}
