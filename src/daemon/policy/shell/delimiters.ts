// Finds where a quoted or bracketed part of shell text ends: $(..), ${..}, backticks and $((..)). It returns
// positions only and knows nothing about what the text means.

/** True for the keyword `case` at `i`, where a command may start. */
const startsCase = (s: string, from: number, i: number) =>
  /^case\s/.test(s.slice(i, i + 5)) &&
  /(?:^|[;&|({\n]|\b(?:do|then|else))[ \t]*$/.test(
    `${i - from > 12 ? 'x' : ''}${s.slice(Math.max(from, i - 12), i)}`,
  )

/** Index of the `)` closing a `(` whose body starts at `from`, or -1. */
export function findClose(s: string, from: number): number {
  let depth = 1
  // Depths at which a `case` is open: the `)` after one of its patterns closes nothing.
  const cases: number[] = []
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === 'c' && s.startsWith('case', i) && startsCase(s, from, i)) {
      cases.push(depth)
      i += 3
    } else if (c === 'e' && cases.length && /^esac(?!\w)/.test(s.slice(i, i + 5))) cases.pop()
    else if (c === ')' && cases[cases.length - 1] === depth) continue
    else if (c === "'") {
      const e = s.indexOf("'", i + 1)
      if (e < 0) return -1
      i = e
    } else if (c === '"' || c === '`') {
      let j = i + 1
      while (j < s.length && s[j] !== c) j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) return -1
      i = j
    } else if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function findCloseBrace(s: string, from: number): number {
  let depth = 1
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < s.length && s[j] !== c) j += c === '"' && s[j] === '\\' ? 2 : 1
      if (j >= s.length) return -1
      i = j
    } else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function findBacktick(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '`') return i
  }
  return -1
}

/** `$((..))` is arithmetic only when its inner parentheses pair up; `$((a);(b))` runs commands. */
export const isArithmetic = (s: string, open: number, close: number) =>
  s[open] === '(' && s[close - 1] === ')' && findClose(s, open + 1) === close - 1

export const unescapeBackticks = (s: string) => s.replace(/\\([\\`$])/g, '$1')
