import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/** Absolute path of an executable on PATH (or the path itself when absolute and executable). */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = isAbsolute(name)
    ? [name]
    : (env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((d) => join(d, name))
  for (const file of candidates) {
    try {
      if (!statSync(file).isFile()) continue
      accessSync(file, constants.X_OK)
      return file
    } catch {}
  }
  return undefined
}

/** The version `<bin> --version` prints, or undefined when it fails (5 s cap). */
export function versionOf(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5_000, env, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(undefined)
      // `claude --version` puts the product name in brackets behind the number.
      const line = stdout
        .split('\n')[0]
        ?.replace(/\s*\(.*\)\s*$/, '')
        .trim()
      resolve(line ? line.slice(0, 80) : undefined)
    })
  })
}

/** The claude executable: OFFICEMATES_CLAUDE_BIN (tests, custom installs) or `claude` on PATH. */
export function claudeBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.OFFICEMATES_CLAUDE_BIN
  return override ? findOnPath(override, env) : findOnPath('claude', env)
}

export function codexBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.OFFICEMATES_CODEX_BIN
  return override ? findOnPath(override, env) : findOnPath('codex', env)
}
