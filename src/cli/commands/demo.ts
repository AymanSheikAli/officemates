import { intOption, parseCommandArgs } from '../args'
import { CliError, err, out, style } from '../ui'

const HELP = `Usage: officemates demo [options]

Starts a throwaway hub with three simulated machines and five agents that act out a short story
(a question, a meeting, an artifact, an approval request) through the real hub protocol. Nothing
is installed and no agents or accounts are needed. Ctrl-C stops it and deletes its data.

Options:
  --port <n>    port for the demo hub (default 7777, or a free port when it is taken)
  --host <addr> address to bind (default 127.0.0.1)
  --no-open     do not open the browser
  --seed <n>    replay the same story choices
  --fast        play everything about 16x faster`

export async function run(argv: string[]): Promise<number> {
  const { values, help } = parseCommandArgs(
    'demo',
    argv,
    {
      port: { type: 'string' },
      host: { type: 'string' },
      'no-open': { type: 'boolean' },
      seed: { type: 'string' },
      fast: { type: 'boolean' },
    },
    { maxPositionals: 0 },
  )
  if (help) {
    out(HELP)
    return 0
  }
  const port = intOption('demo', 'port', values.port, 0, 65535)
  const seed = intOption('demo', 'seed', values.seed, 0, 2 ** 31 - 1)
  let startDemo: typeof import('../../demo/index').startDemo
  try {
    ;({ startDemo } = await import('../../demo/index'))
  } catch (e) {
    throw new CliError(`the demo could not be loaded (${e instanceof Error ? e.message : String(e)})`)
  }
  const demo = await startDemo({
    ...(port !== undefined ? { port } : {}),
    ...(values.host ? { host: values.host } : {}),
    ...(seed !== undefined ? { seed } : {}),
    fast: values.fast === true,
    open: values['no-open'] !== true,
  })
  out(`${style.bold('Officemates demo')} is running: ${style.cyan(demo.loginUrl)}`)
  out(style.dim(`Simulated machines and agents, real hub protocol (seed ${demo.seed}). Ctrl-C stops it.`))
  await new Promise<void>((resolve) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => resolve())
  })
  err('Stopping the demo...')
  await demo.close()
  return 0
}
