import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export default function globalSetup(): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  mkdirSync(join(root, 'e2e', 'output', 'shots'), { recursive: true })
  if (process.env.OFFICEMATES_E2E_SKIP_BUILD === '1') return
  execFileSync(
    process.execPath,
    [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', 'web', '--logLevel', 'warn'],
    {
      cwd: root,
      stdio: 'inherit',
    },
  )
}
