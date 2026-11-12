/** Thrown out of every wait once the demo is closing; story loops treat it as a clean exit. */
export class StoryAborted extends Error {
  constructor() {
    super('demo stopped')
    this.name = 'StoryAborted'
  }
}

export const isAborted = (e: unknown): boolean => e instanceof StoryAborted

/** setTimeout as a promise that rejects with StoryAborted when the signal fires. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new StoryAborted())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new StoryAborted())
    }
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      },
      Math.max(0, ms),
    )
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
