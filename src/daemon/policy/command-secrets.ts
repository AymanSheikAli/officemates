// Credentials on command lines. Two users:
//
// - The scrubber (`commandSecretRanges`): finds `mysql -pSECRET`, `curl -u user:SECRET`, `sshpass -p SECRET`
//   and similar inside any text that leaves the machine, using a table of programs and the flags that carry
//   passwords. It redacts only values that pass the same placeholder checks as the other scrubber rules.
// - Activity labels (`commandLabel`): a shell command becomes "program, subcommand and the arguments that
//   are not secret". Leading NAME=value assignments are dropped. The values of credential flags, URL
//   userinfo, request bodies, here-strings and random-looking arguments are masked, whether or not they
//   look like secrets.
//
// Pure and synchronous.

import {
  hasDigit,
  hasLower,
  hasUpper,
  isPlaceholder,
  isReference,
  isSecretName,
  shannonEntropy,
  wordSet,
} from './secret-shapes'
import { lexShell, type ShellWord, type SimpleCommand, valueRange } from './shell-lex'

export interface SecretRange {
  start: number
  end: number
  kind: string
}

type Mode = 'scrub' | 'label'

interface ProgramSpec {
  /** Single-letter flags whose value is secret: 'attached' only `-pVALUE`, 'any' also `-p VALUE`. */
  short?: Readonly<Record<string, 'attached' | 'any'>>
  /** Long flags (lowercase, no dashes) whose value is secret, written with one or two dashes. */
  long?: readonly string[]
  /** Flags whose value is `user<sep>password`: only the part after the first separator is secret. */
  userpass?: Readonly<Record<string, string>>
  /** One-dash flags whose value is `pass:SECRET` (openssl); `env:VAR` and `file:path` name no secret. */
  passPrefix?: readonly string[]
  /** Labels: flags whose value is a request body (curl -d). Their value is never shown. */
  payload?: readonly string[]
  /** The flag rules apply only after one of these words (docker login, gh secret). */
  after?: readonly string[]
  /** Secret positional arguments, as indexes into the positional words. */
  positional?: (pos: readonly string[], flags: readonly string[]) => number[]
  /** After these words, every NAME=VALUE argument sets a secret (fly secrets set). */
  setsSecrets?: readonly string[]
  /** user/password[@db] connect strings (Oracle tools). */
  connect?: boolean
  /** Words whose next argument is secret (nmcli ... password X). */
  keywords?: readonly string[]
  /** Arguments with this prefix carry a secret after it (xfreerdp /p:SECRET). */
  prefixes?: readonly string[]
}

const MYSQL: ProgramSpec = { short: { p: 'attached' } }
const P_ANY: ProgramSpec = { short: { p: 'any' } }
const CONFIG_SET: ProgramSpec = {
  positional: (pos) => {
    const i = pos.indexOf('set')
    return i >= 0 && pos.length > i + 2 && isSecretName(pos[i + 1] ?? '') ? [i + 2] : []
  },
}

function table(entries: Array<[string, ProgramSpec]>): Map<string, ProgramSpec> {
  const out = new Map<string, ProgramSpec>()
  for (const [names, spec] of entries) for (const n of names.trim().split(/\s+/)) out.set(n, spec)
  return out
}

/** Programs whose flags or arguments carry passwords, by executable name. */
const PROGRAMS = table([
  [
    'mysql mysqldump mysqladmin mysqlimport mysqlcheck mysqlshow mysqlpump mysqlbinlog mysqlslap mysqlsh mariadb mariadb-dump mariadb-admin mariadb-import mariadb-check mariadb-show',
    MYSQL,
  ],
  [
    'mycli sshpass rabbitmqadmin cqlsh useradd usermod rdesktop crackmapexec cme netexec nxc evil-winrm hydra medusa',
    P_ANY,
  ],
  [
    'mongo mongosh mongodump mongorestore mongoexport mongoimport mongostat mongotop mongofiles',
    { short: { p: 'any' }, long: ['password'] },
  ],
  ['redis-cli valkey-cli keydb-cli', { short: { a: 'any' }, long: ['pass', 'user-pass'] }],
  [
    'docker podman nerdctl buildah skopeo finch oras crane regctl helm cosign notation singularity apptainer',
    { after: ['login'], short: { p: 'any' }, long: ['password'] },
  ],
  ['az', { after: ['login'], short: { p: 'any' }, long: ['password'] }],
  [
    'ldapsearch ldapmodify ldapadd ldapdelete ldapmodrdn ldapcompare ldapwhoami ldapexop ldapurl',
    { short: { w: 'any' } },
  ],
  ['ldappasswd', { short: { w: 'any', a: 'any', s: 'any' } }],
  [
    'smbclient rpcclient smbget smbcacls smbcquotas smbtree smbmap net',
    { userpass: { '-U': '%', '--user': '%' } },
  ],
  [
    'curl',
    {
      userpass: { '-u': ':', '--user': ':', '-U': ':', '--proxy-user': ':', '-E': ':', '--cert': ':' },
      long: ['pass', 'proxy-pass', 'oauth2-bearer'],
      payload: [
        '-d',
        '--data',
        '--data-raw',
        '--data-binary',
        '--data-urlencode',
        '--data-ascii',
        '--json',
        '-F',
        '--form',
        '--form-string',
      ],
    },
  ],
  [
    'wget',
    {
      long: [
        'password',
        'passwd',
        'http-password',
        'http-passwd',
        'ftp-password',
        'ftp-passwd',
        'proxy-password',
      ],
      payload: ['--post-data', '--body-data'],
    },
  ],
  ['lftp', { userpass: { '-u': ',' } }],
  [
    'htpasswd',
    {
      // -b takes the password from the command line: the last argument.
      positional: (pos, flags) =>
        flags.some((f) => /^-[A-Za-z]*b/.test(f)) && pos.length > 0 ? [pos.length - 1] : [],
    },
  ],
  ['sqlcmd bcp osql sqsh p4', { short: { P: 'any' } }],
  ['isql', { positional: (pos) => (pos.length >= 3 ? [2] : []) }],
  ['zip zipcloak unzip funzip', { short: { P: 'any' }, long: ['password'] }],
  ['7z 7za 7zr 7zz rar unrar', { short: { p: 'attached' } }],
  ['mosquitto_pub mosquitto_sub mosquitto_rr', { short: { P: 'any' }, long: ['pw'] }],
  [
    'keytool jarsigner',
    { long: ['storepass', 'keypass', 'srcstorepass', 'deststorepass', 'srckeypass', 'destkeypass', 'new'] },
  ],
  ['openssl', { short: { k: 'any', K: 'any' }, passPrefix: ['pass', 'passin', 'passout'] }],
  ['security', { short: { w: 'any' } }],
  ['ssh-keygen', { short: { P: 'any', N: 'any' } }],
  ['influx', { short: { t: 'any' }, long: ['password', 'token'] }],
  ['gh', { after: ['secret'], short: { b: 'any' }, long: ['body'] }],
  [
    'rabbitmqctl',
    {
      positional: (pos) => {
        const i = pos.findIndex((p) => p === 'add_user' || p === 'change_password')
        return i >= 0 && pos.length > i + 2 ? [i + 2] : []
      },
    },
  ],
  ['wpa_passphrase', { positional: (pos) => (pos.length >= 2 ? [1] : []) }],
  ['nmcli', { keywords: ['password', 'psk', 'wifi-sec.psk', '802-11-wireless-security.psk', 'wep-key0'] }],
  [
    'vault',
    {
      positional: (pos) =>
        pos[0] === 'login' && pos.length >= 2 && !(pos[1] ?? '').includes('=') ? [1] : [],
    },
  ],
  [
    'aws',
    {
      positional: (pos) =>
        pos[0] === 'configure' && pos[1] === 'set' && pos.length >= 4 && isSecretName(pos[2] ?? '')
          ? [3]
          : [],
    },
  ],
  [
    'git',
    {
      positional: (pos) => {
        if (pos[0] !== 'config') return []
        const k = pos.findIndex((p, i) => i > 0 && /^[A-Za-z0-9_-]+(?:\.[^\s.]+)+$/.test(p))
        return k > 0 && pos.length > k + 1 && isSecretName(pos[k] ?? '') ? [k + 1] : []
      },
    },
  ],
  ['npm pnpm yarn bun', CONFIG_SET],
  [
    'mc',
    {
      positional: (pos) => {
        if (pos[0] === 'alias' && pos[1] === 'set' && pos.length >= 6) return [4, 5]
        if (pos[0] === 'config' && pos[1] === 'host' && pos[2] === 'add' && pos.length >= 7) return [5, 6]
        return []
      },
    },
  ],
  ['kubectl oc', { userpass: { '--from-literal': '=' } }],
  ['fly flyctl doppler', { setsSecrets: ['secrets'] }],
  ['sqlplus sqlldr expdp impdp exp imp rman dgmgrl', { connect: true }],
  ['xfreerdp xfreerdp3 wlfreerdp sdl-freerdp', { prefixes: ['/p:', '/password:'] }],
])

/** Flags of commands that read a password from stdin: what is piped into them is a secret. */
const STDIN_FLAGS = wordSet('--password-stdin --pass-stdin --token-stdin --with-token --stdin-password')
const STDIN_PROGRAMS = wordSet('chpasswd chgpasswd')

/**
 * Labels only: programs where -p, -P, -a or -w is a switch or takes a harmless value (a path, a port,
 * a project name). Everywhere else those four flags are treated as password flags.
 */
const SAFE_SHORT: Readonly<Record<string, string>> = {
  mkdir: 'p',
  cp: 'apP',
  rsync: 'apPw',
  scp: 'pP',
  sftp: 'pP',
  ssh: 'apw',
  tar: 'pP',
  ls: 'apw',
  find: 'apPw',
  du: 'a',
  df: 'a',
  touch: 'a',
  tee: 'a',
  diff: 'apw',
  patch: 'p',
  wc: 'w',
  grep: 'apPw',
  egrep: 'apPw',
  fgrep: 'apPw',
  rg: 'apPw',
  ag: 'apw',
  fd: 'ap',
  xargs: 'aP',
  less: 'p',
  file: 'p',
  uname: 'ap',
  ps: 'apPw',
  top: 'p',
  htop: 'p',
  pgrep: 'aP',
  pkill: 'aP',
  lsof: 'apw',
  netstat: 'ap',
  ss: 'ap',
  curl: 'apPw',
  wget: 'apPw',
  nc: 'pw',
  ncat: 'pw',
  nmap: 'pP',
  ping: 'pw',
  git: 'apPw',
  gh: 'pw',
  node: 'p',
  npm: 'pPw',
  npx: 'pPw',
  pnpm: 'pPw',
  yarn: 'pPw',
  bun: 'pPw',
  uv: 'pw',
  cargo: 'p',
  go: 'p',
  make: 'pw',
  cmake: 'P',
  gcc: 'pPw',
  'g++': 'pPw',
  clang: 'pPw',
  cc: 'pPw',
  pytest: 'p',
  jest: 'w',
  vitest: 'w',
  tsc: 'p',
  prettier: 'w',
  biome: 'w',
  docker: 'apw',
  'docker-compose': 'p',
  podman: 'apw',
  kubectl: 'pw',
  helm: 'ap',
  systemctl: 'ap',
  journalctl: 'ap',
  launchctl: 'w',
  ruby: 'apw',
  perl: 'apw',
  bash: 'ap',
  sh: 'ap',
  zsh: 'ap',
  watch: 'pw',
  base64: 'w',
  fold: 'w',
  fmt: 'w',
  column: 'w',
  stty: 'a',
  sudo: 'p',
  unzip: 'p',
  psql: 'p',
  pg_dump: 'p',
  pg_restore: 'p',
  pg_isready: 'p',
  createdb: 'p',
  dropdb: 'p',
  ffmpeg: 'p',
}
const GENERIC_SHORT = 'pPaw'

/** Labels only: commands that run the rest of the line as another command. */
const WRAPPERS = wordSet(
  'sudo doas env nohup time nice ionice timeout stdbuf exec command builtin caffeinate unbuffer setsid chrt taskset watch xargs npx bunx pnpx uvx',
)
/** Options of wrappers that take a value. */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, string>> = {
  sudo: 'ugCDhprtTU',
  doas: 'uC',
  env: 'uCS',
  nice: 'n',
  ionice: 'cnp',
  xargs: 'InPLdEasR',
  watch: 'n',
  npx: 'p',
}
/** Labels only: `uv run X`, `bundle exec X` and similar run X. */
const RUNNERS: Readonly<Record<string, string>> = {
  uv: 'run',
  poetry: 'run',
  pipenv: 'run',
  bundle: 'exec',
  pnpm: 'dlx exec',
  yarn: 'dlx exec',
  npm: 'exec',
  pipx: 'run',
}
const SHELLS = wordSet('bash sh zsh dash ksh fish')
const DECLARE = wordSet('export declare typeset local readonly')
const ECHO = wordSet('echo printf print')
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/
const FILE_NAME =
  /\.(?:txt|json|ya?ml|toml|ini|env|cfg|conf|py|[cm]?[jt]sx?|sh|md|pem|key|crt|cer|csv|xml|html?|log|lock|gpg|asc|enc|p12|pfx|jks|rb|go|rs|java|kt|php|sql|db|sqlite)$/i
const MASK = '***'

/** Words in prose after a flag: `use sshpass -p with care` names no password. */
const STOPWORDS = wordSet(`
  a an and are as at be by can for flag flags from here if in instead is it its me must my of on option
  options or our prompt prompts asks set should that the then there this to value when will with you your
`)
/** Authorization schemes that come between a header name and its credential. */
const SCHEMES = wordSet('bearer basic token digest negotiate ntlm bot apikey')

function basename(p: string): string {
  const i = p.lastIndexOf('/')
  return i >= 0 ? p.slice(i + 1) : p
}

/** A flag value the scrubber may redact: not empty, not a placeholder, a $reference or a word of prose. */
function scrubValueOk(v: string): boolean {
  const s = v.trim()
  if (s.length < 3 || s.startsWith('[REDACTED')) return false
  if (isPlaceholder(s) || isReference(s) || s.startsWith('$')) return false
  if (STOPWORDS.has(s.toLowerCase())) return false
  // MY_DB_PASSWORD names a variable; it is not the password.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(s)) return false
  return true
}

/** Long flags that carry a credential in any program (labels): --password, --token, --api-key, ... */
function credentialLongFlag(name: string): boolean {
  const n = name.toLowerCase()
  if (
    /^(?:no|ask|prompt|use|with|show|print|read|save|skip|allow|require|reset|change|update|enable|disable)-/.test(
      n,
    )
  )
    return false
  if (
    /(?:^|[-_])(?:stdin|file|files|path|env|cmd|command|helper|prompt|name|type|method|length|ttl|id|url|uri|dir|format|policy|mode|header|source|store)$/.test(
      n,
    )
  )
    return false
  if (n === 'askpass' || n === 'passwordless') return false
  if (/^(?:pw|pass|sas|sig|signature|cookie|otp|totp|mfa|creds?|auth)$/.test(n)) return true
  return isSecretName(n)
}

// ---------- shapes for labels ----------

function numeric(s: string): boolean {
  return (
    /^[+-]?\d[\d.,:_/x-]*[a-zA-Z%]{0,2}$/.test(s) ||
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(s) ||
    /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/.test(s)
  )
}

/** An alphanumeric run that reads like machine-made data rather than a word, a name or a number. */
function randomRun(r: string): boolean {
  if (r.length < 8 || /^\d+$/.test(r)) return false
  if (/^[a-z]+$/.test(r) || /^[A-Z]+$/.test(r)) return false
  // camelCase or PascalCase names and words with a short number: getUserName, Button23, release2026, sha256sum
  if (/^[A-Z]?[a-z]+(?:[A-Z][a-z]+)*\d{0,4}$/.test(r) || /^[a-z]+\d{1,4}[a-z]*$/.test(r)) return false
  if (!(hasDigit(r) && /[A-Za-z]/.test(r)) && !(hasUpper(r) && hasLower(r))) return false
  return shannonEntropy(r) >= (r.length >= 12 ? 3 : 2.5)
}

const UNUSUAL = /[^A-Za-z0-9/._:=@+,~%-]/

/** True when an argument might be a secret and the label should not show it. */
function secretLooking(word: string): boolean {
  const s = word.trim()
  if (!s || isReference(s) || s.startsWith('$')) return false
  if (numeric(s)) return false
  for (const run of s.split(/[^A-Za-z0-9]+/)) if (randomRun(run)) return true
  // Passwords with punctuation split into short runs: k9/Lm2#Qz8, P@ssw0rd!
  if (s.length >= 8 && UNUSUAL.test(s)) {
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length
    if (classes >= 3) return true
  }
  return false
}

// ---------- the analysis ----------

interface Edit {
  start: number
  end: number
  text: string
}

class Collector {
  readonly ranges: SecretRange[] = []
  readonly edits: Edit[] = []
  constructor(readonly mode: Mode) {}

  get label(): boolean {
    return this.mode === 'label'
  }

  /** Characters [from, to) of a word's value are secret. */
  secret(w: ShellWord, from: number, to: number, kind: string): void {
    if (!this.label && !scrubValueOk(w.value.slice(from, to))) return
    const r = valueRange(w, from, to)
    if (!r) return
    if (this.label) this.edits.push({ start: r[0], end: r[1], text: MASK })
    else this.ranges.push({ start: r[0], end: r[1], kind })
  }

  /** The whole value of a word is secret. */
  whole(w: ShellWord, kind: string): void {
    this.secret(w, 0, w.value.length, kind)
  }

  /** The part after the first `sep` (from `offset` on) is secret: user:PASSWORD, smb user%PASSWORD. */
  after(w: ShellWord, offset: number, sep: string, kind: string): void {
    const at = w.value.indexOf(sep, offset)
    if (at < 0) return
    // `docker run -u 1000:1000` is a uid and gid
    if (sep === ':' && /^\d+:\d+$/.test(w.value.slice(offset))) return
    this.secret(w, at + sep.length, w.value.length, kind)
  }

  /** Labels: the source range disappears. */
  drop(start: number, end: number): void {
    if (this.label) this.edits.push({ start, end, text: '' })
  }
}

function isFlag(v: string): boolean {
  return v.length > 1 && v.startsWith('-') && !/^-\d/.test(v)
}

/** Labels: the index of the program after leading assignments and wrapper commands. */
function programIndex(words: readonly ShellWord[], c: Collector): number {
  let i = 0
  for (let guard = 0; guard < 8; guard++) {
    while (i < words.length && ASSIGNMENT.test(words[i]?.value ?? '')) {
      const w = words[i] as ShellWord
      c.drop(w.start, w.end)
      i++
    }
    const w = words[i]
    if (!w) return i
    const name = basename(w.value)
    const runner = RUNNERS[name]
    if (runner?.split(' ').includes(words[i + 1]?.value ?? '')) {
      i += 2
      continue
    }
    if (!WRAPPERS.has(name)) return i
    i++
    const valueFlags = WRAPPER_VALUE_FLAGS[name] ?? ''
    while (i < words.length) {
      const v = words[i]?.value ?? ''
      if (v === '--') {
        i++
        break
      }
      if (!isFlag(v)) break
      i++
      if (v.length === 2 && valueFlags.includes(v[1] ?? '')) i++
    }
    // `timeout 30s cmd`: the duration comes first.
    if (name === 'timeout' && i < words.length && numeric(words[i]?.value ?? '')) i++
  }
  return i
}

function readsSecretFromStdin(cmd: SimpleCommand | undefined): boolean {
  if (!cmd) return false
  const names = cmd.words.map((w) => basename(w.value))
  if (names.some((n) => STDIN_PROGRAMS.has(n))) return true
  if (names.includes('passwd') && names.includes('--stdin')) return true
  if (names.includes('sudo') && names.includes('-S')) return true
  return cmd.words.some((w) => STDIN_FLAGS.has(w.value))
}

/** What the next word means once a flag has been read. */
interface Pending {
  kind: string
  /** The value is `user<sep>secret`. */
  sep?: string
}

function analyzeCommand(
  cmd: SimpleCommand,
  next: SimpleCommand | undefined,
  c: Collector,
  depth: number,
): void {
  const words = cmd.words
  const label = c.label
  const start = label ? programIndex(words, c) : 0
  const progWord = words[start]
  if (!progWord) return
  const prog = basename(progWord.value)
  const spec = PROGRAMS.get(prog)
  const args = words.slice(start + 1)

  // Here-strings feed stdin: `docker login --password-stdin <<< SECRET`.
  if (label || readsSecretFromStdin(cmd)) {
    for (const r of cmd.redirects)
      if (r.op.replace(/^\d+/, '') === '<<<' && r.target) c.whole(r.target, 'password')
  }
  if (ECHO.has(prog)) {
    const feeds = cmd.op === '|' && readsSecretFromStdin(next)
    const writes = cmd.op === '|' || cmd.redirects.some((r) => /^\d*>/.test(r.op))
    if (feeds || (label && writes)) {
      for (const w of args) if (!isFlag(w.value)) c.whole(w, 'password')
      return
    }
  }
  if (label && DECLARE.has(prog)) {
    // export NAME=value: the name stays, the value goes
    for (const w of args)
      if (ASSIGNMENT.test(w.value)) c.secret(w, w.value.indexOf('=') + 1, w.value.length, 'secret')
    return
  }
  if (label && (prog === 'set' || prog === 'setenv')) {
    // fish `set -x NAME value`, csh `setenv NAME value`
    for (const w of args.filter((x) => !isFlag(x.value)).slice(1)) c.whole(w, 'secret')
    return
  }

  const safe = SAFE_SHORT[prog] ?? ''
  const pos: ShellWord[] = []
  const flags: string[] = []
  let afterOk = !spec?.after
  let setsOk = false
  let pending: Pending | undefined
  let keywordNext = false
  let payloadNext = false

  for (let i = 0; i < args.length; i++) {
    const w = args[i] as ShellWord
    const v = w.value
    if (payloadNext) {
      payloadNext = false
      if (!v.startsWith('@')) c.whole(w, 'secret')
      continue
    }
    if (pending) {
      const p = pending
      pending = undefined
      if (!isFlag(v)) {
        if (p.sep !== undefined) c.after(w, 0, p.sep, p.kind)
        else c.whole(w, p.kind)
        continue
      }
    }

    if (v.startsWith('--') && v.length > 2) {
      flags.push(v)
      const eq = v.indexOf('=')
      const name = (eq > 0 ? v.slice(2, eq) : v.slice(2)).toLowerCase()
      const sep = spec?.userpass?.[`--${name}`]
      if (sep !== undefined) {
        if (eq > 0) c.after(w, eq + 1, sep, 'password')
        else pending = { kind: 'password', sep }
      } else if ((afterOk && spec?.long?.includes(name)) || (label && credentialLongFlag(name))) {
        if (eq > 0) c.secret(w, eq + 1, v.length, 'password')
        else pending = { kind: 'password' }
      } else if (label && spec?.payload?.includes(`--${name}`)) {
        if (eq > 0) {
          if (v[eq + 1] !== '@') c.secret(w, eq + 1, v.length, 'secret')
        } else payloadNext = true
      } else if (label && eq > 0) {
        const value = v.slice(eq + 1)
        const inner = value.indexOf('=')
        if (inner > 0 && ASSIGNMENT.test(value) && isSecretName(value.slice(0, inner)))
          c.secret(w, eq + inner + 2, v.length, 'secret') // --env=API_KEY=value
        else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) maskUrl(c, w, eq + 1)
        else if (secretLooking(value)) c.secret(w, eq + 1, v.length, 'secret')
      }
      continue
    }

    if (isFlag(v)) {
      flags.push(v)
      const body = v.slice(1)
      const lower = body.toLowerCase()
      // One-dash long options: keytool -storepass X, openssl -passin pass:X, influx -password X.
      if (body.length > 1 && spec?.passPrefix?.includes(lower)) {
        pending = { kind: 'password', sep: 'pass:' }
        continue
      }
      if (body.length > 1 && afterOk && spec?.long?.includes(lower)) {
        pending = { kind: 'password' }
        continue
      }
      const userFlag = Object.keys(spec?.userpass ?? {}).find((f) => f.length === 2 && v.startsWith(f))
      if (userFlag) {
        const sep = spec?.userpass?.[userFlag] as string
        if (v.length > 2) c.after(w, 2, sep, 'password')
        else pending = { kind: 'password', sep }
        continue
      }
      if (label && spec?.payload?.includes(v.slice(0, 2))) {
        if (v.length > 2) {
          if (v[2] !== '@') c.secret(w, 2, v.length, 'secret')
        } else payloadNext = true
        continue
      }
      const letter = v[1] as string
      const mode = afterOk ? spec?.short?.[letter] : undefined
      if (mode) {
        if (v.length > 2) c.secret(w, 2, v.length, 'password')
        else if (mode === 'any') pending = { kind: 'password' }
        continue
      }
      if (!label) continue
      if (body.length > 2 && /^[a-z]+$/i.test(body) && credentialLongFlag(lower)) {
        pending = { kind: 'password' }
        continue
      }
      if ((letter === 'u' || letter === 'U') && !spec?.userpass) {
        // `-u user:password` and `-U user%password` in any program
        if (v.length > 2) {
          c.after(w, 2, v.includes('%') ? '%' : ':', 'password')
        } else {
          const nextWord = args[i + 1]
          if (nextWord && !isFlag(nextWord.value)) {
            c.after(nextWord, 0, nextWord.value.includes('%') ? '%' : ':', 'password')
            i++
          }
        }
        continue
      }
      if (GENERIC_SHORT.includes(letter) && !safe.includes(letter)) {
        if (v.length > 2) {
          // `-pSECRET`; a one-dash word option (find -path) is all lowercase letters
          const attached = v.slice(2)
          if (!numeric(attached) && !/^[a-z]+$/.test(attached)) c.secret(w, 2, v.length, 'password')
        } else {
          const nextWord = args[i + 1]
          if (nextWord && !isFlag(nextWord.value)) {
            if (!numeric(nextWord.value)) c.whole(nextWord, 'password')
            i++
          }
        }
        continue
      }
      if (v.length > 2 && secretLooking(v.slice(2))) c.secret(w, 2, v.length, 'secret')
      continue
    }

    // A positional argument.
    const prefix = spec?.prefixes?.find((p) => v.startsWith(p))
    if (prefix) {
      c.secret(w, prefix.length, v.length, 'password')
      continue
    }
    if (spec?.after?.includes(v)) afterOk = true
    if (spec?.setsSecrets?.includes(v)) setsOk = true
    if (keywordNext) {
      keywordNext = false
      c.whole(w, 'password')
      continue
    }
    if (spec?.keywords?.includes(v.toLowerCase())) keywordNext = true
    if (spec?.connect) {
      const m = /^(?:userid=)?([A-Za-z0-9_$#.]{1,128})\/([^@\s/][^@\s]*)(?:@\S*)?$/.exec(v)
      if (m?.[2]) {
        const from = v.indexOf('/') + 1
        c.secret(w, from, from + m[2].length, 'password')
        pos.push(w)
        continue
      }
    }
    const eq = v.indexOf('=')
    const assignment = eq > 0 && ASSIGNMENT.test(v)
    if (assignment && (setsOk || (label && isSecretName(v.slice(0, eq))))) {
      c.secret(w, eq + 1, v.length, 'secret')
      pos.push(w)
      continue
    }
    pos.push(w)
    if (!label) continue
    if (SHELLS.has(prog) && /^-[A-Za-z]*c$/.test(flags.at(-1) ?? '') && depth < 3) {
      nested(c, w, depth)
      continue
    }
    if (prog === 'ssh' && pos.length >= 2 && depth < 3) {
      nested(c, w, depth)
      continue
    }
    if (assignment) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v.slice(eq + 1))) maskUrl(c, w, eq + 1)
      else if (secretLooking(v.slice(eq + 1))) c.secret(w, eq + 1, v.length, 'secret')
      continue
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
      maskUrl(c, w, 0)
      continue
    }
    if (isSecretName(v) && !FILE_NAME.test(v) && i + 1 < args.length) {
      // aws_secret_access_key X, github.token X, password X
      keywordNext = true
      continue
    }
    if (prog === 'git' && /^[0-9a-f]{7,40}$/.test(v)) continue
    if (/\s/.test(v)) maskText(c, w)
    else if (secretLooking(v)) c.whole(w, 'secret')
  }
  if (spec?.positional) {
    for (const idx of spec.positional(
      pos.map((w) => w.value),
      flags,
    )) {
      const w = pos[idx]
      if (w) c.whole(w, 'password')
    }
  }
}

/** Labels: a URL loses its userinfo, query and fragment, and path segments that look random. */
function maskUrl(c: Collector, w: ShellWord, offset: number): void {
  const m = /^[a-z][a-z0-9+.-]*:\/\//i.exec(w.value.slice(offset))
  if (!m) return
  const authStart = offset + m[0].length
  const rest = w.value.slice(authStart)
  const pathAt = rest.search(/[/?#]/)
  const authority = pathAt < 0 ? rest : rest.slice(0, pathAt)
  const at = authority.lastIndexOf('@')
  if (at >= 0) {
    const r = valueRange(w, authStart, authStart + at + 1)
    if (r) c.drop(r[0], r[1])
  }
  const q = rest.search(/[?#]/)
  if (q >= 0) c.secret(w, authStart + q + 1, w.value.length, 'url-secret')
  if (pathAt >= 0 && rest[pathAt] === '/') {
    const pathEnd = q >= 0 ? authStart + q : w.value.length
    let segStart = authStart + pathAt + 1
    for (const seg of w.value.slice(segStart, pathEnd).split('/')) {
      if (secretLooking(seg)) c.secret(w, segStart, segStart + seg.length, 'secret')
      segStart += seg.length + 1
    }
  }
}

/** Labels: free text inside quotes (SQL, a header): mask what follows credential words, and random words. */
function maskText(c: Collector, w: ShellWord): void {
  const v = w.value
  const re = /\S+/g
  let afterKeyword = false
  for (let m = re.exec(v); m; m = re.exec(v)) {
    const tok = m[0]
    const from = m.index
    const bare = tok.toLowerCase().replace(/^['"(]+|[,'";:)]+$/g, '')
    if (afterKeyword) {
      if (SCHEMES.has(bare)) continue
      afterKeyword = false
      c.secret(w, from, from + tok.length, 'password')
      continue
    }
    if (
      /^(?:password|passwd|pwd|pass|passphrase|token|secret|apikey|api_key|by|authorization|cookie)$/.test(
        bare,
      )
    ) {
      afterKeyword = true
      continue
    }
    if (SCHEMES.has(bare) && bare !== 'token') {
      afterKeyword = true
      continue
    }
    const eq = tok.search(/[=:]/)
    if (eq > 0 && isSecretName(tok.slice(0, eq))) {
      if (eq + 1 < tok.length) c.secret(w, from + eq + 1, from + tok.length, 'secret')
      else afterKeyword = true
      continue
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) {
      const sub: ShellWord = {
        value: tok,
        at: w.at.slice(from, from + tok.length),
        start: w.start,
        end: w.end,
        quoted: true,
      }
      maskUrl(c, sub, 0)
      continue
    }
    if (secretLooking(tok)) c.secret(w, from, from + tok.length, 'secret')
  }
}

/** Labels: `bash -c "..."` and `ssh host "..."` hold a command; mask inside it the same way. */
function nested(c: Collector, w: ShellWord, depth: number): void {
  const inner = new Collector('label')
  analyzeText(w.value, inner, depth + 1)
  for (const e of inner.edits) {
    const r = valueRange(w, e.start, e.end)
    if (r) c.edits.push({ start: r[0], end: r[1], text: e.text })
  }
}

function analyzeText(text: string, c: Collector, depth: number): void {
  const lexed = lexShell(text, 0, text.length)
  for (const [s, e] of lexed.comments) c.drop(s, e)
  for (const [s, e] of lexed.heredocs) c.drop(s, e)
  lexed.commands.forEach((cmd, k) => {
    analyzeCommand(cmd, lexed.commands[k + 1], c, depth)
  })
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end)
  let out = ''
  let pos = 0
  for (const e of sorted) {
    if (e.start < pos) continue
    out += text.slice(pos, e.start) + e.text
    pos = e.end
  }
  return out + text.slice(pos)
}

/**
 * The activity label for a shell command: the program, its subcommand and the arguments that are not
 * secret. Callers run the scrubber on the result as well; it knows token formats this does not.
 */
export function commandLabel(command: string): string {
  const c = new Collector('label')
  analyzeText(command, c, 0)
  return applyEdits(command, c.edits)
    .replace(/\s+/g, ' ')
    .replace(/^(?:\s|&&|\|\||;|\|)+/, '')
    .replace(/(?:\s|&&|\|\||;|\|)+$/, '')
    .trim()
}

// ---------- scrubber entry ----------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const PROGRAM_RE = new RegExp(
  [...PROGRAMS.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRe)
    .join('|'),
  'g',
)
const PROGRAM_BEFORE = /[\s;&|(`'"]/
const STDIN_LINE = /^.*(?:-stdin|--with-token|chpasswd|chgpasswd|sudo -S).*$/gm

/**
 * Credentials passed to known programs inside `text` (a message, an artifact, a label): the value of
 * `mysql -p`, `sshpass -p`, `curl -u user:...`, `redis-cli -a`, `docker login -p` and the others in the
 * table, and what `echo` pipes into `--password-stdin`.
 */
export function commandSecretRanges(text: string): SecretRange[] {
  const c = new Collector('scrub')
  PROGRAM_RE.lastIndex = 0
  for (let m = PROGRAM_RE.exec(text); m; m = PROGRAM_RE.exec(text)) {
    const at = m.index
    const after = text[at + m[0].length]
    if (after !== ' ' && after !== '\t') continue
    let s = at
    if (s > 0 && text[s - 1] === '/') {
      // /usr/bin/mysql, ./node_modules/.bin/x
      while (s > 0 && /[A-Za-z0-9_.~/-]/.test(text[s - 1] ?? '')) s--
    }
    if (s > 0 && !PROGRAM_BEFORE.test(text[s - 1] ?? '')) continue
    const lexed = lexShell(text, at, text.length, { line: true, max: 4000 })
    const cmd = lexed.commands[0]
    if (cmd && cmd.words[0]?.start === at) analyzeCommand(cmd, lexed.commands[1], c, 0)
  }
  if (/-stdin|--with-token|chpasswd|sudo -S/.test(text)) {
    // echo SECRET | docker login --password-stdin
    STDIN_LINE.lastIndex = 0
    for (let m = STDIN_LINE.exec(text); m; m = STDIN_LINE.exec(text)) {
      const lexed = lexShell(text, m.index, m.index + m[0].length, { line: true })
      lexed.commands.forEach((cmd, k) => {
        if (ECHO.has(basename(cmd.words[0]?.value ?? '')) || cmd.redirects.length > 0)
          analyzeCommand(cmd, lexed.commands[k + 1], c, 0)
      })
      if (m[0].length === 0) STDIN_LINE.lastIndex++
    }
  }
  return c.ranges
}
