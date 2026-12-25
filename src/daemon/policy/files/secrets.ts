// Which files, folders and variables hold secrets, judged by their names. What a file really contains is not known
// here, so a secret in a file with an ordinary name is missed.

import { wordSet } from '../text'
import type { Ctx } from '../types'
import { isInside } from './paths'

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

export function extOf(name: string): string {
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
export function isSecretPath(abs: string, glob: boolean): boolean {
  const lower = abs.toLowerCase()
  // A process's environment and memory, also per thread (/proc/self/task/<tid>/environ).
  if (
    /^\/proc\/(?:[^/]+\/)+(?:environ|mem)$/.test(lower) ||
    /^\/proc\/kcore$|^\/dev\/k?mem$/.test(lower) ||
    /^\/etc\/(?:g?shadow|master\.passwd)$/.test(lower)
  )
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

export function globMatchesSecret(pattern: string): boolean {
  const re = globRegex(pattern.toLowerCase())
  return !!re && CANONICAL_SECRET_NAMES.some((n) => re.test(n))
}

/**
 * Directories whose recursive content search reaches credentials: home itself (and above it) and the
 * per-user configuration and application data stores under it.
 */
export function searchesSecretStore(abs: string, ctx: Ctx): boolean {
  if (abs === '/' || isInside(ctx.home, abs)) return true
  if (!isInside(abs, ctx.home)) return false
  const rel = abs.slice(ctx.home.length + 1).toLowerCase()
  return (
    /^(?:\.config|\.local(?:\/share)?|library|library\/application support|library\/containers|library\/group containers|\.cache)$/.test(
      rel,
    ) || /^(?:\.config|\.local\/share|library\/application support)\/[^/]+$/.test(rel)
  )
}

const SECRET_VAR_WORDS = wordSet(
  'secret secrets token password passwd passphrase pass pwd apikey credential credentials',
)

/** $GITHUB_TOKEN, $AWS_SECRET_ACCESS_KEY, $OPENAI_API_KEY; not $SSH_AUTH_SOCK or $TOKENIZERS_PARALLELISM. */
export function isSecretVarName(name: string): boolean {
  const words = name.toLowerCase().split('_').filter(Boolean)
  if (name === 'PWD' || name === 'OLDPWD') return false
  if (words.includes('public') || words.includes('sock') || words.includes('path') || words.includes('file'))
    return false
  if (words.some((w) => SECRET_VAR_WORDS.has(w))) return true
  const last = words[words.length - 1]
  return last === 'key' && words.length > 1
}
