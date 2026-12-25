// The license texts of the packages inside a bundle. Whoever passes a bundle on has to pass these on, too.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** `files` are the source files of the bundle. A package without a license text stops the build. */
export function licenseTexts(files) {
  const folders = new Map()
  for (const file of files) {
    const [, folder, name] = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(file) ?? []
    if (name) folders.set(name, folder)
  }
  const texts = [...folders.keys()].sort().map((name) => {
    const folder = folders.get(name)
    const { version, license } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
    const file = readdirSync(folder).find((f) => /^licen[cs]e/i.test(f))
    if (!file) throw new Error(`${name} comes without a license text`)
    return `${name} ${version} (${license})\n\n${readFileSync(join(folder, file), 'utf8').trim()}\n`
  })
  return ['Officemates contains these packages.\n', ...texts].join(`\n${'-'.repeat(80)}\n\n`)
}
