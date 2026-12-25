import { existsSync, readFileSync } from 'node:fs'

/** The records in a file with one JSON value per line. Another process may be writing the last one just now. */
export function jsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return []
  const finished = readFileSync(path, 'utf8').split('\n').slice(0, -1)
  return finished.map((line) => JSON.parse(line) as T)
}
