// Lists of programs that more than one part of the classifier asks about, and how a program is recognised by the
// name it is started with. A program in none of the lists is unknown, not harmless.

import { posix } from 'node:path'
import { wordSet } from '../text'

export function commandName(text: string): string {
  const base = posix
    .basename(text)
    .toLowerCase()
    .replace(/\.exe$/, '')
    .replace(/^=(?=\w)/, '') // zsh =git is the path of git
  if (/^(?:python|pypy)[0-9.]*$|^py$/.test(base)) return 'python'
  if (/^pip[0-9.]*$/.test(base)) return 'pip'
  if (/^node(?:js)?[0-9]*$/.test(base)) return 'node'
  if (/^(?:ruby|perl|php|lua)[0-9.]*$/.test(base)) return base.replace(/[0-9.]+$/, '')
  return base
}

export const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'yash',
])

export const READERS = wordSet(`
  cat tac less more head tail grep egrep fgrep rg ag ack strings base64 base32 xxd od hexdump bat nl
  sort uniq awk gawk mawk sed cut tr jq yq diff cmp vim vi nano emacs code source . openssl gpg
  ssh-keygen python node perl ruby git wc md5 md5sum shasum sha256sum pbcopy tac paste column comm join
  fold expand unexpand fmt pr rev look view zcat bzcat xzcat zgrep zless
`)
export const COPIERS = wordSet('cp mv scp rsync tar zip 7z gzip bzip2 xz ln install rclone ditto')
export const NET_CMDS = wordSet(`
  curl wget http https xh nc ncat netcat dig nslookup host ping ping6 traceroute whois drill telnet ssh
  scp ftp socat grpcurl websocat aria2c axel lynx w3m
`)

/** CLIs that run an AI agent with its own tools and permission model, invisible to this gate. */
export const AGENT_RUNTIMES = wordSet(`
  claude codex gemini cursor-agent agent opencode aider goose amp qwen crush droid copilot kiro-cli
`)

/** Formatters and checkers: they change files only when asked to. */
export const FORMATTERS = wordSet(`
  prettier biome eslint stylelint markdownlint markdownlint-cli2 dprint shfmt ruff black isort oxlint oxfmt textlint
  alex cspell codespell typos taplo yamlfmt jsonlint
`)

/**
 * Programs that only print what they read: with the options checked in readOnlyArgv they write no file
 * and start no other program. Anything else, and any program named by a path, is not a plain read.
 */
export const READ_ONLY_CMDS = wordSet(`
  ls pwd echo printf true false : test [ cat head tail wc nl tac grep egrep fgrep rg find tree file stat du
  df which whereis type basename dirname realpath readlink date whoami id groups uname uptime hostname sort
  uniq cut tr paste column comm join fold expand unexpand diff cmp md5 md5sum sha1sum sha224sum sha256sum
  sha384sum sha512sum shasum b2sum cksum strings od hexdump jq sed git cd ps
`)
/** Programs whose `-v` alone prints their version (elsewhere -v often means verbose). */
export const DASH_V_VERSION = wordSet('node npm npx pnpm yarn bun deno git docker podman perl php ruby')
