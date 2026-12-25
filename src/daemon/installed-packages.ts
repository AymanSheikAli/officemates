import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { Installed } from './policy/classify'

// What a project has installed: the packages in node_modules and in its virtual environment, and the programs in
// node_modules/.bin. The policy gate asks a person before an agent adds or runs a package that is not among them.

/** Looks in the folder the command runs in, in the folders above it up to the project's, and in the project's. */
export function installedIn(projectRoot: string): Installed {
  const search = <T>(folder: string, find: (dir: string) => T | undefined): T | undefined => {
    for (const dir of foldersUpTo(projectRoot, folder)) {
      const found = find(dir)
      if (found !== undefined) return found
    }
    return undefined
  }
  return {
    version: (registry, name, folder) =>
      search(folder, (dir) => (registry === 'npm' ? npmVersion(dir, name) : pythonVersion(dir, name))),
    program: (name, folder) =>
      /^\w[\w.-]*$/.test(name) &&
      search(folder, (dir) => existsSync(join(dir, 'node_modules/.bin', name)) || undefined) === true,
  }
}

function foldersUpTo(root: string, folder: string): string[] {
  const between = relative(root, folder)
  if (between.startsWith('..')) return [root]
  const folders = [root]
  for (let dir = folder; dir !== root && dir !== dirname(dir); dir = dirname(dir)) folders.unshift(dir)
  return folders
}

function npmVersion(dir: string, name: string): string | undefined {
  // A plain or scoped name. Anything else could point out of node_modules.
  if (!/^(?:@\w[\w.-]*\/)?\w[\w.-]*$/.test(name)) return undefined
  try {
    const { version } = JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8'))
    return typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

/** .venv/lib/python3.13/site-packages/python_dotenv-1.0.1.dist-info: python-dotenv 1.0.1. */
function pythonVersion(dir: string, name: string): string | undefined {
  for (const environment of ['.venv', 'venv']) {
    for (const folder of sitePackages(join(dir, environment))) {
      for (const entry of filesIn(folder)) {
        const [, found, version] = /^(.+?)-([^-]+)\.(?:dist-info|egg-info)$/.exec(entry) ?? []
        if (found && pythonName(found) === pythonName(name)) return version
      }
    }
  }
  return undefined
}

const sitePackages = (environment: string): string[] => [
  ...filesIn(join(environment, 'lib')).map((python) => join(environment, 'lib', python, 'site-packages')),
  join(environment, 'Lib', 'site-packages'),
]

function filesIn(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/** To pip, Python_Dotenv, python.dotenv and python-dotenv are one package. */
const pythonName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')
