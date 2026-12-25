import { SESSION_ENV_VARS } from '../cli/self'

// The environment of a resident's claude. Colleagues steer that process, so it gets what Claude Code needs
// to run and to sign in, and nothing else: tokens for other services, cloud and database credentials,
// NODE_OPTIONS and the like stay behind. `officemates resident --env NAME` passes a variable on purpose.

/** Kept by name: the system basics, proxies and TLS trust, and Claude Code's own settings. */
const KEEP = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'LANG',
  'LANGUAGE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  // Claude Code: where it keeps its login and settings, and switches it reads.
  'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'DISABLE_BUG_COMMAND',
  'DISABLE_COST_WARNINGS',
  'DISABLE_NON_ESSENTIAL_MODEL_CALLS',
  'DISABLE_PROMPT_CACHING',
  'MAX_THINKING_TOKENS',
  'MAX_MCP_OUTPUT_TOKENS',
  'MCP_TIMEOUT',
  'MCP_TOOL_TIMEOUT',
  'BASH_DEFAULT_TIMEOUT_MS',
  'BASH_MAX_TIMEOUT_MS',
  'BASH_MAX_OUTPUT_LENGTH',
  'USE_BUILTIN_RIPGREP',
])

/**
 * Kept by prefix: locale, Claude Code's and the Anthropic API's own variables (ANTHROPIC_API_KEY,
 * ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, base URLs, model names) and Officemates' own.
 */
const KEEP_PREFIXES = ['LC_', 'ANTHROPIC_', 'CLAUDE_CODE_', 'DISABLE_PROMPT_CACHING_', 'OFFICEMATES_']

/** Cloud sign-in that Claude Code itself needs when it runs on Bedrock, Vertex or Foundry. */
const PROVIDERS: { flag: string; names: readonly string[]; prefixes: readonly string[] }[] = [
  { flag: 'CLAUDE_CODE_USE_BEDROCK', names: [], prefixes: ['AWS_'] },
  {
    flag: 'CLAUDE_CODE_USE_VERTEX',
    names: [
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GCLOUD_PROJECT',
      'CLOUDSDK_CONFIG',
      'CLOUD_ML_REGION',
    ],
    prefixes: ['VERTEX_REGION_'],
  },
  { flag: 'CLAUDE_CODE_USE_FOUNDRY', names: [], prefixes: ['AZURE_'] },
]

const SESSION = new Set<string>(SESSION_ENV_VARS)

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function on(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false'
}

export interface ResidentEnv {
  env: NodeJS.ProcessEnv
  /** Names left out (never values), so the owner can see what claude does not get. */
  dropped: string[]
}

/** The variables of `source` a resident's claude may see; `extra` names are passed on as well. */
export function residentEnv(source: NodeJS.ProcessEnv, extra: readonly string[] = []): ResidentEnv {
  const names = new Set(KEEP)
  const prefixes = [...KEEP_PREFIXES]
  for (const p of PROVIDERS) {
    if (!on(source[p.flag])) continue
    for (const n of p.names) names.add(n)
    prefixes.push(...p.prefixes)
  }
  for (const n of extra) if (ENV_NAME.test(n)) names.add(n)
  const env: NodeJS.ProcessEnv = {}
  const dropped: string[] = []
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    // A session that launched the runner must not leak into the resident's own session.
    if (SESSION.has(key)) continue
    if (names.has(key) || prefixes.some((p) => key.startsWith(p))) env[key] = value
    else dropped.push(key)
  }
  return { env, dropped: dropped.sort() }
}
