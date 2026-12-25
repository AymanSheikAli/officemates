// How the page is divided. Wide windows show the office beside the chat, smaller ones slide it over the
// chat, and on phones the list of chats becomes a drawer too.

import { Observable } from './observable'
import { saved } from './storage'

export type Size = 'wide' | 'medium' | 'narrow'

const WIDE = 1080
const MEDIUM = 760
const SIDEBAR = 264
const CHAT_MIN = 400
const OFFICE_MIN = 320

export const sizeFor = (width: number): Size =>
  width >= WIDE ? 'wide' : width >= MEDIUM ? 'medium' : 'narrow'

/** The office keeps the width the person gave it, as far as the window allows. */
export function officeWidth(wanted: number | null, window: number): number {
  const max = Math.max(OFFICE_MIN, window - SIDEBAR - CHAT_MIN)
  const width = wanted ?? Math.min(680, Math.max(360, window * 0.38))
  return Math.round(Math.min(max, Math.max(OFFICE_MIN, width)))
}

export interface LayoutState {
  size: Size
  /** The office is visible. */
  office: boolean
  /** Its width beside the chat, px. */
  width: number
  /** On phones: the list of chats is open. */
  drawer: boolean
}

export class PageLayout extends Observable<LayoutState> {
  private wanted: number | null

  constructor() {
    const width = saved.get('office.width')
    const wanted = typeof width === 'number' && Number.isFinite(width) ? width : null
    const size = sizeFor(innerWidth)
    super({
      size,
      office: size === 'wide' && saved.get('office.hidden') !== true,
      width: officeWidth(wanted, innerWidth),
      drawer: false,
    })
    this.wanted = wanted
    addEventListener('resize', () => this.measure())
  }

  private measure(): void {
    const size = sizeFor(innerWidth)
    const width = officeWidth(this.wanted, innerWidth)
    if (size === this.get().size) this.set({ width })
    else
      this.set({
        size,
        width,
        drawer: false,
        office: size === 'wide' && saved.get('office.hidden') !== true,
      })
  }

  toggleOffice(open = !this.get().office): void {
    if (this.get().size === 'wide') saved.set('office.hidden', open ? null : true)
    this.set({ office: open, drawer: false })
  }

  toggleDrawer(open = !this.get().drawer): void {
    this.set({ drawer: open })
  }

  /** On phones: what lies over the page. */
  cover(panel: 'drawer' | 'office'): void {
    this.set({ drawer: panel === 'drawer', office: panel === 'office' })
  }

  /** After a choice in a panel that covers the chat. */
  showChat(): void {
    if (this.get().size === 'wide') return
    this.set({ drawer: false, office: false })
  }

  resizeOffice(width: number, done: boolean): void {
    this.wanted = officeWidth(width, innerWidth)
    this.set({ width: this.wanted })
    if (done) saved.set('office.width', this.wanted)
  }

  /** Back to the width that fits the window. */
  resetOffice(): void {
    this.wanted = null
    saved.set('office.width', null)
    this.set({ width: officeWidth(null, innerWidth) })
  }
}
