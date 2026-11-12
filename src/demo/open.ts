import { spawn } from 'node:child_process'
import type { Logger } from '../shared/log'

/** Opens `url` in the default browser. Best effort: a headless box simply logs a hint. */
export function openBrowser(url: string, log: Logger): void {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]]
  const hint = () => log.warn('could not open a browser; open the login link yourself')
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', hint)
    child.unref()
  } catch {
    hint()
  }
}
