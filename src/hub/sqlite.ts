import { createRequire } from 'node:module'
import type * as Sqlite from 'node:sqlite'

type SqliteModule = typeof Sqlite

let cached: SqliteModule | undefined

/**
 * Loads node:sqlite lazily. Its one-time ExperimentalWarning is muted while the module loads;
 * every other warning (and any warning emitted later) passes through untouched.
 */
export function loadSqlite(): SqliteModule {
  if (cached) return cached
  const original = process.emitWarning
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    if (isSqliteExperimentalWarning(warning, rest)) return
    Reflect.apply(original, process, [warning, ...rest])
  }
  process.emitWarning = filtered as typeof process.emitWarning
  try {
    cached =
      typeof process.getBuiltinModule === 'function'
        ? process.getBuiltinModule('node:sqlite')
        : (createRequire(import.meta.url)('node:sqlite') as SqliteModule)
  } finally {
    process.emitWarning = original
  }
  return cached
}

type DatabaseClass = SqliteModule['DatabaseSync']

/**
 * The database class under its current name. Node 26 renamed DatabaseSync to Database and keeps the old
 * name only as a deprecated alias, so the new name wins wherever it exists.
 */
export function databaseClass(mod: SqliteModule = loadSqlite()): DatabaseClass {
  return (mod as SqliteModule & { Database?: DatabaseClass }).Database ?? mod.DatabaseSync
}

export function isSqliteExperimentalWarning(warning: string | Error, rest: readonly unknown[]): boolean {
  const message = typeof warning === 'string' ? warning : warning.message
  const opt = rest[0]
  let type: string | undefined
  if (typeof opt === 'string') type = opt
  else if (opt && typeof opt === 'object' && 'type' in opt && typeof opt.type === 'string') type = opt.type
  else if (warning instanceof Error) type = warning.name
  return type === 'ExperimentalWarning' && /\bsqlite\b/i.test(message)
}
