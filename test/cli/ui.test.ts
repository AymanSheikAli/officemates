import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirm, errStyle, style } from '../../src/cli/ui'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/** Answers the next question as if typed on a terminal; undefined closes the input instead. */
async function answering(typed: string | undefined, byDefault?: boolean): Promise<boolean> {
  const tty = (stream: PassThrough) => Object.assign(stream, { isTTY: true, setRawMode: () => stream })
  const stdin = tty(new PassThrough())
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin)
  vi.spyOn(process, 'stdout', 'get').mockReturnValue(
    tty(new PassThrough()) as unknown as typeof process.stdout,
  )
  const answer = confirm('Go ahead?', byDefault)
  if (typed === undefined) stdin.end()
  else stdin.write(`${typed}\n`)
  return answer
}

describe('yes/no questions', () => {
  it('take Enter as the default', async () => {
    expect(await answering('', true)).toBe(true)
    expect(await answering('')).toBe(false)
  })

  it('take only y or yes as a yes', async () => {
    expect(await answering('Y')).toBe(true)
    expect(await answering('yes', true)).toBe(true)
    expect(await answering('n', true)).toBe(false)
    expect(await answering('what?', true)).toBe(false)
  })

  it('count as no when the input ends without an answer', async () => {
    expect(await answering(undefined, true)).toBe(false)
  })
})

describe('colors', () => {
  it('go only to the stream that is a terminal', () => {
    vi.stubEnv('NO_COLOR', '')
    vi.stubEnv('TERM', 'xterm')
    const stream = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY })
    const use = (name: 'stdout' | 'stderr', isTTY: boolean) =>
      vi.spyOn(process, name, 'get').mockReturnValue(stream(isTTY) as never)
    use('stdout', true)
    use('stderr', false)
    expect([style.red('x'), errStyle.red('x')]).toEqual(['\u001b[31mx\u001b[39m', 'x'])
    use('stdout', false)
    use('stderr', true)
    expect([style.red('x'), errStyle.red('x')]).toEqual(['x', '\u001b[31mx\u001b[39m'])
  })
})
