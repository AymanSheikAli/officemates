import { isAtLeast } from '../shared/version'

/** The oldest Node.js with a SQLite that needs no flag. package.json says the same under `engines`. */
export const NODE_WANTED = '22.13.0'

/** What is wrong with this Node.js, if it is too old. */
export function oldNode(version = process.versions.node): { message: string; hint: string } | undefined {
  if (isAtLeast(version, NODE_WANTED)) return undefined
  return {
    message: `Node.js ${version} is too old for Officemates`,
    hint: 'Install Node.js 22.13 or newer, for example from https://nodejs.org, and try again.',
  }
}
