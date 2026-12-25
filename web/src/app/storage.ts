// What this browser remembers. Storage can be full, switched off or edited by hand: reading never fails and
// checks what it finds, and losing a value only means a default.

function read(from: () => Storage, key: string): unknown {
  try {
    const raw = from().getItem(key)
    return raw === null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

function write(to: () => Storage, key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) to().removeItem(key)
    else to().setItem(key, JSON.stringify(value))
  } catch {
    // The choice still applies to this tab.
  }
}

const name = (key: string) => `officemates.${key}`

/** Kept until the browser's data is cleared. */
export const saved = {
  get: (key: string): unknown => read(() => localStorage, name(key)),
  set: (key: string, value: unknown): void => write(() => localStorage, name(key), value),
}

/** Kept for this tab only. */
export const tab = {
  get: (key: string): unknown => read(() => sessionStorage, name(key)),
  set: (key: string, value: unknown): void => write(() => sessionStorage, name(key), value),
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
