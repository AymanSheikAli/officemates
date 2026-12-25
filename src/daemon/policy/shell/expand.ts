// Turns parsed words into the words a command gets: braces, ~, variables with known values, the output of echo and
// printf in $(..), and splitting at IFS. What only the run can tell is marked (dyn, param) and never guessed.

import { posix } from 'node:path'
import { isSecretVarName } from '../files/secrets'
import { cloneEnv } from '../state'
import type { Ctx, Env, State, XWord } from '../types'
import { braceVariants } from './braces'
import { echoText, printfText } from './printed-text'
import type { Piece, RawWord, Redirect, Script } from './syntax'
import { blankWord } from './words'

function resolveVar(p: Extract<Piece, { k: 'var' }>, env: Env, ctx: Ctx): string | undefined {
  if (p.op) return undefined
  const n = p.name
  if (n === '@' || n === '*' || /^[1-9]\d*$/.test(n)) return ''
  if (n === '#' || n === '?') return '0'
  if (n === 'HOME') return ctx.home
  if (n === 'PWD') return env.cwd ?? undefined
  if (n === 'TMPDIR' || n === 'TMP' || n === 'TEMP') return '/tmp'
  if (n === 'IFS') return env.ifs === undefined ? ' ' : (env.ifs ?? undefined)
  if (n === 'USER' || n === 'LOGNAME') return posix.basename(ctx.home)
  return env.vars.get(n)
}

/** Output of `$(echo ..)` / `$(printf ..)` with literal arguments; undefined when not static. */
function staticOutput(script: Script, env: Env, st: State): string | undefined {
  if (script.pipelines.length !== 1) return undefined
  const node = script.pipelines[0]?.nodes
  if (node?.length !== 1 || node[0]?.t !== 'cmd' || node[0].redirects.length) return undefined
  const words = expandWords(node[0].words, cloneEnv(env), st)
  if (!words.length || words.some((w) => w.dyn || w.sub)) return undefined
  const name = posix.basename(words[0]?.text ?? '')
  const args = words.slice(1).map((w) => w.text)
  if (name === 'pwd' && !args.length) return env.cwd ?? undefined
  if (name === 'echo') return echoText(args).text
  return name === 'printf' ? printfText(args) : undefined
}

/** Splits like bash with a custom IFS: every IFS character separates fields (empty fields dropped). */
function ifsSplitter(ifs: string): RegExp {
  if (ifs === '') return /(?!)/
  const cls = [...new Set(ifs)].map((c) => c.replace(/[\\\]^-]/g, '\\$&')).join('')
  return new RegExp(`[${cls}]+`)
}

function expandOne(word: RawWord, env: Env, st: State, split = true): XWord[] {
  const out: XWord[] = []
  let cur = blankWord(word.raw)
  let quoted = false
  const appendSplit = (v: string) => {
    if (!split) {
      cur.text += v
      return
    }
    // After `IFS=...` the split points are the new separators; an unknown IFS means unknown words.
    if (env.ifs === null) {
      cur.dyn = true
      cur.text += v
      return
    }
    const parts = v.split(env.ifs === undefined ? /[ \t\n]+/ : ifsSplitter(env.ifs))
    parts.forEach((part, k) => {
      if (k > 0 && (cur.text || cur.dyn)) {
        out.push(cur)
        cur = { ...blankWord(word.raw), sub: cur.sub }
      }
      cur.text += part
    })
  }
  word.pieces.forEach((p, idx) => {
    if (p.k === 'lit') {
      let s = p.s
      if (p.q) quoted = true
      else {
        if (idx === 0 && s.startsWith('~')) {
          if (s === '~' || s.startsWith('~/')) s = st.ctx.home + s.slice(1)
          else if (/^~[A-Za-z0-9._-]+/.test(s)) s = posix.join(posix.dirname(st.ctx.home), s.slice(1))
        }
        if (/[*?]|\[[^\][]*\]/.test(s)) cur.glob = true
      }
      cur.text += s
    } else if (p.k === 'var' && /^(?:[@*]|[1-9]\d*)$/.test(p.name) && !p.op) {
      const all = p.name === '@' || p.name === '*'
      const values = all ? env.params : env.params && [env.params[Number(p.name) - 1] ?? blankWord('')]
      if (p.q) quoted = quoted || !all
      if (!values) cur.param = true
      values?.forEach((v, k) => {
        if (k > 0) {
          out.push(cur)
          cur = blankWord(word.raw)
        }
        if (v.dyn) cur.dyn = true
        if (v.param) cur.param = true
        if (p.q || v.dyn) cur.text += v.text
        else appendSplit(v.text)
      })
    } else if (p.k === 'var') {
      if (isSecretVarName(p.name)) cur.secretVars.push(p.name)
      const v = resolveVar(p, env, st.ctx)
      if (v === undefined) {
        cur.dyn = true
        cur.text += p.raw
        if (p.q) quoted = true
      } else if (p.q) {
        quoted = true
        cur.text += v
      } else appendSplit(v)
    } else if (p.k === 'sub') {
      cur.sub = true
      const v = staticOutput(p.script, env, st)
      if (v === undefined) {
        cur.dyn = true
        cur.text += p.raw
        if (p.q) quoted = true
      } else if (p.q) {
        quoted = true
        cur.text += v
      } else appendSplit(v.replace(/\n+$/, ''))
    } else if (p.k === 'arith' || p.k === 'glob') {
      cur.dyn = true
      if (p.k === 'glob') cur.glob = true
      cur.text += p.raw
    } else {
      cur.proc = true
      cur.sub = true
      cur.text += '/dev/fd/63'
    }
  })
  if (cur.text !== '' || quoted || cur.dyn || cur.param) out.push(cur)
  return out
}

export function expandWords(words: RawWord[], env: Env, st: State): XWord[] {
  const out: XWord[] = []
  for (const w of words) {
    const { words: variants, unknown } = braceVariants(w)
    for (const v of variants) {
      for (const x of expandOne(v, env, st)) out.push(unknown ? { ...x, dyn: true } : x)
    }
  }
  return out
}

/** The files a redirection names: zsh opens every word of `> {a,b}`. */
export function redirectTargets(r: Redirect, env: Env, st: State): XWord[] {
  if (!r.target) return []
  const { words: variants, unknown } = braceVariants(r.target)
  return variants.map((v) => {
    const w = joinWord(v, env, st)
    return unknown ? { ...w, dyn: true } : w
  })
}

/** Redirections of standard output (or everything) into a file. */
export const writesOutput = (r: Redirect) =>
  !!r.target && /^&?>>?$|^>&$/.test(r.op) && (r.fd === '' || r.fd === '1')
export const isDescriptor = (t: XWord) => /^(?:\d+-?|-)$/.test(t.text)

export function joinWord(word: RawWord, env: Env, st: State): XWord {
  const parts = expandOne(word, env, st, false)
  const first = parts[0]
  if (!first) return blankWord(word.raw)
  return first
}
