// Reviews Python and JavaScript code by searching it for calls that run commands, delete files, use the network or
// hide what they do, and any code for the paths in its strings. This is a search, not a parser: code that wants to
// get past it can.

import { noteRead } from '../files/access'
import { CONTROLS, controlReason, runsLaterReason } from '../files/control-files'
import { display, inProject, isTempPath, resolvePath, SAFE_DEVICES } from '../files/paths'
import { isSecretPath, isSecretVarName } from '../files/secrets'
import { noteWritten } from '../files/written'
import { add } from '../state'
import type { Env, State, XWord } from '../types'

const PY_SHELL =
  /\b(?:os\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork)|subprocess|pty\s*\.\s*spawn|commands\s*\.\s*get(?:status)?output|ctypes|__import__\s*\(\s*['"](?:os|subprocess|pty|ctypes|pip)['"]|\bfrom\s+pip\b|\bpip\s*\.\s*(?:main|_internal))/
/** Reaching a function of os by its name as text, which hides it from the other checks. */
const PY_HIDDEN =
  /\b(?:getattr|vars|setattr)\s*\(\s*(?:os|shutil|subprocess|builtins|__builtins__)\b|\b(?:os|shutil|subprocess|builtins|__builtins__)\s*\.\s*__(?:dict|getattribute)__|\bimport_module\s*\(\s*(?:['"](?:os|shutil|subprocess|pty|ctypes)['"]|[^'"\s])/
const PY_KILL = /\bos\s*\.\s*kill(?:pg)?\b/
const PY_NET =
  /\b(?:webbrowser|urllib|requests|http\.client|httpx|aiohttp|socket|smtplib|ftplib|telnetlib|paramiko|xmlrpc|websocket)\b/
const PY_DELETE =
  /\b(?:shutil\s*\.\s*rmtree|os\s*\.\s*(?:remove|unlink|rmdir|removedirs))\b|\.(?:unlink|rmdir)\s*\(/
const PY_DYNAMIC = /\b(?:exec|eval|compile)\s*\(|\bmarshal\b|b64decode|\bcodecs\s*\.\s*decode/
const PY_ENV_DUMP = /\bos\s*\.\s*environ\b(?!\s*(?:\[|\.\s*get\b))/
const JS_SHELL =
  /child_process|\bexecSync\b|\bspawnSync\b|\bexecFile(?:Sync)?\b|\bspawn\s*\(|\bexec\s*\(|process\.binding|\bBun\.(?:spawn|\$)|\bDeno\.(?:run|Command)\b/
const JS_KILL = /\bprocess\s*(?:\?\.|\.)\s*kill\b|\bprocess\s*\[\s*['"`]kill/
const JS_NET =
  /\bfetch\s*\(|\brequire\s*\(\s*['"](?:node:)?(?:https?|net|tls|dgram|http2)['"]|\bfrom\s+['"](?:node:)?(?:https?|net|tls|dgram)['"]|\bimport\s*\(\s*['"](?:node:)?(?:https?|net)['"]|XMLHttpRequest|WebSocket|\baxios\b|\bundici\b/
const JS_DELETE =
  /\b(?:rmSync|rmdirSync|unlinkSync|rimraf)\b|\.\s*(?:rm|rmdir|unlink)\s*\(|\bfs\s*\.\s*(?:rm|rmdir|unlink)\b|\bpromises\s*(?:\.\s*|:\s*\{[^}]{0,300}\b)(?:rm|unlink|rmdir)\b|\bDeno\s*\.\s*remove/
const JS_DYNAMIC =
  /\beval\s*\(|new\s+Function\s*\(|Buffer\.from\([^)]{0,2000}base64|\batob\s*\(|\b(?:require|import)\s*\(\s*(['"`])[^'"`\n]*\1\s*\+|\w\[\s*(['"`])\w*\2\s*\+\s*['"`]/
/** Deno and Bun download what an import names: import 'npm:x'. */
const JS_DOWNLOADS = /\b(?:import|from|require)\s{0,9}(?:\(\s{0,9})?['"`](?:npm|jsr|https?):/
const JS_ENV_DUMP = /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])(?!\s*(?:\.|\[|\?\.))/
const WRITE_HINT = new RegExp(
  [
    String.raw`open\([^;\n]{0,300}?,\s*(?:mode\s*=\s*)?['"](?:[rbtU]*[wax+][rwaxbtU+]*)['"]`,
    String.raw`\.\s*open\(\s*(?:mode\s*=\s*)?['"][rbt]*[wax+]`,
    String.raw`\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b`,
    'write_text|write_bytes|writeFile|appendFile|createWriteStream|copyFile|outputFile|outputJson|writeJson',
    String.raw`\bshutil\s*\.\s*(?:copy\w*|move|chown|make_archive|unpack_archive)`,
    String.raw`\bos\s*\.\s*(?:rename\w*|replace|symlink|link|truncate|chmod|chown|mkfifo)`,
    String.raw`\bPath\([^)]{0,300}\)\s*\.\s*(?:rename|replace)|\b(?:symlink_to|hardlink_to|link_to)\b`,
    String.raw`\b(?:fs\w*|promises)(?:['"]\s*\))?\s*\.\s*(?:rename|symlink|link|truncate|cp|chmod)\b`,
    String.raw`\b(?:rename|symlink|link|truncate|cp|chmod)Sync\b|(?<!\.)\b(?:rename|symlink)\s*[('"]`,
    String.raw`\bBun\s*\.\s*write|\bDeno\s*\.\s*(?:write|rename|copy|symlink|link|truncate|create|open)`,
    String.raw`\b(?:File|IO)\s*\.\s*(?:bin)?write|\bFileUtils\s*\.\s*(?:cp|mv|move|copy|ln|install)`,
    String.raw`fopen\([^)]{0,300}['"][wa]|\bfile_put_contents\b|(?<![.\w])copy\s*\(`,
    // Perl: open(F, '>x'), open F, '>', 'x'
    String.raw`\bopen\b[^;\n]{0,200}['"]\s*\+?>`,
    String.raw`\b(?:writeLines|write\.csv|write\.table|saveRDS|sink)\s*\(`,
  ].join('|'),
)
/** The text before a string that is the file a write call changes. */
const WRITE_ARGUMENT =
  /(?:\b(?:writeFile|appendFile|outputFile|outputJson|writeJson|createWriteStream)(?:Sync)?|\bopen|\bPath|\bfile_put_contents|\bfopen|\bwrite|\bwriteTextFile(?:Sync)?)\s*\(\s*[rbf]?$/

/**
 * Python with imported names spelled out, so `from os import system as s; s(x)` and `import os as o; o.system(x)`
 * both read os.system(x).
 */
function qualifyPython(code: string): string {
  const names = new Map<string, string>()
  let star = false
  let out = code.replace(
    /\bfrom\s+(os|posix|shutil|subprocess|pathlib)\s+import\s+(\([^)]{0,2000}\)|[^\n;]{0,2000})/g,
    (_m, module: string, list: string) => {
      const from = module === 'posix' ? 'os' : module
      for (const part of list.replace(/[()]/g, '').split(',')) {
        const m = /^\s*(\w+|\*)(?:\s+as\s+(\w+))?/.exec(part)
        if (m?.[1] === '*') star = true
        else if (m?.[1]) names.set(m[2] ?? m[1], `${from}.${m[1]}`)
      }
      return ''
    },
  )
  for (const m of code.matchAll(/\b(os|posix|shutil|subprocess)\s+as\s+(\w+)/g))
    names.set(m[2] ?? '', m[1] === 'posix' ? 'os' : (m[1] ?? ''))
  for (const m of code.matchAll(/\b(\w+)[ \t]*=[ \t]*(os|shutil|subprocess)[ \t]*(?=[;\n]|$)/g))
    names.set(m[1] ?? '', m[2] ?? '')
  if (star) {
    out = out.replace(
      /(?<![.\w])(system|popen|exec[lv]\w*|spawn\w+|fork|kill|killpg|remove|unlink|rmdir|removedirs|environ|rename|replace|symlink|link)\b/g,
      'os.$1',
    )
    out = out.replace(/(?<![.\w])(rmtree|move|copy\w*)(?=\s*\()/g, 'shutil.$1')
  }
  return replaceNames(out.replace(/\bposix\s*\./g, 'os.'), names)
}

/** JavaScript with names taken out of process and fs spelled out: `const {rm} = require('fs')`. */
function qualifyJs(code: string): string {
  const names = new Map<string, string>()
  const out = code.replace(
    /\{([^{}]{0,300})\}\s*(?:=\s*(?:await\s+)?(?:(process)\b(?!\s*[.[])|(?:require|import)\s*\(\s*['"`](?:node:)?(fs(?:\/promises)?|process)['"`]\s*\)(?:\s*\.\s*promises\b)?)|from\s*['"](?:node:)?(fs(?:\/promises)?|process)['"])/g,
    (_m, list: string, process: string, required: string, imported: string) => {
      const from = (process ?? required ?? imported ?? '').startsWith('fs') ? 'fs' : 'process'
      for (const part of list.split(',')) {
        const m = /^\s*(\w+)(?:\s*(?::|\bas\b)\s*(\w+))?/.exec(part)
        if (m?.[1]) names.set(m[2] ?? m[1], `${from}.${m[1]}`)
      }
      return ' '
    },
  )
  return replaceNames(out, names)
}

function replaceNames(code: string, names: Map<string, string>): string {
  const list = [...names.keys()].filter((n) => n && !/^(?:os|shutil|subprocess)$/.test(n)).slice(0, 100)
  if (!list.length) return code
  return code.replace(
    new RegExp(`(?<![.\\w'"])(?:${list.join('|')})\\b(?!['"])`, 'g'),
    (n) => names.get(n) ?? n,
  )
}

export function inlineCodeRules(lang: string, code: XWord, env: Env, st: State): void {
  if (code.dyn) {
    add(st, `Runs inline ${lang} code built at run time`)
    return
  }
  const py = lang === 'Python'
  const c = py ? qualifyPython(code.text) : qualifyJs(code.text)
  if ((py ? PY_SHELL : JS_SHELL).test(c)) add(st, `Runs shell commands from inline ${lang}`)
  if ((py ? PY_KILL : JS_KILL).test(c)) add(st, `Stops a process this check cannot identify (inline ${lang})`)
  if ((py ? PY_NET : JS_NET).test(c)) add(st, `Makes network requests from inline ${lang}`)
  if ((py ? PY_DELETE : JS_DELETE).test(c)) add(st, `Deletes files from inline ${lang}`)
  if ((py ? PY_DYNAMIC : JS_DYNAMIC).test(c) || (py && PY_HIDDEN.test(c)))
    add(st, `Runs dynamically built code from inline ${lang}`)
  if ((py ? PY_ENV_DUMP : JS_ENV_DUMP).test(c)) add(st, `Reads all environment variables from inline ${lang}`)
  if (!py && JS_DOWNLOADS.test(c)) add(st, `Downloads and runs code from inline ${lang}`)
  if (py && /\.\s*extract(?:all)?\s*\(|\bunpack_archive\s*\(/.test(c))
    add(st, `Unpacks files nobody here has reviewed (inline ${lang})`)
  codePathChecks(c, lang, env, st)
}

/** String literals in inline code that name secret files, or files the code should not write to. */
export function codePathChecks(code: string, lang: string, env: Env, st: State): void {
  const writes = WRITE_HINT.test(code)
  const reads = /open|read|load|glob|listdir|scandir|walk/i.test(code)
  for (const m of code.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.){1,300})\1/g)) {
    // Perl puts the mode in front of the name: open(F, '>x')
    const lit = writes ? (m[2] ?? '').replace(/^\s*\+?>{1,2}\s*(?=\S)/, '') : (m[2] ?? '')
    if (/\s/.test(lit) || /^[a-z]+:\/\//i.test(lit)) continue
    const abs = resolvePath(lit, env.cwd, st.ctx)
    if (!abs) continue
    const at = m.index ?? 0
    const isTarget = writes && WRITE_ARGUMENT.test(code.slice(Math.max(0, at - 40), at))
    if (isTarget && !SAFE_DEVICES.test(abs)) noteWritten(abs, null, false, env, st)
    const reason =
      controlReason(abs, st.ctx) === CONTROLS ? CONTROLS : isTarget ? runsLaterReason(abs) : undefined
    if (writes && reason) add(st, `Changes ${display(abs, st.ctx)}, ${reason} (inline ${lang})`)
    if (!/[./~]/.test(lit)) continue
    if (reads && /^[/~]/.test(lit)) noteRead(abs, st)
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
