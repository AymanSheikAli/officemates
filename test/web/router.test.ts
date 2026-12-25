import { describe, expect, it } from 'vitest'
import { newAgentId, newRoomId } from '../../src/shared/ids'
import { officeWidth, sizeFor } from '../../web/src/app/layout'
import { HOME, type Page, pageFrom, pageHash, SETTINGS_TABS } from '../../web/src/app/router'

describe('page addresses', () => {
  it('survive a reload', () => {
    const pages: Page[] = [
      HOME,
      { kind: 'needs-you' },
      { kind: 'chat', view: { kind: 'talk' } },
      { kind: 'chat', view: { kind: 'agent', id: newAgentId() } },
      { kind: 'chat', view: { kind: 'meeting', id: newRoomId() } },
      ...SETTINGS_TABS.map((tab): Page => ({ kind: 'settings', tab })),
    ]
    for (const p of pages) expect(pageFrom(pageHash(p))).toEqual(p)
  })

  it('open the team chat when they make no sense', () => {
    for (const hash of [
      '',
      '#',
      '#t=secret-token',
      '#/agent/<script>',
      '#/agent',
      '#/meeting/x',
      '#/what/ever',
    ])
      expect(pageFrom(hash)).toEqual(HOME)
    expect(pageFrom('#/settings/nope')).toEqual({ kind: 'settings', tab: 'computers' })
  })
})

describe('page layout', () => {
  it('puts the office beside the chat only when both fit', () => {
    expect(sizeFor(1440)).toBe('wide')
    expect(sizeFor(1000)).toBe('medium')
    expect(sizeFor(390)).toBe('narrow')
  })

  it('keeps the chat readable however wide the office was made', () => {
    for (const window of [1080, 1280, 1440, 1920, 2560])
      for (const wanted of [null, 100, 600, 5000]) {
        const w = officeWidth(wanted, window)
        expect(w).toBeGreaterThanOrEqual(320)
        expect(window - 264 - w).toBeGreaterThanOrEqual(400)
      }
  })
})
