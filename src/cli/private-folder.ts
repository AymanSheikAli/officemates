import { chmodSync, statSync } from 'node:fs'

/** Whether nobody but the owner gets at a file or folder with this mode. */
export const isPrivate = (mode: number): boolean => (mode & 0o077) === 0

/**
 * Closes a folder of ours for other users. New ones are made that way; this is for one that was there before.
 * A folder of somebody else is left alone, and doctor reports what stays open.
 */
export function makePrivate(dir: string): void {
  try {
    const { mode, uid } = statSync(dir)
    if (!isPrivate(mode) && uid === process.getuid?.()) chmodSync(dir, mode & 0o700)
  } catch {}
}
