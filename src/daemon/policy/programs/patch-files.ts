// The files a patch names, for apply_patch, git apply and patch. Only the headers are read, not the changes, and
// whether a file may be written is decided in files/access.ts.

export function patchPaths(patch: string): string[] {
  const names = (re: RegExp) =>
    [...patch.matchAll(re)]
      .flatMap((m) => m.slice(1))
      .map((x) => x.trim())
      .filter(Boolean)
  return [
    ...names(/^\*\*\* (?:Add File|Update File|Delete File|Move to):(.+)$/gm),
    ...names(/^(?:\+\+\+|---) (?:[ab]\/)?(.+)$/gm).filter((x) => x !== '/dev/null'),
    // Renames, copies, mode changes and binary files appear only in git's own header lines.
    ...names(/^diff --git a\/(\S+) b\/(\S+)\s*$/gm),
    ...names(/^(?:rename|copy) (?:from|to) (.+)$/gm),
  ]
}

/** Every file a patch names, or null when they cannot be told (quoted names, no recognisable headers). */
export function patchTargets(text: string): string[] | null {
  if (/^(?:diff --git|---|\+\+\+|rename (?:from|to)|copy (?:from|to)) "/m.test(text)) return null
  // Plain diffs put a tab and a date after the name; `patch` also reads "Index: name" lines.
  const names = patchPaths(text).map((p) => p.replace(/\t.*$/, ''))
  for (const m of text.matchAll(/^Index: (\S+)\s*$/gm)) if (m[1]) names.push(m[1])
  return names.length ? [...new Set(names)] : null
}
