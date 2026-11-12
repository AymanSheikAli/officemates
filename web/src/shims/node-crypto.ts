// Browser stand-in for the one node:crypto export src/shared/ids.ts uses. The UI never mints ids, but the
// shared protocol module imports ids.ts, so the import has to resolve.
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n)
  globalThis.crypto.getRandomValues(out)
  return out
}
