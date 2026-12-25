import { jsonLines } from '../json-lines'

/** What fixtures/fake-claude.mjs writes down: that it started, each line it got, and that it ended. */
export interface ClaudeRecord {
  pid: number
  kind: 'start' | 'line' | 'end'
  args?: string[]
  env?: Record<string, string | null>
  envKeys?: string[]
  msg?: {
    type: string
    uuid?: string
    isSynthetic?: boolean
    client_composed?: boolean
    message?: { content: string }
    request?: { subtype: string }
  }
}

export const readClaudeLog = (path: string): ClaudeRecord[] => jsonLines(path)
