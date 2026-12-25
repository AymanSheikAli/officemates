// Installs a packed release into an empty prefix and goes through a first run with it, in a home directory
// of its own: licenses, version, up, the page and its assets, status, down. Nothing outside the temp folder
// changes.
//   node scripts/smoke-package.mjs <officemates.tgz>
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tarball = resolve(process.argv[2] ?? join(root, 'release', 'officemates.tgz'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const temp = mkdtempSync(join(realpathSync(tmpdir()), 'om-smoke-'))
const prefix = join(temp, 'prefix')
const env = {
  HOME: join(temp, 'home'),
  PATH: [join(prefix, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
  // A real Claude Code on this machine has no part in this.
  OFFICEMATES_CLAUDE_BIN: '/nonexistent/claude',
}

async function officemates(...args) {
  console.log(`$ officemates ${args.join(' ')}`)
  const { stdout } = await exec('officemates', args, { env, cwd: temp, timeout: 60_000 })
  console.log(stdout.replace(/#t=\S+/, '#t=...'))
  return stdout
}

try {
  // The package has no dependencies, so npm needs no network.
  const install = ['install', '-g', '--prefix', prefix, '--offline', '--no-audit', '--no-fund', tarball]
  await exec('npm', install, { env, cwd: temp, timeout: 120_000 })

  const dist = join(prefix, 'lib/node_modules/officemates/dist')
  assert.match(readFileSync(join(dist, 'THIRD-PARTY-LICENSES.txt'), 'utf8'), /^ws \d.*^zod \d/ms)
  assert.match(readFileSync(join(dist, 'web/licenses.md'), 'utf8'), /## preact/)

  assert.equal((await officemates('--version')).trim(), pkg.version)
  await officemates('up', '--yes', '--no-open', '--port', '0')

  const status = JSON.parse(await officemates('status', '--json'))
  assert.equal(status.daemon.connected, true)
  assert.equal(status.allow, 'work')
  const page = await (await fetch(status.office.url)).text()
  const script = /<script[^>]+src="([^"]+)"/.exec(page)?.[1]
  assert.ok(script, 'the page loads its script')
  assert.equal((await fetch(new URL(script, status.office.url))).status, 200)

  await officemates('down')
  await assert.rejects(fetch(status.office.url), 'nothing listens after down')
  console.log('The package works.')
} finally {
  // Also after a failure: no hub or daemon may stay behind.
  await exec('officemates', ['down'], { env, cwd: temp }).catch(() => {})
  rmSync(temp, { recursive: true, force: true })
}
