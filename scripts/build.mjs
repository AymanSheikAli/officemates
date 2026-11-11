// Bundles the CLI and the hook client into single ESM files with zero runtime dependencies,
// then builds the web UI into dist/web.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const dist = join(root, 'dist')

rmSync(dist, { recursive: true, force: true })

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'linked',
  define: { __OFFICEMATES_VERSION__: JSON.stringify(pkg.version) },
  // ws has optional native accelerators; they are loaded in try/catch at runtime.
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'info',
}

await build({
  ...common,
  entryPoints: [join(root, 'src/cli/main.ts')],
  outfile: join(dist, 'cli.mjs'),
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __omCreateRequire } from 'node:module';\nconst require = __omCreateRequire(import.meta.url);",
  },
})
chmodSync(join(dist, 'cli.mjs'), 0o755)

await build({
  ...common,
  entryPoints: [join(root, 'src/hooks/client.ts')],
  outfile: join(dist, 'hook.mjs'),
  banner: { js: '#!/usr/bin/env node' },
})
chmodSync(join(dist, 'hook.mjs'), 0o755)

if (existsSync(join(root, 'web', 'index.html'))) {
  execFileSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', 'web'], {
    cwd: root,
    stdio: 'inherit',
  })
}
