import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HubDb } from '../../src/hub/db'
import type { Logger } from '../../src/shared/log'
import { UI_PROTOCOL } from '../../src/shared/protocol'
import { api, login, pageKeyFor, startTestHub, type TestHub, tempDir, UiClient } from './helpers'

// Browsers send the session cookie to every port of a computer, so another web server there may know it.
// Without the page key it must be worth nothing.

let hub: TestHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
})

async function setup(opts: Parameters<typeof startTestHub>[0] = {}): Promise<TestHub> {
  hub = await startTestHub(opts)
  return hub
}

const signedIn = async (h: TestHub, cookie: string, pageKey?: string | null) =>
  (await api(h, '/api/session', { cookie, ...(pageKey === undefined ? {} : { pageKey }) })).body.authenticated

describe('a session cookie without its page key', () => {
  it('opens nothing: no route, no change, no socket', async () => {
    const h = await setup()
    const cookie = await login(h)
    const stolen = { cookie, pageKey: null }
    expect(await signedIn(h, cookie, null)).toBe(false)
    for (const path of [
      '/api/sessions',
      '/api/invites',
      '/api/machines',
      '/api/links',
      '/api/messages?view=team',
      '/api/artifacts/notes.md',
      '/api/meetings/r_00000000000000000000000000/export',
      '/api/audit',
    ]) {
      expect((await api(h, path, stolen)).status, path).toBe(401)
    }
    for (const path of [
      '/api/login-links',
      '/api/invites',
      '/api/links',
      '/api/sessions/sign-out-others',
      '/api/sessions/s_000000000000/sign-out',
      '/api/machines/d_0000000000000000/approve',
    ]) {
      expect((await api(h, path, { body: {}, ...stolen })).status, path).toBe(401)
    }
    expect((await api(h, '/api/artifacts/notes.md', { method: 'DELETE', ...stolen })).status).toBe(401)
    for (const protocols of [[], [UI_PROTOCOL], [pageKeyFor(h, cookie)]]) {
      await expect(UiClient.connect(h, cookie, h.url, protocols)).rejects.toThrow(/401/)
    }
  })

  it('cannot sign the browser out either, nor keep its session alive', async () => {
    const h = await setup()
    const cookie = await login(h)
    const [before] = h.core.db.listSessions(Date.now())
    h.core.now = () => Date.now() + 60 * 60_000
    await api(h, '/api/session', { cookie, pageKey: null })
    await api(h, '/api/logout', { method: 'POST', cookie, pageKey: null })
    expect(h.core.db.listSessions(Date.now())).toEqual([before])
    expect(await signedIn(h, cookie)).toBe(true)
  })

  it('is not helped by the key of another session, or by one that is made up', async () => {
    const h = await setup()
    const [mine, other] = [await login(h), await login(h)]
    for (const key of [pageKeyFor(h, other), 'x', 'A'.repeat(43)]) {
      expect(await signedIn(h, mine, key)).toBe(false)
      expect((await api(h, '/api/login-links', { body: {}, cookie: mine, pageKey: key })).status).toBe(401)
      await expect(UiClient.connect(h, mine, h.url, [UI_PROTOCOL, key])).rejects.toThrow(/401/)
    }
  })
})

describe('the page key', () => {
  it('comes with the sign-in and works together with the cookie, also after a restart', async () => {
    const dataDir = tempDir()
    const first = await startTestHub({ dataDir })
    const res = await api<{ pageKey: string }>(first, '/api/login', { body: { token: first.loginToken() } })
    const cookie = (res.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    const { pageKey } = res.body
    expect(pageKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(res.headers.getSetCookie().join()).not.toContain(pageKey)
    await first.close()

    const h = await setup({ dataDir })
    expect(await signedIn(h, cookie, pageKey)).toBe(true)
    const ui = await UiClient.connect(h, cookie, h.url, [UI_PROTOCOL, pageKey])
    await ui.wait('snapshot')
    // The answer names the protocol only: the key does not come back.
    expect(ui.ws.protocol).toBe(UI_PROTOCOL)
    ui.close()
  })

  it('belongs to one office', async () => {
    const h = await setup()
    const cookie = await login(h)
    const other = await startTestHub()
    try {
      expect(pageKeyFor(other, cookie)).not.toBe(pageKeyFor(h, cookie))
    } finally {
      await other.stop()
    }
  })

  it('stays out of the log, the audit log and the database', async () => {
    const lines: string[] = []
    const write = (msg: string, data?: Record<string, unknown>) =>
      void lines.push(`${msg} ${JSON.stringify(data ?? {})}`)
    const logger: Logger = { debug: write, info: write, warn: write, error: write, child: () => logger }
    const h = await setup({ logger })
    const cookie = await login(h)
    const key = pageKeyFor(h, cookie)
    const ui = await UiClient.connect(h, cookie)
    await ui.wait('snapshot')
    await api(h, '/api/invites', { body: {}, cookie })
    await api(h, '/api/nope', { cookie })
    ui.close()
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain(key)
    expect(JSON.stringify(h.core.db.listAudit(100))).not.toContain(key)
    const files = ['hub.db', 'hub.db-wal'].map((f) => readFileSync(join(h.dataDir, f)))
    expect(files.some((f) => f.includes(key))).toBe(false)
  })
})

describe('sessions from before there were page keys', () => {
  it('end with the first start, which prints a new sign-in link', async () => {
    const dataDir = tempDir()
    const before = await startTestHub({ dataDir })
    await login(before, before.handle.loginLink?.token)
    await before.close()
    const db = HubDb.open(dataDir, { create: false })
    db.setMeta('page_keys', '')
    db.close()

    const updated = await startTestHub({ dataDir })
    expect(updated.core.db.listSessions(Date.now())).toEqual([])
    const link = updated.handle.loginLink
    expect(link).toBeDefined()
    const cookie = await login(updated, link?.token)
    await updated.close()

    const h = await setup({ dataDir })
    expect(await signedIn(h, cookie)).toBe(true)
  })
})
