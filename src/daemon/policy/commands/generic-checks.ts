// Checks that apply to every command, whatever its own rule says: secret files among its arguments, settings files it
// may rewrite, requests built from command output, and names of tasks that drop a database.

import { noteRead } from '../files/access'
import { CONTROLS, controlReason, PATH_DIRS } from '../files/control-files'
import { display, resolvePath } from '../files/paths'
import { isSecretPath } from '../files/secrets'
import { fileArgs, pathCandidates } from '../programs/file-args'
import { gitSubcommand } from '../programs/git'
import { AGENT_RUNTIMES, COPIERS, FORMATTERS, NET_CMDS, READERS, SHELLS } from '../programs/names'
import { isAddress, plainHost, staysLocal } from '../programs/requests'
import { reportRequest } from '../rules/requests'
import { add } from '../state'
import { snippet, wordSet } from '../text'
import type { Env, IO, State, XWord } from '../types'

const SECRET_EXEMPT = wordSet(`
  ls stat test [ file du chmod chown chgrp touch mkdir echo printf which type whereis basename dirname
  realpath readlink cd pushd popd true false :
`)
const GIT_SECRET_EXEMPT = new Set(['status', 'check-ignore', 'ls-files', 'rm', 'add', 'mv'])

const DESTRUCTIVE_TASK =
  /^(?:db:(?:drop|reset|purge|schema:load|structure:load|truncate_all)(?::.*)?|schema:drop|migrate:fresh|migrate:reset|db:wipe)$/

export function genericChecks(name: string, args: XWord[], env: Env, st: State, io?: IO): void {
  const { ctx } = st
  const exempt =
    SECRET_EXEMPT.has(name) || (name === 'git' && GIT_SECRET_EXEMPT.has(gitSubcommand(args).sub ?? ''))
  const reads = READERS.has(name) || COPIERS.has(name)
  if (!exempt) {
    const verb = READERS.has(name) ? 'Reads' : COPIERS.has(name) ? 'Copies' : 'Accesses'
    for (const a of fileArgs(name, args)) {
      for (const cand of pathCandidates(a.text)) {
        const abs = resolvePath(cand, env.cwd, ctx)
        if (abs && reads && !a.dyn) noteRead(abs, st)
        // `pytest -k "credentials or tokens"`: bare words given to a program that is not known to read files.
        if (!reads && name && /^[\w -]+$/.test(cand)) continue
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
  changesControlFile(name, args, env, st)
  if (NET_CMDS.has(name) && !staysLocal(name, args)) {
    if (args.some((a) => a.sub && !a.proc)) add(st, `Builds a network request from command output (${name})`)
    else if (args.some((a) => a.dyn))
      add(st, `Builds a network request from values only known at run time (${name})`)
  }
  if (NET_CMDS.has(name) && io?.perItem) {
    add(st, `Sends text from another command to the network, one request per item (${name})`)
  }
  if (!TAKES_ADDRESSES.has(name)) mayContact(name, args, st)
  for (const a of PRINTS_ONLY.has(name) ? [] : args) {
    if (DESTRUCTIVE_TASK.test(a.text)) add(st, `Resets or drops a database (${snippet(a.text, 30)})`)
  }
  if (args.some((a) => a.text === '--force-reset' || a.text === '--accept-data-loss')) {
    add(st, 'Resets a database and loses data')
  }
}

/** Programs with rules of their own for the addresses they are given, and the ones that only print or store them. */
const TAKES_ADDRESSES = wordSet(`
  curl wget http https xh xhs aria2c axel lynx w3m links elinks grpcurl websocat wscat open xdg-open git gh docker podman
  echo printf cat head tail less more grep egrep fgrep rg ag ack jq yq sed gsed awk gawk wc sort diff strings test [ : true
  false export declare typeset local readonly set alias read eval source . officemates sh bash zsh dash ksh fish
`)

/** Any other program that is handed an address probably goes there: ffmpeg -i https://.., npm view x --registry=.. */
function mayContact(name: string, args: XWord[], st: State): void {
  const known = st.reasons.join('\n')
  for (const w of args) {
    const address = w.text.replace(
      /^--(?:registry|index|index-url|url|proxy|endpoint|server|remote|repo)=/,
      '',
    )
    if (isAddress(address) && !known.includes(plainHost(address) ?? address))
      reportRequest(address, name, st, 'May contact')
  }
}

/** Programs that only read, check, link to or run the files they are given, or have write rules of their own. */
const LEAVES_FILES = wordSet(`
  git gh docker podman docker-compose kubectl make gmake just task cp mv ln tar zip unzip rsync scp cat tac less more
  head tail grep egrep fgrep zgrep rg ag ack strings bat nl sort uniq awk gawk mawk nawk sed gsed cut tr jq diff cmp
  code open xdg-open cursor wc md5 md5sum shasum sha1sum sha256sum pbcopy column comm join look view od hexdump
  source . python node tsx ts-node deno bun perl ruby php lua npm pnpm yarn uv pip shellcheck hadolint yamllint
  actionlint tsc cd pushd find gfind fd fdfind tree ls stat test [ file du chmod chown chgrp touch mkdir echo printf
  which type whereis basename dirname realpath readlink true false : curl wget http https xh xhs export declare set
  typeset local readonly unset alias trap read eval kill sleep officemates jest vitest mocha pytest playwright
  cypress watch entr xattr mdfind plutil sqlite3 psql rm unlink rmdir
`)

const WRITES_BACK = /^(?:-w|-i|--(?:write|fix|in-?place|apply|write-changes|unsafe|fix-only)(?:=.*)?)$/
/** Options whose value is the file a program writes. */
const OUTPUT_OPTION = /^--?(?:o|out|output|out-?file|output-?file|out-?dir|dest|destination|write-to)$/i

/**
 * Programs without a rule here that are handed an agent, shell or git settings file: they may rewrite it
 * (sponge, sd, prettier --write). Any program can also be told to write one with -o or --output.
 */
function changesControlFile(name: string, args: XWord[], env: Env, st: State): void {
  const formats = FORMATTERS.has(name)
  const rewrites = formats
    ? args.some((w) => WRITES_BACK.test(w.text)) ||
      (/^(?:biome|ruff|dprint)$/.test(name) && args.some((w) => w.text === 'fmt'))
    : name !== '' && !LEAVES_FILES.has(name) && !SHELLS.has(name) && !AGENT_RUNTIMES.has(name)
  args.forEach((w, i) => {
    const joined = /^(--?[\w-]+)=(.+)$/.exec(w.text)
    const isOutput = OUTPUT_OPTION.test(joined?.[1] ?? args[i - 1]?.text ?? '')
    if (w.dyn || !(isOutput || (rewrites && !w.text.startsWith('-')))) return
    if (isOutput && !joined && PRINTS_ONLY.has(name)) return
    const abs = resolvePath(joined && isOutput ? (joined[2] ?? '') : w.text, env.cwd, st.ctx)
    if (!abs || PATH_DIRS.test(abs) || controlReason(abs, st.ctx) !== CONTROLS) return
    const shown = display(abs, st.ctx)
    if (!st.reasons.some((r) => r.includes(shown))) add(st, `Can change ${shown}, ${CONTROLS} (${name})`)
  })
}

/** Programs whose arguments name text or files to print, never a task to run. */
const PRINTS_ONLY = wordSet(`
  echo printf cat head tail less more grep egrep fgrep rg ag ack jq sed awk gawk git gh wc sort diff strings
`)
