// The syntax tree of a shell command line, as shell/parse.ts builds it: a script is a list of pipelines, a
// pipeline a list of commands or groups, and a word a list of pieces that are quoted, expanded or run separately.

export type Piece =
  | { k: 'lit'; s: string; q: boolean }
  | { k: 'var'; name: string; op: string; q: boolean; raw: string; subs: Script[] }
  | { k: 'sub'; script: Script; q: boolean; raw: string }
  | { k: 'arith'; raw: string; subs: Script[] }
  | { k: 'proc'; script: Script; raw: string }
  /** A zsh file pattern in parentheses: a group `.en(v)` or qualifiers `*(.om)`. */
  | { k: 'glob'; body: string; raw: string }

export interface RawWord {
  pieces: Piece[]
  raw: string
}

export interface Redirect {
  fd: string
  op: string
  target?: RawWord
  heredoc?: { delim: string; strip: boolean; expand: boolean; body: string; subs: Script[] }
}

export interface SimpleCmd {
  t: 'cmd'
  words: RawWord[]
  redirects: Redirect[]
}

export interface Group {
  t: 'group'
  body: Script
  redirects: Redirect[]
}

export type ShellNode = SimpleCmd | Group

export interface Pipeline {
  nodes: ShellNode[]
}

export interface Script {
  pipelines: Pipeline[]
  malformed: boolean
  deep: boolean
  /** A list ends with `&`: that job keeps running after the call returns. */
  background: boolean
}
