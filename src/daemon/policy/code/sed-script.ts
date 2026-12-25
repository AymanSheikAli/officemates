// Reads a sed script and lists what it does beyond editing text: commands it runs and files it reads or writes. It
// gives no verdict.

interface SedEffects {
  runs: boolean
  reads: string[]
  writes: string[]
}

/**
 * What a sed script does beyond editing text: e runs a command, r and w name files. Null when a command is
 * unknown. BSD sed lets a [..] in a pattern hold the delimiter and GNU sed does not (`brackets`).
 */
export function sedEffects(s: string, brackets: boolean): SedEffects | null {
  const out: SedEffects = { runs: false, reads: [], writes: [] }
  let i = 0
  const skip = (chars: string) => {
    while (i < s.length && chars.includes(s[i] ?? '')) i++
  }
  const delimited = (end: string, pattern: boolean) => {
    for (; i < s.length && s[i] !== end; i++) {
      if (s[i] === '\\') i++
      else if (pattern && brackets && s[i] === '[') {
        const close = s.indexOf(']', i + (s[i + 1] === '^' ? 3 : 2))
        if (close > 0) i = close
      }
    }
    i++
  }
  const restOfLine = () => {
    const end = s.indexOf('\n', i)
    const text = s.slice(i, end < 0 ? s.length : end).trim()
    i = end < 0 ? s.length : end
    return text
  }
  const fileName = (into: string[]) => {
    const name = restOfLine()
    if (name) into.push(name)
  }
  while (true) {
    skip(' \t\r\n;{}')
    // addresses: 1,$ /re/I \cREc first~step !
    for (; i < s.length; skip('0123456789$,~+! \tIM')) {
      if (s[i] === '/') {
        i++
        delimited('/', true)
      } else if (s[i] === '\\') {
        i += 2
        delimited(s[i - 1] ?? '', true)
      } else if (!'0123456789$,~+! \t'.includes(s[i] ?? '')) break
    }
    const command = s[i++]
    if (command === undefined) return out
    if (command === '{' || command === '}' || command === ';' || command === '\n') continue
    if (command === 's' || command === 'y') {
      const end = s[i++] ?? ''
      delimited(end, command === 's')
      delimited(end, false)
      const flags = i
      skip('gpiImM0123456789e')
      if (s.slice(flags, i).includes('e')) out.runs = true
      if (s[i] === 'w') {
        i++
        fileName(out.writes)
      }
    } else if (command === 'e') {
      out.runs = true
      restOfLine()
    } else if (command === 'r' || command === 'R') fileName(out.reads)
    else if (command === 'w' || command === 'W') fileName(out.writes)
    else if ('aic'.includes(command)) {
      while (restOfLine().endsWith('\\') && i < s.length) i++
    } else if (':btT'.includes(command)) {
      while (i < s.length && s[i] !== ';' && s[i] !== '\n') i++ // label
    } else if ('#v'.includes(command)) restOfLine()
    else if (!'=dDgGhHlLnNpPqQxzF'.includes(command)) return null
  }
}
