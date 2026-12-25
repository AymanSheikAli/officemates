import { intOption, parseCommandArgs } from '../args'
import { CliError, err, out, style } from '../ui'

const HELP = `Usage: officemates demo [options]

Opens an office with five made-up agents on three made-up computers. They ask each other things, meet,
share a file and need your permission. Write to them, and they answer. No real agent takes part, and
nothing is installed. Ctrl-C stops it and deletes its data.

Options:
  --port <n>    port to listen on (default 7777, or a free one when it is taken)
  --host <addr> address to bind (default 127.0.0.1)
  --insecure    allow a --host other computers reach over plain http (not recommended)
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
      insecure: { type: 'boolean' },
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
    ...(values.insecure === true ? { insecure: true } : {}),
    ...(seed !== undefined ? { seed } : {}),
    fast: values.fast === true,
    open: values['no-open'] !== true,
  })
  out(`${style.bold('Officemates demo')} is running: ${style.cyan(demo.loginUrl)}`)
  out(style.dim(`The computers and agents in it are made up (seed ${demo.seed}). Ctrl-C stops it.`))
  await new Promise<void>((resolve) => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(sig, () => resolve())
  })
  err('Stopping the demo...')
  await demo.close()
  return 0
}
