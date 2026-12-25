// Reviews the tools that coding agents have built in: files, search, web, patches and shells. Shell commands are
// handed to the command walker. A tool this file does not know asks.

import { posix } from 'node:path'
import { analyzeCommandString } from '../commands/walk'
import { noteRead, reportWrite } from '../files/access'
import { display, resolvePath } from '../files/paths'
import { globMatchesSecret, isSecretPath, searchesSecretStore } from '../files/secrets'
import { knownContent } from '../files/written'
import { SCRIPT_CONTENT_MAX } from '../limits'
import { patchPaths } from '../programs/patch-files'
import { urlHost } from '../programs/requests'
import { reportRequest } from '../rules/requests'
import { add, addTaint, newState } from '../state'
import { snippet, wordSet } from '../text'
import type { State, ToolCategory } from '../types'
import { commandText, secretsInInput, str, strList } from './input'
import { classifyMcpResource } from './mcp'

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
  artifact: 'Publishes content outside this computer',
}
const QUIET_BUILTINS = new Set(['crondelete', 'pushnotification'])

function classifyFetch(url: string | undefined, st: State): void {
  if (!url) {
    add(st, 'URL is not available for review')
    return
  }
  const host = urlHost(url)
  if (host === null) add(st, 'Fetches a URL that could not be parsed')
  else if (host === '') add(st, 'Fetches a local file URL')
  else reportRequest(url, undefined, st)
  // Local services (admin APIs, key-value stores, metrics) answer with private data too.
  addTaint(st, host ? `fetches ${snippet(host, 60)}` : 'fetches a URL')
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
  st.writes.set(abs, full ? knownContent(input.content as string) : null)
  if (text && isShellScript(abs, text)) {
    if (text.length > SCRIPT_CONTENT_MAX) add(st, 'Written script is too long to review fully')
    const inner = newState(st.ctx, st.walker)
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

/** Reviews a call to a built-in tool: adds reasons to `st` and returns the category. */
export function classifyBuiltin(tool: string, input: Record<string, unknown>, st: State): ToolCategory {
  const key = tool.toLowerCase()
  if (EXEC_TOOLS.has(key)) return classifyCommand(key, input, st)
  if (EXEC_CONTROL_TOOLS.has(key)) return 'exec'
  if (key === 'powershell') {
    add(st, 'PowerShell commands are not analysed')
    return 'exec'
  }
  if (NETWORK_TOOLS.has(key)) {
    classifyFetch(str(input, 'url'), st)
    return 'network'
  }
  if (WRITE_TOOLS.has(key)) {
    classifyWrite(key, input, st)
    return 'write'
  }
  if (PATCH_TOOLS.has(key)) {
    classifyPatch(str(input, 'patch', 'input', 'command', 'content'), st)
    return 'write'
  }
  if (READ_TOOLS.has(key)) {
    classifyRead(key, input, st)
    return 'read'
  }
  if (key in RISKY_BUILTINS) add(st, RISKY_BUILTINS[key] ?? 'Unrecognised tool')
  else if (!QUIET_BUILTINS.has(key))
    add(st, `Unrecognised tool ${snippet(tool, 60) || '(no name)'}: its effects cannot be checked`)
  return 'unknown'
}

function classifyCommand(key: string, input: Record<string, unknown>, st: State): ToolCategory {
  const command = commandText(input)
  if (command === undefined) {
    add(st, 'Command text is not available for review')
    return 'exec'
  }
  // Monitor and background Bash calls keep running while the turn goes on (and writes more files).
  if (key === 'monitor' || input.run_in_background === true) {
    st.background = true
    st.readOnly = false
  }
  analyzeCommandString(command, st)
  secretsInInput(command, 'Command', st)
  return st.readOnly ? 'read' : 'exec'
}

function classifyPatch(patch: string | undefined, st: State): void {
  if (patch === undefined) {
    add(st, 'Patch text is not available for review')
    return
  }
  if (/^diff --git "/m.test(patch)) add(st, 'Patch names files in quoted form, which is not checked here')
  for (const p of patchPaths(patch)) {
    const abs = checkFileWrite(p, st)
    if (abs) st.writes.set(abs, null)
  }
}

function classifyRead(key: string, input: Record<string, unknown>, st: State): void {
  if (CONTENT_READERS.has(key)) {
    const files = strList(
      input,
      'file_path',
      'absolute_path',
      'path',
      'notebook_path',
      'target_file',
      'paths',
    )
    for (const p of files) {
      const abs = resolvePath(p, st.ctx.cwd, st.ctx)
      if (!abs) continue
      if (isSecretPath(abs, false)) add(st, `Reads secret file ${display(abs, st.ctx)}`)
      noteRead(abs, st)
    }
  } else if (SEARCH_TOOLS.has(key) || key === 'glob' || key === 'ls' || key === 'list_directory') {
    classifySearch(input, st, SEARCH_TOOLS.has(key))
  } else if (WEB_SEARCH_TOOLS.has(key)) {
    const q = str(input, 'query')
    if (q) secretsInInput(q, 'Search query', st)
  } else if (key === 'readmcpresourcetool' || key === 'readmcpresourcedirtool') {
    classifyMcpResource(input, st)
  }
}
