// Rules for starting another AI agent, whose actions this gate cannot see, and for the Officemates CLI, which can change
// the gate itself.

import { NODE_VALUE } from '../programs/interpreters'
import { AGENT_RUNTIMES } from '../programs/names'
import { firstPositional } from '../shell/options'
import { words } from '../shell/words'
import { add } from '../state'
import type { RuleTable, State, XWord } from '../types'

export const AGENT_RULES: RuleTable = [
  ['officemates', ({ args, st }) => officematesRules(args, st)],
  [AGENT_RUNTIMES, ({ name, args, st }) => agentRuntimeRules(name, args, st)],
]

const AGENT_BYPASS =
  /^(?:--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--yolo|--full-auto|--yes-always|--yes|--auto|-y|-f|--force)$/

function agentRuntimeRules(label: string, args: XWord[], st: State): void {
  const a = words(args)
  if (a.length === 1 && /^(?:--?version|-v|-V|version|--help|-h|help)$/.test(a[0] ?? '')) return
  add(st, `Starts another agent (${label}) that this gate cannot see`)
  const valueAfter = (x: string, i: number) =>
    x.includes('=') ? x.slice(x.indexOf('=') + 1) : (a[i + 1] ?? '')
  const flag = a.find(
    (x, i) =>
      AGENT_BYPASS.test(x) ||
      /^--(?:allowedTools|allowed-tools|allowedtools)(?:=|$)/.test(x) ||
      (/^--permission-mode(?:=|$)/.test(x) && /bypass|acceptedits|dontask/i.test(valueAfter(x, i))) ||
      (/^(?:-a|--ask-for-approval)(?:=|$)/.test(x) && /never/.test(valueAfter(x, i))) ||
      (/^(?:-s|--sandbox)(?:=|$)/.test(x) && /danger-full-access/.test(valueAfter(x, i))) ||
      (/^--approval-mode(?:=|$)/.test(x) && /yolo|auto/.test(valueAfter(x, i))),
  )
  if (flag)
    add(st, `Starts another agent (${label}) with its permission checks off (${flag.replace(/=.*/, '')})`)
}

/** `officemates ...`: only read-only commands are safe; the rest changes Officemates or its gate. */
export function officematesRules(args: XWord[], st: State): void {
  const a = words(args)
  const pos = a.filter((x) => !x.startsWith('-'))
  if (a.length > 0 && !pos.length && a.every((x) => /^(?:--?version|-v|--help|-h)$/.test(x))) return
  if (a.length === 2 && /^(?:--help|-h)$/.test(a[1] ?? '')) return
  // Without a command it opens the office, like `up`.
  const sub = pos[0] ?? 'up'
  if (/^(?:status|doctor|help|version)$/.test(sub)) return
  if (sub === 'config' && (pos[1] === 'get' || pos[1] === undefined)) return
  if (sub === 'daemon' && pos[1] === 'status') return
  if (sub === 'claude' || sub === 'resident') agentRuntimeRules(`officemates ${sub}`, args.slice(1), st)
  const detail = pos[1] && /^[a-z][a-z-]*$/.test(pos[1]) ? ` ${pos[1]}` : ''
  add(st, `Changes Officemates itself, including its safety gate (officemates ${sub}${detail})`)
}

/** `node .../officemates/dist/cli.mjs hub token --rotate` and similar direct runs of the CLI bundle. */
function officematesScript(path: string, rest: string[]): boolean {
  if (/(?:^|\/)officemates(?:-[\w.]+)?\/(?:dist|src|plugin)\//i.test(path)) return true
  if (!/(?:^|\/)(?:dist\/cli\.mjs|src\/cli\/main\.ts)$/.test(path)) return false
  if (!rest.length) return true
  const [x = '', y = ''] = rest
  return (
    /^(?:up|down|allow|approvals|link|hub|invite|join|claude|resident)$/.test(x) ||
    (/^(?:setup|uninstall)$/.test(x) && /^(?:claude|codex)$/.test(y)) ||
    (x === 'daemon' && /^(?:stop|start|restart|run)$/.test(y)) ||
    (x === 'config' && y === 'set')
  )
}

/** The arguments of the Officemates CLI when a command runs its file directly: `node dist/cli.mjs allow work`. */
export function officematesCliArgs(name: string, first: XWord, args: XWord[]): XWord[] | undefined {
  let script = first
  let rest = args
  if (/^(?:node|deno|bun|tsx|ts-node)$/.test(name)) {
    const call = /^(?:deno|bun)$/.test(name) && args[0]?.text === 'run' ? args.slice(1) : args
    const i = firstPositional(call, NODE_VALUE)
    script = call[i] ?? first
    rest = call.slice(i + 1)
  }
  return script.text.includes('/') && officematesScript(script.text, words(rest)) ? rest : undefined
}
