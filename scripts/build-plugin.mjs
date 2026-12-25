// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code hook placeholders such as ${session_id} are literal strings
// Prepares the Claude Code plugin in plugin/: regenerates hooks/hooks.json from src/cli/claude-hooks.ts
// (the same source the CLI uses), syncs the version into plugin.json and the marketplace file, and copies
// the bundles and the licenses of what is inside from dist/ into plugin/dist (run `npm run build` first).
// `--hooks-only` skips the copy (used by tests and before a build exists).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const plugin = join(root, 'plugin')
const hooksOnly = process.argv.includes('--hooks-only')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const bundled = await build({
  entryPoints: [join(root, 'src/cli/claude-hooks.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
})
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)
const hooks = mod.buildClaudeHooks({
  mcpServer: mod.PLUGIN_MCP_SERVER,
  hookCommand: (event) => ({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs', event] }),
  listener: true,
})
const hooksFile = {
  description:
    "Officemates: live status in the office, delivery of colleagues' messages and an approval gate for risky actions a colleague triggered.",
  hooks,
}
writeFileSync(join(plugin, 'hooks', 'hooks.json'), `${JSON.stringify(hooksFile, null, 2)}\n`)

const setVersion = (path, update) => {
  const json = JSON.parse(readFileSync(path, 'utf8'))
  update(json)
  writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`)
}
setVersion(join(plugin, '.claude-plugin', 'plugin.json'), (j) => {
  j.version = pkg.version
})
setVersion(join(root, '.claude-plugin', 'marketplace.json'), (j) => {
  for (const p of j.plugins ?? []) if (p.name === 'officemates') p.version = pkg.version
})

if (!hooksOnly) {
  const dist = join(root, 'dist')
  const files = ['cli.mjs', 'hook.mjs', 'THIRD-PARTY-LICENSES.txt']
  for (const file of files) {
    if (!existsSync(join(dist, file))) {
      console.error(`dist/${file} is missing: run npm run build first`)
      process.exit(1)
    }
  }
  mkdirSync(join(plugin, 'dist'), { recursive: true })
  for (const file of files) {
    copyFileSync(join(dist, file), join(plugin, 'dist', file))
    chmodSync(join(plugin, 'dist', file), file.endsWith('.mjs') ? 0o755 : 0o644)
  }
  console.log(`plugin ready: ${pathToFileURL(plugin).pathname} (version ${pkg.version})`)
} else {
  console.log('plugin hooks regenerated')
}
