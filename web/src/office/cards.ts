// The approval cards float over the canvas as real DOM (focusable Allow / Deny buttons, crisp text, easy to
// click on a phone). The overlay decides where each card goes (next to its agent, under its feet, or docked
// at the top as one queue card); this layer creates, fills and positions the elements every frame. Hub
// strings only ever go into textContent.
//
// A command is shown whole, newlines kept. When it is longer than the card shows, the band says how many
// lines it has, the box fades out with a "+N more lines" control, and Allow stays disabled until the card has
// been expanded (Deny never waits). "Review" opens the Approvals tab.

import type { CardState, Frame } from './frame'
import type { CardPlacement } from './overlay'

export interface CardActions {
  decide(approvalId: string, decision: 'allow' | 'deny'): void
  /** Open the Approvals tab (full detail, reasons, every pending request). */
  review(approvalId: string): void
  /** Queue card arrows. */
  step(dir: number): void
}

interface CardEl {
  key: string
  root: HTMLDivElement
  inner: HTMLDivElement
  title: HTMLSpanElement
  lines: HTMLSpanElement
  tool: HTMLSpanElement
  nav: HTMLSpanElement
  pos: HTMLSpanElement
  who: HTMLSpanElement
  dot: HTMLSpanElement
  expires: HTMLSpanElement
  cmd: HTMLElement
  more: HTMLDivElement
  moreBtn: HTMLButtonElement
  reviewBtn: HTMLButtonElement
  actions: HTMLDivElement
  allow: HTMLButtonElement
  deny: HTMLButtonElement
  note: HTMLDivElement
  sig: string
  status: string
  approvalId: string | null
  live: boolean
  sent: 'allow' | 'deny' | null
  truncated: boolean
  /** Re-measures the command box when its size changes (late font loads, first layout). */
  ro: ResizeObserver | null
  measurePending: boolean
  /** Last placement written to the DOM; small wobble (breathing, a raised hand) is ignored. */
  placed: { x: number; y: number; k: number; tail: string; tailOff: number } | null
  leaving: number
  w: number
  h: number
  expiresAt: number
  lastSecond: number
}

const TITLES: Record<CardState['status'], string> = {
  pending: 'Approval needed',
  waiting: 'Waiting for input',
  allowed: 'Approved',
  denied: 'Denied',
  expired: 'Expired',
  cancelled: 'Cancelled',
}

/** Lines of command a card shows before it clips. */
export const CARD_LINES = 5

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  e.className = cls
  if (parent) parent.appendChild(e)
  return e
}

function button(cls: string, text: string, parent: HTMLElement): HTMLButtonElement {
  const b = el('button', cls, parent)
  b.type = 'button'
  b.textContent = text
  return b
}

function fmtLeft(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')} left`
}

export class CardLayer {
  private readonly cards = new Map<string, CardEl>()
  /** Approvals whose card was expanded to the whole command (Allow is usable from then on). */
  private readonly expanded = new Set<string>()
  private seq = 0

  constructor(
    private readonly host: HTMLElement,
    private readonly actions: CardActions,
  ) {
    // Web fonts can land after the first measurement and change how many rows a command takes.
    document.fonts?.ready
      .then(() => {
        for (const c of this.cards.values()) this.refresh(c)
      })
      .catch(() => {})
  }

  size(key: string): { w: number; h: number } | null {
    const c = this.cards.get(key)
    return c && c.w > 0 ? { w: c.w, h: c.h } : null
  }

  private create(key: string): CardEl {
    const root = el('div', 'ocard-pos')
    const inner = el('div', 'ocard', root)
    inner.setAttribute('role', 'group')
    const band = el('div', 'ocard-band', inner)
    const title = el('span', 'ocard-title', band)
    const lines = el('span', 'ocard-lines', band)
    const tool = el('span', 'ocard-tool', band)
    const nav = el('span', 'ocard-nav', band)
    const prev = button('ocard-step', '‹', nav)
    prev.setAttribute('aria-label', 'Previous approval')
    const pos = el('span', 'ocard-pos-n', nav)
    const next = button('ocard-step', '›', nav)
    next.setAttribute('aria-label', 'Next approval')
    const body = el('div', 'ocard-body', inner)
    const whoRow = el('div', 'ocard-who', body)
    const dot = el('span', 'ocard-dot', whoRow)
    const who = el('span', 'ocard-name', whoRow)
    const expires = el('span', 'ocard-exp', whoRow)
    const cmd = el('code', 'ocard-cmd', body)
    const id = `ocard-more-${++this.seq}`
    const more = el('div', 'ocard-more', body)
    more.id = id
    const moreBtn = button('ocard-link', '', more)
    const reviewBtn = button('ocard-link', 'Review', more)
    const actions = el('div', 'ocard-actions', body)
    const allow = button('ocard-btn ocard-allow', 'Allow', actions)
    const deny = button('ocard-btn ocard-deny', 'Deny', actions)
    const note = el('div', 'ocard-note', body)
    const c: CardEl = {
      key,
      root,
      inner,
      title,
      lines,
      tool,
      nav,
      pos,
      who,
      dot,
      expires,
      cmd,
      more,
      moreBtn,
      reviewBtn,
      actions,
      allow,
      deny,
      note,
      sig: '',
      status: '',
      approvalId: null,
      live: false,
      sent: null,
      truncated: false,
      ro: null,
      measurePending: false,
      placed: null,
      leaving: 0,
      w: 0,
      h: 0,
      expiresAt: 0,
      lastSecond: -1,
    }
    const send = (decision: 'allow' | 'deny') => (ev: Event) => {
      ev.stopPropagation()
      const approvalId = c.approvalId
      if (!approvalId || c.sent || !c.live) return
      if (decision === 'allow' && c.truncated && !this.expanded.has(approvalId)) return
      c.sent = decision
      allow.disabled = true
      deny.disabled = true
      ;(decision === 'allow' ? allow : deny).textContent = decision === 'allow' ? 'Allowing…' : 'Denying…'
      this.actions.decide(approvalId, decision)
    }
    allow.addEventListener('click', send('allow'))
    deny.addEventListener('click', send('deny'))
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (!c.approvalId) return
      this.expanded.add(c.approvalId)
      c.sig = ''
      this.refresh(c)
    })
    reviewBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (c.approvalId) this.actions.review(c.approvalId)
    })
    prev.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.actions.step(-1)
    })
    next.addEventListener('click', (ev) => {
      ev.stopPropagation()
      this.actions.step(1)
    })
    if (typeof ResizeObserver !== 'undefined') {
      // Measuring once is not enough: a card measured before layout or before its monospace font arrived
      // would look clipped and keep Allow disabled for good. Re-measure on the next frame after any resize.
      c.ro = new ResizeObserver(() => {
        if (c.measurePending) return
        c.measurePending = true
        requestAnimationFrame(() => {
          c.measurePending = false
          if (this.cards.get(c.key) === c) this.refresh(c)
        })
      })
      c.ro.observe(cmd)
    }
    allow.setAttribute('aria-describedby', id)
    for (const ev of ['pointerdown', 'wheel', 'dblclick'] as const)
      root.addEventListener(ev, (e) => e.stopPropagation())
    this.host.appendChild(root)
    return c
  }

  /** Re-measures the command box after its text or expansion changed and gates Allow on it. */
  private refresh(c: CardEl): void {
    const id = c.approvalId
    const open = !!id && this.expanded.has(id)
    c.cmd.classList.toggle('expanded', open)
    if (!c.cmd.isConnected || c.cmd.clientHeight === 0) {
      // Not laid out yet: nothing can be read or clicked, and the ResizeObserver measures again once it is.
      c.w = c.inner.offsetWidth
      c.h = c.inner.offsetHeight
      return
    }
    c.cmd.removeAttribute('data-clip')
    const over = c.cmd.scrollHeight - c.cmd.clientHeight
    c.truncated = over > 1 && !open
    const everClipped = c.truncated || open
    if (c.truncated) c.cmd.setAttribute('data-clip', '')
    // Count the command's own lines that the clip hides (wholly or partly); one long wrapped line counts
    // the rows it would take.
    const spans = [...c.cmd.children] as HTMLElement[]
    const own = spans.length || 1
    const pad = 7
    const visibleTo = c.cmd.clientHeight - pad
    let hidden = 0
    for (const sp of spans) if (sp.offsetTop + sp.offsetHeight > visibleTo + 1) hidden++
    if (own === 1) {
      const lh = Number.parseFloat(getComputedStyle(c.cmd).lineHeight) || 17
      hidden = Math.max(1, Math.round(over / lh))
    }
    c.lines.hidden = !c.truncated
    c.lines.textContent = own > 1 ? `${own} lines` : 'long line'
    c.more.hidden = !(everClipped && c.live)
    c.moreBtn.hidden = !c.truncated
    c.moreBtn.textContent =
      own > 1
        ? `+${hidden} more line${hidden === 1 ? '' : 's'}`
        : `+${hidden} more row${hidden === 1 ? '' : 's'}`
    const gate = c.live && !c.sent && c.truncated
    if (c.live && !c.sent) {
      c.allow.disabled = gate
      c.allow.title = gate ? 'Show the whole command first' : ''
    }
    c.w = c.inner.offsetWidth
    c.h = c.inner.offsetHeight
  }

  private fill(c: CardEl, p: CardPlacement, name: string, color: string): void {
    const card = p.card
    const status = card.status
    const queue = p.queue
    const sig = `${card.key}|${status}|${card.detail}|${p.quiet}|${queue ? `${queue.index}/${queue.count}` : ''}|${name}`
    if (c.sig === sig) return
    const first = c.sig === ''
    const changedApproval = c.approvalId !== (card.approval?.approvalId ?? null)
    const changedStatus = c.status !== status
    c.sig = sig
    c.status = status
    c.approvalId = card.approval?.approvalId ?? null
    if (changedApproval) c.sent = null
    c.inner.dataset.status = status
    if (p.quiet) c.inner.dataset.quiet = ''
    else delete c.inner.dataset.quiet
    c.root.classList.toggle('quiet', p.quiet)
    const answered = status === 'cancelled' && card.approval?.kind === 'terminal'
    // a prompt waiting in the agent's own terminal is not the operator's to decide here
    const head = answered
      ? 'Answered'
      : p.quiet && status === 'pending'
        ? 'Asks in its terminal'
        : TITLES[status]
    c.title.textContent = queue ? `${queue.count} approvals waiting` : head
    c.nav.hidden = !queue
    c.pos.textContent = queue ? `${queue.index + 1}/${queue.count}` : ''
    c.tool.textContent = card.tool
    c.tool.hidden = !card.tool || !!queue
    c.who.textContent = name
    c.dot.style.background = color
    // one block per line of the command (text nodes only), so hidden lines can be counted
    c.cmd.replaceChildren(
      ...card.detail.split('\n').map((line) => {
        const ln = document.createElement('span')
        ln.className = 'ln'
        ln.textContent = line || ' '
        return ln
      }),
    )
    const live = status === 'pending' && card.blocking
    c.live = live
    c.actions.hidden = !live
    if (live && !c.sent) {
      c.allow.disabled = false
      c.deny.disabled = false
      c.allow.textContent = 'Allow'
      c.deny.textContent = 'Deny'
    }
    c.allow.setAttribute('aria-label', `Allow ${name}: ${card.summary}`)
    c.deny.setAttribute('aria-label', `Deny ${name}: ${card.summary}`)
    c.note.hidden = live
    c.note.textContent =
      status === 'pending'
        ? 'Answer it in the agent’s terminal'
        : status === 'waiting'
          ? card.summary
          : status === 'allowed'
            ? 'The agent carries on'
            : status === 'denied'
              ? 'The agent was told no'
              : status === 'expired'
                ? 'Nobody answered in time'
                : answered
                  ? 'Answered in the agent’s terminal'
                  : 'The agent withdrew the request'
    c.inner.setAttribute(
      'aria-label',
      `${queue ? `Approval ${queue.index + 1} of ${queue.count}. ` : ''}${head}: ${name}${card.tool ? `, ${card.tool}` : ''}`,
    )
    c.expiresAt = status === 'pending' && !p.quiet ? (card.approval?.expiresAt ?? 0) : 0
    c.lastSecond = -1
    c.expires.hidden = c.expiresAt === 0
    if (!first && (changedStatus || changedApproval)) {
      c.inner.classList.remove('ocard-flip')
      void c.inner.offsetWidth
      c.inner.classList.add('ocard-flip')
    }
    this.refresh(c)
  }

  update(places: CardPlacement[], F: Frame): void {
    const seen = new Set<string>()
    for (const p of places) {
      seen.add(p.key)
      let c = this.cards.get(p.key)
      if (!c) {
        c = this.create(p.key)
        this.cards.set(p.key, c)
      }
      c.leaving = 0
      c.root.classList.remove('ocard-leave')
      const cf = F.byId.get(p.agentId)
      this.fill(c, p, cf?.agent.name ?? 'agent', cf?.look.color ?? '#999')
      if (c.expiresAt) {
        const sec = Math.floor(F.wall / 1000)
        if (sec !== c.lastSecond) {
          c.lastSecond = sec
          c.expires.textContent = fmtLeft(c.expiresAt - F.wall)
        }
      }
      const tailOff = Math.max(-c.w / 2 + 18, Math.min(c.w / 2 - 18, (p.tailX - p.x) / p.k))
      // The card is anchored to an animated character. Following every sub-pixel bob would keep the
      // Allow button moving under the cursor, so it only moves for real changes: the camera, the layout,
      // or the agent walking somewhere else.
      const last = c.placed
      const moved =
        !last ||
        last.tail !== p.tail ||
        Math.abs(last.x - p.x) > 3 ||
        Math.abs(last.y - p.y) > 3 ||
        Math.abs(last.k - p.k) > 0.02 * last.k ||
        Math.abs(last.tailOff - tailOff) > 3
      if (moved) {
        c.placed = { x: p.x, y: p.y, k: p.k, tail: p.tail, tailOff }
        c.inner.classList.toggle('tail-up', p.tail === 'up')
        c.inner.classList.toggle('tail-none', p.tail === 'none')
        c.root.classList.toggle('docked', p.tail === 'none')
        c.root.style.setProperty('--tail', `${tailOff.toFixed(1)}px`)
        const anchor = p.tail === 'up' ? '-50%, 0' : '-50%, -100%'
        c.root.style.transformOrigin = p.tail === 'up' ? '50% 0' : '50% 100%'
        c.root.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0) translate(${anchor}) scale(${p.k.toFixed(3)})`
      }
    }
    for (const [key, c] of this.cards) {
      if (seen.has(key)) continue
      if (!c.leaving) {
        c.leaving = performance.now()
        c.root.classList.add('ocard-leave')
      } else if (performance.now() - c.leaving > 260) {
        c.ro?.disconnect()
        c.root.remove()
        this.cards.delete(key)
      }
    }
  }

  clear(): void {
    for (const c of this.cards.values()) {
      c.ro?.disconnect()
      c.root.remove()
    }
    this.cards.clear()
  }
}
