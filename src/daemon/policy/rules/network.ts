// Rules for programs that talk to other machines: requests and downloads, remote shells and copies, raw connections,
// tunnels and the firewall. Requests to this computer and to well-known places for code are mostly quiet (requests.ts),
// but what they return still counts as private.

import { posix } from 'node:path'
import { checkWriteTarget } from '../files/access'
import { coversSession, display, resolvePath } from '../files/paths'
import { isSecretPath } from '../files/secrets'
import { markCheckout, noteFetched } from '../files/written'
import { pathCandidates } from '../programs/file-args'
import {
  CURL_VALUE,
  curlReroute,
  isAddress,
  LOCAL_HOST,
  plainHost,
  urlFileNames,
  urlHost,
  withScheme,
} from '../programs/requests'
import { type Flags, has, parseFlags, valuesOf } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add, addTaint } from '../state'
import { setOf, snippet, wordSet } from '../text'
import type { Call, Env, RuleTable, State, XWord } from '../types'
import { copiesInto } from './copies'
import { reportLookup, reportRequest } from './requests'

export const NETWORK_RULES: RuleTable = [
  ['curl', curlRules],
  ['wget', wgetRules],
  ['http https xh xhs', httpieRules],
  ['aria2c axel', downloaderRules],
  ['lynx w3m links elinks grpcurl websocat wscat', addressRules],
  [
    `
    dig drill kdig delv doggo nslookup host whois ping ping6 traceroute traceroute6 tracepath mtr arping fping
  `,
    lookupRules,
  ],
  ['nmap masscan zmap rustscan', scanRules],
  ['scp', ({ st }) => add(st, 'Copies files to or from another computer (scp)')],
  ['rsync', rsyncRules],
  ['ssh autossh mosh', ({ name, st }) => add(st, `Opens a remote shell (${name})`)],
  ['sftp ftp tftp telnet rsh rlogin', ({ name, st }) => add(st, `Connects to another computer (${name})`)],
  ['ssh-copy-id', ({ st }) => add(st, 'Installs an SSH key on another computer (ssh-copy-id)')],
  ['nc ncat netcat', netcatRules],
  ['socat cryptcat pwncat', ({ name, st }) => add(st, `Opens a raw network connection (${name})`)],
  ['openssl', opensslRules],
  ['iptables ip6tables nft ufw pfctl', firewallRules],
  ['open xdg-open', openRules],
  [
    'ngrok cloudflared lt localtunnel bore tunnelmole',
    ({ name, st }) => add(st, `Exposes a local port to the internet (${name})`),
  ],
  ['tailscale', tailscaleRules],
]

function netcatRules({ name, a, st }: Call): void {
  // `nc -z localhost 5432` only looks whether a port is open.
  if (a.some((x) => /^-[a-z]*z/.test(x)) && a.some((x) => LOCAL_HOST.test(x))) return
  add(st, `Opens a raw network connection (${name})`)
}

/** Text browsers and clients that take an address without a scheme: lynx example.com, grpcurl example.com:443 list. */
function addressRules({ name, args, st }: Call): void {
  const [target] = parseFlags(args, setOf('-d', '-H', '-proto', '-import-path')).positional
  if (target && (isAddress(target.text) || LOOKS_LIKE_HOST.test(target.text)))
    reportRequest(target.text, name, st)
}
/** example.com:443, but not index.html. */
const LOOKS_LIKE_HOST = /^(?!.*\.(?:html?|txt|md|xml|json)$)[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:\/|$)/i

/** dig @server name TXT, ping -c 1 name: every word with a dot in it is a name or a server. */
function lookupRules({ name, args, a, st }: Call): void {
  for (const x of a) {
    const asked = x.replace(/^@/, '')
    if (/^[\w-]+(?:\.[\w-]+)+\.?$/.test(asked)) reportLookup(asked, name, st)
  }
  if (name === 'dig' && parseFlags(args, setOf('-f', '-t', '-q', '-p', '-b', '-k', '-y')).values.has('f'))
    add(st, 'Looks up the names in a file, which can send data out (dig -f)')
}

function scanRules({ name, args, st }: Call): void {
  const targets = parseFlags(args, setOf('-p', '-o', '-T', '-e', '--script', '--top-ports')).positional
  if (!targets.length || targets.some((w) => !LOCAL_HOST.test(w.text)))
    add(st, `Scans other computers (${name})`)
}

function opensslRules({ args, a, env, st }: Call): void {
  if (a[0] === 's_client' || a[0] === 's_server') add(st, `Opens a raw network connection (openssl ${a[0]})`)
  args.forEach((w, i) => {
    if (/^--?(?:out|keyout|writerand)$/.test(a[i - 1] ?? '')) checkWriteTarget(w, env, st)
  })
}

function firewallRules({ name, a, st }: Call): void {
  if (!a.some((x) => /^(?:-L|-S|--list|status|list)$/.test(x))) add(st, `Changes firewall rules (${name})`)
}

function openRules({ name, args, st }: Call): void {
  for (const w of args) {
    const host = /^https?:\/\//i.test(w.text) ? urlHost(w.text) : null
    if (host && !LOCAL_HOST.test(host)) add(st, `Opens ${snippet(host, 50)} in a browser (${name})`)
  }
}

function tailscaleRules({ a, st }: Call): void {
  if (a[0] === 'funnel' || a[0] === 'serve') add(st, `Exposes a local port (tailscale ${a[0]})`)
}

function curlRules({ args, env, st, info }: Call): void {
  info.downloads = true
  const f = parseFlags(args, CURL_VALUE)
  // curl treats every word as an address and assumes http:// when the scheme is missing.
  const urls = [...words(f.positional), ...valuesOf(f, 'url')]
  const host = urls.map((u) => urlHost(withScheme(u))).find((h) => h) ?? ''
  noteFetch(host, args, st)
  const reroute = curlReroute(f)
  if (reroute) add(st, `Sends the request through another computer (curl ${reroute})`)
  const local = !reroute && urls.length > 0 && urls.every((u) => LOCAL_HOST.test(plainHost(u) ?? ''))
  if (!curlSends(f, host, local, env, st)) for (const url of urls) reportRequest(url, 'curl', st)
  curlSaves(f, urls, env, st)
  if (f.values.has('K') || f.values.has('config'))
    add(st, 'Reads curl options from a file that is not checked here (curl -K)')
}

const CURL_DATA = [
  ...['d', 'data', 'data-ascii', 'data-binary', 'data-raw', 'data-urlencode', 'json'],
  ...['F', 'form', 'form-string', 'T', 'upload-file'],
]

/** Reports data and changes sent to another machine. True when it found some. */
function curlSends(f: Flags, host: string, local: boolean, env: Env, st: State): boolean {
  const before = st.reasons.length
  const to = host ? ` to ${snippet(host, 50)}` : ''
  for (const option of CURL_DATA) {
    const values = f.values.get(option)
    if (!values) continue
    if (!local) add(st, `Sends data${to} (curl ${option.length === 1 ? '-' : '--'}${option})`)
    // -d @file, -F name=@file; -T names the file itself.
    const upload = option === 'T' || option === 'upload-file'
    for (const value of values) {
      const files = upload || /^@|=[@<]/.test(value) ? pathCandidates(value) : []
      for (const file of files) {
        if (file === '-' || (file === value && !upload)) continue
        const abs = resolvePath(file, env.cwd, st.ctx)
        if (abs && isSecretPath(abs, false)) add(st, `Uploads secret file ${display(abs, st.ctx)} (curl)`)
      }
    }
  }
  const method = valuesOf(f, 'X', 'request')[0]?.toUpperCase()
  if (method && (method === 'DELETE' || (!local && /^(?:POST|PUT|PATCH)$/.test(method))))
    add(st, `Sends a ${method} request${to} (curl)`)
  return st.reasons.length > before
}

function curlSaves(f: Flags, urls: string[], env: Env, st: State): void {
  const dir = f.values.get('output-dir')?.pop() ?? ''
  for (const out of valuesOf(f, 'o', 'output')) {
    if (out !== '-') savesDownload(posix.join(dir, out), 'curl', env, st)
  }
  if (has(f, 'O', 'remote-name') || f.long.has('remote-name-all')) {
    if (has(f, 'J', 'remote-header-name')) add(st, 'Saves a download under a name the server picks (curl -J)')
    for (const file of urls.flatMap(urlFileNames)) savesDownload(posix.join(dir, file), 'curl', env, st)
  }
  for (const out of valuesOf(f, ...CURL_WRITES)) {
    if (out && out !== '-' && out !== '%') checkWriteTarget(textWord(out), env, st)
  }
}

/** curl options besides -o that write the file they name. */
const CURL_WRITES = [
  ...['c', 'cookie-jar', 'D', 'dump-header', 'trace', 'trace-ascii', 'stderr'],
  ...['etag-save', 'libcurl', 'hsts', 'alt-svc'],
]

/** A fetched page can hold private data (an admin API on localhost too), exactly like WebFetch. */
function noteFetch(host: string, args: XWord[], st: State): void {
  if (args.length === 1 && /^(?:--version|-V|--help|-h)$/.test(args[0]?.text ?? '')) return
  addTaint(st, host ? `fetches ${snippet(host, 60)}` : 'fetches a URL')
}

/** A download is written to disk: agent settings and files outside the project count like any other write. */
function savesDownload(path: string, name: string, env: Env, st: State): void {
  if (/[{}[\]]/.test(path)) {
    add(st, `Saves downloads under names this check cannot work out (${name})`)
    return
  }
  checkWriteTarget(textWord(path), env, st)
  noteFetched(path, env, st)
}

function wgetRules({ args, a, env, st, info }: Call): void {
  info.downloads = true
  const f = parseFlags(
    args,
    wordSet(`
  -O -P -o -a -i --output-document --directory-prefix --post-data --post-file --body-data --body-file
  --method --header --user --password -e --execute -U --user-agent -t --tries -T --timeout -w --wait -l
  --level -A --accept -R --reject -D --domains -X --exclude-directories -I --include-directories -B --base
  -Q --quota --config --limit-rate --output-file --append-output --input-file --load-cookies --save-cookies
  --referer --cut-dirs --waitretry --ca-certificate --certificate --private-key --use-askpass --rejected-log
  --http-user --http-password --proxy-user --proxy-password --restrict-file-names --exclude-domains
`),
  )
  noteFetch(urlHost(withScheme(f.positional[0]?.text ?? '')) ?? '', args, st)
  if (!wgetSends(f, env, st)) for (const url of f.positional) reportRequest(url.text, 'wget', st)
  if (a.some((x) => /^(?:-e|--(?:execute|config|use-askpass))(?:=|$)/.test(x)))
    add(st, 'Sets wget options that can run programs or change where files go (wget)')
  const logs = ['o', 'a', 'output-file', 'append-output', 'save-cookies', 'rejected-log']
  for (const out of valuesOf(f, ...logs)) checkWriteTarget(textWord(out), env, st)
  wgetSaves(f, a, env, st)
}

function wgetSends(f: Flags, env: Env, st: State): boolean {
  const before = st.reasons.length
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
  return st.reasons.length > before
}

function wgetSaves(f: Flags, a: string[], env: Env, st: State): void {
  const outs = valuesOf(f, 'O', 'output-document')
  for (const out of outs) if (out !== '-') savesDownload(out, 'wget', env, st)
  const dirs = valuesOf(f, 'P', 'directory-prefix')
  for (const dir of dirs) checkWriteTarget(textWord(dir), env, st)
  if (outs.length || a.includes('--spider')) return
  const recursive = has(f, 'r', 'recursive') || has(f, 'm', 'mirror') || has(f, 'p', 'page-requisites')
  const flat = a.some((x) => /^-n[Hd]|^--(?:no-host-directories|no-directories|cut-dirs)/.test(x))
  const named = f.long.has('content-disposition') || f.long.has('trust-server-names')
  if (named || f.values.has('i') || f.values.has('input-file') || (recursive && flat)) {
    add(st, 'Saves files under names the server or a list picks (wget)')
    markCheckout(env.cwd, env, st)
  }
  for (const w of f.positional) {
    // -r and -x keep the folders of the address, under a folder named after the host.
    const path = recursive || has(f, 'x', 'force-directories') ? w.text.replace(/^[a-z]+:\/\//i, '') : ''
    const files = path ? [path] : urlFileNames(w.text)
    for (const file of files) savesDownload(posix.join(dirs[0] ?? '', file), 'wget', env, st)
  }
}

/** Other download programs: aria2c -d DIR -o FILE URL, axel -o FILE URL. */
function downloaderRules({ name, args, env, st, info }: Call): void {
  info.downloads = true
  const f = parseFlags(
    args,
    setOf('-o', '--out', '--output', '-d', '--dir', '-i', '--input-file', '-x', '-s', '-n'),
  )
  noteFetch(urlHost(withScheme(f.positional[0]?.text ?? '')) ?? '', args, st)
  for (const url of f.positional) reportRequest(url.text, name, st)
  if (f.values.has('i') || f.values.has('input-file'))
    add(st, `Saves files under names the server or a list picks (${name})`)
  const dir = valuesOf(f, 'd', 'dir').pop() ?? ''
  const outs = valuesOf(f, 'o', 'out', 'output')
  const files = outs.length ? outs : f.positional.flatMap((w) => urlFileNames(w.text))
  for (const file of files) savesDownload(posix.join(dir, file), name, env, st)
}

function httpieRules({ name, args, env, st, info }: Call): void {
  info.downloads = true
  const f = parseFlags(args, setOf('-a', '--auth', '-o', '--output', '--session', '-A', '--auth-type'))
  const pos = f.positional.map((w) => w.text)
  const method = /^(?:POST|PUT|PATCH|DELETE)$/i.test(pos[0] ?? '') ? (pos[0] ?? '').toUpperCase() : undefined
  const target = pos[method || /^(?:GET|HEAD|OPTIONS)$/i.test(pos[0] ?? '') ? 1 : 0] ?? ''
  // httpie shorthand: `:3000/x` is localhost
  noteFetch(target.startsWith(':') ? 'localhost' : (urlHost(withScheme(target)) ?? ''), args, st)
  const outs = valuesOf(f, 'o', 'output')
  if (has(f, 'd', 'download') && !outs.length) outs.push(...urlFileNames(target))
  for (const out of outs) savesDownload(out, name, env, st)
  const items = pos.slice(method ? 2 : 1)
  const data =
    items.some((x) => /^[^=:@]+(?::=@?|=@?|@)/.test(x) && !/^[^=]+==/.test(x)) || has(f, 'f', 'form')
  if (method) add(st, `Sends a ${method} request (${name})`)
  else if (data) add(st, `Sends data to a server (${name})`)
  else if (target && !target.startsWith(':')) reportRequest(target, name, st)
}

function rsyncRules({ args, env, st }: Call): void {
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
  if (remote) add(st, 'Copies files to or from another computer (rsync)')
  if ([...f.long].some((x) => x.startsWith('delete') || x === 'remove-source-files')) {
    add(st, 'Deletes files while syncing (rsync --delete)')
  }
  const rsh = valuesOf(f, 'e', 'rsh', 'rsync-path')
  if (rsh.some((v) => !/^ssh(?:\s|$)/.test(v))) add(st, 'Uses an rsync option that runs another program')
  const dest = pos[pos.length - 1]
  if (dest && pos.length >= 2) {
    if (!remote) checkWriteTarget(dest, env, st, dest.dyn || !coversSession(dest.text, env, st))
    if (!remote && !dest.dyn) copiesInto(dest.text, pos.slice(0, -1), 'rsync', env, st)
  }
}
