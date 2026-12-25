// Rules for environment variables: the ones that make other programs run code, load settings from somewhere else, take
// packages from another place or send their requests through another machine.

import { controlReason } from '../files/control-files'
import { display, inProject, isInstalledSoftware, isTempPath, resolvePath } from '../files/paths'
import { writtenContent } from '../files/written'
import { keepsToItself, LOCAL_HOST, plainHost } from '../programs/requests'
import { add } from '../state'
import { snippet, wordSet } from '../text'
import type { Env, State, XWord } from '../types'

/** Setting one of these makes programs load code or settings that somebody chose. */
const LOADS_CODE = wordSet(`
  LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH BASH_ENV ENV PROMPT_COMMAND
  GIT_SSH_COMMAND GIT_SSH GIT_PROXY_COMMAND GIT_EXEC_PATH GIT_ASKPASS SSH_ASKPASS NODE_OPTIONS PYTHONSTARTUP
  PYTHONPATH PYTHONHOME PERL5OPT PERL5LIB RUBYOPT RUBYLIB GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_GLOBAL
  GIT_CONFIG_SYSTEM GIT_CONFIG GIT_EXTERNAL_DIFF GIT_SEQUENCE_EDITOR GIT_TEMPLATE_DIR LESSOPEN LESSCLOSE
  ZDOTDIR XDG_CONFIG_HOME PIP_CONFIG_FILE UV_CONFIG_FILE
`)
/** npm reads every setting from npm_config_<name>, in any case. */
const NPM_SETTING = /^npm_config_(?:userconfig|globalconfig|script_shell|shell|node_options|git|prefix)$/i
/** Programs that run a pager or editor: harmless values are a plain pager or editor name. */
const PAGERS = wordSet('PAGER GIT_PAGER MANPAGER SYSTEMD_PAGER EDITOR VISUAL GIT_EDITOR SVN_EDITOR')
export const SAFE_PAGER =
  /^(?:|cat|less(?:\s+-[A-Za-z]+)*|more|most|head|tail|true|:|bat(?:\s+-[A-Za-z-]+)*|delta|vi|vim|nvim|nano|emacs|micro|code(?:\s+--wait|\s+-w)?|subl(?:\s+-w)?|\/usr\/bin\/(?:less|more|vi|vim|nano))$/
/** node options that set limits or change what is printed, and load nothing. */
const SAFE_NODE_OPTION =
  /^--(?:max[-_](?:old|semi)[-_]space[-_]size=\d+|stack[-_](?:size|trace[-_]limit)=\d+|(?:no-)?(?:warnings|deprecation)|trace-(?:warnings|deprecation|uncaught|exit)|throw-deprecation|enable-source-maps|openssl-legacy-provider|unhandled-rejections=[a-z-]+|dns-result-order=\w+|(?:no-)?experimental-(?!loader)[a-z-]+)$/

/** Options for a build tool or a language, and the ones among them that load or start a program. */
const OPTIONS: readonly (readonly [names: ReadonlySet<string>, runs: RegExp])[] = [
  [wordSet('GOFLAGS'), /-(?:toolexec|exec|overlay|modfile)\b/],
  [
    wordSet('JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS MAVEN_OPTS GRADLE_OPTS SBT_OPTS'),
    /-javaagent|-agent(?:path|lib)|-Xbootclasspath|-XX:On|-cp\b|classpath|(?:^|\s)@/,
  ],
  [wordSet('MAKEFLAGS GNUMAKEFLAGS'), /-(?:E|-eval|f|-file|-makefile)/],
  [wordSet('RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTDOCFLAGS'), /linker=/],
]
/** Programs that a build starts: a plain name (clang, sccache) is fine, a path has to be installed software. */
const BUILD_PROGRAMS = wordSet('CC CXX CPP LD AR RUSTC RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER MAKEFILES')
/** Settings of other tools that can name a program to start. The user's own are fine, a fresh file is not. */
const SETTINGS_FILES = wordSet(`
  KUBECONFIG AWS_CONFIG_FILE DOCKER_CONFIG TF_CLI_CONFIG_FILE CARGO_HOME GRADLE_USER_HOME COMPOSER_HOME GNUPGHOME
`)
/** Where package managers download from. */
const PACKAGE_SOURCE =
  /^(?:npm_config_registry|yarn_registry|yarn_npm_registry_server|bun_config_registry|corepack_npm_registry|jsr_url|pip_(?:index_url|extra_index_url|find_links)|uv_(?:index|index_url|default_index|extra_index_url|find_links)|pdm_pypi_url|pipenv_pypi_mirror|goproxy|cargo_registries_\w+_index|bundle_mirror__\w+)$/i
const PROXY = /^(?:https?|all|ftp)_proxy$/i

/** Reports a variable that is set for a command, for the rest of the shell, or exported. */
export function variableRules(name: string, value: XWord | undefined, env: Env, st: State): void {
  const text = value?.text.trim() ?? ''
  if (name === 'PATH') searchPath(text, env, st)
  else if (PACKAGE_SOURCE.test(name)) packageSource(name, text, st)
  else if (PROXY.test(name)) {
    if (text && !LOCAL_HOST.test(plainHost(text) ?? ''))
      add(st, `Sends requests through another computer (${name})`)
  } else if (name === 'DOCKER_HOST') {
    if (text && !/^(?:unix|npipe):/.test(text) && !LOCAL_HOST.test(plainHost(text) ?? ''))
      add(st, 'Uses Docker on another computer (DOCKER_HOST)')
  } else if (runsOtherCode(name, value, text, env, st))
    add(st, `Sets ${name}, which can make programs run other code`)
}

function runsOtherCode(name: string, value: XWord | undefined, text: string, env: Env, st: State): boolean {
  const known = value !== undefined && !value.dyn
  if (PAGERS.has(name)) return !known || !SAFE_PAGER.test(text)
  if (name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM')
    return !known || !/^(?:\/dev\/null|)$/.test(text)
  if (name === 'GIT_CONFIG_COUNT') return !known || text !== '0'
  if (name === 'NODE_OPTIONS')
    return !known || !text.split(/\s+/).every((x) => !x || SAFE_NODE_OPTION.test(x))
  if (name === 'PYTHONPATH' && value && !value.sub) return !projectFolders(text, env, st)
  if (LOADS_CODE.has(name) || NPM_SETTING.test(name) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name))
    return true
  const options = OPTIONS.find(([names]) => names.has(name))
  if (options) return options[1].test(text)
  if (!text.includes('/')) return false
  if (BUILD_PROGRAMS.has(name))
    return text.split(/\s+/).some((x) => x.includes('/') && !isKnownFolder(x, env, st))
  return SETTINGS_FILES.has(name) && !isKnownFolder(text, env, st)
}

/** `src:lib:$PYTHONPATH`: folders of the project, which its own tests load anyway. */
function projectFolders(value: string, env: Env, st: State): boolean {
  return value.split(':').every((entry) => {
    if (/^\$(?:PYTHONPATH|\{PYTHONPATH(?::?[-+][^}]*)?\})$/.test(entry)) return true
    const abs = entry.includes('$') || entry.includes('`') ? null : resolvePath(entry, env.cwd, st.ctx)
    return abs !== null && inProject(abs, st.ctx) && !controlReason(abs, st.ctx)
  })
}

/** PATH=/tmp/x:$PATH makes `git` and every other command mean what is in /tmp/x. */
function searchPath(value: string, env: Env, st: State): void {
  for (const entry of value.split(':')) {
    const folder = entry.replace(/^\$(?:HOME\b|\{HOME\})/, '~')
    if (!folder || /[$`]/.test(folder) || isKnownFolder(folder, env, st)) continue
    const abs = resolvePath(folder, env.cwd, st.ctx)
    add(st, `Looks for programs in ${abs ? display(abs, st.ctx) : snippet(folder, 60)} first (PATH)`)
  }
}

/** Installed software, or a file or folder of the project that this conversation has not written to. */
function isKnownFolder(path: string, env: Env, st: State): boolean {
  if (/[$`]/.test(path)) return true
  const abs = resolvePath(path, env.cwd, st.ctx)
  if (!abs || isTempPath(abs)) return false
  if (isInstalledSoftware(abs, st.ctx)) return true
  const written = [...env.written.keys(), ...st.ctx.written.keys()].some((p) => p.startsWith(`${abs}/`))
  return inProject(abs, st.ctx) && !written && writtenContent(abs, env, st) === undefined
}

/** NPM_CONFIG_REGISTRY=https://.. is --registry for every npm command. GOPROXY also takes `direct` and `off`. */
function packageSource(name: string, value: string, st: State): void {
  const other = value.split(/[,|\s]+/).find((x) => /[:/]/.test(x) && !keepsToItself(plainHost(x) ?? ''))
  if (other && !/^https:\/\/proxy\.golang\.org\/?$/.test(other))
    add(st, `Takes packages from ${snippet(plainHost(other) ?? other, 50)} (${name})`)
}
