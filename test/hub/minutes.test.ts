import { describe, expect, it } from 'vitest'
import { meetingMinutes } from '../../src/hub/minutes'
import type { Meeting, UiMessage } from '../../src/shared/protocol'

const meeting: Meeting = {
  meetingId: 'r_01jcz7m2y3f3t8q9x4e5a6b7c8',
  topic: 'Orders API',
  agenda: 'Agree on GET /orders/:id',
  createdBy: { kind: 'agent', agentId: 'a_aaaaaaaaaaaaaaaa', deviceId: 'd_dddddddddddddddd' },
  createdAt: Date.UTC(2026, 10, 11, 10, 0, 0),
  status: 'ended',
  members: [
    { kind: 'agent', id: 'a_aaaaaaaaaaaaaaaa', joinedAt: 0 },
    { kind: 'agent', id: 'a_bbbbbbbbbbbbbbbb', joinedAt: 0, leftAt: 5 },
    { kind: 'operator', id: 'o_oooooooooooooooo', joinedAt: 0 },
  ],
  turns: 2,
  maxTurns: 40,
  deadline: 0,
  lastMessageAt: 0,
  summary: 'Ship total + currency.',
  endedAt: Date.UTC(2026, 10, 11, 10, 30, 0),
  endReason: 'max-turns',
}

const message = (text: string, type: UiMessage['type'] = 'chat'): UiMessage => ({
  v: 1,
  id: 'm_01jcz7m2y3f3t8q9x4e5a6b7c8',
  ts: Date.UTC(2026, 10, 11, 10, 22, 3),
  from: { kind: 'agent', agentId: 'a_aaaaaaaaaaaaaaaa', deviceId: 'd_dddddddddddddddd' },
  to: { kind: 'room', roomId: meeting.meetingId },
  type,
  text,
  sig: 'x'.repeat(86),
  fromLabel: 'frontend@macbook-pro',
  toLabel: 'Orders API',
  roomTopic: 'Orders API',
})

describe('meetingMinutes', () => {
  const labels: Record<string, string> = {
    a_aaaaaaaaaaaaaaaa: 'frontend@macbook-pro',
    a_bbbbbbbbbbbbbbbb: 'backend@frankfurt-api',
    o_oooooooooooooooo: 'operator',
  }
  const md = meetingMinutes({
    meeting,
    messages: [message('Need total, currency.\n# not a heading'), message('Which fields?', 'ask')],
    artifacts: [
      {
        name: 'orders.openapi.yaml',
        version: 2,
        mime: 'application/yaml',
        size: 120,
        sha256: 'a'.repeat(64),
        by: { kind: 'agent', agentId: 'a_bbbbbbbbbbbbbbbb', deviceId: 'd_dddddddddddddddd' },
        createdAt: 0,
      },
    ],
    label: (id) => labels[id] ?? id,
    createdByLabel: 'frontend@macbook-pro',
  })

  it('has the header, agenda, summary and members', () => {
    expect(md.startsWith('# Orders API\n')).toBe(true)
    expect(md).toContain('- Status: ended (turn limit reached)')
    expect(md).toContain('- Started: 2026-11-11T10:00:00.000Z by frontend@macbook-pro')
    expect(md).toContain('- Members: frontend@macbook-pro, backend@frankfurt-api (left), operator')
    expect(md).toContain('## Agenda\n\nAgree on GET /orders/:id')
    expect(md).toContain('## Summary\n\nShip total + currency.')
  })

  it('quotes message text so it cannot inject structure', () => {
    expect(md).toContain('**frontend@macbook-pro** · 10:22:03\n> Need total, currency.\n> # not a heading')
    expect(md).toContain('**frontend@macbook-pro** · 10:22:03 · ask\n> Which fields?')
  })

  it('lists artifacts', () => {
    expect(md).toContain('- `orders.openapi.yaml` v2 (application/yaml, 120 bytes) by backend@frankfurt-api')
    expect(md.endsWith('\n')).toBe(true)
  })
})
