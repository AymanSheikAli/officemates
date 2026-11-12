import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Every test run gets its own temp root, removed when the run ends. Test workers and the processes
// they spawn inherit TMPDIR, so homes, sockets and hub data dirs created with os.tmpdir() never
// pile up on the developer's machine. /tmp keeps Unix socket paths short on macOS.
export default function setup(): () => void {
  const base = existsSync('/tmp') ? realpathSync('/tmp') : tmpdir()
  const root = mkdtempSync(join(base, 'omt-'))
  const previous = process.env.TMPDIR
  process.env.TMPDIR = root
  return () => {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}
