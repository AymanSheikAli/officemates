// On a phone the list of chats and the office cover the page, and people go back to close what covers it.
// So each gets an entry in the history of the browser. Closing it in another way takes the entry out again.

import type { PageLayout } from './layout'

type Panel = 'drawer' | 'office'

/** What the current entry in the history covers the page with. */
export function coverOnTop(): Panel | null {
  const { cover } = (history.state ?? {}) as { cover?: unknown }
  return cover === 'drawer' || cover === 'office' ? cover : null
}

const put = (cover: Panel) => ({ cover })

export class CoverHistory {
  /** The entry is being taken out; the browser does that a moment later. */
  private leaving = false

  constructor(private readonly layout: PageLayout) {
    const left = coverOnTop()
    // The page was loaded again with something open.
    if (left && layout.get().size === 'narrow') layout.cover(left)
    else if (left) history.replaceState(null, '')
    layout.subscribe(() => this.follow())
    addEventListener('popstate', () => this.moved())
  }

  private wanted(): Panel | null {
    const { size, drawer, office } = this.layout.get()
    if (size !== 'narrow') return null
    return office ? 'office' : drawer ? 'drawer' : null
  }

  private follow(): void {
    if (this.leaving) return
    const wanted = this.wanted()
    const top = coverOnTop()
    if (wanted === top) return
    if (wanted && top) history.replaceState(put(wanted), '')
    else if (wanted) history.pushState(put(wanted), '')
    else {
      this.leaving = true
      history.back()
    }
  }

  /** The person went back or on, or the entry of a closed panel is out. */
  private moved(): void {
    if (this.leaving) {
      this.leaving = false
      this.follow()
      return
    }
    const top = coverOnTop()
    if (top && this.layout.get().size === 'narrow') this.layout.cover(top)
    else if (this.wanted()) this.layout.showChat()
  }
}
