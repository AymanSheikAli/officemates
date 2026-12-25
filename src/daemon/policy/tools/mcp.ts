// Reviews calls to MCP servers. What such a tool does is only known from its name, so anything that is not clearly
// a read asks, and whatever it returns counts as private. Officemates' own tools are named here and exempt.

import { noteRead } from '../files/access'
import { display, resolvePath } from '../files/paths'
import { isSecretPath } from '../files/secrets'
import { LOCAL_HOST, urlHost } from '../programs/requests'
import { scrub } from '../scrub'
import { add, addTaint } from '../state'
import { nameWords, snippet, wordSet } from '../text'
import type { State, ToolCategory } from '../types'
import { flattenStrings, str } from './input'

const OFFICEMATES_PREFIXES = ['mcp__officemates__', 'mcp__plugin_officemates_officemates__']
/** Our own MCP tools (SPEC 13.3). Another tool under a server named officemates is not ours. */
export const OFFICEMATES_TOOLS: ReadonlySet<string> = wordSet(
  'whoami colleagues send ask reply inbox meeting artifact status _hook',
)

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

export function classifyMcp(tool: string, input: Record<string, unknown>, st: State): ToolCategory {
  const { ctx } = st
  const parts = tool.split('__')
  const server = parts[1] ?? ''
  const name = parts.slice(2).join('__') || server
  const label = `${server}.${name}`
  const words = nameWords(name)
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
  if (!readOnly) add(st, `MCP tool ${snippet(label, 70)} can change things outside this session`)
  const privateKind = mcpPrivateData(server, words)
  if (readOnly && privateKind) {
    add(st, `MCP tool ${snippet(label, 70)} reads private ${privateKind}, which could then be sent out`)
  }
  if (privateKind) addTaint(st, `reads private ${privateKind} (${snippet(label, 60)})`)
  // Filesystem, editor and database servers read the paths they are given: check them like a Read.
  for (const p of mcpPaths(input)) {
    const abs = resolvePath(p, ctx.cwd, ctx)
    if (!abs) continue
    if (isSecretPath(abs, false))
      add(st, `MCP tool ${snippet(label, 70)} uses secret file ${display(abs, ctx)}`)
    noteRead(abs, st)
  }
  // Whatever another server returns may be private, and a later message to colleagues can carry it.
  addTaint(st, `uses MCP tool ${snippet(label, 60)}`)
  const flat = flattenStrings(input, 32 * 1024)
  for (const host of externalHosts(flat)) {
    add(st, `Sends a URL to ${host}`)
    break
  }
  const found = scrub(flat)
  if (found.count > 0) add(st, `Input contains what looks like a secret (${found.kinds.join(', ')})`)
  return 'unknown'
}

/** Input keys that name a file or folder (path, file_path, filePath, paths, directory, uri, ...). */
const MCP_PATH_KEYS = wordSet(`
  path paths file files filepath filepaths filename filenames dir dirs directory directories dirpath folder
  folders root rootpath source sources src destination dest target targetpath cwd workingdir
  workingdirectory notebookpath absolutepath relativepath uri uris url
`)

/** Path-like values of an MCP tool input (any depth up to 4): plain paths and file:// URLs. */
function mcpPaths(input: unknown): string[] {
  const out: string[] = []
  const take = (v: unknown) => {
    if (typeof v !== 'string' || v.length > 4096 || /[\n\0]/.test(v) || out.length >= 32) return
    const t = v.trim()
    if (!t) return
    if (/^[a-z][a-z0-9+.-]*:/i.test(t)) {
      const m = /^file:\/\/(\/[^?#]*)/i.exec(t)
      if (m?.[1]) out.push(decodeUriPath(m[1]))
      return
    }
    out.push(t)
  }
  const walk = (x: unknown, depth: number) => {
    if (!x || typeof x !== 'object' || depth > 4) return
    for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
      if (MCP_PATH_KEYS.has(k.toLowerCase().replace(/[_-]/g, ''))) {
        if (Array.isArray(v)) for (const y of v) take(y)
        else take(v)
      }
      if (v && typeof v === 'object') walk(v, depth + 1)
    }
  }
  walk(input, 0)
  return out
}

function decodeUriPath(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

/**
 * ReadMcpResourceTool and ReadMcpResourceDirTool read whatever another MCP server exposes as a resource
 * (mail, chats, documents): the data can then be sent on, so the read is taint, and a private-data server
 * makes it risky like that server's own read tools.
 */
export function classifyMcpResource(input: Record<string, unknown>, st: State): void {
  const { ctx } = st
  const server = str(input, 'server', 'server_name', 'serverName') ?? ''
  const uri = str(input, 'uri', 'url', 'path') ?? ''
  const label = snippet(server || 'an unnamed server', 60)
  const kind = mcpPrivateData(server, nameWords(uri))
  if (kind) add(st, `Reads private ${kind} from MCP server ${label}, which could then be sent out`)
  for (const p of mcpPaths({ uri })) {
    const abs = resolvePath(p, ctx.cwd, ctx)
    if (abs && isSecretPath(abs, false))
      add(st, `Reads secret file ${display(abs, ctx)} through MCP server ${label}`)
    if (abs) noteRead(abs, st)
  }
  addTaint(
    st,
    kind
      ? `reads private ${kind} (${label})`
      : `reads MCP resource ${snippet(uri || '(no uri)', 60)} (${label})`,
  )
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
  const all = [...nameWords(server), ...words]
  return MCP_PRIVATE.find(([set]) => all.some((w) => set.has(w)))?.[1]
}

function externalHosts(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi)) {
    const host = urlHost(m[0])
    if (host && !LOCAL_HOST.test(host) && !out.includes(host)) out.push(host)
  }
  return out
}

/** Our own tool names are exempt; anything else under that server name is not ours to vouch for. */
export function isOfficematesTool(tool: string): boolean {
  const ours = OFFICEMATES_PREFIXES.find((p) => tool.startsWith(p))
  return ours !== undefined && OFFICEMATES_TOOLS.has(tool.slice(ours.length))
}
