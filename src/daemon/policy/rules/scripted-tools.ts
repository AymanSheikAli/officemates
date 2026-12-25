// Rules for tools that take a small program or command lines as arguments: awk, sed, jq, make, editors, debuggers and
// runners such as concurrently.

import { awkProgram } from '../code/awk-program'
import { checkProgramFile, isStdinPath } from '../code/run-code'
import { sedEffects } from '../code/sed-script'
import { checkReadTarget, checkWriteTarget } from '../files/access'
import { programFiles } from '../programs/file-args'
import { awkInvocation } from '../programs/interpreters'
import { jqOperands } from '../programs/search'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord } from '../shell/words'
import { add } from '../state'
import { own, setOf, snippet, wordSet } from '../text'
import type { Call, IO, RuleTable, State, XWord } from '../types'

export const SCRIPTED_TOOL_RULES: RuleTable = [
  ['awk gawk mawk nawk', awkRules],
  ['make gmake just task go-task', taskRunnerRules],
  ['sed gsed', sedRules],
  ['jq gojq jaq', jqRules],
  ['concurrently', concurrentlyRules],
  ['nodemon', nodemonRules],
  ['ed ex vi vim nvim view gdb lldb expect', editorRules],
  ['hyperfine', hyperfineRules],
]

function taskRunnerRules({ name, args, a, env, st, io }: Call): void {
  for (const file of programFiles(args)) checkProgramFile(file, name, env, st, io)
  for (const [i, w] of args.entries())
    if (w.proc && /^(?:-f|--\w*file)$/.test(a[i - 1] ?? ''))
      add(st, `Runs code from a process substitution (${name})`)
  if (/make$/.test(name)) makeRules(name, a, st)
}

function jqRules({ name, args, st }: Call): void {
  const { filter } = jqOperands(args)
  if (filter && /(?<![.\w$])env\b|\$ENV\b|\$__prog_args\b/.test(filter.text))
    add(st, `Prints environment variables, which can contain secrets (${name})`)
}

function concurrentlyRules({ name, args, env, st }: Call): void {
  // Every word is a command line of its own.
  for (const w of parseFlags(args, setOf('-n', '--names', '-c', '--prefix-colors', '-p', '--prefix'))
    .positional)
    st.walker.shellText(w, env, st, name)
}

function nodemonRules({ name, args, a, env, st }: Call): void {
  args.forEach((w, i) => {
    if (/^(?:-x|--exec)$/.test(a[i - 1] ?? '')) st.walker.shellText(w, env, st, `${name} --exec`)
  })
}

function editorRules({ name, args, env, st, io }: Call): void {
  toolCommandRules(name, args, st, io)
  if (/^e[dx]$/.test(name))
    for (const t of parseFlags(args, setOf('-c', '-p')).positional) checkWriteTarget(t, env, st)
}

function hyperfineRules({ name, args, env, st }: Call): void {
  const f = parseFlags(args, HYPERFINE_VALUE)
  const setup = valuesOf(f, ...HYPERFINE_COMMANDS)
  for (const w of [...f.positional, ...setup.map(textWord)]) st.walker.shellText(w, env, st, name)
}

function awkRules({ name, args, env, st, io }: Call): void {
  const call = awkInvocation(args)
  for (const p of call.programs) {
    if (p.dyn) add(st, `Runs an awk program built at run time (${name})`)
    awkProgram(name, p.text, env, st)
  }
  for (const file of call.files) checkProgramFile(file, name, env, st, io)
  if (call.files.some(isStdinPath) && io.stdinText !== undefined) awkProgram(name, io.stdinText, env, st)
  if (call.inPlace) for (const t of call.data) checkWriteTarget(t, env, st)
}

function sedRules({ args, env, st, io }: Call): void {
  const f = parseFlags(args, setOf('-e', '-f', '--expression', '--file', '--line-length'))
  const scripts = valuesOf(f, 'e', 'expression')
  const files = [...f.positional]
  const inPlace = f.short.has('i') || f.short.has('I') || [...f.long].some((x) => /^in?(?:-|$)/.test(x))
  if (inPlace && files[0]?.text === '') files.shift()
  if (!scripts.length && !f.values.has('f') && !f.values.has('file')) {
    // GNU `sed -l 5 script file`: the number belongs to -l
    if (f.short.has('l') && /^\d+$/.test(files[0]?.text ?? '')) files.shift()
    const s = files.shift()
    if (s) scripts.push(s.text)
  }
  for (const file of valuesOf(f, 'f', 'file')) checkProgramFile(file, 'sed', env, st, io)
  if (f.values.has('f') && io.stdinText !== undefined) scripts.push(io.stdinText)
  for (const s of scripts) {
    const effects = sedEffects(s, false) ?? sedEffects(s, true)
    if (!effects) continue
    if (effects.runs) add(st, 'sed script can run shell commands')
    for (const file of effects.reads) checkReadTarget(textWord(file), env, st)
    for (const file of effects.writes) checkWriteTarget(textWord(file), env, st)
  }
  if (inPlace) for (const t of files) checkWriteTarget(t, env, st)
}

/** Makefile text and the shell of every recipe can be given on the command line. */
function makeRules(name: string, a: string[], st: State): void {
  if (a.some((x) => /^(?:-E|--eval(?:=|$))/.test(x)))
    add(st, `Runs makefile text given on the command line (${name} --eval)`)
  const shell = a.map((x) => /^(?:SHELL|\.SHELLFLAGS|MAKEFLAGS)\s*[:+?]*=(.*)$/.exec(x)).find((m) => m)
  if (shell && !/^(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:ba|z|da|k)?sh$/.test(shell[1] ?? ''))
    add(st, `Changes the shell that runs every recipe (${name} ${snippet(shell[0], 30)})`)
}

const HYPERFINE_COMMANDS = ['p', 'prepare', 's', 'setup', 'c', 'cleanup', 'C', 'conclude']
const HYPERFINE_VALUE = wordSet(`
  -p --prepare -s --setup -c --cleanup -C --conclude -w --warmup -m --min-runs -M --max-runs -r --runs -S --shell
  -u --time-unit -n --command-name --style --sort --output --input --reference --export-json --export-csv
  --export-markdown --export-asciidoc --export-orgmode
`)

interface ToolCommands {
  what: string
  /** The option that carries a command, with the command itself when it is glued on. */
  option: RegExp
  /** Commands of the tool that run another program. */
  runs: RegExp
}

const EDITOR_COMMANDS: ToolCommands = {
  what: 'an editor',
  option: /^(?:-c|--cmd(?:=|$)|\+)([\s\S]*)$/,
  // !cmd, %!cmd and `r !cmd`, but not the ! of wq!
  runs: /(?:^|[|:\s%.$\d,>'])!|\b(?:lua(?:do|file)?|py3?|python[3x]?|perl|ruby|so|source|term(?:inal)?)\s|\b(?:system(?:list)?|job_?start|termopen|libcall)\s*\(/,
}
const DEBUGGER_COMMANDS: ToolCommands = {
  what: 'a debugger',
  option:
    /^(?:-o|-O|--?(?:ex|iex|eval-command|init-eval-command|one-line|one-line-before-file)(?:=|$))([\s\S]*)$/,
  runs: /(?:^|\n)[ \t]*(?:!|(?:shell|make|platform|python|py|script|source|pipe)\b)/,
}

/** Editors, debuggers and expect have a command language that can start programs. */
const TOOL_COMMANDS: Record<string, ToolCommands> = {
  ed: EDITOR_COMMANDS,
  ex: EDITOR_COMMANDS,
  vi: EDITOR_COMMANDS,
  vim: EDITOR_COMMANDS,
  nvim: EDITOR_COMMANDS,
  view: EDITOR_COMMANDS,
  gdb: DEBUGGER_COMMANDS,
  lldb: DEBUGGER_COMMANDS,
  expect: { what: 'an expect script', option: /^-c([\s\S]*)$/, runs: /\b(?:spawn|exec|system|open)\b/ },
}

function toolCommandRules(name: string, args: XWord[], st: State, io: IO): void {
  const tool = own(TOOL_COMMANDS, name)
  if (!tool) return
  const commands = args.flatMap((w, i) => {
    const m = tool.option.exec(w.text)
    const code = m?.[1] ? { ...w, text: m[1] } : args[i + 1]
    return m && code ? [code] : []
  })
  if (io.stdinText !== undefined) commands.push(textWord(io.stdinText))
  if (commands.some((w) => w.dyn)) add(st, `Runs commands built at run time in ${tool.what} (${name})`)
  if (commands.some((w) => tool.runs.test(w.text)))
    add(st, `Starts other programs from ${tool.what} (${name})`)
  if (io.piped && name === 'ed')
    add(st, 'Runs editor commands from another command, which are not checked here (ed)')
}
