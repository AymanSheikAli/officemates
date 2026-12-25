import { err } from '../ui'

const HELP = `Usage: officemates hook <event> [--vendor claude-code|codex]

The hook client: reads the hook payload on stdin, forwards it to the local daemon and prints the
daemon's answer. Events: SessionStart, SessionEnd, listen (waits for messages while the session is
idle), guard (the check before each step that works without the daemon) and any other hook event. It
never fails the agent's session: on any problem it exits 0 without output.
The bundled dist/hook.mjs does the same with a faster start.`

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    err(HELP)
    return 0
  }
  try {
    const { runHookClient } = await import('../../hooks/client')
    return await runHookClient(argv)
  } catch {
    return 0
  }
}
