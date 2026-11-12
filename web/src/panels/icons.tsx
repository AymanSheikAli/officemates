// Inline SVG icons (no external assets: the hub's CSP only allows self and data: images).

const P = {
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.6,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
} as const

export const IconSun = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <circle cx="8" cy="8" r="3" />
    <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
  </svg>
)
export const IconMoon = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <path d="M10.9 10.6A5.2 5.2 0 0 1 5.4 2.2a5.6 5.6 0 1 0 8.3 6.6 5.2 5.2 0 0 1-2.8 1.8z" />
  </svg>
)
export const IconAuto = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 2.5v11" />
    <path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
  </svg>
)
export const IconFeed = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M2.5 4.2c0-1 .8-1.7 1.7-1.7h7.6c1 0 1.7.8 1.7 1.7v5c0 1-.8 1.7-1.7 1.7H7l-3 2.6v-2.6h0c-.8 0-1.5-.7-1.5-1.6z" />
    <path d="M5.4 6h5.2M5.4 8h3.4" />
  </svg>
)
export const IconMachines = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <rect x="2" y="3" width="12" height="7.5" rx="1.6" />
    <path d="M5.5 13.5h5M8 10.5v3" />
  </svg>
)
export const IconHand = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M5.2 8.2V3.6a1 1 0 0 1 2 0v3.8M7.2 7V2.8a1 1 0 0 1 2 0V7M9.2 7.2V3.8a1 1 0 0 1 2 0v5.6c0 2.4-1.7 4.1-4 4.1-1.6 0-2.6-.8-3.4-2.1L2.6 9a1 1 0 0 1 1.6-1.1l1 1" />
  </svg>
)
export const IconAudit = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M8 1.8 13 3.6v4c0 3-2.1 5.4-5 6.6-2.9-1.2-5-3.6-5-6.6v-4z" />
    <path d="m5.8 8 1.6 1.6 3-3.2" />
  </svg>
)
export const IconSettings = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6" />
    <circle cx="10.5" cy="4.5" r="1.6" />
    <circle cx="5.5" cy="11.5" r="1.6" />
  </svg>
)
export const IconPause = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <rect x="4" y="3" width="2.8" height="10" rx="1" />
    <rect x="9.2" y="3" width="2.8" height="10" rx="1" />
  </svg>
)
export const IconPlay = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <path d="M5 3.2v9.6c0 .6.6.9 1.1.6l7.3-4.8a.7.7 0 0 0 0-1.2L6.1 2.6c-.5-.3-1.1 0-1.1.6z" />
  </svg>
)
export const IconPanel = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <rect x="2" y="2.5" width="12" height="11" rx="2" />
    <path d="M10 2.5v11" />
  </svg>
)
export const IconClose = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
)
export const IconBack = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M10 3 5 8l5 5" />
  </svg>
)
export const IconSend = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <path d="M1.8 7.3 13.6 2.2c.6-.3 1.2.3.9.9L9.4 14.9c-.3.6-1.1.6-1.3-.1L6.9 9.6a.8.8 0 0 0-.5-.5L1.9 8.6c-.7-.2-.8-1-.1-1.3z" />
  </svg>
)
export const IconPlus = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M8 3v10M3 8h10" />
  </svg>
)
export const IconCopy = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <rect x="5" y="5" width="8.5" height="8.5" rx="1.8" />
    <path d="M3 10.5V4.2c0-.7.5-1.2 1.2-1.2h6.3" />
  </svg>
)
export const IconDownload = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M8 2.5v7.5M4.8 7 8 10.2 11.2 7M3 13.2h10" />
  </svg>
)
export const IconRefresh = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" {...P}>
    <path d="M13 7.5A5 5 0 1 0 11.6 11M13 3.2v4.3H8.8" />
  </svg>
)

export const SysIcon = {
  meet: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <circle cx="4" cy="4" r="2" />
      <circle cx="8.5" cy="4.5" r="1.6" />
      <path d="M0.6 10.5c.4-2.2 1.8-3.3 3.4-3.3s3 1.1 3.4 3.3z" />
      <path d="M7.6 10.5c-.1-1.1-.5-2-1.1-2.6.6-.4 1.3-.6 2-.6 1.4 0 2.5 1 2.8 3.2z" />
    </svg>
  ),
  hand: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="4.6" y="1" width="1.6" height="6" rx=".8" />
      <rect x="6.5" y="1.6" width="1.6" height="5.6" rx=".8" />
      <rect x="2.7" y="2.4" width="1.6" height="5" rx=".8" />
      <rect x="8.4" y="3" width="1.5" height="4.6" rx=".75" />
      <path d="M2.7 6.5h7.2v1.4c0 1.9-1.4 3.3-3.4 3.3-1.6 0-2.6-.8-3.3-2.2z" />
    </svg>
  ),
  check: () => (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M2.2 6.3 4.8 8.8 9.8 3.4" />
    </svg>
  ),
  end: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2.5" y="2.5" width="7" height="7" rx="2" />
    </svg>
  ),
  info: () => (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <circle cx="6" cy="3" r="1.1" />
      <rect x="5.1" y="5" width="1.8" height="5" rx=".9" />
    </svg>
  ),
}
