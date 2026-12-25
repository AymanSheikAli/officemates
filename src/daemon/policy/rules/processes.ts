// Rules for stopping processes, services and the machine, and for work that runs later or in another terminal. No
// process is looked up, so a number is always an unknown one.

import { firstPositional, parseFlags } from '../shell/options'
import { joinArgs } from '../shell/words'
import { add } from '../state'
import { setOf } from '../text'
import type { Call, IO, RuleTable, State } from '../types'

export const PROCESS_RULES: RuleTable = [
  ['kill', killRules],
  ['fuser', fuserRules],
  ['kill-port fkill', ({ name, st }) => add(st, `Stops a process this check cannot identify (${name})`)],
  ['killall pkill', ({ name, st }) => add(st, `Kills processes by name (${name})`)],
  ['systemctl', systemctlRules],
  ['service', serviceRules],
  ['launchctl', launchctlRules],
  ['pm2', pm2Rules],
  [
    'shutdown reboot halt poweroff',
    ({ name, st }) => add(st, `Shuts down or restarts the computer (${name})`),
  ],
  ['crontab', crontabRules],
  ['at batch systemd-run', ({ name, st }) => add(st, `Schedules a command to run later (${name})`)],
  ['tmux', tmuxRules],
  ['screen', screenRules],
]

function killRules({ args, a, st, io }: Call): void {
  if (args.some((w) => /officemates|daemon\.pid/i.test(w.raw) || /officemates|daemon\.pid/i.test(w.text))) {
    add(st, 'Stops the Officemates daemon, which runs the safety gate (kill)')
  }
  if (
    a.some((x) => /^-(?:9|KILL|SIGKILL)$/i.test(x)) ||
    a.some(
      (x, i) =>
        (x === '-s' || x === '-n' || x === '--signal') && /^(?:9|KILL|SIGKILL)$/i.test(a[i + 1] ?? ''),
    )
  ) {
    add(st, 'Force-kills processes (kill -9)')
  }
  checkKillTargets(a, io, st)
}

function fuserRules({ a, st }: Call): void {
  if (a.some((x) => x === '--kill' || /^-[a-zA-Z]*k/.test(x)))
    add(st, 'Stops a process this check cannot identify (fuser -k)')
}

function systemctlRules({ args, st }: Call): void {
  const sub = parseFlags(args).positional[0]?.text ?? ''
  const safe =
    /^(?:status|show|cat|is-active|is-enabled|is-failed|is-system-running|list-.*|help|get-default)$/
  if (sub && !safe.test(sub)) add(st, `Changes system services (systemctl ${sub})`)
}

function serviceRules({ a, st }: Call): void {
  if (!a.includes('status') && !a.includes('--status-all')) add(st, 'Changes system services (service)')
}

function launchctlRules({ a, st }: Call): void {
  if (a[0] && !/^(?:list|print.*|blame|help|version|manager.*|hostinfo|examine)$/.test(a[0])) {
    add(st, `Changes system services (launchctl ${a[0]})`)
  }
}

function pm2Rules({ a, st }: Call): void {
  if (
    /^(?:restart|stop|delete|del|kill|reload|flush|reset|unstartup|startup|update|deploy)$/.test(a[0] ?? '')
  ) {
    add(st, `Stops or restarts managed processes (pm2 ${a[0]})`)
  }
  if (a[0] === 'start') st.background = true
}

function crontabRules({ a, st }: Call): void {
  if (!(a.length === 1 && a[0] === '-l')) add(st, 'Changes scheduled jobs (crontab)')
}

function tmuxRules({ args, a, env, st }: Call): void {
  if (a.includes('send-keys') || a.includes('send') || a.includes('run-shell') || a.includes('run')) {
    add(st, 'Sends keystrokes or commands to another terminal (tmux)')
  } else if (/^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane)$/.test(a[0] ?? '')) {
    const f = parseFlags(args.slice(1), setOf('-s', '-n', '-t', '-c', '-e', '-F', '-x', '-y', '-l', '-p'))
    // The session outlives this command.
    st.background = true
    if (f.positional.length) st.walker.shellText(joinArgs(f.positional), env, st, 'tmux')
  }
}

function screenRules({ args, a, env, st }: Call): void {
  if (a.includes('-X') && a.includes('stuff')) add(st, 'Sends keystrokes to another terminal (screen)')
  else if (!a.some((x) => /^-(?:ls|list|[a-zA-Z]*r|X)$/.test(x))) {
    const i = firstPositional(args, setOf('-S', '-c', '-e', '-h', '-p', '-s', '-t', '-T'))
    st.background = true
    if (i < args.length) st.walker.argv(args.slice(i), env, st, { piped: false, prev: [] })
  }
}

/**
 * A process id says nothing about the process: it may be the daemon or MCP server that runs this gate. Only
 * jobs of the same command (%1, $!), signal 0 (a liveness test) and listing signals are harmless.
 */
function checkKillTargets(a: string[], io: IO, st: State): void {
  let signal = ''
  const targets: string[] = []
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? ''
    if (/^(?:-l|-L|--list|--table)/.test(x)) return
    if (/^(?:-s|-n|--signal)$/.test(x)) signal = a[++i] ?? ''
    else if (x === '--') {
      targets.push(...a.slice(i + 1))
      break
    } else if (/^-/.test(x) && !signal && !targets.length) signal = x.slice(1)
    else targets.push(x)
  }
  if (signal === '0') return
  if ((io.perItem && !targets.length) || targets.some((t) => !/^(?:%[\w+%-]*|\$!|\$\{!\})$/.test(t))) {
    add(st, 'Stops a process this check cannot identify (kill)')
  }
}
