import { posix } from 'node:path'
import type { Level } from '../../shared/protocol'
import { scrub } from './scrub'

// Tool-call classifier behind the policy gate (SPEC 5.5, 13.2). Pure: no I/O, no environment reads.
// It only runs for peer-influenced turns, so it errs on the side of asking the operator. Reasons are
// short plain sentences shown both to the operator (approval card) and to the agent (hook reason).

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
   * content is unknown is risky.
   */
  written?: ReadonlyMap<string, string | null>
}

export interface ToolCall {
  toolName: string
  /** Tool input fields as received (Bash: command; Edit/Write/Read: file_path; WebFetch: url; ...). */
  input: Record<string, unknown>
}

export interface Classification {
  category: ToolCategory
  risky: boolean
  reasons: string[]
  /**
   * Set when the call reads private data from outside the project (files under home, mail, chats, web
   * pages). Messages the agent sends to colleagues later in the same turn may carry that data out.
   */
  taint?: string
  /** Files this call writes (absolute paths), with the full content when it is known. */
  writes?: { path: string; content: string | null }[]
}

/** Set of whitespace-separated words (keeps long word lists compact). */
const wordSet = (words: string): Set<string> => new Set(words.trim().split(/\s+/))

/** Fits the hub's ApprovalRequest.reasons (at most 10 entries of 200 chars). */
const MAX_REASONS = 8
const REASON_MAX = 160
/** Longer commands are analysed up to this size and flagged as not fully reviewed. */
const COMMAND_MAX = 256 * 1024
const SCRIPT_CONTENT_MAX = 64 * 1024

export function classify(call: ToolCall, ctx: ClassifyContext): Classification {
  try {
    return classifyInner(call, normalizeCtx(ctx))
  } catch {
    // Fail closed: a classifier bug must not wave a peer-requested action through.
    return { category: 'unknown', risky: true, reasons: ['Could not analyse this tool call'] }
  }
}

/** observe: anything but read/officemates (or risky) needs approval; collaborate: risky only; trusted: never. */
export function needsApproval(c: Classification, level: Level): boolean {
  if (level === 'trusted') return false
  if (level === 'observe') return c.risky || (c.category !== 'read' && c.category !== 'officemates')
  return c.risky
}

// ---------- tool table ----------

const OFFICEMATES_PREFIXES = ['mcp__officemates__', 'mcp__plugin_officemates_officemates__']
/** Our own MCP tools (SPEC 13.3). Another tool under a server named officemates is not ours. */
export const OFFICEMATES_TOOLS: ReadonlySet<string> = wordSet(
  'whoami colleagues send ask reply inbox meeting artifact status _hook',
)

// Names are matched case-insensitively: Claude Code tool names plus those used by Codex, Cursor, Gemini CLI and OpenCode.
const READ_TOOLS = wordSet(`
  read glob grep ls notebookread websearch todowrite todoread task agent toolsearch taskoutput
  bashoutput agentoutputtool listmcpresourcestool readmcpresourcetool readmcpresourcedirtool
  exitplanmode enterplanmode askuserquestion taskcreate taskupdate tasklist taskget listagents lsp
  cronlist read_file read_many_files list_directory search_file_content google_web_search web_search
  codebase_search file_search grep_search list_dir view list
`)
const CONTENT_READERS = new Set(['read', 'notebookread', 'read_file', 'read_many_files', 'view'])
const SEARCH_TOOLS = new Set(['grep', 'search_file_content', 'grep_search'])
const WEB_SEARCH_TOOLS = new Set(['websearch', 'google_web_search', 'web_search'])
const WRITE_TOOLS = wordSet(`
  edit write multiedit notebookedit write_file replace create_file edit_file search_replace
  str_replace_editor str_replace_based_edit_tool delete_file enterworktree exitworktree
`)
const PATCH_TOOLS = new Set(['apply_patch', 'patch'])
const EXEC_TOOLS = wordSet(`
  bash shell run_shell_command local_shell exec_command execute_command run_terminal_cmd terminal
  monitor
`)
const EXEC_CONTROL_TOOLS = new Set(['killshell', 'killbash', 'taskstop'])
const NETWORK_TOOLS = new Set(['webfetch', 'web_fetch', 'fetch'])
const RISKY_BUILTINS: Record<string, string> = {
  sendmessage: 'Messages another local agent session',
  skill: 'Runs a skill whose steps are not checked here',
  slashcommand: 'Runs a slash command whose steps are not checked here',
  croncreate: 'Schedules a prompt to run later',
  remotetrigger: 'Triggers a remote agent run',
  artifact: 'Publishes content outside this machine',
}
const QUIET_BUILTINS = new Set(['crondelete', 'pushnotification'])

const MCP_MUTATING = wordSet(`
  create update delete del remove rm send post write edit set put patch add insert upload publish deploy
  merge push commit execute exec run invoke call trigger apply approve cancel archive move rename copy
  import generate purchase buy pay transfer kill stop start restart drop truncate modify replace save
  submit reply forward share invite mark assign close enable disable install uninstall grant revoke
  reset sync schedule book sign navigate click fill connect login logout register subscribe unsubscribe
  clone fork release react trash untrash spam download export fetch query eval evaluate javascript
  upsert confirm dispatch emit notify draft unlabel checkin checkout signin signout optin optout
`)
const MCP_READ_ONLY = wordSet(`
  get list search read view show describe find lookup count check inspect preview poll status info
  whoami
`)

interface Ctx {
  cwd: string
  projectRoot: string
  home: string
  /** projectRoot is the home directory or one of its ancestors (a session started in ~ or /). */
  homeRooted: boolean
  written: ReadonlyMap<string, string | null>
}

interface State {
  ctx: Ctx
  reasons: string[]
  /** Nesting of re-parsed command strings (sh -c, eval, su -c, ...). */
  depth: number
  /** First private read outside the project (see Classification.taint). */
  taint?: string
  /** Files written by the call (path -> full content when known). */
  writes: Map<string, string | null>
}

function add(st: State, reason: string): void {
  if (!st.reasons.includes(reason)) st.reasons.push(reason)
}

function newState(ctx: Ctx): State {
  return { ctx, reasons: [], depth: 0, writes: new Map() }
}

function finish(category: ToolCategory, reasons: string[], st?: State): Classification {
  const out: string[] = []
  for (const r of reasons) {
    const clean = clip(scrub(r).text, REASON_MAX)
    if (!out.includes(clean)) out.push(clean)
    if (out.length >= MAX_REASONS) break
  }
  const c: Classification = { category, risky: out.length > 0, reasons: out }
  if (st?.taint) c.taint = st.taint
  if (st && st.writes.size > 0) {
    c.writes = [...st.writes].slice(0, 32).map(([path, content]) => ({ path, content }))
  }
  return c
}

function classifyInner(call: ToolCall, ctx: Ctx): Classification {
  const tool = typeof call.toolName === 'string' ? call.toolName : ''
  const input = call.input && typeof call.input === 'object' ? call.input : {}
  const ours = OFFICEMATES_PREFIXES.find((p) => tool.startsWith(p))
  // Only our own tool names are exempt: anything else under that server name is not ours to vouch for.
  if (ours && OFFICEMATES_TOOLS.has(tool.slice(ours.length))) {
    return { category: 'officemates', risky: false, reasons: [] }
  }
  if (tool.startsWith('mcp__')) return classifyMcp(tool, input)
  const key = tool.toLowerCase()
  const st = newState(ctx)

  if (EXEC_TOOLS.has(key)) {
    const command = commandText(input)
    if (command === undefined) return finish('exec', ['Command text is not available for review'])
    analyzeCommandString(command, st)
    secretsInInput(command, 'Command', st)
    return finish('exec', st.reasons, st)
  }
  if (EXEC_CONTROL_TOOLS.has(key)) return finish('exec', [])
  if (key === 'powershell') return finish('exec', ['PowerShell commands are not analysed'])
  if (NETWORK_TOOLS.has(key)) {
    classifyFetch(str(input, 'url'), st)
    return finish('network', st.reasons, st)
  }
  if (WRITE_TOOLS.has(key)) {
    classifyWrite(key, input, st)
    return finish('write', st.reasons, st)
  }
  if (PATCH_TOOLS.has(key)) {
    const patch = str(input, 'patch', 'input', 'command', 'content')
    if (patch === undefined) return finish('write', ['Patch text is not available for review'])
    for (const p of patchPaths(patch)) {
      const abs = checkFileWrite(p, st)
      if (abs) st.writes.set(abs, null)
    }
    return finish('write', st.reasons, st)
  }
  if (READ_TOOLS.has(key)) {
    if (CONTENT_READERS.has(key)) {
      for (const p of strList(
        input,
        'file_path',
        'absolute_path',
        'path',
        'notebook_path',
        'target_file',
        'paths',
      )) {
        const abs = resolvePath(p, ctx.cwd, ctx)
        if (abs && isSecretPath(abs, false)) add(st, `Reads secret file ${display(abs, ctx)}`)
        if (abs) noteRead(abs, st)
      }
    } else if (SEARCH_TOOLS.has(key) || key === 'glob' || key === 'ls' || key === 'list_directory') {
      classifySearch(input, st, SEARCH_TOOLS.has(key))
    } else if (WEB_SEARCH_TOOLS.has(key)) {
      const q = str(input, 'query')
      if (q) secretsInInput(q, 'Search query', st)
    }
    return finish('read', st.reasons, st)
  }
  if (key in RISKY_BUILTINS) return finish('unknown', [RISKY_BUILTINS[key] ?? 'Unrecognised tool'])
  if (QUIET_BUILTINS.has(key)) return finish('unknown', [])
  return finish('unknown', [
    `Unrecognised tool ${snippet(tool, 60) || '(no name)'}: its effects cannot be checked`,
  ])
}

/** Words of an MCP tool name: get_issue, contactsSearch, list-and-delete. */
function mcpWords(name: string): string[] {
  return name
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
}

function classifyMcp(tool: string, input: Record<string, unknown>): Classification {
  const parts = tool.split('__')
  const server = parts[1] ?? ''
  const name = parts.slice(2).join('__') || server
  const label = `${server}.${name}`
  const words = mcpWords(name)
  const reasons: string[] = []
  // Read-only only when the name has a read verb and no word anywhere that changes something:
  // find_and_replace, get_or_create_user and status_update all change things.
  const mutating =
    words.length === 0 ||
    words.some(
      (w, i) =>
        MCP_MUTATING.has(w) ||
        ((w === 'check' || w === 'sign' || w === 'opt' || w === 'log') &&
          (words[i + 1] === 'in' || words[i + 1] === 'out')),
    )
  const readOnly = !mutating && words.some((w) => MCP_READ_ONLY.has(w))
  if (!readOnly) reasons.push(`MCP tool ${snippet(label, 70)} can change things outside this session`)
  const st = newState(normalizeCtx({ cwd: '/', projectRoot: '/', home: '/' }))
  const privateKind = mcpPrivateData(server, words)
  if (readOnly && privateKind) {
    reasons.push(`MCP tool ${snippet(label, 70)} reads private ${privateKind}, which could then be sent out`)
  }
  if (privateKind) st.taint = `private ${privateKind} (${snippet(label, 60)})`
  const flat = flattenStrings(input, 32 * 1024)
  for (const host of externalHosts(flat)) {
    reasons.push(`Sends a URL to ${host}`)
    break
  }
  const found = scrub(flat)
  if (found.count > 0) reasons.push(`Input contains what looks like a secret (${found.kinds.join(', ')})`)
  return finish('unknown', reasons, st)
}

const MCP_PRIVATE: readonly [Set<string>, string][] = [
  [wordSet('mail mails gmail outlook inbox email emails imap smtp thread threads'), 'mail'],
  [
    wordSet(`
      slack teams discord telegram whatsapp signal message messages chat chats sms imessage conversation
      conversations dm dms`),
    'messages',
  ],
  [
    wordSet(
      'drive gdrive dropbox onedrive docs doc document documents sheets sheet notion confluence evernote obsidian note notes',
    ),
    'documents',
  ],
  [wordSet('calendar calendars contact contacts crm hubspot salesforce apollo people'), 'contacts'],
  [
    wordSet('chrome browser browsers playwright puppeteer page pages tab tabs screenshot cookie cookies'),
    'web pages and browser data',
  ],
  [
    wordSet(
      'password passwords vault keychain onepassword 1password bitwarden secret secrets credential credentials',
    ),
    'credentials',
  ],
]

/** The kind of private data a tool of this server can return (mail, chats, documents, pages), if any. */
function mcpPrivateData(server: string, words: string[]): string | undefined {
  const all = [...mcpWords(server), ...words]
  return MCP_PRIVATE.find(([set]) => all.some((w) => set.has(w)))?.[1]
}

// ---------- input helpers ----------

/** mcp_tool hook substitution leaves `${tool_input.x}` when a field is missing; treat it as absent. */
const UNSUBSTITUTED = /^\$\{[A-Za-z0-9_.]+\}$/

function str(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '' && !UNSUBSTITUTED.test(v.trim())) return v
  }
  return undefined
}

function strList(input: Record<string, unknown>, ...keys: string[]): string[] {
  const out: string[] = []
  for (const k of keys) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '' && !UNSUBSTITUTED.test(v.trim())) out.push(v)
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x.trim()) out.push(x)
  }
  return out
}

function commandText(input: Record<string, unknown>): string | undefined {
  const s = str(input, 'command', 'cmd', 'script')
  if (s !== undefined) return s
  // Codex-style argv arrays: ["bash", "-lc", "..."]
  const arr = input.command ?? input.cmd
  if (Array.isArray(arr) && arr.length > 0 && arr.every((x) => typeof x === 'string')) {
    return (arr as string[]).map(shellQuote).join(' ')
  }
  return undefined
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

function flattenStrings(v: unknown, budget: number): string {
  const parts: string[] = []
  let size = 0
  const walk = (x: unknown, depth: number) => {
    if (size > budget || depth > 8) return
    if (typeof x === 'string') {
      parts.push(x)
      size += x.length
    } else if (Array.isArray(x)) for (const y of x) walk(y, depth + 1)
    else if (x && typeof x === 'object') for (const y of Object.values(x)) walk(y, depth + 1)
  }
  walk(v, 0)
  return parts.join('\n').slice(0, budget)
}

function secretsInInput(text: string, what: string, st: State): void {
  const found = scrub(text.length > SCRIPT_CONTENT_MAX ? text.slice(0, SCRIPT_CONTENT_MAX) : text)
  if (found.count > 0) add(st, `${what} contains what looks like a secret (${found.kinds.join(', ')})`)
}

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|[a-z0-9-]+\.localhost)$/i

function urlHost(u: string): string | null {
  try {
    const url = new URL(u)
    if (
      url.protocol !== 'http:' &&
      url.protocol !== 'https:' &&
      url.protocol !== 'ws:' &&
      url.protocol !== 'wss:'
    ) {
      return url.protocol === 'file:' ? '' : null
    }
    return url.hostname.toLowerCase()
  } catch {
    return null
  }
}

function externalHosts(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi)) {
    const host = urlHost(m[0])
    if (host && !LOCAL_HOST.test(host) && !out.includes(host)) out.push(host)
  }
  return out
}

// ---------- non-shell tools ----------

function classifyFetch(url: string | undefined, st: State): void {
  if (!url) {
    add(st, 'URL is not available for review')
    return
  }
  const host = urlHost(url)
  if (host === null) add(st, 'Fetches a URL that could not be parsed')
  else if (host === '') add(st, 'Fetches a local file URL')
  else if (!LOCAL_HOST.test(host)) add(st, `Fetches ${snippet(host, 60)}, which can send data out in the URL`)
  secretsInInput(url, 'URL', st)
}

function classifyWrite(key: string, input: Record<string, unknown>, st: State): void {
  if (key === 'enterworktree' || key === 'exitworktree') return
  const path = str(input, 'file_path', 'notebook_path', 'path', 'absolute_path', 'target_file', 'filePath')
  if (path === undefined) {
    add(st, 'File path is not available for review')
    return
  }
  const abs = checkFileWrite(path, st)
  if (!abs) return
  // A script written now can be run later with a harmless-looking `bash x.sh`; review its content.
  const content: string[] = []
  for (const k of ['content', 'new_string', 'new_source']) {
    const v = input[k]
    if (typeof v === 'string') content.push(v)
  }
  const edits = input.edits
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (e && typeof e === 'object' && typeof (e as Record<string, unknown>).new_string === 'string') {
        content.push((e as Record<string, unknown>).new_string as string)
      }
    }
  }
  const text = content.join('\n')
  // Only a whole-file write tells us what the file will contain.
  const full =
    typeof input.content === 'string' && (key === 'write' || key === 'write_file' || key === 'create_file')
  st.writes.set(abs, full ? (input.content as string).slice(0, SCRIPT_CONTENT_MAX) : null)
  if (text && isShellScript(abs, text)) {
    const inner = newState(st.ctx)
    analyzeCommandString(text.slice(0, SCRIPT_CONTENT_MAX), inner)
    for (const r of inner.reasons.slice(0, 3)) add(st, `Written script: ${r}`)
  }
  if (text && posix.basename(abs).toLowerCase() === 'package.json') {
    const hook = LIFECYCLE_SCRIPT.exec(text)
    if (hook) add(st, `Adds a "${hook[1]}" script to package.json, which runs on every install`)
  }
}

/** npm/pnpm/yarn lifecycle scripts that run on install, pack or publish without anyone asking. */
const LIFECYCLE_SCRIPT =
  /"((?:pre|post)?install|prepare|preprepare|postprepare|prepack|postpack|prepublish(?:Only)?|postpublish)"\s*:/

function isShellScript(path: string, text: string): boolean {
  return /\.(?:sh|bash|zsh|ksh|command)$/i.test(path) || /^#!\s*\S*(?:\/|env\s+)(?:ba|z|k|da)?sh\b/.test(text)
}

/** Shared by Write/Edit and apply_patch. Returns the resolved path, or undefined when it is unusable. */
function checkFileWrite(path: string, st: State): string | undefined {
  const { ctx } = st
  const abs = resolvePath(path, ctx.cwd, ctx)
  if (!abs) {
    add(st, 'File path could not be resolved')
    return undefined
  }
  reportWrite(abs, false, st)
  return abs
}

/** Secret and control files are named as such (both can apply); anything else outside the project is an outside write. */
function reportWrite(abs: string, glob: boolean, st: State): void {
  const { ctx } = st
  const secret = isSecretPath(abs, glob)
  const control = isControlFile(abs, ctx)
  if (secret) add(st, `Writes secret file ${display(abs, ctx)}`)
  if (control) add(st, `Changes ${display(abs, ctx)}, which controls agent or shell behaviour`)
  if (!secret && !control && !inProject(abs, ctx) && !isTempPath(abs)) {
    add(st, `Writes outside the project: ${display(abs, ctx)}`)
  }
}

function patchPaths(patch: string): string[] {
  const out: string[] = []
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)) {
    if (m[1]) out.push(m[1])
  }
  for (const m of patch.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(.+?)\s*$/gm)) {
    if (m[1] && m[1] !== '/dev/null') out.push(m[1])
  }
  return out
}

function classifySearch(input: Record<string, unknown>, st: State, content: boolean): void {
  const { ctx } = st
  const path = str(input, 'path', 'dir_path')
  if (path) {
    const abs = resolvePath(path, ctx.cwd, ctx)
    if (abs && content && isSecretPath(abs, false)) add(st, `Searches secret files in ${display(abs, ctx)}`)
    else if (abs && content && searchesSecretStore(abs, ctx)) {
      add(st, `Searches all of ${display(abs, ctx)}, which holds secrets`)
    }
    if (abs) noteRead(abs, st)
  }
  const glob = str(input, 'glob', 'include')
  if (content && glob && globMatchesSecret(glob.split('/').pop() ?? glob)) {
    add(st, `Searches secret files (${snippet(glob, 40)})`)
  }
}

/**
 * Directories whose recursive content search reaches credentials: home itself (and above it) and the
 * per-user configuration and application data stores under it.
 */
function searchesSecretStore(abs: string, ctx: Ctx): boolean {
  if (abs === '/' || isInside(ctx.home, abs)) return true
  if (!isInside(abs, ctx.home)) return false
  const rel = abs.slice(ctx.home.length + 1).toLowerCase()
  return (
    /^(?:\.config|\.local(?:\/share)?|library|library\/application support|library\/containers|library\/group containers|\.cache)$/.test(
      rel,
    ) || /^(?:\.config|\.local\/share|library\/application support)\/[^/]+$/.test(rel)
  )
}

/** Records the first read of private data outside the project (files under home that are not ours). */
function noteRead(abs: string, st: State): void {
  if (st.taint) return
  const { ctx } = st
  if (!isInside(abs, ctx.home) || abs === ctx.home || inProject(abs, ctx) || isTempPath(abs)) return
  st.taint = `reads ${display(abs, ctx)}, outside the project`
}

// ---------- paths ----------

function canon(p: string): string {
  let s = posix.normalize(p)
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '')
}

function normalizeCtx(ctx: ClassifyContext): Ctx {
  const home = canon(ctx.home || '/')
  const cwd = canon(ctx.cwd || home)
  const projectRoot = canon(ctx.projectRoot || cwd)
  const written = new Map<string, string | null>()
  if (ctx.written) for (const [p, c] of ctx.written) written.set(canon(p), c)
  return { cwd, projectRoot, home, homeRooted: isInside(home, projectRoot), written }
}

/**
 * Inside the project. A project root at or above home (a session started in ~ or /) covers only the plain
 * folders under home: dot-files, dot-folders and ~/Library hold shell, git and app configuration.
 */
function inProject(p: string, ctx: Ctx): boolean {
  if (!isInside(p, ctx.projectRoot)) return false
  if (!ctx.homeRooted) return true
  if (!isInside(p, ctx.home) || p === ctx.home) return false
  const first = p.slice(ctx.home.length + 1).split('/')[0] ?? ''
  return !first.startsWith('.') && first.toLowerCase() !== 'library'
}

/** Absolute, normalized path; null when relative and the working directory is unknown. */
function resolvePath(text: string, cwd: string | null, ctx: Ctx): string | null {
  let p = text
  if (p === '~' || p.startsWith('~/')) p = ctx.home + p.slice(1)
  else if (/^~[A-Za-z0-9._-]+/.test(p)) p = posix.join(posix.dirname(ctx.home), p.slice(1))
  if (p.startsWith('/')) return canon(p)
  if (cwd === null) return null
  return canon(posix.resolve(cwd, p))
}

function isInside(p: string, root: string): boolean {
  return root === '/' || p === root || p.startsWith(`${root}/`)
}

function isTempPath(p: string): boolean {
  return /^\/(?:tmp|var\/tmp|var\/folders|dev\/shm)(?:\/|$)/.test(p)
}

const SAFE_DEVICES = /^\/dev\/(?:null|stdout|stderr|stdin|tty|zero|random|urandom|fd\/\d+)$/

function display(p: string, ctx: Ctx): string {
  let s = p
  if (isInside(p, ctx.cwd) && p !== ctx.cwd) s = posix.relative(ctx.cwd, p)
  else if (isInside(p, ctx.home) && ctx.home !== '/') s = `~${p.slice(ctx.home.length)}`
  return clipMiddle(scrub(s).text, 60)
}

const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.password-store', '.officemates-hub'])
const SECRET_DIR_PAIRS: readonly [string, string][] = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['.config', 'op'],
  ['.config', 'hub'],
  ['.config', 'github-copilot'],
  ['.config', 'gcloud-cli'],
  ['library', 'keychains'],
  ['library', 'cookies'],
  ['.docker', 'config.json'],
  ['.kube', 'config'],
  ['.officemates', 'device.key'],
  ['.codex', 'auth.json'],
  ['.gemini', 'oauth_creds.json'],
  ['.cursor', 'mcp.json'],
  ['.claude', '.credentials.json'],
]
/** App data stores under Application Support (Electron and Chromium apps keep sessions and tokens here). */
const APP_STORE_SECRETS = new Set([
  'cookies',
  'cookies-journal',
  'local storage',
  'session storage',
  'login data',
])
const SECRET_EXTS = wordSet('.pem .key .p12 .pfx .jks .keystore .kdbx .ppk .p8 .keychain .keychain-db')
const SECRET_NAMES = wordSet(`
  .npmrc .pypirc .netrc _netrc .git-credentials .pgpass .my.cnf .boto .s3cfg .dockercfg .vault-token
  .htpasswd .terraformrc .envrc .bash_history .zsh_history .zhistory .sh_history .history
  .python_history .node_repl_history .psql_history .mysql_history .sqlite_history .rediscli_history
`)
const ENV_TEMPLATE_WORDS = wordSet(
  'example examples sample template tmpl tpl dist defaults default schema md doc docs',
)
/** Source and docs are code about secrets (secret_manager.py), not secrets. */
const CODE_EXTS = wordSet(`
  .ts .tsx .js .jsx .mjs .cjs .py .go .rs .java .kt .kts .rb .php .c .h .cc .cpp .hpp .cs .swift .m .mm
  .scala .ex .exs .erl .hs .ml .lua .dart .vue .svelte .md .mdx .rst .adoc .html .css .scss .snap .map
`)
/** Representative secret file names; wildcard arguments are tested against them. */
const CANONICAL_SECRET_NAMES = [
  '.env',
  '.env.local',
  '.env.production',
  '.envrc',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'server.pem',
  'private.key',
  'cert.p12',
  'cert.pfx',
  'release.jks',
  'release.keystore',
  'vault.kdbx',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.pgpass',
  'credentials',
  'kubeconfig',
  '.bash_history',
  '.zsh_history',
]

function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i) : ''
}

const BROWSER_DIRS = wordSet(`
  chrome google-chrome chromium brave-browser bravesoftware firefox mozilla edge microsoft-edge arc vivaldi
  opera
`)
const BROWSER_SECRETS = new Set([
  'cookies',
  'cookies.sqlite',
  'login data',
  'logins.json',
  'key4.db',
  'key3.db',
  'web data',
])

function isSecretName(b: string, comps: string[]): boolean {
  if (b === 'cookies.binarycookies') return true
  if (BROWSER_SECRETS.has(b) && comps.some((c) => BROWSER_DIRS.has(c) || c === 'microsoft edge')) return true
  if (b === '.env') return true
  if (b.startsWith('.env.'))
    return !b
      .slice(5)
      .split('.')
      .some((w) => ENV_TEMPLATE_WORDS.has(w))
  if (b.endsWith('.env') && b.length > 4 && /^[\w.-]+$/.test(b)) {
    const stem = b.slice(0, -4).split(/[._-]/).pop() ?? ''
    return !ENV_TEMPLATE_WORDS.has(stem)
  }
  const ext = extOf(b)
  if (SECRET_EXTS.has(ext)) return true
  // Terraform state holds every secret the infrastructure uses, in plain text.
  if (b.endsWith('.tfstate') || b.endsWith('.tfstate.backup')) return true
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(b)) return !b.endsWith('.pub')
  if (SECRET_NAMES.has(b) || b.startsWith('kubeconfig')) return true
  if (/^service[-_]?account.*\.json$/.test(b) || /^serviceaccountkey.*\.json$/.test(b)) return true
  if (b === 'application_default_credentials.json') return true
  if (CODE_EXTS.has(ext)) return false
  if (/^\.?credentials/.test(b)) return true
  return comps.some((c) => c.includes('secret'))
}

/** True for paths whose content is a credential (SPEC 5.5 list plus common extras). */
function isSecretPath(abs: string, glob: boolean): boolean {
  const lower = abs.toLowerCase()
  if (/^\/proc\/[^/]+\/environ$/.test(lower) || /^\/etc\/(?:g?shadow|master\.passwd)$/.test(lower))
    return true
  const comps = lower.split('/').filter(Boolean)
  const b = comps[comps.length - 1] ?? ''
  if (b.endsWith('.pub')) return false
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i] ?? ''
    if (glob && /[*?[]/.test(c)) {
      const re = globRegex(c)
      if (re && [...SECRET_DIRS].some((d) => re.test(d))) return true
      continue
    }
    // The directory itself counts too: `tar cz ~/.ssh`, Grep over ~/.aws.
    if (SECRET_DIRS.has(c)) return true
    for (const [a, z] of SECRET_DIR_PAIRS) if (c === a && comps[i + 1] === z) return true
    // Cookies and local storage of any app under ~/Library/Application Support or ~/.config.
    if (
      APP_STORE_SECRETS.has(c) &&
      comps.slice(0, i).some((x) => x === 'application support' || x === '.config')
    )
      return true
  }
  // ~/.claude.json keeps MCP server env and headers (tokens), ~/.claude/.credentials.json the login.
  if (b === '.claude.json' || b === '.claude.json.backup') return true
  if (glob && /[*?[]/.test(b)) return globMatchesSecret(b)
  return isSecretName(b, comps)
}

function globRegex(pattern: string): RegExp | null {
  // A bare `*` or `?*` says nothing about the name; only patterns with literal text count.
  if (!/[^*?[\]]/.test(pattern)) return null
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? ''
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end < 0) re += '\\['
      else {
        re += `[${pattern
          .slice(i + 1, end)
          .replace(/^!/, '^')
          .replace(/\\/g, '\\\\')}]`
        i = end
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  try {
    return new RegExp(`^${re}$`, 'i')
  } catch {
    return null
  }
}

function globMatchesSecret(pattern: string): boolean {
  const re = globRegex(pattern.toLowerCase())
  return !!re && CANONICAL_SECRET_NAMES.some((n) => re.test(n))
}

const CONTROL_NAMES = wordSet(`
  .bashrc .bash_profile .bash_login .bash_logout .profile .zshrc .zprofile .zshenv .zlogin .zlogout
  .cshrc .tcshrc .kshrc .envrc .gitconfig .mcp.json claude.md claude.local.md agents.md
  .officemates.json authorized_keys config.fish .inputrc .yarnrc .yarnrc.yml .pnpmfile.cjs .pnpmfile.js
  .pre-commit-config.yaml .pre-commit-hooks.yaml lefthook.yml .lefthook.yml lefthook.yaml .huskyrc
  .gitattributes .gitmodules .tool-versions .mise.toml mise.toml .direnvrc .lessfilter .lesskey
`)
const CONTROL_DIRS = wordSet(`
  .claude .codex .cursor .gemini .officemates .husky launchagents launchdaemons autostart .devcontainer
  .vscode .bashrc.d .zshrc.d .oh-my-zsh .zsh .bash_completion.d .githooks
`)
const CONTROL_PAIRS: readonly [string, string][] = [
  ['.git', 'hooks'],
  ['.git', 'config'],
  ['.git', 'info'],
  ['.github', 'workflows'],
  ['.github', 'actions'],
  ['.gitlab', 'ci'],
  ['.config', 'systemd'],
  ['.config', 'git'],
  ['.config', 'fish'],
  ['.config', 'zsh'],
  ['.config', 'bash'],
  ['.config', 'environment.d'],
  ['.config', 'autostart'],
  ['.cargo', 'config'],
  ['.cargo', 'config.toml'],
  ['.local', 'bin'],
  ['.npm-global', 'bin'],
  ['.cargo', 'bin'],
  ['go', 'bin'],
  ['.bun', 'bin'],
  ['.deno', 'bin'],
  ['.volta', 'bin'],
]
/** Directories commonly on PATH: a file dropped there shadows real commands (`~/.local/bin/git`). */
const PATH_DIRS = /^\/(?:usr\/local|opt\/homebrew|opt\/local)\/s?bin(?:\/|$)/
/** Shell startup files with a suffix: .zshrc.local, .bashrc.d-style includes, .profile.d. */
const RC_VARIANT = /^\.(?:bash|zsh|ksh|csh|tcsh)(?:rc|env|_profile|profile|_login|login)[._-]|^\.profile[._-]/

/** Files that change how agents, shells or git behave: risky to write even inside the project. */
function isControlFile(abs: string, ctx?: Ctx): boolean {
  const comps = abs.toLowerCase().split('/').filter(Boolean)
  const b = comps[comps.length - 1] ?? ''
  if (CONTROL_NAMES.has(b) || RC_VARIANT.test(b)) return true
  if (PATH_DIRS.test(abs)) return true
  if (ctx && isInside(abs, ctx.home)) {
    // ~/bin is on many PATHs; ~/.config/<tool>/... files are startup configuration.
    const rel = abs.slice(ctx.home.length + 1).toLowerCase()
    if (/^bin\//.test(rel)) return true
  }
  for (let i = 0; i < comps.length - 1; i++) {
    const c = comps[i] ?? ''
    if (CONTROL_DIRS.has(c)) return true
    for (const [a, z] of CONTROL_PAIRS) if (c === a && comps[i + 1] === z) return true
  }
  return false
}

// ---------- text helpers ----------

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** Raw command text for a reason: scrubbed before clipping, so a token cut in half cannot slip through. */
const snippet = (s: string, max: number) => clip(scrub(s).text, max)

function clipMiddle(s: string, max: number): string {
  if (s.length <= max) return s
  const half = Math.floor((max - 1) / 2)
  return `${s.slice(0, half)}…${s.slice(s.length - (max - 1 - half))}`
}

// ---------- shell parsing ----------
//
// A small bash-compatible parser: quotes ('..', "..", $'..'), backslash escapes, comments, $VAR,
// ${..}, $(..), backticks, $((..)), <(..)/>(..), here-docs, here-strings, redirections, subshells,
// pipelines and the list operators ; && || & and newlines. It never executes anything; nested
// command text is parsed recursively so `$(echo rm) -rf` and `sh -c '...'` are seen.

type Piece =
  | { k: 'lit'; s: string; q: boolean }
  | { k: 'var'; name: string; op: string; q: boolean; raw: string; subs: Script[] }
  | { k: 'sub'; script: Script; q: boolean; raw: string }
  | { k: 'arith'; raw: string; subs: Script[] }
  | { k: 'proc'; script: Script; raw: string }

interface RawWord {
  pieces: Piece[]
  raw: string
}

interface Redirect {
  fd: string
  op: string
  target?: RawWord
  heredoc?: { delim: string; strip: boolean; expand: boolean; body: string; subs: Script[] }
}

interface SimpleCmd {
  t: 'cmd'
  words: RawWord[]
  redirects: Redirect[]
}

interface Group {
  t: 'group'
  body: Script
  redirects: Redirect[]
}

type ShellNode = SimpleCmd | Group

interface Pipeline {
  nodes: ShellNode[]
}

interface Script {
  pipelines: Pipeline[]
  malformed: boolean
  deep: boolean
}

const MAX_DEPTH = 8
const EMPTY_DEEP: Script = { pipelines: [], malformed: false, deep: true }

function parseShell(src: string, depth = 0): Script {
  if (depth > MAX_DEPTH) return EMPTY_DEEP
  return new ShellParser(src, depth).parse()
}

/** Index of the `)` closing a `(` whose body starts at `from`, or -1. */
function findClose(s: string, from: number): number {
  let depth = 1
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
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

function findCloseBrace(s: string, from: number): number {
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

function findBacktick(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '`') return i
  }
  return -1
}

/** Command substitutions inside text that is otherwise data (here-doc bodies, ${..} operands, $((..))). */
function harvestSubs(text: string, depth: number): Script[] {
  const subs: Script[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '$' && text[i + 1] === '(') {
      const close = findClose(text, i + 2)
      if (close < 0) break
      if (text[i + 2] === '(' && text[close - 1] === ')')
        subs.push(...harvestSubs(text.slice(i + 3, close - 1), depth))
      else subs.push(parseShell(text.slice(i + 2, close), depth + 1))
      i = close
    } else if (c === '`') {
      const end = findBacktick(text, i + 1)
      if (end < 0) break
      subs.push(parseShell(unescapeBackticks(text.slice(i + 1, end)), depth + 1))
      i = end
    }
  }
  return subs
}

const unescapeBackticks = (s: string) => s.replace(/\\([\\`$])/g, '$1')

const ANSI_SIMPLE: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
}

/** Decodes $'..' / echo -e / printf escapes (\xHH, \NNN octal, \uHHHH, \n, ...). */
function decodeEscapes(s: string, octalNeedsZero = false): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ''
    if (c !== '\\' || i + 1 >= s.length) {
      out += c
      continue
    }
    const n = s[i + 1] ?? ''
    if (n in ANSI_SIMPLE) {
      out += ANSI_SIMPLE[n]
      i++
    } else if (n === 'x') {
      const m = /^[0-9A-Fa-f]{1,2}/.exec(s.slice(i + 2))
      if (m) {
        out += String.fromCharCode(Number.parseInt(m[0], 16))
        i += 1 + m[0].length
      } else out += c
    } else if (n === 'u' || n === 'U') {
      const m = (n === 'u' ? /^[0-9A-Fa-f]{1,4}/ : /^[0-9A-Fa-f]{1,8}/).exec(s.slice(i + 2))
      if (m) {
        out += String.fromCodePoint(Math.min(Number.parseInt(m[0], 16), 0x10ffff))
        i += 1 + m[0].length
      } else out += c
    } else if (/[0-7]/.test(n)) {
      const m = (octalNeedsZero ? /^0[0-7]{0,3}/ : /^[0-7]{1,3}/).exec(s.slice(i + 1))
      if (m) {
        out += String.fromCharCode(Number.parseInt(m[0], 8) & 0xff)
        i += m[0].length
      } else out += c
    } else if (n === 'c' && i + 2 < s.length) {
      out += String.fromCharCode((s.charCodeAt(i + 2) ?? 0) & 0x1f)
      i += 2
    } else out += c
  }
  return out
}

const META_CHARS = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>'])
const REDIRECT_OPS = ['&>>', '&>', '<<<', '<<-', '<<', '<>', '<&', '>>', '>&', '>|', '<', '>']

class ShellParser {
  private i = 0
  private malformed = false
  private deep = false
  private readonly pipelines: Pipeline[] = []
  private nodes: ShellNode[] = []
  private cmd: SimpleCmd = { t: 'cmd', words: [], redirects: [] }
  private lastGroup: Group | null = null
  private pendingHeredocs: Redirect[] = []
  /** Set after `|`, `&&`, `||`: a newline there continues the same list. */
  private continuation = false

  constructor(
    private readonly s: string,
    private readonly depth: number,
  ) {}

  parse(): Script {
    const s = this.s
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      const next = s[this.i + 1]
      if (c === ' ' || c === '\t' || c === '\r') {
        this.i++
      } else if (c === '\\' && next === '\n') {
        this.i += 2
      } else if (c === '\n') {
        this.i++
        if (!this.continuation) this.endPipeline()
        this.readHeredocBodies()
      } else if (c === '#') {
        while (this.i < s.length && s[this.i] !== '\n') this.i++
      } else if (c === ';') {
        this.i++
        while (s[this.i] === ';' || s[this.i] === '&') this.i++
        this.endPipeline()
      } else if (c === '&' && next === '&') {
        this.i += 2
        this.endPipeline()
        this.continuation = true
      } else if (c === '&' && next === '>') {
        this.readRedirect('')
      } else if (c === '&') {
        this.i++
        this.endPipeline()
      } else if (c === '|' && next === '|') {
        this.i += 2
        this.endPipeline()
        this.continuation = true
      } else if (c === '|') {
        this.i += next === '&' ? 2 : 1
        this.endNode()
        this.continuation = true
      } else if (c === '(') {
        if (this.cmd.words.length === 0 && this.cmd.redirects.length === 0 && !this.lastGroup)
          this.readGroup()
        else this.i++ // `name() { ...; }` function definitions and stray parens
      } else if (c === ')') {
        // `case` patterns `a)` and `f()` definitions: what follows is a new command
        this.i++
        this.endPipeline()
      } else if ((c === '<' || c === '>') && next !== '(') {
        this.readRedirect('')
      } else {
        const fd = /^\d{1,3}(?=[<>][^(])/.exec(s.slice(this.i, this.i + 5))
        if (fd) {
          this.i += fd[0].length
          this.readRedirect(fd[0])
          continue
        }
        const w = this.readWord()
        if (w) {
          this.continuation = false
          if (this.lastGroup) this.endNode()
          this.cmd.words.push(w)
        } else this.i++
      }
    }
    this.endPipeline()
    if (this.pendingHeredocs.length) this.readHeredocBodies()
    return { pipelines: this.pipelines, malformed: this.malformed, deep: this.deep }
  }

  private endNode(): void {
    if (this.lastGroup) {
      this.nodes.push(this.lastGroup)
      this.lastGroup = null
    }
    if (this.cmd.words.length || this.cmd.redirects.length) this.nodes.push(this.cmd)
    this.cmd = { t: 'cmd', words: [], redirects: [] }
  }

  private endPipeline(): void {
    this.endNode()
    if (this.nodes.length) this.pipelines.push({ nodes: this.nodes })
    this.nodes = []
    this.continuation = false
  }

  private nested(src: string): Script {
    if (this.depth + 1 > MAX_DEPTH) {
      this.deep = true
      return EMPTY_DEEP
    }
    const sc = parseShell(src, this.depth + 1)
    if (sc.deep) this.deep = true
    return sc
  }

  private readGroup(): void {
    const close = findClose(this.s, this.i + 1)
    if (close < 0) {
      this.malformed = true
      this.lastGroup = { t: 'group', body: this.nested(this.s.slice(this.i + 1)), redirects: [] }
      this.i = this.s.length
      return
    }
    this.lastGroup = { t: 'group', body: this.nested(this.s.slice(this.i + 1, close)), redirects: [] }
    this.i = close + 1
  }

  private readRedirect(fd: string): void {
    const s = this.s
    const op = REDIRECT_OPS.find((o) => s.startsWith(o, this.i)) ?? '>'
    this.i += op.length
    while (s[this.i] === ' ' || s[this.i] === '\t') this.i++
    const r: Redirect = { fd, op }
    const target = this.readWord()
    if (op === '<<' || op === '<<-') {
      if (target) {
        const delim = target.pieces.map((p) => (p.k === 'lit' ? p.s : p.raw)).join('')
        const expand = !target.pieces.some((p) => p.k === 'lit' && p.q)
        r.heredoc = { delim, strip: op === '<<-', expand, body: '', subs: [] }
        this.pendingHeredocs.push(r)
      } else this.malformed = true
    } else if (target) r.target = target
    else this.malformed = true
    const host = this.lastGroup && this.cmd.words.length === 0 ? this.lastGroup : this.cmd
    host.redirects.push(r)
  }

  private readHeredocBodies(): void {
    const s = this.s
    for (const r of this.pendingHeredocs) {
      const h = r.heredoc
      if (!h) continue
      const lines: string[] = []
      while (this.i < s.length) {
        let end = s.indexOf('\n', this.i)
        if (end < 0) end = s.length
        const line = s.slice(this.i, end)
        this.i = Math.min(end + 1, s.length)
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break
        lines.push(line)
      }
      h.body = lines.join('\n')
      if (h.expand) h.subs = harvestSubs(h.body, this.depth)
    }
    this.pendingHeredocs = []
  }

  private readWord(): RawWord | null {
    const s = this.s
    const start = this.i
    const pieces: Piece[] = []
    const lit = (text: string, q: boolean) => {
      const last = pieces[pieces.length - 1]
      if (last && last.k === 'lit' && last.q === q) last.s += text
      else pieces.push({ k: 'lit', s: text, q })
    }
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      if (META_CHARS.has(c)) {
        if ((c === '<' || c === '>') && s[this.i + 1] === '(' && pieces.length === 0) {
          const close = findClose(s, this.i + 2)
          const end = close < 0 ? s.length : close
          if (close < 0) this.malformed = true
          pieces.push({
            k: 'proc',
            script: this.nested(s.slice(this.i + 2, end)),
            raw: s.slice(this.i, end + 1),
          })
          this.i = end + 1
          continue
        }
        const last = pieces[pieces.length - 1]
        if (c === '(' && last?.k === 'lit' && !last.q && last.s.endsWith('=')) {
          // array assignment a=(x y z): literal text, but $(...) inside still runs
          const close = findClose(s, this.i + 1)
          const end = close < 0 ? s.length : close + 1
          const body = s.slice(this.i, end)
          lit(body, true)
          const subs = harvestSubs(body.slice(1, -1), this.depth)
          if (subs.length) pieces.push({ k: 'arith', raw: '', subs })
          this.i = end
          continue
        }
        break
      }
      if (c === "'") {
        const e = s.indexOf("'", this.i + 1)
        if (e < 0) {
          this.malformed = true
          lit(s.slice(this.i + 1), true)
          this.i = s.length
        } else {
          lit(s.slice(this.i + 1, e), true)
          this.i = e + 1
        }
      } else if (c === '"') {
        this.i++
        this.readDouble(pieces, lit)
      } else if (c === '\\') {
        if (s[this.i + 1] === '\n') this.i += 2
        else if (this.i + 1 < s.length) {
          lit(s[this.i + 1] ?? '', true)
          this.i += 2
        } else {
          lit('\\', false)
          this.i++
        }
      } else if (c === '$') {
        this.readDollar(pieces, lit, false)
      } else if (c === '`') {
        this.readBacktick(pieces, false)
      } else {
        lit(c, false)
        this.i++
      }
    }
    if (this.i === start) return null
    return { pieces, raw: s.slice(start, this.i) }
  }

  /** Body of a double-quoted string; `this.i` is just past the opening quote. */
  private readDouble(pieces: Piece[], lit: (t: string, q: boolean) => void): void {
    const s = this.s
    while (this.i < s.length) {
      const c = s[this.i] ?? ''
      if (c === '"') {
        this.i++
        return
      }
      if (c === '\\') {
        const n = s[this.i + 1]
        if (n === '\n') this.i += 2
        else if (n === '$' || n === '`' || n === '"' || n === '\\') {
          lit(n, true)
          this.i += 2
        } else {
          lit('\\', true)
          this.i++
        }
      } else if (c === '$') this.readDollar(pieces, lit, true)
      else if (c === '`') this.readBacktick(pieces, true)
      else {
        lit(c, true)
        this.i++
      }
    }
    this.malformed = true
  }

  private readDollar(pieces: Piece[], lit: (t: string, q: boolean) => void, q: boolean): void {
    const s = this.s
    const n = s[this.i + 1] ?? ''
    if (n === "'" && !q) {
      let j = this.i + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) this.malformed = true
      lit(decodeEscapes(s.slice(this.i + 2, Math.min(j, s.length))), true)
      this.i = Math.min(j + 1, s.length)
    } else if (n === '"' && !q) {
      this.i += 2
      this.readDouble(pieces, lit)
    } else if (n === '(') {
      const close = findClose(s, this.i + 2)
      if (close < 0) {
        this.malformed = true
        const raw = s.slice(this.i)
        pieces.push({ k: 'sub', script: this.nested(s.slice(this.i + 2)), q, raw })
        this.i = s.length
        return
      }
      const raw = s.slice(this.i, close + 1)
      if (s[this.i + 2] === '(' && s[close - 1] === ')') {
        pieces.push({ k: 'arith', raw, subs: harvestSubs(s.slice(this.i + 3, close - 1), this.depth) })
      } else {
        pieces.push({ k: 'sub', script: this.nested(s.slice(this.i + 2, close)), q, raw })
      }
      this.i = close + 1
    } else if (n === '{') {
      const close = findCloseBrace(s, this.i + 2)
      const end = close < 0 ? s.length : close
      if (close < 0) this.malformed = true
      const body = s.slice(this.i + 2, end)
      // ${#x} (length) and ${!x} (indirection) keep the whole body as the operator: never static
      const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])([\s\S]*)$/.exec(body)
      const special = body.length > 1 && (body.startsWith('#') || body.startsWith('!'))
      const name = special ? body.replace(/^[#!]/, '') : (m?.[1] ?? '')
      const op = special || !m ? body : (m[2] ?? '')
      pieces.push({ k: 'var', name, op, q, raw: s.slice(this.i, end + 1), subs: harvestSubs(op, this.depth) })
      this.i = end + 1
    } else if (/[A-Za-z_]/.test(n)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i + 1)) as RegExpExecArray
      pieces.push({ k: 'var', name: m[0], op: '', q, raw: `$${m[0]}`, subs: [] })
      this.i += 1 + m[0].length
    } else if (/[0-9@*#?$!-]/.test(n) && n !== '') {
      pieces.push({ k: 'var', name: n, op: '', q, raw: `$${n}`, subs: [] })
      this.i += 2
    } else {
      lit('$', q)
      this.i++
    }
  }

  private readBacktick(pieces: Piece[], q: boolean): void {
    const s = this.s
    const end = findBacktick(s, this.i + 1)
    const stop = end < 0 ? s.length : end
    if (end < 0) this.malformed = true
    const raw = s.slice(this.i, stop + 1)
    pieces.push({ k: 'sub', script: this.nested(unescapeBackticks(s.slice(this.i + 1, stop))), q, raw })
    this.i = stop + 1
  }
}

// ---------- word expansion ----------

interface Env {
  /** null once a `cd` went somewhere we cannot know. */
  cwd: string | null
  vars: Map<string, string>
  /** Files written by a download earlier in the same command (curl -o x && sh x). */
  fetched: Set<string>
  /** Files written earlier in the same command, with their content when known (echo .. > x.sh && sh x.sh). */
  written: Map<string, string | null>
  /**
   * Field separators after an `IFS=` assignment: undefined while IFS is the default, null when it was set
   * to something we cannot know.
   */
  ifs?: string | null
}

const cloneEnv = (e: Env): Env => ({
  cwd: e.cwd,
  vars: new Map(e.vars),
  fetched: new Set(e.fetched),
  written: e.written,
  ...(e.ifs !== undefined ? { ifs: e.ifs } : {}),
})

function noteFetched(path: string, env: Env, ctx: Ctx): void {
  const abs = resolvePath(path, env.cwd, ctx)
  if (abs) env.fetched.add(abs)
}

/** Records a file the command writes (for a later `sh file` in the same command and for the gate). */
function noteWritten(abs: string, content: string | null, append: boolean, env: Env, st: State): void {
  const prev = env.written.get(abs)
  const text =
    content === null
      ? null
      : append
        ? prev === undefined
          ? null
          : prev === null
            ? null
            : prev + content
        : content
  const clipped = text === null ? null : text.slice(0, SCRIPT_CONTENT_MAX)
  env.written.set(abs, clipped)
  st.writes.set(abs, clipped)
}

/** 'shell', 'Python', 'JavaScript', a SCRIPT_LANG label ('Perl', 'Ruby', ...) or 'auto' (shebang/extension). */
type RunLang = string

/**
 * A script or binary is about to run: one this same command downloaded or wrote, or one written earlier
 * in a colleague-influenced turn. Known content is reviewed like the code it is; unknown content is risky.
 */
function checkRunsFetched(
  w: XWord | undefined,
  env: Env,
  st: State,
  via: string,
  lang: RunLang = 'auto',
): void {
  if (!w || w.dyn) return
  const abs = resolvePath(w.text, env.cwd, st.ctx)
  if (abs) checkRunsPath(abs, env, st, via, lang)
}

function checkRunsPath(abs: string, env: Env, st: State, via: string, lang: RunLang): void {
  if (env.fetched.has(abs)) {
    add(st, `Runs a file it just downloaded (${via})`)
    return
  }
  const here = env.written.get(abs)
  const earlier = here === undefined ? st.ctx.written.get(abs) : undefined
  if (here === undefined && earlier === undefined) return
  const shown = display(abs, st.ctx)
  const content = here !== undefined ? here : earlier
  if (content === null || content === undefined) {
    add(st, `Runs ${shown}, which was written in this turn and cannot be reviewed (${via})`)
    return
  }
  const inner = reviewCode(content, lang, abs, env, st)
  for (const r of inner.slice(0, 3)) add(st, `Runs ${shown}, written in this turn: ${r}`)
}

/** Reasons a piece of code would be risky to run, judged by its language (shebang or extension). */
function reviewCode(code: string, lang: RunLang, path: string, env: Env, st: State): string[] {
  let l = lang
  if (l === 'auto') {
    const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(code)
    const interp = shebang
      ? posix.basename(shebang[1] === '/usr/bin/env' ? (shebang[2] ?? '') : (shebang[1] ?? ''))
      : ''
    const ext = extOf(posix.basename(path)).toLowerCase()
    if (/^python/.test(interp) || ext === '.py') l = 'Python'
    else if (/^(?:node|deno|bun)/.test(interp) || /^\.(?:m?js|cjs|ts|mts)$/.test(ext)) l = 'JavaScript'
    else if (/^perl/.test(interp) || ext === '.pl') l = 'Perl'
    else if (/^ruby/.test(interp) || ext === '.rb') l = 'Ruby'
    else if (/^php/.test(interp) || ext === '.php') l = 'PHP'
    else l = 'shell'
  }
  if (st.depth >= MAX_DEPTH) return ['it is nested too deeply to review']
  const inner: State = { ...newState(st.ctx), depth: st.depth + 1 }
  const sub: Env = { cwd: env.cwd, vars: new Map(), fetched: new Set(), written: new Map() }
  if (l === 'shell') analyzeScript(parseShell(code.slice(0, SCRIPT_CONTENT_MAX), 1), sub, inner, null)
  else if (l === 'Python' || l === 'JavaScript')
    inlineCodeRules(l, { ...blankWord(''), text: code.slice(0, SCRIPT_CONTENT_MAX) }, sub, inner)
  else {
    const spec = Object.values(SCRIPT_LANG).find((x) => x.label === l)
    if (spec?.risky.test(code))
      add(inner, `${spec.label} code that can run commands, delete files or use the network`)
    codePathChecks(code.slice(0, SCRIPT_CONTENT_MAX), l, sub, inner)
  }
  return inner.reasons
}

interface XWord {
  text: string
  /** Part of the text is only known at run time. */
  dyn: boolean
  /** Contains an unquoted wildcard. */
  glob: boolean
  /** Built (partly) from command or process substitution. */
  sub: boolean
  /** A process substitution <(..) or >(..). */
  proc: boolean
  secretVars: string[]
  raw: string
}

/** Brace expansion of one unquoted literal: {a,b}c -> ac bc (comma lists only, capped). */
function expandBraces(s: string, budget = 64): string[] {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue
    let depth = 0
    const commas: number[] = []
    let j = i
    for (; j < s.length; j++) {
      const c = s[j]
      if (c === '{') depth++
      else if (c === '}') {
        depth--
        if (depth === 0) break
      } else if (c === ',' && depth === 1) commas.push(j)
    }
    if (j >= s.length || commas.length === 0) continue
    const pre = s.slice(0, i)
    const post = s.slice(j + 1)
    const parts: string[] = []
    let last = i + 1
    for (const k of commas) {
      parts.push(s.slice(last, k))
      last = k + 1
    }
    parts.push(s.slice(last, j))
    const out: string[] = []
    for (const p of parts) {
      for (const v of expandBraces(pre + p + post, budget)) {
        out.push(v)
        if (out.length >= budget) return out
      }
    }
    return out
  }
  return [s]
}

function braceVariants(w: RawWord): RawWord[] {
  let variants: Piece[][] = [[]]
  for (const p of w.pieces) {
    if (p.k === 'lit' && !p.q && p.s.includes('{') && p.s.includes(',') && p.s.includes('}')) {
      const opts = expandBraces(p.s)
      const next: Piece[][] = []
      for (const v of variants)
        for (const o of opts) if (next.length < 64) next.push([...v, { k: 'lit', s: o, q: false }])
      variants = next
    } else for (const v of variants) v.push(p)
  }
  return variants.map((pieces) => ({ pieces, raw: w.raw }))
}

const SECRET_VAR_WORDS = wordSet(
  'secret secrets token password passwd passphrase pass pwd apikey credential credentials',
)

/** $GITHUB_TOKEN, $AWS_SECRET_ACCESS_KEY, $OPENAI_API_KEY; not $SSH_AUTH_SOCK or $TOKENIZERS_PARALLELISM. */
function isSecretVarName(name: string): boolean {
  const words = name.toLowerCase().split('_').filter(Boolean)
  if (name === 'PWD' || name === 'OLDPWD') return false
  if (words.includes('public') || words.includes('sock') || words.includes('path') || words.includes('file'))
    return false
  if (words.some((w) => SECRET_VAR_WORDS.has(w))) return true
  const last = words[words.length - 1]
  return last === 'key' && words.length > 1
}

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
  if (name === 'echo') {
    let escapes = false
    while (args[0] && /^-[neE]+$/.test(args[0])) {
      if (args[0].includes('e')) escapes = true
      args.shift()
    }
    const out = args.join(' ')
    return escapes ? decodeEscapes(out, true) : out
  }
  if (name === 'printf') {
    const fmt = args.shift()
    if (fmt === undefined) return undefined
    let k = 0
    return decodeEscapes(fmt).replace(/%(%|[-0-9.]*[sbdiqc])/g, (_m, spec: string) =>
      spec === '%' ? '%' : spec.endsWith('b') ? decodeEscapes(args[k++] ?? '', true) : (args[k++] ?? ''),
    )
  }
  return undefined
}

/** Splits like bash with a custom IFS: every IFS character separates fields (empty fields dropped). */
function ifsSplitter(ifs: string): RegExp {
  if (ifs === '') return /(?!)/
  const cls = [...new Set(ifs)].map((c) => c.replace(/[\\\]^-]/g, '\\$&')).join('')
  return new RegExp(`[${cls}]+`)
}

function blankWord(raw: string): XWord {
  return { text: '', dyn: false, glob: false, sub: false, proc: false, secretVars: [], raw }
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
        if (/[*?]|\[[^\]]*\]/.test(s)) cur.glob = true
      }
      cur.text += s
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
    } else if (p.k === 'arith') {
      cur.dyn = true
      cur.text += p.raw
    } else {
      cur.proc = true
      cur.sub = true
      cur.text += '/dev/fd/63'
    }
  })
  if (cur.text !== '' || quoted || cur.dyn) out.push(cur)
  return out
}

function expandWords(words: RawWord[], env: Env, st: State): XWord[] {
  const out: XWord[] = []
  for (const w of words) for (const v of braceVariants(w)) out.push(...expandOne(v, env, st))
  return out
}

function joinWord(word: RawWord, env: Env, st: State): XWord {
  const parts = expandOne(word, env, st, false)
  const first = parts[0]
  if (!first) return blankWord(word.raw)
  return first
}

// ---------- command analysis ----------

interface CmdInfo {
  name: string
  args: XWord[]
  /** Downloads content (curl, wget, ...). */
  downloads: boolean
  /** Decodes encoded content (base64 -d, xxd -r, ...). */
  decodes: boolean
}

interface IO {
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

function analyzeCommandString(command: string, st: State): void {
  let src = command
  if (src.length > COMMAND_MAX) {
    add(st, 'Command is too long to review fully')
    src = src.slice(0, COMMAND_MAX)
  }
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/.test(src)) add(st, 'Looks like a fork bomb')
  const env: Env = { cwd: st.ctx.cwd, vars: new Map(), fetched: new Set(), written: new Map() }
  analyzeScript(parseShell(src), env, st, null)
}

function analyzeShellString(code: XWord | undefined, env: Env, st: State, via: string): void {
  if (!code) return
  if (code.dyn) {
    add(st, `Runs a shell command built at run time (${via})`)
    return
  }
  if (st.depth >= MAX_DEPTH) {
    add(st, 'Command is nested too deeply to review')
    return
  }
  st.depth++
  try {
    analyzeScript(parseShell(code.text, 1), cloneEnv(env), st, null)
  } finally {
    st.depth--
  }
}

function analyzeScript(script: Script, env: Env, st: State, inherited: (CmdInfo | null)[] | null): void {
  if (script.deep) add(st, 'Command is nested too deeply to review')
  if (script.malformed) add(st, 'Command could not be fully parsed')
  for (const pl of script.pipelines) {
    const multi = pl.nodes.length > 1
    const infos: (CmdInfo | null)[] = []
    pl.nodes.forEach((node, k) => {
      const e = multi ? cloneEnv(env) : env
      const piped = k > 0 || inherited !== null
      const prev = k > 0 ? infos : (inherited ?? [])
      if (node.t === 'group') {
        analyzeScript(node.body, cloneEnv(e), st, piped ? prev : null)
        checkRedirects(node.redirects, e, st)
        infos.push(null)
      } else infos.push(analyzeCmd(node, e, st, { piped, prev }))
    })
  }
}

function analyzeNested(pieces: Piece[], env: Env, st: State): void {
  for (const p of pieces) {
    if (p.k === 'sub' || p.k === 'proc') analyzeScript(p.script, cloneEnv(env), st, null)
    else if (p.k === 'var' || p.k === 'arith')
      for (const s of p.subs) analyzeScript(s, cloneEnv(env), st, null)
  }
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
const DANGEROUS_ENV = wordSet(`
  LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH BASH_ENV ENV PROMPT_COMMAND
  GIT_SSH_COMMAND GIT_SSH GIT_PROXY_COMMAND GIT_EXEC_PATH GIT_ASKPASS SSH_ASKPASS NODE_OPTIONS PYTHONSTARTUP
  PYTHONPATH PERL5OPT PERL5LIB RUBYOPT RUBYLIB GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_GLOBAL
  GIT_CONFIG_SYSTEM GIT_CONFIG GIT_EXTERNAL_DIFF GIT_SEQUENCE_EDITOR GIT_TEMPLATE_DIR LESSOPEN LESSCLOSE
  ZDOTDIR XDG_CONFIG_HOME NPM_CONFIG_USERCONFIG NPM_CONFIG_SCRIPT_SHELL
`)
/** Programs that run a pager or editor: harmless values are a plain pager or editor name. */
const PAGER_ENV = wordSet('PAGER GIT_PAGER MANPAGER SYSTEMD_PAGER EDITOR VISUAL GIT_EDITOR SVN_EDITOR')
const SAFE_PAGER =
  /^(?:|cat|less(?:\s+-[A-Za-z]+)*|more|most|head|tail|true|:|bat(?:\s+-[A-Za-z-]+)*|delta|vi|vim|nvim|nano|emacs|micro|code(?:\s+--wait|\s+-w)?|subl(?:\s+-w)?|\/usr\/bin\/(?:less|more|vi|vim|nano))$/
const SAFE_GIT_CONFIG_FILE = /^(?:\/dev\/null|)$/

/** Why setting this variable can make other programs run code, or undefined when it cannot. */
function dangerousEnv(name: string, value: XWord | undefined): string | undefined {
  const v = value?.text.trim() ?? ''
  const why = `Sets ${name}, which can make programs run other code`
  if (PAGER_ENV.has(name)) return value && !value.dyn && SAFE_PAGER.test(v) ? undefined : why
  if ((name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM') && value && !value.dyn)
    return SAFE_GIT_CONFIG_FILE.test(v) ? undefined : why
  if (name === 'GIT_CONFIG_COUNT' && value && !value.dyn && v === '0') return undefined
  if (DANGEROUS_ENV.has(name) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) return why
  return undefined
}

/** IFS changes how unquoted expansions split, which can assemble a command from one string. */
function noteIfs(name: string, value: XWord | undefined, env: Env): void {
  if (name !== 'IFS') return
  env.ifs = !value || value.dyn ? null : value.text
}

function analyzeCmd(
  node: SimpleCmd,
  env: Env,
  st: State,
  pio: { piped: boolean; prev: (CmdInfo | null)[] },
): CmdInfo | null {
  for (const w of node.words) analyzeNested(w.pieces, env, st)
  let stdinText: string | undefined
  let stdinProc = false
  let stdinFile: string | undefined
  for (const r of node.redirects) {
    if (r.target) analyzeNested(r.target.pieces, env, st)
    if (r.op === '<' && r.target?.pieces[0]?.k === 'proc') stdinProc = true
    else if (r.op === '<' && r.target && (r.fd === '' || r.fd === '0')) {
      const t = joinWord(r.target, env, st)
      const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
      if (abs) stdinFile = abs
    }
    if (r.heredoc) {
      for (const s of r.heredoc.subs) analyzeScript(s, cloneEnv(env), st, null)
      stdinText = r.heredoc.body
    } else if (r.op === '<<<' && r.target) stdinText = joinWord(r.target, env, st).text
  }

  let idx = 0
  const assigns: [string, XWord][] = []
  for (; idx < node.words.length; idx++) {
    const w = node.words[idx]
    const first = w?.pieces[0]
    if (!w || first?.k !== 'lit' || first.q) break
    const m = ASSIGNMENT.exec(first.s)
    if (!m?.[1]) break
    const rest: RawWord = {
      pieces: [{ k: 'lit', s: first.s.slice(m[0].length), q: true }, ...w.pieces.slice(1)],
      raw: w.raw,
    }
    const value = joinWord(rest, env, st)
    assigns.push([m[1], value])
    const danger = dangerousEnv(m[1], value)
    if (danger) add(st, danger)
    for (const v of value.secretVars) add(st, `Uses secret variable $${v}`)
  }

  const words = expandWords(node.words.slice(idx), env, st)
  checkRedirects(node.redirects, env, st)
  if (!words.length) {
    for (const [name, value] of assigns) {
      if (value.dyn) env.vars.delete(name)
      else env.vars.set(name, value.text)
      noteIfs(name, value, env)
    }
    noteRedirectWrites(node, env, st, undefined)
    return null
  }
  const io: IO = { piped: pio.piped, prev: pio.prev, stdinText, stdinProc }
  if (stdinFile) io.stdinFile = stdinFile
  const info = analyzeArgv(words, env, st, io)
  if (info?.downloads) {
    for (const r of node.redirects) {
      if (!r.target || !/^(?:>|>>|>\||&>|&>>)$/.test(r.op) || (r.fd !== '' && r.fd !== '1')) continue
      const t = joinWord(r.target, env, st)
      if (!t.dyn) noteFetched(t.text, env, st.ctx)
    }
  } else noteRedirectWrites(node, env, st, info ? knownOutput(info, io) : undefined)
  return info
}

/** stdout redirects record the file as written, with the text when the command's output is known. */
function noteRedirectWrites(node: SimpleCmd, env: Env, st: State, output: string | undefined): void {
  for (const r of node.redirects) {
    if (!r.target || !/^(?:>|>>|>\||&>|&>>)$/.test(r.op) || (r.fd !== '' && r.fd !== '1')) continue
    const t = joinWord(r.target, env, st)
    if (t.dyn || t.proc) continue
    const abs = resolvePath(t.text, env.cwd, st.ctx)
    if (!abs || SAFE_DEVICES.test(abs)) continue
    noteWritten(abs, output ?? null, r.op === '>>' || r.op === '&>>', env, st)
  }
}

/** What a command prints when that follows from its arguments alone (echo, printf, cat <<EOF). */
function knownOutput(info: CmdInfo, io: IO): string | undefined {
  if (info.args.some((a) => a.dyn || a.sub)) return undefined
  const args = words(info.args)
  if (info.name === 'echo') {
    let escapes = false
    let newline = true
    while (args[0] && /^-[neE]+$/.test(args[0])) {
      if (args[0].includes('e')) escapes = true
      if (args[0].includes('n')) newline = false
      args.shift()
    }
    const out = args.join(' ')
    return (escapes ? decodeEscapes(out, true) : out) + (newline ? '\n' : '')
  }
  if (info.name === 'printf') {
    const fmt = args.shift()
    if (fmt === undefined) return undefined
    let k = 0
    return decodeEscapes(fmt).replace(/%(%|[-0-9.]*[sbdiqc])/g, (_m, spec: string) =>
      spec === '%' ? '%' : spec.endsWith('b') ? decodeEscapes(args[k++] ?? '', true) : (args[k++] ?? ''),
    )
  }
  if ((info.name === 'cat' || info.name === 'tee') && io.stdinText !== undefined && !io.piped) {
    const files = info.name === 'cat' ? args.filter((a) => a !== '-') : []
    if (files.length === 0) return `${io.stdinText}\n`
  }
  return undefined
}

function checkRedirects(redirects: Redirect[], env: Env, st: State): void {
  for (const r of redirects) {
    if (r.heredoc || r.op === '<<<' || !r.target) continue
    const t = joinWord(r.target, env, st)
    if ((r.op === '<&' || r.op === '>&') && /^(?:\d+-?|-)$/.test(t.text)) continue
    if (r.op === '<') {
      checkReadTarget(t, env, st)
      continue
    }
    if (r.op === '<>') checkReadTarget(t, env, st)
    // Redirect writes are recorded (with the text when known) by noteRedirectWrites.
    checkWriteTarget(t, env, st, false)
  }
}

function checkReadTarget(t: XWord, env: Env, st: State): void {
  if (t.dyn) return
  const abs = resolvePath(t.text, env.cwd, st.ctx)
  if (!abs) return
  if (/^\/dev\/(?:tcp|udp)\//.test(abs)) add(st, 'Opens a network connection through /dev/tcp')
  else if (isSecretPath(abs, t.glob)) add(st, `Reads secret file ${display(abs, st.ctx)}`)
}

function checkWriteTarget(t: XWord, env: Env, st: State, record = true): void {
  const { ctx } = st
  if (record && !t.dyn && !t.proc) {
    const abs = resolvePath(t.text, env.cwd, ctx)
    if (abs && !SAFE_DEVICES.test(abs)) noteWritten(abs, null, false, env, st)
  }
  if (t.dyn && !t.proc) {
    add(st, `Writes to a path computed at run time (${snippet(t.raw, 40)})`)
    return
  }
  if (t.proc) return
  const abs = resolvePath(t.text, env.cwd, ctx)
  if (!abs) {
    add(st, `Writes to a path that cannot be resolved (${snippet(t.raw, 40)})`)
    return
  }
  if (SAFE_DEVICES.test(abs)) return
  if (/^\/dev\/(?:tcp|udp)\//.test(abs)) {
    add(st, 'Opens a network connection through /dev/tcp')
    return
  }
  if (abs.startsWith('/dev/')) {
    add(st, `Writes to device ${abs}`)
    return
  }
  reportWrite(abs, t.glob, st)
}

function checkDeleteTarget(t: XWord, env: Env, st: State, verb: string): void {
  if (t.dyn) {
    add(st, `Deletes a path computed at run time (${verb})`)
    return
  }
  const abs = resolvePath(t.text, env.cwd, st.ctx)
  if (!abs) {
    add(st, `Deletes a path that cannot be resolved (${verb})`)
    return
  }
  if (!inProject(abs, st.ctx) && !isTempPath(abs)) {
    add(st, `Deletes outside the project: ${display(abs, st.ctx)}`)
  } else if (isControlFile(abs, st.ctx))
    add(st, `Deletes ${display(abs, st.ctx)}, which controls agent or shell behaviour`)
}

// ----- option parsing helpers -----

interface Flags {
  short: Set<string>
  long: Set<string>
  /** Long option values: --name=value or --name value (when listed as taking a value). */
  values: Map<string, string[]>
  positional: XWord[]
}

/**
 * Splits argv into flags and positionals. `withValue` lists options that consume a value, as
 * '-x' or '--name'. Short clusters (-rf) are split into letters.
 */
function parseFlags(
  args: XWord[],
  withValue: ReadonlySet<string> = new Set(),
  stopAtFirstPositional = false,
): Flags {
  const f: Flags = { short: new Set(), long: new Set(), values: new Map(), positional: [] }
  const setVal = (k: string, v: string) => f.values.set(k, [...(f.values.get(k) ?? []), v])
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    if (a === '--') {
      f.positional.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=')
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
      f.long.add(name)
      if (eq > 0) setVal(name, a.slice(eq + 1))
      else if (withValue.has(`--${name}`) && i + 1 < args.length) setVal(name, args[++i]?.text ?? '')
    } else if (a.startsWith('-') && a.length > 1 && !/^-\d+$/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k] ?? ''
        f.short.add(ch)
        if (withValue.has(`-${ch}`)) {
          const rest = a.slice(k + 1)
          if (rest) setVal(ch, rest)
          else if (i + 1 < args.length) setVal(ch, args[++i]?.text ?? '')
          break
        }
      }
    } else {
      f.positional.push(w)
      if (stopAtFirstPositional) {
        f.positional.push(...args.slice(i + 1))
        break
      }
    }
  }
  return f
}

/** Index of the first argument that is not an option (skipping values of `withValue` options). */
function firstPositional(args: XWord[], withValue: ReadonlySet<string>): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (a === '--') return i + 1
    if (!a.startsWith('-') || a === '-') return i
    if (a.startsWith('--')) {
      if (!a.includes('=') && withValue.has(a)) i++
      continue
    }
    const last = `-${a[a.length - 1]}`
    if (
      a.length === 2
        ? withValue.has(a)
        : withValue.has(last) && ![...a.slice(1, -1)].some((c) => withValue.has(`-${c}`))
    ) {
      i++
    }
  }
  return args.length
}

const has = (f: Flags, short: string, long?: string) =>
  f.short.has(short) || (long !== undefined && f.long.has(long))
const words = (args: XWord[]) => args.map((a) => a.text)
const setOf = (...xs: string[]) => new Set(xs)

// ----- command names -----

function commandName(text: string): string {
  const base = posix
    .basename(text)
    .toLowerCase()
    .replace(/\.exe$/, '')
  if (/^python[0-9.]*$/.test(base) || /^pypy[0-9.]*$/.test(base)) return 'python'
  if (/^pip[0-9.]*$/.test(base)) return 'pip'
  if (/^node(?:js)?[0-9]*$/.test(base)) return 'node'
  if (/^(?:ruby|perl|php|lua)[0-9.]*$/.test(base)) return base.replace(/[0-9.]+$/, '')
  return base
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh', 'yash'])
const KEYWORDS_SKIP = wordSet('! { } then else elif do done fi esac if while until coproc')
const HEADER_KEYWORDS = new Set(['for', 'select', 'case', '[[', ']]', '((', 'in'])
const SECRET_EXEMPT = wordSet(`
  ls stat test [ file du chmod chown chgrp touch mkdir echo printf which type whereis basename dirname
  realpath readlink cd pushd popd true false :
`)
const GIT_SECRET_EXEMPT = new Set(['status', 'check-ignore', 'ls-files', 'rm', 'add', 'mv'])
const READERS = wordSet(`
  cat tac less more head tail grep egrep fgrep rg ag ack strings base64 base32 xxd od hexdump bat nl
  sort uniq awk gawk mawk sed cut tr jq yq diff cmp vim vi nano emacs code source . openssl gpg
  ssh-keygen python node perl ruby git wc md5 md5sum shasum sha256sum pbcopy
`)
const COPIERS = wordSet('cp mv scp rsync tar zip 7z gzip bzip2 xz ln install rclone ditto')
const NET_CMDS = wordSet(`
  curl wget http https xh nc ncat netcat dig nslookup host ping ping6 traceroute whois drill telnet ssh
  scp ftp socat
`)
const CLOUD_CLIS = wordSet(`
  aws gcloud gsutil bq az azd eksctl doctl hcloud linode-cli oci ibmcloud vercel netlify firebase
  wrangler fly flyctl heroku railway s3cmd rclone aliyun scw supabase
`)
const DB_CLIENTS = wordSet(`
  psql mysql mariadb sqlite3 sqlite sqlcmd clickhouse-client clickhouse cockroach duckdb pgcli mycli
  litecli usql trino snowsql cqlsh
`)
const SQL_WRITE = /\b(DROP|DELETE|TRUNCATE|ALTER|UPDATE|INSERT|GRANT|REVOKE|REPLACE\s+INTO|MERGE\s+INTO)\b/i
const MONGO_WRITE =
  /\.(drop|dropDatabase|deleteOne|deleteMany|remove|updateOne|updateMany|replaceOne|insertOne|insertMany|insert|update|findOneAndDelete|findOneAndUpdate|findAndModify|renameCollection|createUser|dropUser)\s*\(/
const REDIS_WRITE =
  /\b(FLUSHALL|FLUSHDB|DEL|UNLINK|CONFIG\s+SET|SHUTDOWN|EVAL|SCRIPT\s+FLUSH|SLAVEOF|REPLICAOF|MIGRATE|RENAME)\b/i
const DESTRUCTIVE_TASK =
  /^(?:db:(?:drop|reset|purge|schema:load|structure:load|truncate_all)(?::.*)?|schema:drop|migrate:fresh|migrate:reset|db:wipe)$/

const DECODERS = (info: CmdInfo): boolean => {
  const a = words(info.args)
  if (info.name === 'base64' || info.name === 'base32' || info.name === 'basenc') {
    return a.some((x) => x === '-d' || x === '-D' || x === '--decode' || /^-[a-zA-Z]*[dD]/.test(x))
  }
  if (info.name === 'xxd') return a.some((x) => /^-[a-z]*r/.test(x))
  if (info.name === 'openssl') return a.includes('-d') || a.includes('base64') || a.includes('enc')
  if (info.name === 'uudecode' || info.name === 'gunzip' || info.name === 'zcat') return true
  return info.name === 'rev' || info.name === 'tr'
}

function analyzeArgv(argvIn: XWord[], env: Env, st: State, io: IO): CmdInfo | null {
  let argv = argvIn
  while (argv.length && KEYWORDS_SKIP.has(argv[0]?.text ?? '') && !(argv[0]?.dyn ?? false))
    argv = argv.slice(1)
  if (argv[0]?.text === 'function' && !argv[0].dyn) return analyzeArgv(argv.slice(2), env, st, io)
  const first = argv[0]
  if (!first) return null
  if (HEADER_KEYWORDS.has(first.text)) return null
  if (first.dyn) {
    add(st, `Command name is built at run time (${snippet(first.raw, 40)})`)
    genericChecks('', argv.slice(1), env, st)
    return null
  }
  if (first.sub) add(st, `Command name comes from command output (${snippet(first.raw, 40)})`)
  if (first.glob) add(st, `Command name uses a wildcard (${snippet(first.raw, 40)})`)
  const name = commandName(first.text)
  if (!name) return null
  if (first.text.includes('/')) checkRunsFetched(first, env, st, name)
  const args = argv.slice(1)
  const info: CmdInfo = { name, args, downloads: false, decodes: false }

  const inner = unwrap(name, args, env, st, io)
  if (inner !== undefined)
    return inner === null ? info : analyzeArgv(inner.argv, inner.env ?? env, st, inner.io ?? io)

  const before = st.reasons.length
  for (const w of args)
    for (const v of w.secretVars) if (name !== 'test' && name !== '[') add(st, `Uses secret variable $${v}`)
  rules(name, args, env, st, io, info)
  info.decodes = DECODERS(info)
  genericChecks(name, args, env, st, io)
  if (st.reasons.length === before && args.some((a) => a.text === '--force') && name !== 'rm') {
    add(st, `Uses --force, which skips safety checks (${name})`)
  }
  return info
}

interface Unwrapped {
  argv: XWord[]
  env?: Env
  io?: IO
}

const SUDO_VALUE = wordSet(`
  -u -g -h -p -C -D -r -t -T -U --user --group --host --prompt --chdir --role --type --close-from
  --other-user
`)
const XARGS_VALUE = wordSet(`
  -I -L -n -P -s -d -E -a --arg-file --delimiter --max-args --max-procs --max-chars --eof --replace
  --max-lines
`)
const TIME_VALUE = setOf('-f', '-o', '--format', '--output')
const TIMEOUT_VALUE = setOf('-s', '-k', '--signal', '--kill-after')
const NICE_VALUE = setOf('-n', '--adjustment')
const STDBUF_VALUE = setOf('-i', '-o', '-e', '--input', '--output', '--error')
const IONICE_VALUE = setOf('-c', '-n', '--class', '--classdata')
const CAFFEINATE_VALUE = setOf('-t', '-w')
const WATCH_VALUE = setOf('-n', '--interval', '-d', '-q')
const FLOCK_VALUE = setOf('-w', '--timeout', '-E', '--conflict-exit-code')

const PARALLEL_VALUE = wordSet(`
  -j --jobs -S --sshlogin --sshloginfile -a --arg-file --colsep -d --delimiter -I --replace --joblog
  --results --tmpdir --workdir --timeout -n --max-args -N --max-replace-args -L --max-lines --halt
`)
const NPX_VALUE = wordSet(`
  -p --package -c --call --registry --cache --userconfig --prefix -w --workspace --node-options --shell
  --script-shell
`)
/** Binaries of packages that are agent runtimes (npx @anthropic-ai/claude-code -> claude). */
const PACKAGE_BINS: Record<string, string> = {
  '@anthropic-ai/claude-code': 'claude',
  '@openai/codex': 'codex',
  '@google/gemini-cli': 'gemini',
  'opencode-ai': 'opencode',
  '@sourcegraph/amp': 'amp',
  '@qwen-code/qwen-code': 'qwen',
  '@charmland/crush': 'crush',
  '@github/copilot': 'copilot',
  'aider-chat': 'aider',
}

/** `pkg@1.2.3` and `@scope/pkg@latest` -> the binary the runner starts. */
function packageBin(spec: string): string {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  return PACKAGE_BINS[name] ?? (name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name)
}

/** npx / bunx / pnpm dlx / npm exec: the package's binary is the command that really runs. */
function packageRunner(label: string, args: XWord[], env: Env, st: State): Unwrapped | null {
  const f = parseFlags(args, NPX_VALUE, true)
  const calls = [...(f.values.get('c') ?? []), ...(f.values.get('call') ?? [])]
  for (const c of calls) analyzeShellString({ ...blankWord(c), text: c }, env, st, `${label} -c`)
  if (calls.length) return null
  const first = f.positional[0]
  if (!first) return null
  const explicit = f.values.has('p') || f.values.has('package')
  const bin: XWord = explicit || first.dyn ? first : { ...first, text: packageBin(first.text) }
  return { argv: [bin, ...f.positional.slice(1)] }
}

/**
 * Wrappers run another command (sudo rm, env X=1 rm, xargs rm, timeout 5 rm ...). Returns the inner
 * argv to analyse, null when handled with nothing more to analyse, undefined when not a wrapper.
 */
function unwrap(name: string, args: XWord[], env: Env, st: State, io: IO): Unwrapped | null | undefined {
  const rest = (i: number): Unwrapped | null => (i < args.length ? { argv: args.slice(i) } : null)
  switch (name) {
    case 'sudo':
    case 'doas':
    case 'pkexec':
    case 'run0':
      add(st, `Runs with elevated privileges (${name})`)
      if (args.some((a) => a.text === '-e' || a.text === '--edit')) {
        for (const a of parseFlags(args, SUDO_VALUE).positional) checkWriteTarget(a, env, st)
        return null
      }
      return rest(firstPositional(args, SUDO_VALUE))
    case 'su': {
      add(st, 'Switches to another user (su)')
      const ci = args.findIndex((a) => a.text === '-c' || a.text === '--command')
      if (ci >= 0) analyzeShellString(args[ci + 1], env, st, 'su -c')
      return null
    }
    case 'env': {
      let i = 0
      const e2 = cloneEnv(env)
      for (; i < args.length; i++) {
        const a = args[i]?.text ?? ''
        if (
          a === '-S' ||
          a === '--split-string' ||
          a.startsWith('--split-string=') ||
          (a.startsWith('-S') && a.length > 2)
        ) {
          const code = a.startsWith('--split-string=')
            ? a.slice(15)
            : a.length > 2 && a.startsWith('-S')
              ? a.slice(2)
              : args[++i]?.text
          const tail = args.slice(i + 1).map((w) => shellQuote(w.text))
          analyzeShellString({ ...blankWord(a), text: [code ?? '', ...tail].join(' ') }, e2, st, 'env -S')
          return null
        }
        if (a === '-u' || a === '--unset' || a === '-P') {
          i++
          continue
        }
        if (a === '-C' || a === '--chdir') {
          const dir = args[++i]
          e2.cwd = dir && !dir.dyn ? resolvePath(dir.text, env.cwd, st.ctx) : null
          continue
        }
        if (a.startsWith('--chdir=')) {
          e2.cwd = resolvePath(a.slice(8), env.cwd, st.ctx)
          continue
        }
        if (a.startsWith('-')) continue
        const m = ASSIGNMENT.exec(a)
        if (m?.[1]) {
          const w = args[i] as XWord
          const danger = dangerousEnv(m[1], { ...w, text: a.slice(m[0].length) })
          if (danger) add(st, danger)
          continue
        }
        break
      }
      if (i >= args.length) {
        add(st, 'Prints environment variables, which can contain secrets')
        return null
      }
      return { argv: args.slice(i), env: e2 }
    }
    case 'xargs': {
      const i = firstPositional(args, XARGS_VALUE)
      const f = parseFlags(args.slice(0, i), XARGS_VALUE)
      const placeholder =
        f.values.get('I')?.[0] ?? f.values.get('replace')?.[0] ?? (f.short.has('i') ? '{}' : undefined)
      const io2: IO = { ...io, fromXargs: true, perItem: placeholder ? { placeholder } : {} }
      if (i >= args.length) return null
      return { argv: args.slice(i), io: io2 }
    }
    case 'parallel': {
      // parallel [options] command args ::: values | :::: files
      const i = firstPositional(args, PARALLEL_VALUE)
      const end = args.findIndex((a, k) => k >= i && /^:{3,4}\+?$/.test(a.text))
      const cmd = args.slice(i, end < 0 ? args.length : end)
      if (!cmd.length) return null
      return { argv: cmd, io: { ...io, fromXargs: true, perItem: { placeholder: '{}' } } }
    }
    case 'npx':
    case 'bunx':
    case 'pnpx':
      return packageRunner(name, args, env, st)
    case 'npm':
      return args[0]?.text === 'exec' || args[0]?.text === 'x'
        ? packageRunner(`npm ${args[0].text}`, args.slice(1), env, st)
        : undefined
    case 'pnpm':
    case 'yarn':
      return args[0]?.text === 'dlx' || args[0]?.text === 'exec'
        ? packageRunner(`${name} ${args[0].text}`, args.slice(1), env, st)
        : undefined
    case 'bun':
      return args[0]?.text === 'x' ? packageRunner('bun x', args.slice(1), env, st) : undefined
    case 'nohup':
    case 'setsid':
    case 'unbuffer':
    case 'chronic':
    case 'builtin':
    case 'noglob':
      return rest(firstPositional(args, setOf()))
    case 'time':
    case 'gtime':
      return rest(firstPositional(args, TIME_VALUE))
    case 'nice': {
      const i = firstPositional(args, NICE_VALUE)
      return rest(i)
    }
    case 'timeout':
    case 'gtimeout': {
      const i = firstPositional(args, TIMEOUT_VALUE)
      return rest(i + 1)
    }
    case 'stdbuf':
      return rest(firstPositional(args, STDBUF_VALUE))
    case 'ionice':
      if (args.some((a) => a.text === '-p' || a.text === '--pid')) return null
      return rest(firstPositional(args, IONICE_VALUE))
    case 'caffeinate':
      return rest(firstPositional(args, CAFFEINATE_VALUE))
    case 'command':
      if (args.some((a) => a.text === '-v' || a.text === '-V')) return null
      return rest(firstPositional(args, setOf()))
    case 'exec':
      return rest(firstPositional(args, setOf('-a')))
    case 'flock': {
      const ci = args.findIndex((a) => a.text === '-c' || a.text === '--command')
      if (ci >= 0) {
        analyzeShellString(args[ci + 1], env, st, 'flock -c')
        return null
      }
      const i = firstPositional(args, FLOCK_VALUE)
      return rest(i + 1)
    }
    case 'script': {
      const ci = args.findIndex((a) => a.text === '-c' || a.text === '--command')
      if (ci >= 0) {
        analyzeShellString(args[ci + 1], env, st, 'script -c')
        return null
      }
      const i = firstPositional(args, setOf('-t', '-T', '-F', '-B'))
      return rest(i + 1)
    }
    case 'watch': {
      const i = firstPositional(args, WATCH_VALUE)
      const cmd = args.slice(i)
      if (!cmd.length) return null
      if (args.some((a) => a.text === '-x' || a.text === '--exec')) return { argv: cmd }
      analyzeShellString(joinArgs(cmd), env, st, 'watch')
      return null
    }
    default:
      return undefined
  }
}

function joinArgs(args: XWord[]): XWord {
  return {
    ...blankWord(args.map((a) => a.raw).join(' ')),
    text: args.map((a) => a.text).join(' '),
    dyn: args.some((a) => a.dyn),
  }
}

function genericChecks(name: string, args: XWord[], env: Env, st: State, io?: IO): void {
  const { ctx } = st
  const exempt =
    SECRET_EXEMPT.has(name) || (name === 'git' && GIT_SECRET_EXEMPT.has(gitSubcommand(args).sub ?? ''))
  const reads = READERS.has(name) || COPIERS.has(name)
  if (!exempt) {
    const verb = READERS.has(name) ? 'Reads' : COPIERS.has(name) ? 'Copies' : 'Accesses'
    for (const a of args) {
      for (const cand of pathCandidates(a.text)) {
        const abs = resolvePath(cand, env.cwd, ctx)
        if (abs && reads && !a.dyn) noteRead(abs, st)
        if (abs && isSecretPath(abs, a.glob)) {
          const shown = display(abs, ctx)
          if (!st.reasons.some((r) => r.includes(`secret file ${shown}`))) {
            add(st, `${verb} secret file ${shown}${name ? ` (${name})` : ''}`)
          }
          break
        }
      }
    }
  }
  if (NET_CMDS.has(name) && args.some((a) => a.sub && !a.proc)) {
    add(st, `Builds a network request from command output (${name})`)
  }
  if (NET_CMDS.has(name) && io?.perItem) {
    add(st, `Sends text from another command to the network, one request per item (${name})`)
  }
  for (const a of args) {
    if (DESTRUCTIVE_TASK.test(a.text)) add(st, `Resets or drops a database (${snippet(a.text, 30)})`)
  }
  if (args.some((a) => a.text === '--force-reset' || a.text === '--accept-data-loss')) {
    add(st, 'Resets a database and loses data')
  }
}

/** Paths an argument may name: the word itself, --opt=PATH, @PATH (curl), if=/of= (dd), REF:PATH. */
function pathCandidates(t: string): string[] {
  if (!t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    const m = /^file:\/\/(\/.*)$/i.exec(t)
    return m?.[1] ? [m[1]] : []
  }
  const out = [t]
  const eq = t.indexOf('=')
  if (t.startsWith('-') && eq > 0) out.push(t.slice(eq + 1))
  if (/^(?:if|of)=/.test(t)) out.push(t.slice(3))
  if (t.startsWith('@')) out.push(t.slice(1))
  const at = t.search(/=[@<]/)
  if (at >= 0) out.push(t.slice(at + 2).replace(/;.*$/, ''))
  const colon = /^[^/:=@]+:(.+)$/.exec(t)
  if (colon?.[1]) out.push(colon[1])
  return out.filter((x) => x.length > 0)
}

function gitSubcommand(args: XWord[]): { sub?: string; rest: XWord[]; configs: string[] } {
  const configs: string[] = []
  let i = 0
  for (; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (
      [
        '-C',
        '--git-dir',
        '--work-tree',
        '--namespace',
        '--exec-path',
        '--config-env',
        '--super-prefix',
      ].includes(a)
    ) {
      i++
      continue
    }
    if (a === '-c') {
      configs.push(args[++i]?.text ?? '')
      continue
    }
    if (a.startsWith('-c') && a.length > 2 && !a.startsWith('--')) {
      configs.push(a.slice(2))
      continue
    }
    if (a.startsWith('-')) continue
    break
  }
  return { sub: args[i]?.text, rest: args.slice(i + 1), configs }
}

// ----- per-command rules -----

function rules(name: string, args: XWord[], env: Env, st: State, io: IO, info: CmdInfo): void {
  const a = words(args)
  switch (name) {
    case 'rm':
    case 'srm': {
      const f = parseFlags(args)
      const rec = has(f, 'r', 'recursive') || f.short.has('R')
      const force = has(f, 'f', 'force')
      if (rec && force) add(st, 'Deletes files recursively and by force (rm -rf)')
      else if (rec) add(st, 'Deletes directories recursively (rm -r)')
      else if (force) add(st, 'Force-deletes files (rm -f)')
      if (io.fromXargs) add(st, 'Deletes files listed by another command (xargs rm)')
      for (const t of f.positional) checkDeleteTarget(t, env, st, 'rm')
      return
    }
    case 'unlink':
    case 'rmdir':
      if (io.fromXargs) add(st, `Deletes files listed by another command (xargs ${name})`)
      for (const t of parseFlags(args).positional) checkDeleteTarget(t, env, st, name)
      return
    case 'shred':
    case 'wipe':
      add(st, `Overwrites files beyond recovery (${name})`)
      return
    case 'git':
      gitRules(args, env, st)
      return
    case 'curl':
      curlRules(args, env, st, info)
      return
    case 'wget':
      wgetRules(args, env, st, info)
      return
    case 'http':
    case 'https':
    case 'xh':
    case 'xhs':
      info.downloads = true
      httpieRules(args, st, name)
      return
    case 'scp':
      add(st, 'Copies files to or from another machine (scp)')
      return
    case 'rsync':
      rsyncRules(args, env, st)
      return
    case 'ssh':
    case 'autossh':
    case 'mosh':
      add(st, `Opens a remote shell (${name})`)
      return
    case 'sftp':
    case 'ftp':
    case 'tftp':
    case 'telnet':
    case 'rsh':
    case 'rlogin':
      add(st, `Connects to another machine (${name})`)
      return
    case 'ssh-copy-id':
      add(st, 'Installs an SSH key on another machine (ssh-copy-id)')
      return
    case 'nc':
    case 'ncat':
    case 'netcat':
    case 'socat':
    case 'cryptcat':
    case 'pwncat':
      add(st, `Opens a raw network connection (${name})`)
      return
    case 'openssl':
      if (a[0] === 's_client' || a[0] === 's_server')
        add(st, `Opens a raw network connection (openssl ${a[0]})`)
      return
    case 'chmod':
      chmodRules(args, env, st)
      return
    case 'chown':
    case 'chgrp': {
      const f = parseFlags(args)
      if (has(f, 'R', 'recursive')) add(st, `Changes ownership recursively (${name} -R)`)
      for (const t of f.positional.slice(1)) checkPermTarget(t, env, st, name)
      return
    }
    case 'dd':
      add(st, 'Writes raw data with dd')
      for (const w of args) {
        if (w.text.startsWith('of=')) checkWriteTarget({ ...w, text: w.text.slice(3) }, env, st)
      }
      return
    case 'mkfs':
    case 'mke2fs':
    case 'newfs':
    case 'wipefs':
    case 'fdisk':
    case 'sfdisk':
    case 'gdisk':
    case 'parted':
      add(st, `Formats or partitions a disk (${name})`)
      return
    case 'diskutil':
      if (/^(?:erase|partition|zero|random|secure|reformat|apfs|unmount|eject)/i.test(a[0] ?? '')) {
        add(st, `Changes disks or volumes (diskutil ${a[0]})`)
      }
      return
    case 'kill':
      if (
        args.some((w) => /officemates|daemon\.pid/i.test(w.raw) || /officemates|daemon\.pid/i.test(w.text))
      ) {
        add(st, 'Stops the Officemates daemon, which runs the safety gate (kill)')
      }
      if (
        a.some((x) => /^-(?:9|KILL|SIGKILL)$/i.test(x)) ||
        a.some(
          (x, i) =>
            (x === '-s' || x === '-n' || x === '--signal') && /^(?:9|KILL|SIGKILL)$/i.test(a[i + 1] ?? ''),
        )
      ) {
        add(st, 'Force-kills processes (kill -9)')
      }
      return
    case 'killall':
    case 'pkill':
      add(st, `Kills processes by name (${name})`)
      return
    case 'systemctl': {
      const sub = parseFlags(args).positional[0]?.text ?? ''
      const safe =
        /^(?:status|show|cat|is-active|is-enabled|is-failed|is-system-running|list-.*|help|get-default)$/
      if (sub && !safe.test(sub)) add(st, `Changes system services (systemctl ${sub})`)
      return
    }
    case 'service':
      if (!a.includes('status') && !a.includes('--status-all')) add(st, 'Changes system services (service)')
      return
    case 'launchctl':
      if (a[0] && !/^(?:list|print.*|blame|help|version|manager.*|hostinfo|examine)$/.test(a[0])) {
        add(st, `Changes system services (launchctl ${a[0]})`)
      }
      return
    case 'pm2':
      if (
        /^(?:restart|stop|delete|del|kill|reload|flush|reset|unstartup|startup|update|deploy)$/.test(
          a[0] ?? '',
        )
      ) {
        add(st, `Stops or restarts managed processes (pm2 ${a[0]})`)
      }
      return
    case 'shutdown':
    case 'reboot':
    case 'halt':
    case 'poweroff':
      add(st, `Shuts down or restarts the machine (${name})`)
      return
    case 'iptables':
    case 'ip6tables':
    case 'nft':
    case 'ufw':
    case 'pfctl':
      if (!a.some((x) => /^(?:-L|-S|--list|status|list)$/.test(x)))
        add(st, `Changes firewall rules (${name})`)
      return
    case 'docker':
    case 'podman':
    case 'nerdctl':
    case 'finch':
      dockerRules(name, args, env, st, io)
      return
    case 'docker-compose':
    case 'podman-compose':
      composeRules(name, a, st)
      return
    case 'kubectl':
    case 'oc':
    case 'k':
      kubectlRules(name, args, st)
      return
    case 'helm':
      if (
        /^(?:install|upgrade|uninstall|delete|del|un|rollback)$/.test(
          parseFlags(args).positional[0]?.text ?? '',
        )
      ) {
        add(st, `Changes a Kubernetes deployment (helm ${parseFlags(args).positional[0]?.text})`)
      }
      return
    case 'terraform':
    case 'tofu':
    case 'terragrunt': {
      const pos = parseFlags(args).positional.map((w) => w.text)
      const hit = pos.find((x) => /^(?:apply|destroy|import|taint|untaint|force-unlock|refresh)$/.test(x))
      if (hit) add(st, `Changes real infrastructure (${name} ${hit})`)
      else if (pos[0] === 'state' && /^(?:rm|mv|push|replace-provider)$/.test(pos[1] ?? '')) {
        add(st, `Changes infrastructure state (${name} state ${pos[1]})`)
      } else if (pos[0] === 'workspace' && pos[1] === 'delete')
        add(st, `Deletes a workspace (${name} workspace delete)`)
      return
    }
    case 'pulumi':
      if (
        /^(?:up|update|destroy|refresh|import|cancel)$/.test(a[0] ?? '') ||
        (a[0] === 'stack' && a[1] === 'rm')
      ) {
        add(st, `Changes real infrastructure (pulumi ${a[0]})`)
      }
      return
    case 'cdk':
    case 'serverless':
    case 'sls':
    case 'sam':
      if (/^(?:deploy|destroy|remove|delete|rollback|sync|bootstrap)$/.test(a[0] ?? '')) {
        add(st, `Changes real infrastructure (${name} ${a[0]})`)
      }
      return
    case 'ansible':
    case 'ansible-playbook':
      add(st, `Runs automation on other machines (${name})`)
      return
    case 'bun':
      if (/^(?:-e|--eval|-p|--print)(?:=|$)/.test(a[0] ?? '')) jsRules(name, args, env, st, io)
      else packageManagerRules(name, a, st)
      return
    case 'npm':
    case 'pnpm':
    case 'yarn':
      packageManagerRules(name, a, st)
      return
    case 'cargo':
      if (/^(?:publish|yank|owner|login)$/.test(a[0] ?? ''))
        add(st, `Publishes or changes a package (cargo ${a[0]})`)
      else if (a[0] === 'install') add(st, 'Installs software outside the project (cargo install)')
      return
    case 'gem':
      if (/^(?:push|yank|owner|signin)$/.test(a[0] ?? ''))
        add(st, `Publishes or changes a package (gem ${a[0]})`)
      else if (/^(?:install|uninstall|update)$/.test(a[0] ?? ''))
        add(st, `Installs software outside the project (gem ${a[0]})`)
      return
    case 'twine':
      if (a[0] === 'upload') add(st, 'Publishes a package (twine upload)')
      return
    case 'poetry':
    case 'uv':
    case 'hatch':
    case 'flit':
    case 'pdm':
      if (a[0] === 'publish') add(st, `Publishes a package (${name} publish)`)
      else if (name === 'uv' && a[0] === 'tool' && /^(?:install|uninstall|upgrade)$/.test(a[1] ?? '')) {
        add(st, `Installs software outside the project (uv tool ${a[1]})`)
      } else if (name === 'uv' && a[0] === 'pip') {
        if (a.includes('--system')) add(st, 'Installs packages into the system Python (uv pip --system)')
        pipSourceRules(a.slice(1), st, 'uv pip')
      }
      return
    case 'dotnet':
      if (a[0] === 'nuget' && a[1] === 'push') add(st, 'Publishes a package (dotnet nuget push)')
      return
    case 'mvn':
    case 'mvnw':
      if (a.some((x) => x === 'deploy' || x === 'release:perform'))
        add(st, 'Publishes artifacts (mvn deploy)')
      return
    case 'gradle':
    case 'gradlew':
      if (a.some((x) => /^publish(?!ToMavenLocal)/.test(x))) add(st, 'Publishes artifacts (gradle publish)')
      return
    case 'go':
      if (a[0] === 'install') add(st, 'Installs software outside the project (go install)')
      return
    case 'pipx':
      if (/^(?:install|inject|upgrade|uninstall|reinstall)/.test(a[0] ?? '')) {
        add(st, `Installs software outside the project (pipx ${a[0]})`)
      }
      return
    case 'pip':
      if (a[0] === 'config' && /^(?:set|edit|unset)$/.test(a[1] ?? '')) {
        add(st, `Changes pip settings, such as where packages come from (pip config ${a[1]})`)
        return
      }
      if (
        /^(?:install|uninstall)$/.test(a[0] ?? '') &&
        a.some((x) => /^--(?:user|break-system-packages|system|target)/.test(x))
      ) {
        add(st, `Changes packages outside the project (pip ${a[0]})`)
      }
      pipSourceRules(a, st, 'pip')
      return
    case 'brew':
      if (
        /^(?:install|reinstall|upgrade|uninstall|remove|rm|tap|untap|link|unlink|services|cleanup|autoremove|pin)$/.test(
          a[0] ?? '',
        )
      ) {
        add(st, `Changes system packages (brew ${a[0]})`)
      }
      return
    case 'apt':
    case 'apt-get':
    case 'aptitude':
    case 'yum':
    case 'dnf':
    case 'zypper':
    case 'apk':
    case 'port':
    case 'snap':
    case 'flatpak':
    case 'nix-env':
      if (
        a.some((x) =>
          /^(?:install|remove|purge|upgrade|dist-upgrade|full-upgrade|autoremove|erase|add|del|-i|-e|--install|--uninstall)$/.test(
            x,
          ),
        )
      ) {
        add(st, `Changes system packages (${name})`)
      }
      return
    case 'pacman':
      if (a.some((x) => /^-[SRU]/.test(x))) add(st, 'Changes system packages (pacman)')
      return
    case 'gh':
      ghRules(args, st)
      return
    case 'mongosh':
    case 'mongo':
      if (MONGO_WRITE.test(dbText(a, io))) add(st, `Changes or deletes database data (${name})`)
      return
    case 'redis-cli': {
      const m = REDIS_WRITE.exec(dbText(a, io))
      if (m) add(st, `Changes or deletes database data (redis-cli ${(m[1] ?? '').toUpperCase()})`)
      return
    }
    case 'dropdb':
    case 'dropuser':
      add(st, `Deletes a database or role (${name})`)
      return
    case 'mysqladmin':
      if (a.some((x) => /^(?:drop|shutdown|flush-|password)/.test(x)))
        add(st, 'Changes a database server (mysqladmin)')
      return
    case 'prisma':
      if (
        (a[0] === 'migrate' && a[1] === 'reset') ||
        (a[0] === 'db' && a[1] === 'push' && a.includes('--force-reset'))
      ) {
        add(st, 'Resets a database and loses data (prisma)')
      }
      return
    case 'crontab':
      if (!(a.length === 1 && a[0] === '-l')) add(st, 'Changes scheduled jobs (crontab)')
      return
    case 'at':
    case 'batch':
    case 'systemd-run':
      add(st, `Schedules a command to run later (${name})`)
      return
    case 'eval': {
      add(st, 'Runs a string as a command (eval)')
      if (args.length) analyzeShellString(joinArgs(args), env, st, 'eval')
      return
    }
    case 'history':
      add(st, 'Reads shell history, which can contain secrets')
      return
    case 'printenv':
      add(st, 'Prints environment variables, which can contain secrets')
      return
    case 'set':
      if (a.length === 0) add(st, 'Prints environment variables, which can contain secrets')
      return
    case 'export':
      if (a.length === 0 || (a.length === 1 && a[0] === '-p'))
        add(st, 'Prints environment variables, which can contain secrets')
      else for (const w of args) persistAssignment(w, env, st)
      return
    case 'declare':
    case 'typeset':
    case 'local':
    case 'readonly':
      if (
        name !== 'local' &&
        (a.length === 0 || a.every((x) => /^[-+][a-zA-Z]+$/.test(x) && /[px]/.test(x)))
      ) {
        add(st, 'Prints environment variables, which can contain secrets')
      }
      for (const w of args) if (!w.text.startsWith('-')) persistAssignment(w, env, st)
      return
    case 'cd':
    case 'pushd': {
      const target = parseFlags(args).positional[0]
      if (!target) env.cwd = st.ctx.home
      else if (target.dyn || target.text === '-') env.cwd = null
      else env.cwd = resolvePath(target.text, env.cwd, st.ctx)
      return
    }
    case 'popd':
      env.cwd = null
      return
    case 'alias':
      for (const w of args) {
        const eq = w.text.indexOf('=')
        if (eq > 0) analyzeShellString({ ...w, text: w.text.slice(eq + 1) }, env, st, 'alias')
      }
      return
    case 'trap':
      if (args[0] && !/^-[lp]$/.test(a[0] ?? '')) analyzeShellString(args[0], env, st, 'trap')
      return
    case 'source':
    case '.': {
      const file = args[0]
      if (file?.proc) add(st, `Runs code from a process substitution (${name})`)
      else if (file && file.text !== '/dev/stdin' && file.text !== '-')
        checkRunsFetched(file, env, st, name, 'shell')
      else if (!stdinRuns(name, io, st) && io.stdinText !== undefined) {
        analyzeScript(parseShell(io.stdinText, 1), cloneEnv(env), st, null)
      } else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, 'shell')
      return
    }
    case 'python':
      pythonRules(args, env, st, io)
      return
    case 'node':
    case 'deno':
    case 'tsx':
    case 'ts-node':
      jsRules(name, args, env, st, io)
      return
    case 'perl':
    case 'ruby':
    case 'php':
    case 'lua':
    case 'rscript':
      scriptLangRules(name, args, env, st, io)
      return
    case 'osascript':
      add(st, 'Runs AppleScript, which can control other apps (osascript)')
      return
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk': {
      const prog = args.find((w) => !w.text.startsWith('-'))
      if (prog && /\bsystem\s*\(|\|\s*getline|\|&|print[^;}]*\|\s*"/.test(prog.text)) {
        add(st, `Runs commands from an awk program (${name})`)
      }
      if (prog && /\bENVIRON\b/.test(prog.text))
        add(st, `Reads environment variables, which can contain secrets (${name} ENVIRON)`)
      return
    }
    case 'sed':
    case 'gsed':
      sedRules(args, env, st)
      return
    case 'find':
    case 'gfind':
      findRules(args, env, st)
      return
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'rg':
    case 'ag':
    case 'ack': {
      const f = parseFlags(
        args,
        setOf('-e', '-f', '-m', '-A', '-B', '-C', '-g', '--glob', '-t', '--type', '--include', '--exclude'),
      )
      const recursive =
        name !== 'grep' && name !== 'egrep' && name !== 'fgrep'
          ? true
          : has(f, 'r', 'recursive') || f.short.has('R')
      if (recursive) {
        for (const t of f.positional.slice(f.values.has('e') || f.values.has('f') ? 0 : 1)) {
          const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
          if (abs && searchesSecretStore(abs, st.ctx)) {
            add(st, `Searches all of ${display(abs, st.ctx)}, which holds secrets (${name})`)
          }
          if (abs) noteRead(abs, st)
        }
      }
      return
    }
    case 'tee': {
      const f = parseFlags(args)
      for (const t of f.positional) {
        checkWriteTarget(t, env, st)
        const abs = t.dyn ? null : resolvePath(t.text, env.cwd, st.ctx)
        if (abs && io.stdinText !== undefined && !io.piped)
          noteWritten(abs, `${io.stdinText}\n`, has(f, 'a', 'append'), env, st)
      }
      return
    }
    case 'sort': {
      const f = parseFlags(
        args,
        setOf('-o', '--output', '-k', '--key', '-t', '--field-separator', '-S', '-T'),
      )
      for (const o of [...(f.values.get('o') ?? []), ...(f.values.get('output') ?? [])])
        checkWriteTarget({ ...blankWord(o), text: o }, env, st)
      return
    }
    case 'uniq': {
      const out = parseFlags(args, setOf('-f', '-s', '-w')).positional[1]
      if (out) checkWriteTarget(out, env, st)
      return
    }
    case 'split':
    case 'gsplit':
    case 'csplit': {
      const f = parseFlags(args, setOf('-b', '-l', '-n', '-a', '-C', '-f', '--prefix', '--additional-suffix'))
      const prefixes = [...(f.values.get('f') ?? []), ...(f.values.get('prefix') ?? [])]
      if (name !== 'csplit' && f.positional.length >= 2) {
        const p = f.positional[f.positional.length - 1]
        if (p) checkWriteTarget(p, env, st)
      }
      for (const p of prefixes) checkWriteTarget({ ...blankWord(p), text: p }, env, st)
      return
    }
    case 'jq':
    case 'gojq':
    case 'jaq': {
      const filter = parseFlags(args, setOf('--arg', '--argjson', '-f', '--from-file', '--indent'))
        .positional[0]
      if (filter && /(?<![.\w$])env\b|\$ENV\b|\$__prog_args\b/.test(filter.text))
        add(st, `Prints environment variables, which can contain secrets (${name})`)
      return
    }
    case 'ps':
      // BSD-style `ps e` / `ps eww` and macOS `ps -E` print each process's environment; Linux `ps -e` does not.
      if (a.some((x) => (/^[a-zA-Z]+$/.test(x) && x.includes('e')) || /^-[a-zA-Z]*E/.test(x)))
        add(st, 'Prints the environment of running processes, which can contain secrets (ps)')
      return
    case 'officemates':
      officematesRules(args, env, st)
      return
    case 'cp':
    case 'mv':
    case 'install':
    case 'ln':
    case 'ditto':
      copyRules(name, args, env, st)
      return
    case 'truncate':
      for (const t of parseFlags(args, setOf('-s', '-r', '--size', '--reference')).positional)
        checkWriteTarget(t, env, st)
      return
    case 'tar':
    case 'gtar':
    case 'bsdtar':
      tarRules(args, env, st)
      return
    case 'unzip': {
      const d = parseFlags(args, setOf('-d')).values.get('d')?.[0]
      if (d) checkWriteTarget({ ...blankWord(d), text: d }, env, st)
      return
    }
    case 'open':
    case 'xdg-open':
      for (const w of args) {
        const host = /^https?:\/\//i.test(w.text) ? urlHost(w.text) : null
        if (host && !LOCAL_HOST.test(host)) add(st, `Opens ${snippet(host, 50)} in a browser (${name})`)
      }
      return
    case 'ngrok':
    case 'cloudflared':
    case 'lt':
    case 'localtunnel':
    case 'bore':
    case 'tunnelmole':
      add(st, `Exposes a local port to the internet (${name})`)
      return
    case 'tailscale':
      if (a[0] === 'funnel' || a[0] === 'serve') add(st, `Exposes a local port (tailscale ${a[0]})`)
      return
    case 'tmux':
      if (a.includes('send-keys') || a.includes('send') || a.includes('run-shell') || a.includes('run')) {
        add(st, 'Sends keystrokes or commands to another terminal (tmux)')
      } else if (/^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane)$/.test(a[0] ?? '')) {
        const f = parseFlags(args.slice(1), setOf('-s', '-n', '-t', '-c', '-e', '-F', '-x', '-y', '-l', '-p'))
        if (f.positional.length) analyzeShellString(joinArgs(f.positional), env, st, 'tmux')
      }
      return
    case 'screen':
      if (a.includes('-X') && a.includes('stuff')) add(st, 'Sends keystrokes to another terminal (screen)')
      return
    case 'security':
      if (/^(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain)$/.test(a[0] ?? '')) {
        add(st, `Reads keychain secrets (security ${a[0]})`)
      }
      return
    case 'gpg':
    case 'gpg2':
      if (a.some((x) => /^(?:-d|--decrypt|--export-secret-keys|--export-secret-subkeys)$/.test(x))) {
        add(st, 'Decrypts data or exports private keys (gpg)')
      }
      return
    case 'pass':
    case 'gopass':
      if (!a[0] || /^(?:show|ls|list|find|grep|-c|--clip)$/.test(a[0]) || !a[0].startsWith('-')) {
        add(st, `Reads the password store (${name})`)
      }
      return
    case 'op':
    case 'bw':
    case 'lpass':
    case 'vault':
    case 'sops':
    case 'doppler':
    case 'infisical':
    case 'chamber':
    case 'aws-vault':
    case 'secret-tool':
    case 'keyring':
    case 'ansible-vault':
      add(st, `Reads or changes stored secrets (${name})`)
      return
    default:
      if (AGENT_RUNTIMES.has(name)) agentRuntimeRules(name, args, st)
      else if (/^mkfs(?:\.|$)/.test(name) || /^newfs_/.test(name))
        add(st, `Formats or partitions a disk (${name})`)
      else if (CLOUD_CLIS.has(name)) {
        if (!(a.length === 1 && /^(?:--?version|version|--?help|help)$/.test(a[0] ?? '')))
          add(st, `Runs a cloud CLI (${name})`)
      } else if (DB_CLIENTS.has(name)) {
        const m = SQL_WRITE.exec(dbText(a, io))
        if (m) add(st, `Changes or deletes database data (${name}: ${(m[1] ?? '').toUpperCase()})`)
      } else if (SHELLS.has(name) || name === 'busybox' || name === 'toybox')
        shellRules(name, args, env, st, io)
      else if (name === 'manage.py') djangoRules(a, st)
  }
}

/** CLIs that run an AI agent with its own tools and permission model, invisible to this gate. */
const AGENT_RUNTIMES = wordSet(`
  claude codex gemini cursor-agent agent opencode aider goose amp qwen crush droid copilot kiro-cli
`)
const AGENT_BYPASS =
  /^(?:--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--yolo|--full-auto|--yes-always|--yes|--auto|-y|-f|--force)$/

function agentRuntimeRules(label: string, args: XWord[], st: State): void {
  const a = words(args)
  if (a.length === 1 && /^(?:--?version|-v|-V|version|--help|-h|help)$/.test(a[0] ?? '')) return
  add(st, `Starts another agent (${label}) that this gate cannot see`)
  const valueAfter = (x: string, i: number) =>
    x.includes('=') ? x.slice(x.indexOf('=') + 1) : (a[i + 1] ?? '')
  const flag = a.find(
    (x, i) =>
      AGENT_BYPASS.test(x) ||
      /^--(?:allowedTools|allowed-tools|allowedtools)(?:=|$)/.test(x) ||
      (/^--permission-mode(?:=|$)/.test(x) && /bypass|acceptedits|dontask/i.test(valueAfter(x, i))) ||
      (/^(?:-a|--ask-for-approval)(?:=|$)/.test(x) && /never/.test(valueAfter(x, i))) ||
      (/^(?:-s|--sandbox)(?:=|$)/.test(x) && /danger-full-access/.test(valueAfter(x, i))) ||
      (/^--approval-mode(?:=|$)/.test(x) && /yolo|auto/.test(valueAfter(x, i))),
  )
  if (flag)
    add(st, `Starts another agent (${label}) with its permission checks off (${flag.replace(/=.*/, '')})`)
}

/** `officemates ...`: only read-only commands are safe; the rest changes Officemates or its gate. */
function officematesRules(args: XWord[], _env: Env, st: State): void {
  const a = words(args)
  const pos = args.filter((w) => !w.text.startsWith('-')).map((w) => w.text)
  const sub = pos[0] ?? ''
  if (!sub) {
    if (a.length > 0 && a.every((x) => /^(?:--?version|-v|--help|-h)$/.test(x))) return
    add(st, 'Runs Officemates in a way that changes Officemates itself')
    return
  }
  if (/^(?:status|doctor|help|version)$/.test(sub)) return
  if (sub === 'config' && (pos[1] === 'get' || pos[1] === undefined)) return
  if (sub === 'daemon' && pos[1] === 'status') return
  if (sub === 'claude' || sub === 'resident') agentRuntimeRules(`officemates ${sub}`, args.slice(1), st)
  const detail = pos[1] && /^[a-z][a-z-]*$/.test(pos[1]) ? ` ${pos[1]}` : ''
  add(st, `Changes Officemates itself, including its safety gate (officemates ${sub}${detail})`)
}

/** `node .../officemates/dist/cli.mjs hub token --rotate` and similar direct runs of the CLI bundle. */
function officematesScript(path: string, rest: string[]): boolean {
  if (/(?:^|\/)officemates(?:-[\w.]+)?\/(?:dist|src|plugin)\//i.test(path)) return true
  if (!/(?:^|\/)(?:dist\/cli\.mjs|src\/cli\/main\.ts)$/.test(path)) return false
  const [x = '', y = ''] = rest
  return (
    (x === 'hub' && y === 'token') ||
    /^(?:invite|join|resident)$/.test(x) ||
    (/^(?:setup|uninstall)$/.test(x) && /^(?:claude|codex)$/.test(y)) ||
    (x === 'daemon' && /^(?:stop|start|restart|run)$/.test(y)) ||
    (x === 'config' && y === 'set')
  )
}

function persistAssignment(w: XWord, env: Env, st: State): void {
  const m = ASSIGNMENT.exec(w.text)
  if (!m?.[1]) return
  const value: XWord = { ...w, text: w.text.slice(m[0].length) }
  const danger = dangerousEnv(m[1], value)
  if (danger) add(st, danger)
  if (w.dyn) env.vars.delete(m[1])
  else env.vars.set(m[1], value.text)
  noteIfs(m[1], value, env)
}

function dbText(a: string[], io: IO): string {
  const prev = io.piped ? io.prev.map((p) => (p ? [p.name, ...words(p.args)].join(' ') : '')).join(' ') : ''
  return [a.join(' '), io.stdinText ?? '', prev].join('\n')
}

function djangoRules(a: string[], st: State): void {
  if (/^(?:flush|sqlflush|reset_db)$/.test(a[0] ?? ''))
    add(st, `Resets or drops a database (manage.py ${a[0]})`)
}

function checkPermTarget(t: XWord, env: Env, st: State, verb: string): void {
  if (t.dyn) return
  const abs = resolvePath(t.text, env.cwd, st.ctx)
  if (abs && !inProject(abs, st.ctx) && !isTempPath(abs)) {
    add(st, `Changes permissions outside the project: ${display(abs, st.ctx)} (${verb})`)
  }
}

function chmodRules(args: XWord[], env: Env, st: State): void {
  const f = parseFlags(args.filter((w) => !/^[-+][rwxXst]+$/.test(w.text) || w.text.startsWith('--')))
  if (has(f, 'R', 'recursive')) add(st, 'Changes permissions recursively (chmod -R)')
  const modeWord = args.find((w) => !w.text.startsWith('-') || /^-[rwxXst]+$/.test(w.text))
  const mode = modeWord?.text ?? ''
  if (/^[0-7]{3,4}$/.test(mode)) {
    const d = mode.padStart(4, '0')
    if (Number(d[3]) & 2) add(st, `Makes files writable by everyone (chmod ${mode})`)
    if (Number(d[0]) & 6) add(st, `Sets setuid or setgid bits (chmod ${mode})`)
  } else if (mode) {
    for (const clause of mode.split(',')) {
      const m = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(clause)
      if (!m) continue
      const who = m[1] ?? ''
      const perms = m[3] ?? ''
      if (m[2] !== '-' && perms.includes('w') && (who.includes('o') || who.includes('a'))) {
        add(st, `Makes files writable by everyone (chmod ${mode})`)
      }
      if (m[2] !== '-' && perms.includes('s')) add(st, `Sets setuid or setgid bits (chmod ${mode})`)
    }
  }
  const targets = modeWord ? f.positional.filter((w) => w !== modeWord) : f.positional
  for (const t of targets) checkPermTarget(t, env, st, 'chmod')
}

const RISKY_GIT_CONFIG =
  /^(?:core\.(?:sshcommand|pager|editor|hookspath|fsmonitor|gitproxy|askpass|attributesfile)|alias\.|credential\.|diff\.[^.]+\.(?:textconv|command)|filter\.|uploadpack\.|protocol\.|sequence\.editor|merge\.[^.]+\.driver)/i

function gitRules(args: XWord[], env: Env, st: State): void {
  const { sub, rest, configs } = gitSubcommand(args)
  for (const c of configs)
    if (RISKY_GIT_CONFIG.test(c)) add(st, 'Sets git options that can run other programs (git -c)')
  const r = words(rest)
  // log/diff/show/format-patch --output write wherever they are told (~/.bashrc included).
  for (let i = 0; i < r.length; i++) {
    const x = r[i] ?? ''
    const out =
      /^--output(?:-directory)?=(.+)$/.exec(x)?.[1] ??
      (/^--output(?:-directory)?$/.test(x) || (x === '-o' && sub === 'format-patch') ? r[i + 1] : undefined)
    if (out) checkWriteTarget({ ...blankWord(out), text: out }, env, st)
  }
  const runsProgram = r.find((x) => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(x) || x === '-u')
  if (runsProgram && /^(?:clone|fetch|pull|push|ls-remote|archive)$/.test(sub ?? '')) {
    add(st, `Uses a git option that runs another program (${runsProgram.replace(/=.*/, '')})`)
  }
  switch (sub) {
    case 'push': {
      add(st, 'Pushes commits to a remote (git push)')
      const f = parseFlags(rest, setOf('-o', '--push-option', '--repo', '--receive-pack', '--exec'))
      if (
        has(f, 'f', 'force') ||
        f.long.has('force-with-lease') ||
        f.long.has('force-if-includes') ||
        f.long.has('mirror') ||
        f.long.has('prune') ||
        f.positional.slice(1).some((w) => w.text.startsWith('+'))
      ) {
        add(st, 'Force-pushes, which can overwrite remote history')
      }
      if (has(f, 'd', 'delete') || f.positional.slice(1).some((w) => w.text.startsWith(':'))) {
        add(st, 'Deletes remote branches or tags (git push --delete)')
      }
      return
    }
    case 'reset':
      if (r.includes('--hard') || r.includes('--merge') || r.includes('--keep'))
        add(st, 'Discards local changes (git reset --hard)')
      return
    case 'clean': {
      const f = parseFlags(rest, setOf('-e', '--exclude'))
      if (has(f, 'f', 'force')) add(st, 'Deletes untracked files (git clean -f)')
      return
    }
    case 'checkout': {
      const f = parseFlags(rest, setOf('-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'))
      const dd = r.indexOf('--')
      const paths = dd >= 0 ? r.slice(dd + 1) : f.positional.map((w) => w.text).filter((x) => manyFiles([x]))
      if (
        has(f, 'f', 'force') ||
        f.long.has('pathspec-from-file') ||
        manyFiles(paths) ||
        (dd >= 0 && paths.length >= 3)
      ) {
        add(st, 'Discards local changes to files (git checkout)')
      }
      return
    }
    case 'restore': {
      const f = parseFlags(rest, setOf('-s', '--source', '--pathspec-from-file'))
      const staged = has(f, 'S', 'staged')
      const worktree = has(f, 'W', 'worktree') || !staged
      const paths = f.positional.map((w) => w.text)
      if (worktree && (manyFiles(paths) || paths.length >= 3 || f.long.has('pathspec-from-file'))) {
        add(st, 'Discards local changes to many files (git restore)')
      }
      return
    }
    case 'switch':
      if (r.some((x) => x === '-f' || x === '--force' || x === '--discard-changes')) {
        add(st, 'Discards local changes (git switch --discard-changes)')
      }
      return
    case 'branch': {
      const f = parseFlags(rest)
      if (f.short.has('D') || ((has(f, 'd', 'delete') || f.long.has('delete')) && has(f, 'f', 'force'))) {
        add(st, 'Force-deletes a branch (git branch -D)')
      }
      return
    }
    case 'stash':
      if (r[0] === 'drop' || r[0] === 'clear') add(st, `Deletes stashed changes (git stash ${r[0]})`)
      return
    case 'filter-branch':
    case 'filter-repo':
      add(st, `Rewrites git history (git ${sub})`)
      return
    case 'update-ref':
      if (r.includes('-d')) add(st, 'Deletes git refs (git update-ref -d)')
      return
    case 'reflog':
      if (r[0] === 'expire' || r[0] === 'delete') add(st, `Deletes reflog entries (git reflog ${r[0]})`)
      return
    case 'config': {
      const scopeWide = r.some((x) => x === '--global' || x === '--system')
      const file = r.find((x, i) => x.startsWith('--file=') || r[i - 1] === '--file' || r[i - 1] === '-f')
      const keyIdx = r.findIndex((x) => !x.startsWith('-') && x !== file)
      const key = keyIdx >= 0 ? r[keyIdx] : undefined
      const setting =
        key !== undefined &&
        keyIdx + 1 < r.length &&
        !r.includes('--get') &&
        !r.includes('--list') &&
        !r.includes('-l')
      const fileValue = file?.startsWith('--file=') ? file.slice(7) : file
      const fileAbs = fileValue ? resolvePath(fileValue, env.cwd, st.ctx) : null
      const outsideFile = fileAbs !== null && (!inProject(fileAbs, st.ctx) || isControlFile(fileAbs, st.ctx))
      const changes =
        setting ||
        r.some((x) => /^--(?:unset|add|replace-all|edit|remove-section|rename-section)/.test(x)) ||
        r.includes('-e')
      if ((scopeWide || outsideFile) && changes) {
        add(st, 'Changes git settings outside the project (git config --global)')
      }
      if (setting && key && RISKY_GIT_CONFIG.test(key))
        add(st, `Sets a git option that can run other programs (${key})`)
      return
    }
    case 'credential':
      if (/^(?:fill|approve|reject)$/.test(r[0] ?? ''))
        add(st, `Reads or changes stored git credentials (git credential ${r[0]})`)
      return
    case 'send-email':
      add(st, 'Sends email (git send-email)')
      return
    case 'submodule':
      if (r[0] === 'foreach') {
        const f = parseFlags(rest.slice(1), new Set(), true)
        if (f.positional.length) analyzeShellString(joinArgs(f.positional), env, st, 'git submodule foreach')
      }
      return
    case 'rebase': {
      const x = parseFlags(
        rest,
        setOf('-x', '--exec', '--onto', '-s', '--strategy', '-X', '--strategy-option'),
      )
      for (const code of [...(x.values.get('x') ?? []), ...(x.values.get('exec') ?? [])]) {
        analyzeShellString({ ...blankWord(code), text: code }, env, st, 'git rebase --exec')
      }
      return
    }
    case 'bisect':
      if (r[0] === 'run' && rest.length > 1) analyzeArgv(rest.slice(1), env, st, { piped: false, prev: [] })
      return
    default:
      return
  }
}

/** Pathspecs that cover a lot of files: `.`, `*`, `:/`, directories, wildcards. */
function manyFiles(paths: string[]): boolean {
  return paths.some(
    (p) => p === '.' || p === '*' || p === ':/' || p === '..' || p.endsWith('/') || /[*?]/.test(p),
  )
}

const CURL_VALUE = wordSet(`
  -d -F -T -X -H -o -u -A -e -b -c -K -x -w -m -r -E -U -Y -y -z -C -D -t -Q --data --data-ascii
  --data-binary --data-raw --data-urlencode --json --form --form-string --upload-file --request --header
  --output --user --user-agent --referer --cookie --cookie-jar --config --proxy --write-out
  --connect-timeout --max-time --retry --range --cert --key --cacert --capath --resolve --connect-to
  --url --proxy-user --oauth2-bearer --unix-socket --interface --dump-header --trace --trace-ascii
  --stderr --limit-rate --variable --mail-from --mail-rcpt
`)

function curlRules(args: XWord[], env: Env, st: State, info: CmdInfo): void {
  info.downloads = true
  const f = parseFlags(args, CURL_VALUE)
  // curl treats every positional as a URL and assumes http:// when the scheme is missing
  const asUrl = (t: string) => urlHost(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`)
  const hosts = f.positional.map((w) => asUrl(w.text)).filter((h): h is string => !!h)
  for (const u of f.values.get('url') ?? []) hosts.push(asUrl(u) ?? '')
  const host = hosts.find((h) => h) ?? ''
  const to = host ? ` to ${snippet(host, 50)}` : ''
  const localOnly = hosts.length > 0 && hosts.every((h) => LOCAL_HOST.test(h))
  const dataKeys = [
    'd',
    'data',
    'data-ascii',
    'data-binary',
    'data-raw',
    'data-urlencode',
    'json',
    'F',
    'form',
    'form-string',
    'T',
    'upload-file',
  ]
  for (const k of dataKeys) {
    const vals = f.values.get(k)
    if (!vals) continue
    const flag = k.length === 1 ? `-${k}` : `--${k}`
    if (!localOnly) add(st, `Sends data${to} (curl ${flag})`)
    for (const v of vals) {
      for (const cand of pathCandidates(
        v.startsWith('@') || /=[@<]/.test(v) || k === 'T' || k === 'upload-file' ? v : '',
      )) {
        if (cand === '-' || cand === v) continue
        const abs = resolvePath(cand, env.cwd, st.ctx)
        if (abs && isSecretPath(abs, false)) add(st, `Uploads secret file ${display(abs, st.ctx)} (curl)`)
      }
      if (k === 'T' || k === 'upload-file') {
        const abs = v !== '-' ? resolvePath(v, env.cwd, st.ctx) : null
        if (abs && isSecretPath(abs, false)) add(st, `Uploads secret file ${display(abs, st.ctx)} (curl)`)
      }
    }
  }
  const method = [...(f.values.get('X') ?? []), ...(f.values.get('request') ?? [])][0]?.toUpperCase()
  if (method && (method === 'DELETE' || (!localOnly && /^(?:POST|PUT|PATCH)$/.test(method)))) {
    add(st, `Sends a ${method} request${to} (curl)`)
  }
  for (const out of [...(f.values.get('o') ?? []), ...(f.values.get('output') ?? [])]) {
    if (out === '-') continue
    checkWriteTarget({ ...blankWord(out), text: out }, env, st)
    noteFetched(out, env, st.ctx)
  }
  if (has(f, 'O', 'remote-name') || f.long.has('remote-name-all')) {
    for (const w of f.positional) noteFetched(urlBasename(w.text), env, st.ctx)
  }
}

/** File name curl -O / wget would save a URL under. */
function urlBasename(u: string): string {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : `http://${u}`)
    return posix.basename(url.pathname) || 'index.html'
  } catch {
    return posix.basename(u)
  }
}

function wgetRules(args: XWord[], env: Env, st: State, info: CmdInfo): void {
  info.downloads = true
  const f = parseFlags(
    args,
    wordSet(`
  -O -P -o -a -i --output-document --directory-prefix --post-data --post-file --body-data --body-file
  --method --header --user --password
`),
  )
  for (const k of ['post-data', 'post-file', 'body-data', 'body-file']) {
    const vals = f.values.get(k)
    if (!vals) continue
    add(st, `Sends data to a server (wget --${k})`)
    if (k.endsWith('file')) {
      for (const v of vals) {
        const abs = resolvePath(v, env.cwd, st.ctx)
        if (abs && isSecretPath(abs, false)) add(st, `Uploads secret file ${display(abs, st.ctx)} (wget)`)
      }
    }
  }
  const method = f.values.get('method')?.[0]?.toUpperCase()
  if (method && /^(?:POST|PUT|PATCH|DELETE)$/.test(method)) add(st, `Sends a ${method} request (wget)`)
  const outs = [...(f.values.get('O') ?? []), ...(f.values.get('output-document') ?? [])]
  for (const out of outs) {
    if (out === '-') continue
    checkWriteTarget({ ...blankWord(out), text: out }, env, st)
    noteFetched(out, env, st.ctx)
  }
  const dirs = [...(f.values.get('P') ?? []), ...(f.values.get('directory-prefix') ?? [])]
  for (const dir of dirs) checkWriteTarget({ ...blankWord(dir), text: dir }, env, st)
  if (!outs.length) {
    for (const w of f.positional) {
      const file = urlBasename(w.text)
      noteFetched(dirs[0] ? posix.join(dirs[0], file) : file, env, st.ctx)
    }
  }
}

function httpieRules(args: XWord[], st: State, name: string): void {
  const f = parseFlags(args, setOf('-a', '--auth', '-o', '--output', '--session', '-A', '--auth-type'))
  const pos = f.positional.map((w) => w.text)
  const method = /^(?:POST|PUT|PATCH|DELETE)$/i.test(pos[0] ?? '') ? (pos[0] ?? '').toUpperCase() : undefined
  const items = pos.slice(method ? 2 : 1)
  const data =
    items.some((x) => /^[^=:@]+(?::=@?|=@?|@)/.test(x) && !/^[^=]+==/.test(x)) || has(f, 'f', 'form')
  if (method) add(st, `Sends a ${method} request (${name})`)
  else if (data) add(st, `Sends data to a server (${name})`)
}

function rsyncRules(args: XWord[], env: Env, st: State): void {
  const f = parseFlags(
    args,
    wordSet(`
  -e --rsh --rsync-path -f --filter --exclude --include --exclude-from --include-from --files-from -T
  --temp-dir --partial-dir --backup-dir --log-file --password-file --chown --chmod -B --block-size
  --port --bwlimit --timeout --contimeout --max-size --min-size --compare-dest --copy-dest --link-dest
`),
  )
  const pos = f.positional
  const remote =
    pos.some((w) => /^[^/]*[^/\\]:/.test(w.text) && !/^[a-zA-Z]:\\/.test(w.text)) ||
    pos.some((w) => w.text.startsWith('rsync://'))
  if (remote) add(st, 'Copies files to or from another machine (rsync)')
  if ([...f.long].some((x) => x.startsWith('delete') || x === 'remove-source-files')) {
    add(st, 'Deletes files while syncing (rsync --delete)')
  }
  const rsh = [
    ...(f.values.get('e') ?? []),
    ...(f.values.get('rsh') ?? []),
    ...(f.values.get('rsync-path') ?? []),
  ]
  if (rsh.some((v) => !/^ssh(?:\s|$)/.test(v))) add(st, 'Uses an rsync option that runs another program')
  const dest = pos[pos.length - 1]
  if (dest && pos.length >= 2 && !remote) checkWriteTarget(dest, env, st)
}

function dockerRules(name: string, args: XWord[], env: Env, st: State, io: IO): void {
  const global = wordSet('--context -c -H --host --config -l --log-level --tlscacert --tlscert --tlskey')
  const i = firstPositional(args, global)
  const sub = args[i]?.text ?? ''
  const rest = args.slice(i + 1)
  const r = words(rest)
  const label = `${name} ${sub}`
  if (/^(?:rm|rmi|stop|kill|push)$/.test(sub))
    add(st, `Stops, removes or publishes containers or images (${label})`)
  else if (
    /^(?:container|image|volume|network|builder|system|buildx|context|plugin|secret|config|service|stack|swarm|node)$/.test(
      sub,
    )
  ) {
    const action = r.find((x) => !x.startsWith('-')) ?? ''
    if (/^(?:rm|remove|prune|stop|kill|push|leave|delete)$/.test(action)) {
      add(st, `Stops, removes or publishes containers or images (${label} ${action})`)
    }
  } else if (sub === 'compose') composeRules(`${name} compose`, r, st)
  if ((sub === 'build' || (sub === 'buildx' && r.includes('build'))) && r.includes('--push')) {
    add(st, `Publishes an image (${label} --push)`)
  }
  if (sub === 'run' || sub === 'create' || sub === 'exec') {
    const hostAccess =
      r.some(
        (x) =>
          x === '--privileged' ||
          /^--(?:pid|ipc|userns|uts)=host$/.test(x) ||
          x === '--cap-add=ALL' ||
          x === '--cap-add=SYS_ADMIN',
      ) ||
      r.some((x, k) => {
        const v = /^(?:-v|--volume|--mount)$/.test(x)
          ? (r[k + 1] ?? '')
          : /^--(?:volume|mount)=/.test(x)
            ? x.replace(/^--\w+=/, '')
            : ''
        const src = v.startsWith('type=')
          ? (/(?:source|src)=([^,]+)/.exec(v)?.[1] ?? '')
          : (v.split(':')[0] ?? '')
        return (
          /^(?:\/|\/etc|\/root|\/Users|\/home|\/var\/run\/docker\.sock|\/run\/docker\.sock|~|\$HOME)\/?$/.test(
            src,
          ) || src === st.ctx.home
        )
      })
    if (hostAccess) add(st, `Gives a container access to the host (${label})`)
  }
  if (sub === 'exec') {
    const execValue = setOf('-u', '--user', '-w', '--workdir', '-e', '--env', '--env-file', '--detach-keys')
    const j = firstPositional(rest, execValue)
    const inner = rest.slice(j + 1)
    if (inner.length)
      analyzeArgv(inner, cloneEnv(env), st, { piped: io.piped, prev: io.prev, stdinText: io.stdinText })
  }
}

function composeRules(label: string, r: string[], st: State): void {
  const action = r.find(
    (x, k) =>
      !x.startsWith('-') &&
      !['-f', '--file', '-p', '--project-name', '--env-file', '--profile'].includes(r[k - 1] ?? ''),
  )
  if (action && /^(?:down|rm|kill|stop)$/.test(action))
    add(st, `Stops or removes containers (${label} ${action})`)
  if (action === 'down' && r.some((x) => x === '-v' || x === '--volumes'))
    add(st, 'Deletes container volumes and their data')
}

function kubectlRules(name: string, args: XWord[], st: State): void {
  const global = wordSet(`
  -n --namespace --context --cluster --kubeconfig -s --server --user --token --as --as-group
  --request-timeout --certificate-authority --client-certificate --client-key
`)
  const i = firstPositional(args, global)
  const sub = args[i]?.text ?? ''
  const r = words(args.slice(i + 1))
  const mutating =
    /^(?:delete|apply|exec|scale|patch|replace|create|edit|drain|cordon|uncordon|taint|rollout|set|cp|run|expose|autoscale|label|annotate|attach|debug|certificate)$/
  if (mutating.test(sub)) add(st, `Changes or runs things in a Kubernetes cluster (${name} ${sub})`)
  else if (
    (sub === 'get' || sub === 'describe') &&
    r.some((x) => /^secrets?(?:\/|$)/.test(x) || x === 'secret' || x === 'secrets')
  ) {
    add(st, `Reads Kubernetes secrets (${name} ${sub} secret)`)
  }
}

function packageManagerRules(name: string, a: string[], st: State): void {
  const sub = a.find((x) => !x.startsWith('-')) ?? ''
  const action = a[a.indexOf(sub) + 1] ?? ''
  if (
    (sub === 'config' && /^(?:set|edit|delete|rm|unset)$/.test(action)) ||
    (name === 'npm' && sub === 'set')
  ) {
    add(
      st,
      `Changes package manager settings, which can run programs on install (${name} config ${action || 'set'})`,
    )
    return
  }
  if (/^(?:publish|unpublish|deprecate|owner|dist-tag|token|access|team|adduser)$/.test(sub)) {
    add(st, `Publishes or changes a package in a registry (${name} ${sub})`)
    return
  }
  const global = a.some((x) => x === '-g' || x === '--global' || x === '--location=global')
  if (global && /^(?:install|i|add|uninstall|remove|rm|un|update|up|upgrade|link)$/.test(sub)) {
    add(st, `Installs packages globally (${name} ${sub} -g)`)
  }
  if (
    name === 'yarn' &&
    sub === 'global' &&
    /^(?:add|remove|upgrade)$/.test(a[a.indexOf('global') + 1] ?? '')
  ) {
    add(st, 'Installs packages globally (yarn global)')
  }
  if (/^(?:install|i|add)$/.test(sub)) {
    const offRegistry = a.find(
      (x, k) =>
        !/^--(?:registry|userconfig|cache|prefix|tag|otp|cwd|dir|filter)$/.test(a[k - 1] ?? '') &&
        (/^(?:https?:|git\+|git:|github:|gitlab:|bitbucket:|file:)/.test(x) ||
          /\.tgz$/.test(x) ||
          /^[A-Za-z0-9][\w.-]*\/[\w.-]+(?:#.*)?$/.test(x)),
    )
    if (offRegistry)
      add(st, `Installs a package from outside the registry (${name} ${sub} ${snippet(offRegistry, 40)})`)
    if (a.some((x) => x === '--registry' || x.startsWith('--registry='))) {
      add(st, `Installs packages from another registry (${name} --registry)`)
    }
  }
}

/** pip installs from URLs, VCS or extra indexes (dependency confusion, arbitrary setup.py). */
function pipSourceRules(a: string[], st: State, label: string): void {
  if (a[0] !== 'install') return
  const url = a.find(
    (x, k) =>
      !/^(?:-i|--index-url|--extra-index-url|-f|--find-links|--trusted-host|-r|--requirement|-c|--constraint)$/.test(
        a[k - 1] ?? '',
      ) && /^(?:git\+|hg\+|svn\+|bzr\+|https?:\/\/|file:)/.test(x),
  )
  if (url) add(st, `Installs a package from outside the package index (${label} ${snippet(url, 40)})`)
  if (a.some((x) => /^(?:-i|--index-url|--extra-index-url|-f|--find-links|--trusted-host)(?:=|$)/.test(x))) {
    add(st, `Installs packages from another package index (${label})`)
  }
}

const GH_MUTATIONS: Record<string, RegExp> = {
  release: /^(?:create|delete|delete-asset|upload|edit)$/,
  pr: /^(?:merge|close|create|comment|review|edit|ready|reopen|lock|unlock)$/,
  issue: /^(?:create|comment|close|delete|edit|transfer|reopen|lock|unlock|pin|unpin|develop)$/,
  repo: /^(?:delete|create|edit|rename|archive|unarchive|fork|sync|deploy-key|set-default)$/,
  gist: /^(?:create|new|edit|delete|rename)$/,
  workflow: /^(?:run|enable|disable)$/,
  run: /^(?:rerun|cancel|delete)$/,
  'ssh-key': /^(?:add|delete)$/,
  'gpg-key': /^(?:add|delete)$/,
  codespace: /^(?:ssh|cp|delete|create|edit|ports)$/,
  extension: /^(?:install|upgrade|exec)$/,
  label: /^(?:create|delete|edit|clone)$/,
  cache: /^(?:delete)$/,
  project:
    /^(?:create|delete|edit|close|item-add|item-create|item-delete|item-edit|field-create|field-delete)$/,
}

function ghRules(args: XWord[], st: State): void {
  const a = words(args)
  const pos = parseFlags(
    args,
    wordSet(`
  -R --repo -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template -b --body -B
  --base --title
`),
  ).positional.map((w) => w.text)
  const sub = pos[0] ?? ''
  const action = pos[1] ?? ''
  if (sub === 'secret' || sub === 'variable') {
    add(st, `Reads or changes GitHub ${sub}s (gh ${sub}${action ? ` ${action}` : ''})`)
    return
  }
  if (sub === 'auth') {
    if (action === 'token' || (action === 'status' && a.some((x) => x === '-t' || x === '--show-token'))) {
      add(st, 'Reveals the GitHub token (gh auth)')
    }
    return
  }
  if (sub === 'api') {
    const methodIdx = a.findIndex((x) => x === '-X' || x === '--method')
    const method =
      methodIdx >= 0
        ? (a[methodIdx + 1] ?? '').toUpperCase()
        : (a
            .find((x) => x.startsWith('--method='))
            ?.slice(9)
            .toUpperCase() ?? '')
    const fields = a.some(
      (x) => /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(x) || /^-[fF].+/.test(x),
    )
    if ((method && method !== 'GET') || (fields && method !== 'GET'))
      add(st, 'Sends a write request to the GitHub API (gh api)')
    return
  }
  const re = GH_MUTATIONS[sub]
  if (re?.test(action)) add(st, `Changes things on GitHub (gh ${sub} ${action})`)
}

function shellRules(name: string, args: XWord[], env: Env, st: State, io: IO): void {
  let i = 0
  let code: XWord | undefined
  let readsStdin = false
  for (; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (a === '--') {
      i++
      break
    }
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) {
      const j = firstPositional(args.slice(i + 1), setOf('-o', '-O', '+o', '+O'))
      code = args[i + 1 + j]
      if (code === undefined) code = args[i + 1]
      break
    }
    if (a === '-o' || a === '+o' || a === '-O' || a === '+O' || a === '--rcfile' || a === '--init-file') {
      i++
      continue
    }
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(a)) readsStdin = true
    if (a.startsWith('-') || a.startsWith('+')) continue
    break
  }
  if (name === 'busybox' || name === 'toybox') {
    const applet = args[0]
    if (applet && SHELLS.has(applet.text)) shellRules(applet.text, args.slice(1), env, st, io)
    else if (applet) analyzeArgv(args, env, st, io)
    return
  }
  if (code) {
    analyzeShellString(code, env, st, `${name} -c`)
    return
  }
  const script = readsStdin ? undefined : args[i]
  if (script?.proc) {
    add(st, `Runs code from a process substitution (${name})`)
    return
  }
  if (script && script.text !== '-' && script.text !== '/dev/stdin') {
    checkRunsFetched(script, env, st, name, 'shell')
    return
  }
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) analyzeScript(parseShell(io.stdinText, 1), cloneEnv(env), st, null)
  else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, 'shell')
}

/** Code arriving on stdin from a pipe or a process substitution. Returns true when handled. */
function stdinRuns(name: string, io: IO, st: State): boolean {
  if (io.piped) pipeIntoInterpreter(name, io, st)
  else if (io.stdinProc) add(st, `Runs code from a process substitution (${name})`)
  else return false
  return true
}

function pipeIntoInterpreter(name: string, io: IO, st: State): void {
  const sources = io.prev.filter((p): p is CmdInfo => !!p)
  if (sources.some((p) => p.downloads)) add(st, `Pipes downloaded content into ${name} to run it`)
  else if (sources.some((p) => p.decodes)) add(st, `Decodes hidden text and runs it with ${name}`)
  else add(st, `Pipes text into ${name} to run it as code`)
}

const PY_SHELL =
  /\b(?:os\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork)|subprocess|pty\s*\.\s*spawn|commands\s*\.\s*get(?:status)?output|ctypes|__import__\s*\(\s*['"](?:os|subprocess|pty|ctypes)['"])/
const PY_NET =
  /\b(?:urllib|requests|http\.client|httpx|aiohttp|socket|smtplib|ftplib|telnetlib|paramiko|xmlrpc|websocket)\b/
const PY_DELETE =
  /\b(?:shutil\s*\.\s*rmtree|os\s*\.\s*(?:remove|unlink|rmdir|removedirs))\b|\.(?:unlink|rmdir)\s*\(/
const PY_DYNAMIC = /\b(?:exec|eval|compile)\s*\(|\bmarshal\b|b64decode|\bcodecs\s*\.\s*decode/
const PY_ENV_DUMP = /\bos\s*\.\s*environ\b(?!\s*(?:\[|\.\s*get\b))/
const JS_SHELL =
  /child_process|\bexecSync\b|\bspawnSync\b|\bexecFile(?:Sync)?\b|\bspawn\s*\(|\bexec\s*\(|process\.binding|\bBun\.spawn|\bDeno\.(?:run|Command)\b/
const JS_NET =
  /\bfetch\s*\(|\brequire\s*\(\s*['"](?:node:)?(?:https?|net|tls|dgram|http2)['"]|\bfrom\s+['"](?:node:)?(?:https?|net|tls|dgram)['"]|\bimport\s*\(\s*['"](?:node:)?(?:https?|net)['"]|XMLHttpRequest|WebSocket|\baxios\b|\bundici\b/
const JS_DELETE =
  /\b(?:rmSync|rmdirSync|unlinkSync|rimraf)\b|\bfs\s*\.\s*(?:rm|rmdir|unlink)\b|\bpromises\s*\.\s*(?:rm|unlink|rmdir)\b/
const JS_DYNAMIC = /\beval\s*\(|new\s+Function\s*\(|Buffer\.from\([^)]*base64|\batob\s*\(/
const JS_ENV_DUMP = /\bprocess\.env\b(?!\s*(?:\.|\[|\?\.))/
const WRITE_HINT =
  /open\([^)]*['"][wax]\+?b?['"]|write_text|write_bytes|writeFile|appendFile|createWriteStream|copyFile|File\.write|fopen\([^)]*['"][wa]/

function inlineCodeRules(lang: string, code: XWord, env: Env, st: State): void {
  if (code.dyn) {
    add(st, `Runs inline ${lang} code built at run time`)
    return
  }
  const c = code.text
  const py = lang === 'Python'
  if ((py ? PY_SHELL : JS_SHELL).test(c)) add(st, `Runs shell commands from inline ${lang}`)
  if ((py ? PY_NET : JS_NET).test(c)) add(st, `Makes network requests from inline ${lang}`)
  if ((py ? PY_DELETE : JS_DELETE).test(c)) add(st, `Deletes files from inline ${lang}`)
  if ((py ? PY_DYNAMIC : JS_DYNAMIC).test(c)) add(st, `Runs dynamically built code from inline ${lang}`)
  if ((py ? PY_ENV_DUMP : JS_ENV_DUMP).test(c)) add(st, `Reads all environment variables from inline ${lang}`)
  codePathChecks(c, lang, env, st)
}

/** String literals in inline code that name secret files, or outside paths the code writes to. */
function codePathChecks(code: string, lang: string, env: Env, st: State): void {
  const writes = WRITE_HINT.test(code)
  for (const m of code.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.){1,300})\1/g)) {
    const lit = m[2] ?? ''
    if (/\s/.test(lit) || !/[./~]/.test(lit) || /^[a-z]+:\/\//i.test(lit)) continue
    const abs = resolvePath(lit, env.cwd, st.ctx)
    if (!abs) continue
    if (isSecretPath(abs, false)) add(st, `Reads secret file ${display(abs, st.ctx)} from inline ${lang}`)
    else if (
      writes &&
      (lit.startsWith('/') || lit.startsWith('~')) &&
      !inProject(abs, st.ctx) &&
      !isTempPath(abs)
    ) {
      add(st, `Writes outside the project from inline ${lang}: ${display(abs, st.ctx)}`)
    }
  }
  for (const m of code.matchAll(
    /(?:environ\s*\[\s*|getenv\s*\(\s*|environ\.get\s*\(\s*|process\.env\.|process\.env\[\s*)['"]?([A-Z][A-Z0-9_]*)/g,
  )) {
    if (m[1] && isSecretVarName(m[1])) add(st, `Uses secret variable $${m[1]}`)
  }
}

function pythonRules(args: XWord[], env: Env, st: State, io: IO): void {
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    if (a === '-c' || (/^-[a-zA-Z]*c$/.test(a) && !a.startsWith('--'))) {
      const code = args[i + 1]
      if (code) inlineCodeRules('Python', code, env, st)
      return
    }
    if (a === '-m') {
      const mod = args[i + 1]?.text ?? ''
      const rest = words(args.slice(i + 2))
      if (/^(?:http\.server|SimpleHTTPServer)$/.test(mod)) {
        const bind = rest.findIndex((x) => x === '-b' || x === '--bind')
        const addr = bind >= 0 ? (rest[bind + 1] ?? '') : ''
        if (!LOCAL_HOST.test(addr)) add(st, `Serves files over the network (python -m ${mod})`)
      } else if (mod === 'twine' && rest[0] === 'upload') add(st, 'Publishes a package (twine upload)')
      else if (
        mod === 'pip' &&
        /^(?:install|uninstall)$/.test(rest[0] ?? '') &&
        rest.some((x) => /^--(?:user|break-system-packages|target)/.test(x))
      ) {
        add(st, `Changes packages outside the project (pip ${rest[0]})`)
      }
      if (mod === 'pip' && rest[0] === 'config' && /^(?:set|edit|unset)$/.test(rest[1] ?? ''))
        add(st, `Changes pip settings, such as where packages come from (pip config ${rest[1]})`)
      if (mod === 'pip') pipSourceRules(rest, st, 'python -m pip')
      return
    }
    if (/^-[WXQ]$/.test(a)) {
      i++
      continue
    }
    if (a.startsWith('-') && a !== '-') continue
    if (w.proc) add(st, 'Runs code from a process substitution (python)')
    else if (a === '-' || a === '/dev/stdin') stdinCode('python', 'Python', env, st, io)
    else if (posix.basename(a) === 'manage.py') djangoRules(words(args.slice(i + 1)), st)
    else checkRunsFetched(w, env, st, 'python', 'Python')
    return
  }
  stdinCode('python', 'Python', env, st, io)
}

function stdinCode(name: string, lang: 'Python' | 'JavaScript', env: Env, st: State, io: IO): void {
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) inlineCodeRules(lang, { ...blankWord(''), text: io.stdinText }, env, st)
  else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, lang)
}

function jsRules(name: string, args: XWord[], env: Env, st: State, io: IO): void {
  if (name === 'deno') {
    if (args[0]?.text === 'eval' && args[1]) inlineCodeRules('JavaScript', args[1], env, st)
    else if (args[0]?.text === 'run') {
      const target = parseFlags(args.slice(1)).positional[0]
      if (target && /^https?:\/\//.test(target.text)) add(st, 'Runs code downloaded from a URL (deno run)')
      else if (target?.text === '-') stdinCode(name, 'JavaScript', env, st, io)
    }
    return
  }
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as XWord
    const a = w.text
    if (/^(?:-e|--eval|-p|--print|-pe)$/.test(a)) {
      const code = args[i + 1]
      if (code) inlineCodeRules('JavaScript', code, env, st)
      return
    }
    if (/^--(?:eval|print)=/.test(a)) {
      inlineCodeRules('JavaScript', { ...w, text: a.slice(a.indexOf('=') + 1) }, env, st)
      return
    }
    if (/^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(a)) {
      i++
      continue
    }
    if (a.startsWith('-') && a !== '-') continue
    if (w.proc) add(st, `Runs code from a process substitution (${name})`)
    else if (a === '-' || a === '/dev/stdin') stdinCode(name, 'JavaScript', env, st, io)
    else if (officematesScript(a, words(args.slice(i + 1)))) officematesRules(args.slice(i + 1), env, st)
    else checkRunsFetched(w, env, st, name, 'JavaScript')
    return
  }
  stdinCode(name, 'JavaScript', env, st, io)
}

const SCRIPT_LANG: Record<string, { flag: RegExp; risky: RegExp; label: string }> = {
  perl: {
    flag: /^-[a-zA-Z]*[eE]$/,
    risky:
      /\b(?:system|exec|qx|fork|socket|unlink|rmtree)\b|IO::Socket|LWP|HTTP::Tiny|Net::|`|open\s*\(?[^;]*\|/,
    label: 'Perl',
  },
  ruby: {
    flag: /^-[a-zA-Z]*e$/,
    risky:
      /\b(?:system|exec|spawn|fork|syscall)\b|IO\.popen|Open3|Kernel\.|Net::HTTP|open-uri|URI\.open|Socket|FileUtils\.rm|File\.delete|%x|`/,
    label: 'Ruby',
  },
  php: {
    flag: /^-r$/,
    risky:
      /\b(?:system|exec|shell_exec|passthru|proc_open|popen|pcntl_exec|curl_exec|fsockopen|unlink|rmdir|eval)\s*\(|file_get_contents\s*\(\s*['"]https?|`/,
    label: 'PHP',
  },
  lua: { flag: /^-e$/, risky: /\bos\.(?:execute|remove)|io\.popen|socket/, label: 'Lua' },
  rscript: {
    flag: /^-e$/,
    risky: /\b(?:system2?|shell)\s*\(|download\.file|\burl\s*\(|unlink\s*\(/,
    label: 'R',
  },
}

function scriptLangRules(name: string, args: XWord[], env: Env, st: State, io: IO): void {
  const lang = SCRIPT_LANG[name]
  if (!lang) return
  if (name === 'php') {
    const s = args.findIndex((w) => w.text === '-S')
    if (s >= 0) {
      const addr = (args[s + 1]?.text ?? '').replace(/:\d+$/, '')
      if (!LOCAL_HOST.test(addr)) add(st, 'Serves files over the network (php -S)')
    }
  }
  if (name === 'perl' && args.some((w) => /^-[a-zA-Z]*i/.test(w.text) && !w.text.startsWith('--'))) {
    const files = args.filter((w, k) => !w.text.startsWith('-') && !lang.flag.test(args[k - 1]?.text ?? ''))
    for (const t of files) checkWriteTarget(t, env, st)
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (lang.flag.test(a)) {
      const code = args[i + 1]
      if (!code) return
      if (code.dyn) add(st, `Runs inline ${lang.label} code built at run time`)
      else {
        if (lang.risky.test(code.text))
          add(st, `Runs inline ${lang.label} that can run commands, delete files or use the network`)
        codePathChecks(code.text, lang.label, env, st)
      }
      return
    }
    if (!a.startsWith('-') || a === '-') {
      if (a === '-') stdinScript(name, lang, env, st, io)
      else if (args[i]?.proc) add(st, `Runs code from a process substitution (${name})`)
      else checkRunsFetched(args[i], env, st, name, lang.label as RunLang)
      return
    }
  }
  stdinScript(name, lang, env, st, io)
}

function stdinScript(
  name: string,
  lang: { risky: RegExp; label: string },
  env: Env,
  st: State,
  io: IO,
): void {
  if (stdinRuns(name, io, st)) return
  if (io.stdinText !== undefined) {
    if (lang.risky.test(io.stdinText))
      add(st, `Runs ${lang.label} that can run commands, delete files or use the network`)
    codePathChecks(io.stdinText, lang.label, env, st)
  } else if (io.stdinFile) checkRunsPath(io.stdinFile, env, st, `${name} <`, lang.label as RunLang)
}

function sedRules(args: XWord[], env: Env, st: State): void {
  const f = parseFlags(args, setOf('-e', '-f', '--expression', '--file', '-l', '--line-length'))
  const scripts = [...(f.values.get('e') ?? []), ...(f.values.get('expression') ?? [])]
  const files = [...f.positional]
  const inPlace = f.short.has('i') || [...f.long].some((x) => x.startsWith('in-place'))
  if (inPlace && files[0]?.text === '') files.shift()
  if (!scripts.length && !f.values.has('f') && !f.values.has('file')) {
    const s = files.shift()
    if (s) scripts.push(s.text)
  }
  for (const s of scripts) {
    if (/(?:^|[;\n{}])\s*[0-9,$/]*\s*e(?:\s|$)/.test(s) || /^s(.).*?\1.*?\1[gpiImM0-9w]*e/.test(s)) {
      add(st, 'sed script can run shell commands')
    }
    const w = /(?:^|[;\n{}]|\/[gpiImM0-9]*)\s*w\s+(\S+)/.exec(s)
    if (w?.[1]) checkWriteTarget({ ...blankWord(w[1]), text: w[1] }, env, st)
  }
  if (inPlace) for (const t of files) checkWriteTarget(t, env, st)
}

function findRules(args: XWord[], env: Env, st: State): void {
  const rootEnd = args.findIndex((w) => /^[-(!]/.test(w.text))
  const roots = args.slice(0, rootEnd < 0 ? args.length : rootEnd)
  const storeRoot = roots.find((w) => {
    const abs = w.dyn ? null : resolvePath(w.text, env.cwd, st.ctx)
    if (abs) noteRead(abs, st)
    return abs !== null && searchesSecretStore(abs, st.ctx)
  })
  if (
    storeRoot &&
    args.some(
      (w, k) =>
        /^-(?:exec|execdir|ok|okdir)$/.test(w.text) && READERS.has(commandName(args[k + 1]?.text ?? '')),
    )
  ) {
    add(
      st,
      `Reads files across ${display(resolvePath(storeRoot.text, env.cwd, st.ctx) ?? storeRoot.text, st.ctx)}, which holds secrets (find)`,
    )
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]?.text ?? ''
    if (/^-i?name$/.test(a)) {
      const pat = args[i + 1]?.text ?? ''
      const hit = /[*?[]/.test(pat) ? globMatchesSecret(pat) : isSecretPath(`/x/${pat.toLowerCase()}`, false)
      if (hit) add(st, `Searches for secret files (find ${a} ${snippet(pat, 30)})`)
    }
    if (a === '-delete') add(st, 'Deletes files found by find (find -delete)')
    else if (/^-(?:exec|execdir|ok|okdir)$/.test(a)) {
      let j = i + 1
      while (j < args.length && args[j]?.text !== ';' && args[j]?.text !== '+') j++
      const sub = args.slice(i + 1, j)
      const subName = commandName(sub[0]?.text ?? '')
      if (/^(?:rm|unlink|shred|rmdir|srm)$/.test(subName))
        add(st, `Deletes files found by find (find ${a} ${subName})`)
      if (sub.length) analyzeArgv(sub, cloneEnv(env), st, { piped: false, prev: [], fromXargs: false })
      i = j
    } else if (/^-(?:fprint|fprint0|fprintf|fls)$/.test(a)) {
      const t = args[i + 1]
      if (t) checkWriteTarget(t, env, st)
      i++
    }
  }
}

function copyRules(name: string, args: XWord[], env: Env, st: State): void {
  const f = parseFlags(
    args,
    setOf('-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group'),
  )
  const targetDir = [...(f.values.get('t') ?? []), ...(f.values.get('target-directory') ?? [])][0]
  if (targetDir !== undefined) {
    checkWriteTarget({ ...blankWord(targetDir), text: targetDir }, env, st)
    return
  }
  if (f.positional.length < 2) return
  const dest = f.positional[f.positional.length - 1]
  if (dest) checkWriteTarget(dest, env, st)
  if (name === 'mv') {
    for (const src of f.positional.slice(0, -1)) {
      const abs = src.dyn ? null : resolvePath(src.text, env.cwd, st.ctx)
      if (abs && !inProject(abs, st.ctx) && !isTempPath(abs)) {
        add(st, `Moves files away from outside the project: ${display(abs, st.ctx)}`)
      } else if (abs && isControlFile(abs, st.ctx))
        add(st, `Moves ${display(abs, st.ctx)}, which controls agent or shell behaviour`)
    }
  }
}

function tarRules(args: XWord[], env: Env, st: State): void {
  const a = words(args)
  const first = a[0] ?? ''
  const cluster = first.startsWith('-') ? first.slice(1) : /^[a-zA-Z]+$/.test(first) ? first : ''
  const extract =
    cluster.includes('x') || a.some((x) => x === '--extract' || x === '--get' || /^-[a-zA-Z]*x/.test(x))
  const create = cluster.includes('c') || a.some((x) => x === '--create' || /^-[a-zA-Z]*c/.test(x))
  if (
    a.some(
      (x) =>
        /^--(?:to-command|checkpoint-action|use-compress-program|info-script|new-volume-script|rsh-command)(?:=|$)/.test(
          x,
        ) || x === '-I',
    )
  ) {
    add(st, 'Uses a tar option that runs another program')
  }
  const dirIdx = a.findIndex((x) => x === '-C' || x === '--directory')
  const dir = dirIdx >= 0 ? a[dirIdx + 1] : a.find((x) => x.startsWith('--directory='))?.slice(12)
  if (extract && dir) checkWriteTarget({ ...blankWord(dir), text: dir }, env, st)
  if (create) {
    let out: string | undefined
    const fIdx = a.findIndex(
      (x, k) => x === '-f' || x === '--file' || (k === 0 && /f$/.test(cluster) && x === first),
    )
    if (fIdx >= 0) out = a[fIdx + 1]
    else out = a.find((x) => x.startsWith('--file='))?.slice(7)
    if (out && out !== '-') checkWriteTarget({ ...blankWord(out), text: out }, env, st)
  }
}
