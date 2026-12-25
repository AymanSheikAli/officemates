// Keeps what somebody is reading in place while the chat grows above and below it, and stays at the end
// when they are at the end. The browser's own anchoring is off: Safari has none, and two would fight.

import { createContext } from 'preact'

/** This close to the end counts as the end, px. */
const END = 40
/** Older messages load before the top comes into view, px. */
const NEAR_TOP = 700
/** Space kept above a message that is brought into view, px. */
const HEADROOM = 12

interface Anchor {
  key: string
  /** From the top of the visible part to the top of the row, px. Negative when it starts above. */
  offset: number
}

export class Scroller {
  private box: HTMLElement | null = null
  private list: HTMLElement | null = null
  private follow = true
  private anchor: Anchor | null = null
  private held = false
  private readonly sizes = new ResizeObserver(() => this.settle())

  constructor(private readonly changed: () => void) {}

  attach(box: HTMLElement, list: HTMLElement): () => void {
    this.box = box
    this.list = list
    box.addEventListener('scroll', this.scrolled, { passive: true })
    this.sizes.observe(box)
    this.sizes.observe(list)
    return () => {
      box.removeEventListener('scroll', this.scrolled)
      this.sizes.disconnect()
      this.box = null
      this.list = null
    }
  }

  private readonly scrolled = () => {
    this.held = false
    this.remember()
    this.changed()
  }

  /** At the end, so new messages scroll into view. */
  get atEnd(): boolean {
    return this.follow
  }

  get nearTop(): boolean {
    return this.box !== null && this.box.scrollTop < NEAR_TOP
  }

  /** Notes what is visible. Call it before the rows change. */
  remember(): void {
    const { box } = this
    if (!box || this.held) return
    this.follow = box.scrollHeight - box.scrollTop - box.clientHeight < END
    this.anchor = this.firstVisible()
  }

  /** Puts it back. Call it after the rows changed. */
  settle(): void {
    const { box } = this
    if (!box) return
    const row = this.anchor ? this.row(this.anchor.key) : null
    if (this.follow) box.scrollTop = box.scrollHeight
    else if (row && this.anchor) {
      const top = row.offsetTop - this.anchor.offset
      // It got shorter and ends above the visible part now: show its beginning.
      const gone = row.offsetTop + row.offsetHeight <= top
      const wanted = gone ? row.offsetTop - HEADROOM : top
      if (Math.abs(box.scrollTop - wanted) > 0.5) box.scrollTop = wanted
    }
    this.held = false
    this.remember()
    this.changed()
  }

  /** Something in a row opens or closes: the row stays where it is, even at the end of the chat. */
  hold(): void {
    this.remember()
    this.follow = false
    this.held = true
  }

  toEnd(): void {
    this.follow = true
    this.settle()
  }

  /** Brings a row into view: at the top, or in the middle and lit up for a moment. */
  show(key: string, at: 'top' | 'middle'): void {
    const { box } = this
    const row = this.row(key)
    if (!box || !row) return
    const space = at === 'top' ? HEADROOM * 5 : Math.max(HEADROOM, (box.clientHeight - row.offsetHeight) / 2)
    this.follow = false
    box.scrollTop = row.offsetTop - space
    this.remember()
    this.changed()
    if (at === 'middle') light(row)
  }

  private row(key: string): HTMLElement | null {
    for (const el of this.list?.children ?? [])
      if ((el as HTMLElement).dataset.key === key) return el as HTMLElement
    return null
  }

  /**
   * The first row on screen to hold on to. Rows marked `data-loose` (a date, a summary) move or go when
   * messages are added above them, so the one below is taken.
   */
  private firstVisible(): Anchor | null {
    const rows = this.list?.children
    const top = this.box?.scrollTop ?? 0
    if (!rows) return null
    let lo = 0
    let hi = rows.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const el = rows[mid] as HTMLElement
      if (el.offsetTop + el.offsetHeight > top) hi = mid
      else lo = mid + 1
    }
    let el = rows[lo] as HTMLElement | undefined
    while (el && 'loose' in el.dataset) el = (el.nextElementSibling as HTMLElement | null) ?? undefined
    return el?.dataset.key ? { key: el.dataset.key, offset: el.offsetTop - top } : null
  }
}

function light(row: HTMLElement): void {
  row.classList.remove('lit')
  // Reading the width restarts the animation when the same row is shown twice.
  void row.offsetWidth
  row.classList.add('lit')
  row.addEventListener('animationend', () => row.classList.remove('lit'), { once: true })
}

export interface StreamControl {
  /** Goes to a message of this chat. */
  show(id: string): void
  /** Call it right before a row changes its height by itself. */
  hold(): void
}

export const StreamScroll = createContext<StreamControl>({ show: () => {}, hold: () => {} })
