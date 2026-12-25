// Types shared by the whole classifier: what goes in and comes out (ToolCall, ClassifyContext,
// Classification), and what the modules hand each other while they review a command (State, Env, XWord, IO, Call).
// No logic lives here.

import type { Script } from './shell/syntax'

export type ToolCategory = 'read' | 'write' | 'exec' | 'network' | 'officemates' | 'unknown'

export interface ClassifyContext {
  cwd: string
  /**
   * Git root of cwd, or cwd. Writes outside it are risky. A root at or above the home directory (a
   * session started in ~ or /) never makes the dot-files and Library folder under home part of the project.
   */
  projectRoot: string
  home: string
  /**
   * Files the agent wrote earlier in the same colleague-influenced turn (absolute paths), with their full
   * content when it is known. Running one of them is reviewed like the code it contains; running one whose
   * content is unknown is risky. While any of them is a project file, commands that run project code
   * (tests, builds, package scripts, interpreters) are risky too: they can load what was written.
   */
  written?: ReadonlyMap<string, string | null>
  /** Which packages the project has. Without it every package counts as one it does not have. */
  installed?: Installed
}

/** Where a package comes from. The same name is another package in each of them. */
export type Registry = 'npm' | 'pypi'

/** What the project has installed, seen from a folder in it. */
export interface Installed {
  version(registry: Registry, name: string, folder: string): string | undefined
  /** node_modules/.bin has a program of this name, so `npx x` runs that one and downloads nothing. */
  program(name: string, folder: string): boolean
}

export interface ToolCall {
  toolName: string
  /** Tool input fields as received (Bash: command; Edit/Write/Read: file_path; WebFetch: url; ...). */
  input: Record<string, unknown>
}

export interface Classification {
  /** Bash and other shells are 'read' only for commands that provably only read (see readOnlyArgv). */
  category: ToolCategory
  risky: boolean
  reasons: string[]
  /**
   * Set when the call brings private data into the conversation: secret files (inside the project too),
   * files outside the project, databases, fetched pages, environment variables, other MCP servers. Messages
   * the agent sends to colleagues later in the same turn may carry that data out. A phrase that follows
   * "after this turn", such as "reads secret file .env".
   */
  taint?: string
  /** Files this call writes (absolute paths), with the full content when it is known. */
  writes?: { path: string; content: string | null }[]
}

export interface Ctx {
  cwd: string
  projectRoot: string
  home: string
  /** projectRoot is the home directory or one of its ancestors (a session started in ~ or /). */
  homeRooted: boolean
  written: ReadonlyMap<string, string | null>
  installed: Installed
}

export interface State {
  ctx: Ctx
  walker: Walker
  reasons: string[]
  /** Nesting of re-parsed command strings (sh -c, eval, su -c, ...). */
  depth: number
  /** First private read (see Classification.taint). */
  taint?: string
  /** Files written by the call (path -> full content when known). */
  writes: Map<string, string | null>
  /**
   * Every command seen so far only reads (an allowlisted program with harmless options, no redirection to a
   * file, no substitution, no assignment). Anything not proven read-only clears it, so it fails closed.
   */
  readOnly: boolean
  /** The call starts work that keeps running after it returns (`&`, run_in_background, Monitor, tmux). */
  background: boolean
  /** Files the current command runs as a script whose known content checkRunsPath reviewed. */
  ran: Set<string>
  /** The command defines shell functions, whose bodies see other arguments than the rest. */
  functions?: boolean
  /** Scripts this review is inside of: their own content is under review already. */
  scripts: ReadonlySet<string>
}

export interface Env {
  /** null once a `cd` went somewhere we cannot know. */
  cwd: string | null
  vars: Map<string, string>
  /** Files written by a download earlier in the same command (curl -o x && sh x). */
  fetched: Set<string>
  /** Files written earlier in the same command, with their content when known (echo .. > x.sh && sh x.sh). */
  written: Map<string, string | null>
  /** Remotes named earlier in the same command (git remote add x, git fetch x), so `x/main` is known as remote. */
  remotes: Set<string>
  /** $1, $2, .. after `set -- a b` or for `sh -c '..' _ a b`; undefined when they are not known. */
  params?: XWord[]
  /**
   * Field separators after an `IFS=` assignment: undefined while IFS is the default, null when it was set
   * to something we cannot know.
   */
  ifs?: string | null
}

export interface XWord {
  text: string
  /** Part of the text is only known at run time. */
  dyn: boolean
  /** Contains an unquoted wildcard. */
  glob: boolean
  /** Built (partly) from command or process substitution. */
  sub: boolean
  /** A process substitution <(..) or >(..). */
  proc: boolean
  /** Holds "$@" or "$1" of a function or script whose arguments are not known here. */
  param?: boolean
  secretVars: string[]
  raw: string
}

export interface CmdInfo {
  name: string
  args: XWord[]
  /** Downloads content (curl, wget, ...). */
  downloads: boolean
  /** Decodes encoded content (base64 -d, xxd -r, ...). */
  decodes: boolean
}

export interface IO {
  /** stdin comes from the previous command in a pipeline. */
  piped: boolean
  prev: (CmdInfo | null)[]
  /** stdin is a here-doc or here-string with this text. */
  stdinText?: string
  /** stdin is redirected from a process substitution: `bash < <(curl ...)`. */
  stdinProc?: boolean
  fromXargs?: boolean
  /** stdin is redirected from this file: `sh < notes.txt`. */
  stdinFile?: string
  /** The command runs once per input item (xargs, parallel), with the items as arguments. */
  perItem?: { placeholder?: string }
}

/** 'shell', 'Python', 'JavaScript', a SCRIPT_LANG label ('Perl', 'Ruby', ...) or 'auto' (shebang/extension). */
export type RunLang = string

export interface Unwrapped {
  argv: XWord[]
  /** The program comes from the project's packages (npx x, poetry run x, bundle exec x). */
  packaged?: boolean
  env?: Env
  io?: IO
}

/** One command as the wrappers in commands/wrappers.ts see it. */
export interface WrapperCall {
  name: string
  args: XWord[]
  env: Env
  st: State
  io: IO
}

/**
 * The command walker (commands/walk.ts) as the rules see it. A rule hands it the commands it finds inside its
 * own: the code of `sh -c`, the command after `find -exec`. Rules reach it through State, because the walker
 * itself imports the rules.
 */
export interface Walker {
  /** Reviews one command, given as its words. */
  argv(argv: XWord[], env: Env, st: State, io: IO): CmdInfo | null
  /** Reviews a parsed script. `inherited`: the commands that write to its standard input, null when none do. */
  script(script: Script, env: Env, st: State, inherited: (CmdInfo | null)[] | null): void
  /** Reviews command text. `via` says in the reason where it was found, `params` are its $1, $2, .. */
  shellText(code: XWord | undefined, env: Env, st: State, via: string, params?: XWord[]): void
}

/** One command, as the rule for its program gets it. */
export interface Call {
  /** Name of the program, as commandName gives it. */
  name: string
  args: XWord[]
  /** The text of each argument. */
  a: string[]
  env: Env
  st: State
  io: IO
  /** What later commands in the pipeline need to know. A rule may set `downloads`. */
  info: CmdInfo
}

export type Rule = (call: Call) => void
/** Programs (names separated by spaces, or a shared list) and the rule for them. */
export type RuleTable = readonly (readonly [programs: string | ReadonlySet<string>, rule: Rule])[]
