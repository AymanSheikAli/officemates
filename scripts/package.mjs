// Packs the built package the way releases carry it: <out>/officemates.tgz, a name that stays the same so
// the install command can point at the newest release, and officemates.tgz.sha256 next to it.
//   node scripts/package.mjs [out]    (default: release; run `npm run build` first)
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'officemates.tgz'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = resolve(process.argv[2] ?? join(root, 'release'))

for (const file of ['dist/cli.mjs', 'dist/hook.mjs', 'dist/web/index.html']) {
  if (!existsSync(join(root, file))) {
    console.error(`${file} is missing: run npm run build first`)
    process.exit(1)
  }
}

mkdirSync(out, { recursive: true })
const packed = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], {
  cwd: root,
  encoding: 'utf8',
})
const [{ filename, version, files }] = JSON.parse(packed)
const tarball = join(out, NAME)
renameSync(join(out, filename), tarball)
const hash = createHash('sha256').update(readFileSync(tarball)).digest('hex')
// The format of sha256sum, so `sha256sum -c` checks it.
writeFileSync(`${tarball}.sha256`, `${hash}  ${NAME}\n`)
console.log(`${tarball}: version ${version}, ${files.length} files, sha256 ${hash}`)
