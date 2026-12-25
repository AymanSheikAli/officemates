// Inline SVG icons on a 24 px grid. They are decoration: whatever uses one says in words what it is.

import type { ComponentChildren } from 'preact'

function line(children: ComponentChildren) {
  return () => (
    <svg
      class="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

function solid(children: ComponentChildren) {
  return () => (
    <svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {children}
    </svg>
  )
}

const dot = (x: number, y: number, r = 1.1) => (
  <circle cx={x} cy={y} r={r} fill="currentColor" stroke="none" />
)

export const Icon = {
  chat: line(
    <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.5 4v-4A2.5 2.5 0 0 1 4 13.5z" />,
  ),
  talk: line(
    <>
      <path d="M3.5 6.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H8.5l-3 2.7v-2.7a2 2 0 0 1-2-2z" />
      <path d="M17.5 9.5h1a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2v2.5l-3-2.5h-3.5a2 2 0 0 1-2-1.7" />
    </>,
  ),
  meeting: line(
    <>
      <ellipse cx="12" cy="13" rx="5.5" ry="3.5" />
      {dot(12, 5.5, 1.8)}
      {dot(4.5, 9.5, 1.8)}
      {dot(19.5, 9.5, 1.8)}
      {dot(7, 19.5, 1.8)}
      {dot(17, 19.5, 1.8)}
    </>,
  ),
  alert: line(
    <>
      <path d="M12 4.2 21 19.5H3z" />
      <path d="M12 10v4.2" />
      {dot(12, 16.9)}
    </>,
  ),
  question: line(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.5a2.5 2.5 0 1 1 3.7 2.2c-.8.45-1.3 1-1.3 1.9" />
      {dot(12, 16.5)}
    </>,
  ),
  plus: line(<path d="M12 5v14M5 12h14" />),
  minus: line(<path d="M5 12h14" />),
  close: line(<path d="m6 6 12 12M18 6 6 18" />),
  menu: line(<path d="M4 7h16M4 12h16M4 17h16" />),
  office: line(
    <>
      <path d="m12 3.5 8.5 4.7v7.6L12 20.5l-8.5-4.7V8.2z" />
      <path d="m3.5 8.2 8.5 4.6 8.5-4.6M12 12.8v7.7" />
    </>,
  ),
  fit: line(
    <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" />,
  ),
  settings: line(
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2.2" />
      <circle cx="9" cy="17" r="2.2" />
    </>,
  ),
  pause: solid(
    <>
      <rect x="6.5" y="5" width="3.8" height="14" rx="1.3" />
      <rect x="13.7" y="5" width="3.8" height="14" rx="1.3" />
    </>,
  ),
  play: solid(<path d="M8 5.6v12.8a1 1 0 0 0 1.5.85l10-6.4a1 1 0 0 0 0-1.7l-10-6.4A1 1 0 0 0 8 5.6z" />),
  sun: line(
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />
    </>,
  ),
  moon: line(<path d="M19.5 14.2A8 8 0 0 1 9.8 4.5a8 8 0 1 0 9.7 9.7z" />),
  send: solid(
    <path d="M4.1 11.3 18.9 4.2c.7-.33 1.4.38 1.07 1.08l-7 14.7c-.35.74-1.42.66-1.66-.12l-1.7-5.5a1 1 0 0 0-.66-.66l-4.7-1.46c-.8-.25-.9-1.35-.15-1.7z" />,
  ),
  at: line(
    <>
      <circle cx="12" cy="12" r="3.6" />
      <path d="M15.6 8.4V13a2.5 2.5 0 0 0 4.9.6A8.7 8.7 0 1 0 17 19.2" />
    </>,
  ),
  reply: line(<path d="M9.5 6 4.5 11l5 5M5 11h9a5.5 5.5 0 0 1 5.5 5.5V18" />),
  copy: line(
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2.2" />
      <path d="M5.5 15.5a1.7 1.7 0 0 1-1-1.5V6.5a2 2 0 0 1 2-2H14a1.7 1.7 0 0 1 1.5 1" />
    </>,
  ),
  check: line(<path d="m5 12.5 4.5 4.5L19 7.5" />),
  checks: line(<path d="m2.5 12.5 4 4 8.5-9M11.5 15l1.5 1.5 8.5-9" />),
  clock: line(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>,
  ),
  file: line(
    <>
      <path d="M6 5.5A1.5 1.5 0 0 1 7.5 4H14l4 4v10.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 18.5z" />
      <path d="M13.5 4.5V8.5H18M9 12.5h6M9 16h4" />
    </>,
  ),
  download: line(<path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 19.5h14" />),
  down: line(<path d="M12 5v13.5M6.5 13l5.5 5.5 5.5-5.5" />),
  chevron: line(<path d="m9 6 6 6-6 6" />),
  info: line(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11.5v4.5" />
      {dot(12, 8.2)}
    </>,
  ),
  computer: line(
    <>
      <rect x="4" y="5" width="16" height="11" rx="2" />
      <path d="M2.5 19.5h19" />
    </>,
  ),
  plug: line(<path d="M9 3.5V8M15 3.5V8M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v3.5" />),
  shield: line(<path d="M12 3.5 19 6v5.5c0 4.3-2.9 7.5-7 9-4.1-1.5-7-4.7-7-9V6z" />),
  key: line(
    <>
      <circle cx="8" cy="15.5" r="4" />
      <path d="m11 12.5 8-8M15.5 8l3 3" />
    </>,
  ),
  list: line(<path d="M8.5 6.5H20M8.5 12H20M8.5 17.5H20M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />),
  refresh: line(<path d="M19.5 11.5A7.5 7.5 0 1 0 17.5 17M19.5 5v6.5H13" />),
}
