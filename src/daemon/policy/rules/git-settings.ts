// Which git settings make git run a program or fetch from another place, for git config, git -c and git clone -c.
// Any other setting is not reported here.

import { textWord } from '../shell/words'
import type { Env, State, XWord } from '../types'
import { reportRequest } from './requests'
import { SAFE_PAGER } from './variables'

/** Settings that name a program git runs, load more configuration, or change where code comes from. */
const RISKY_GIT_CONFIG =
  /^(?:include\.path|includeif\..+\.path|core\.(?:sshcommand|pager|editor|hookspath|fsmonitor|gitproxy|askpass|attributesfile|alternaterefscommand)|credential\..+|diff\.external|diff\..+\.(?:textconv|command)|(?:difftool|mergetool|guitool|browser|man)\..+\.(?:cmd|path)|merge\..+\.driver|filter\..+|gpg\.(?:.+\.)?(?:program|defaultkeycommand)|sequence\.editor|interactive\.difffilter|uploadpack\..+|init\.templatedir|remote\..+\.(?:uploadpack|receivepack|proxy|vcs)|http\.(?:.+\.)?(?:proxy|sslverify)|url\..+\.(?:push)?insteadof|protocol\..+|submodule\..+\.update|trailer\..+\.(?:command|cmd)|tar\..+\.command|hook\..+|web\.browser|sendemail\..+)$/i

/** True when setting this key makes git run a program or fetch from elsewhere. Aliases are checked by content. */
export function riskyGitSetting(key: string, value: XWord | undefined, env: Env, st: State): boolean {
  if (/^alias\./i.test(key)) {
    // `git st` runs whatever the alias says, so the alias is judged like the command it stands for.
    if (!value || value.dyn || value.text.trim().startsWith('!')) return true
    st.walker.shellText({ ...value, text: `git ${value.text}` }, env, st, 'git alias')
    return false
  }
  if (/^remote\..+\.(?:push)?url$/i.test(key)) {
    if (value) reportRequest(value.text, 'git config', st, 'Points git at')
    return !value || value.dyn
  }
  if (/^pager\./i.test(key)) return !value || value.dyn || !/^(?:true|false|0|1)$/i.test(value.text)
  if (/^(?:core\.(?:pager|editor)|sequence\.editor)$/i.test(key))
    return !value || value.dyn || !SAFE_PAGER.test(value.text.trim())
  return RISKY_GIT_CONFIG.test(key)
}

/** `key=value` as given to git -c and git clone -c. */
export function riskyGitOption(option: string, env: Env, st: State): boolean {
  const eq = option.indexOf('=')
  if (eq < 0) return riskyGitSetting(option, undefined, env, st)
  const value = option.slice(eq + 1)
  return riskyGitSetting(option.slice(0, eq), textWord(value), env, st)
}
