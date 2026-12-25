// Reads the command lines of shells and language interpreters: which part is code, which a module, which a script
// file. What the code does is reviewed in code/.

import { firstPositional } from '../shell/options'
import { setOf, wordSet } from '../text'
import type { XWord } from '../types'

interface ShellRun {
  code?: XWord
  /** Words after the -c code: $0, $1, .. */
  codeArgs?: XWord[]
  script?: XWord
  /** --rcfile / --init-file: a file the shell runs before anything else. */
  startup?: XWord
}

/** What a shell command line runs: -c code, a script file, or (neither) its standard input. */
export function shellInvocation(args: XWord[]): ShellRun {
  const run: ShellRun = {}
  let readsStdin = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (a === '--') return readsStdin ? run : { ...run, script: args[i + 1] }
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) {
      const j = firstPositional(args.slice(i + 1), setOf('-o', '-O', '+o', '+O'))
      const at = i + 1 + (args[i + 1 + j] ? j : 0)
      return { ...run, code: args[at], codeArgs: args.slice(at + 1) }
    }
    if (a === '--rcfile' || a === '--init-file') {
      run.startup = args[++i]
      continue
    }
    if (a === '-o' || a === '+o' || a === '-O' || a === '+O') {
      i++
      continue
    }
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) readsStdin = true
    if (/^[-+]./.test(a)) continue
    return readsStdin ? run : { ...run, script: args[i] }
  }
  return run
}

interface PythonRun {
  code?: XWord
  module?: string
  script?: XWord
  /** Arguments of the module or script. */
  rest: XWord[]
}

/** What a python command line runs: -c code, -m module or a script. Short options may be joined (-Im, -mfoo). */
export function pythonInvocation(args: XWord[]): PythonRun {
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const m = /^-([^-cmWXQ]*)([cmWXQ])([\s\S]*)$/.exec(w.text)
    if (m) {
      const value = m[3] ? { ...w, text: m[3] } : args[++i]
      if (m[2] === 'c') return value ? { code: value, rest: args.slice(i + 1) } : { rest: [] }
      if (m[2] === 'm') return { module: value?.text ?? '', rest: args.slice(i + 1) }
      continue
    }
    if (w.text.startsWith('-') && w.text !== '-') continue
    return { script: w, rest: args.slice(i + 1) }
  }
  return { rest: [] }
}

/** node options followed by a separate value. */
export const NODE_VALUE = wordSet(`
  -r --require --import --loader --experimental-loader -C --conditions --env-file --title --tsconfig --project
  -P
`)

export const NODE_EVAL = /^(?:-e|--eval|-p|--print|-pe)$|^--(?:eval|print)=/

interface ScriptLang {
  /** The option that carries code, with the code itself when it is glued on: -lane'..' */
  flag: RegExp
  /** Options followed by a separate value. */
  values: ReadonlySet<string>
  risky: RegExp
  label: string
}

const R_RISKY =
  /\b(?:system2?|shell)\s*\(|download\.file|\b(?:url|unlink|source)\s*\(|\binstall[._]\w+|\b(?:pak|remotes|renv|BiocManager)::/

export const SCRIPT_LANG: Record<string, ScriptLang> = {
  perl: {
    flag: /^-[acfglnpstuwTUWX0-9]*[eE]([\s\S]*)$/,
    values: setOf('-I'),
    risky:
      /\b(?:system|exec|qx|fork|socket|unlink|rmtree|kill)\b|IO::Socket|LWP|HTTP::Tiny|Net::|`|open\b[^;|]{0,200}\|/,
    label: 'Perl',
  },
  ruby: {
    flag: /^-[acglnpsvwSUW0-9]*e([\s\S]*)$/,
    values: setOf('-I', '-r', '-C', '-E'),
    risky:
      /\b(?:system|exec|spawn|fork|syscall)\b|IO\.popen|Process\.kill|Open3|bundler\/inline|Kernel\.|Net::HTTP|open-uri|URI\.open|Socket|FileUtils\.rm|File\.delete|%x|`/,
    label: 'Ruby',
  },
  php: {
    flag: /^(?:-[rBRE]|--(?:run|process-begin|process-code|process-end)$)([\s\S]*)$/,
    values: setOf('-d', '-c', '-z', '--define', '--php-ini'),
    risky:
      /\b(?:system|exec|shell_exec|passthru|proc_open|popen|pcntl_exec|posix_kill|curl_exec|fsockopen|unlink|rmdir|eval)\s*\(|file_get_contents\s*\(\s*['"]https?|`/,
    label: 'PHP',
  },
  lua: {
    flag: /^-e([\s\S]*)$/,
    values: setOf('-l'),
    risky: /\bos\.(?:execute|remove)|io\.popen|socket/,
    label: 'Lua',
  },
  r: { flag: /^-e()$/, values: setOf('-f', '-g', '-d'), risky: R_RISKY, label: 'R' },
  rscript: { flag: /^-e()$/, values: setOf(), risky: R_RISKY, label: 'R' },
}

/** The code given to an interpreter on its command line, glued to the option or in the next word. */
export function inlineCode(lang: ScriptLang, args: XWord[], at: number): XWord | undefined {
  const w = args[at]
  const glued = w && lang.flag.exec(w.text)?.[1]
  return glued ? { ...w, text: glued } : args[at + 1]
}

interface AwkCall {
  /** Program text on the command line. */
  programs: XWord[]
  /** Program files (-f). */
  files: string[]
  data: XWord[]
  /** gawk -i inplace: the data files are rewritten. */
  inPlace: boolean
}

export function awkInvocation(args: XWord[]): AwkCall {
  const call: AwkCall = { programs: [], files: [], data: [], inPlace: false }
  let i = 0
  for (; i < args.length; i++) {
    const w = args[i] as XWord
    if (w.text === '--') {
      i++
      break
    }
    // -v x=1, -vx=1, --assign=x=1, --assign x=1
    const m =
      /^-([vFfileE])([\s\S]*)$/.exec(w.text) ??
      /^--(assign|field-separator|file|include|load|source|exec)(?:=([\s\S]*))?$/.exec(w.text)
    if (!m) {
      if (w.text.startsWith('-') && w.text !== '-') continue
      break
    }
    const value = m[2] ? { ...w, text: m[2] } : args[++i]
    if (!value) break
    if (/^(?:e|source)$/.test(m[1] ?? '')) call.programs.push(value)
    else if (/^(?:f|file|E|exec)$/.test(m[1] ?? '')) call.files.push(value.text)
    else if (/^(?:i|include)$/.test(m[1] ?? '')) {
      if (/^inplace(?:\.awk)?$/.test(value.text)) call.inPlace = true
      else call.files.push(value.text)
    }
  }
  call.data = args.slice(i)
  const program = call.programs.length || call.files.length ? undefined : call.data.shift()
  if (program) call.programs.push(program)
  return call
}
