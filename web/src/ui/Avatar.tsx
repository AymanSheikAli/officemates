// The face of an agent, with the same skin, hair and hat as its character in the office.

import type { ComponentChildren } from 'preact'
import { useCtl, useOffice } from '../app/context'
import { presenceOf } from '../chat/activity'
import { type Accessory, type Look, strangerLook } from '../office/appearance'

const EXTRAS: Record<Accessory, (look: Look) => ComponentChildren> = {
  tuft: ({ hair }) => <path d="M15 6.5c-.5-2.5 1-4 2.5-4.5-.2 1.5.5 2.5 2 3z" fill={hair} />,
  bun: ({ hair }) => <circle cx="16" cy="4.3" r="2.9" fill={hair} />,
  beret: ({ color }) => (
    <>
      <path
        d="M7.3 8.8C7 4.8 11.5 2.8 17 3.2s8.5 2.8 7.6 5.2c-3 1.2-13 1.9-17.3.4z"
        fill="#fff"
        opacity=".35"
      />
      <path d="M7.3 8.8C7 4.8 11.5 2.8 17 3.2s8.5 2.8 7.6 5.2c-3 1.2-13 1.9-17.3.4z" fill={color} />
      <path
        d="M7.3 8.8C7 4.8 11.5 2.8 17 3.2s8.5 2.8 7.6 5.2c-3 1.2-13 1.9-17.3.4z"
        fill="#000"
        opacity=".28"
      />
    </>
  ),
  beanie: ({ color }) => (
    <>
      <path d="M8 9.8C8 4.8 11.5 2.5 16 2.5s8 2.3 8 7.3z" fill={color} />
      <path d="M8 9.8C8 4.8 11.5 2.5 16 2.5s8 2.3 8 7.3z" fill="#000" opacity=".28" />
      <rect x="7.2" y="8.3" width="17.6" height="3" rx="1.5" fill="#fff" opacity=".78" />
    </>
  ),
  cap: ({ color }) => (
    <>
      <path d="M8.2 9.5C8.4 5.2 11.5 3.2 16 3.2s7.6 2 7.8 6.3z" fill={color} />
      <path d="M8.2 9.5C8.4 5.2 11.5 3.2 16 3.2s7.6 2 7.8 6.3z" fill="#000" opacity=".28" />
      <rect x="14.5" y="8.3" width="12.5" height="2.3" rx="1.15" fill="#000" opacity=".45" />
    </>
  ),
  glasses: () => (
    <g fill="none" stroke="#3a2f2a" stroke-width="1.2">
      <circle cx="12.7" cy="14.7" r="2.6" />
      <circle cx="19.3" cy="14.7" r="2.6" />
      <path d="M15.3 14.5h1.4" />
    </g>
  ),
  headphones: () => (
    <>
      <path d="M8 13.5C8 7.8 11 5 16 5s8 2.8 8 8.5" fill="none" stroke="#3a2f2a" stroke-width="1.7" />
      <rect x="6" y="12" width="3.6" height="6" rx="1.8" fill="#3a2f2a" />
      <rect x="22.4" y="12" width="3.6" height="6" rx="1.8" fill="#3a2f2a" />
    </>
  ),
}

function Face({ look }: { look: Look }) {
  const covered = look.acc === 'beanie' || look.acc === 'cap'
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" fill={look.color} />
      <rect width="32" height="32" fill="#fff" opacity=".52" />
      <path d="M4.5 34c0-8 5-11 11.5-11s11.5 3 11.5 11z" fill={look.color} />
      <circle cx="16" cy="14" r="8.3" fill={look.skin} />
      {covered ? null : (
        <path
          d="M7.6 14.3C7 8 11 5 16.3 5s8.8 3.3 8.1 9.2c-1.3-1-2.1-2.5-2.5-4.2-2.7 1.7-8.2 2-11.3.7-.7 1.5-1.7 2.8-3 3.6z"
          fill={look.hair}
        />
      )}
      <circle cx="12.9" cy="14.9" r="1.15" fill="#33261f" />
      <circle cx="19.1" cy="14.9" r="1.15" fill="#33261f" />
      <path
        d="M14 18.3c1.1.9 2.9.9 4 0"
        fill="none"
        stroke="#33261f"
        stroke-width="1.1"
        stroke-linecap="round"
      />
      {EXTRAS[look.acc](look)}
    </svg>
  )
}

/** `presence`: adds the dot that says whether it works. */
export function Avatar(props: { agentId: string; size?: 's' | 'm' | 'l'; presence?: boolean }) {
  const ctl = useCtl()
  const agent = useOffice((s) => s.agents.get(props.agentId))
  const look = agent ? ctl.scene.lookOf(agent) : strangerLook(props.agentId)
  const state = agent ? presenceOf(agent) : 'offline'
  return (
    <span class={`avatar ${props.size ?? 'm'}${props.presence && state === 'offline' ? ' away' : ''}`}>
      <Face look={look} />
      {props.presence && state !== 'offline' ? <i class={`dot ${state}`} /> : null}
    </span>
  )
}

/** Several faces, overlapping a little. */
export function Faces(props: { ids: readonly string[]; max?: number }) {
  const max = props.max ?? 4
  const shown = props.ids.length > max ? props.ids.slice(0, max - 1) : props.ids
  const rest = props.ids.length - shown.length
  return (
    <span class="faces">
      {shown.map((id) => (
        <Avatar key={id} agentId={id} size="s" />
      ))}
      {rest > 0 ? <span class="avatar s more">+{rest}</span> : null}
    </span>
  )
}
