// Bundles the CLI and the hook client into single ESM files with zero runtime dependencies, writes down the
// licenses of what is inside, then builds the web UI into <out>/web.
//   --out <dir>   output directory (default: dist)
//   --no-web      skip the web UI (tests bundle the CLI this way)
// Only the files this script produces are replaced, so a running hub keeps serving <out>/web until
// vite swaps it.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { licenseTexts } from './licenses.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const { values } = parseArgs({
  options: { out: { type: 'string' }, 'no-web': { type: 'boolean', default: false } },
})
const dist = resolve(values.out ?? join(root, 'dist'))

mkdirSync(dist, { recursive: true })
for (const name of ['cli.mjs', 'hook.mjs', 'THIRD-PARTY-LICENSES.txt']) {
  rmSync(join(dist, name), { force: true })
}

const common = {
  // Paths in the bundle are written from here, wherever the build was started.
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'eof',
  metafile: true,
  define: { __OFFICEMATES_VERSION__: JSON.stringify(pkg.version) },
  // ws has optional native accelerators; they are loaded in try/catch at runtime.
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: values.out ? 'warning' : 'info',
}

const cli = await build({
  ...common,
  entryPoints: [join(root, 'src/cli/main.ts')],
  outfile: join(dist, 'cli.mjs'),
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __omCreateRequire } from 'node:module';\nconst require = __omCreateRequire(import.meta.url);",
  },
})
chmodSync(join(dist, 'cli.mjs'), 0o755)

const hook = await build({
  ...common,
  entryPoints: [join(root, 'src/hooks/client.ts')],
  outfile: join(dist, 'hook.mjs'),
  banner: { js: '#!/usr/bin/env node' },
})
chmodSync(join(dist, 'hook.mjs'), 0o755)

const bundled = [cli, hook]
  .flatMap((b) => Object.values(b.metafile.outputs))
  .flatMap((o) => Object.entries(o.inputs))
  .filter(([, input]) => input.bytesInOutput > 0)
  .map(([file]) => join(root, file))
writeFileSync(join(dist, 'THIRD-PARTY-LICENSES.txt'), licenseTexts(bundled))

if (!values['no-web'] && existsSync(join(root, 'web', 'index.html'))) {
  execFileSync(
    process.execPath,
    [
      join(root, 'node_modules/vite/bin/vite.js'),
      'build',
      'web',
      '--outDir',
      join(dist, 'web'),
      '--emptyOutDir',
    ],
    { cwd: root, stdio: 'inherit' },
  )
}
