// Day or night: as the system says, or as picked in the settings.

import { Observable } from './observable'
import { saved } from './storage'

export type Theme = 'day' | 'night'
export type ThemeChoice = 'auto' | Theme

const KEY = 'theme'
const dark = (): MediaQueryList => matchMedia('(prefers-color-scheme: dark)')

function current(choice: ThemeChoice): Theme {
  if (choice !== 'auto') return choice
  return dark().matches ? 'night' : 'day'
}

export class ThemeSetting extends Observable<{ theme: Theme; choice: ThemeChoice }> {
  /** `fixed`: from the address, for screenshots. */
  constructor(fixed: Theme | null) {
    const stored = saved.get(KEY)
    const choice = fixed ?? (stored === 'day' || stored === 'night' ? stored : 'auto')
    super({ choice, theme: current(choice) })
    this.show()
    dark().addEventListener('change', () => this.apply(this.get().choice))
  }

  choose(choice: ThemeChoice): void {
    saved.set(KEY, choice === 'auto' ? null : choice)
    this.apply(choice)
  }

  private apply(choice: ThemeChoice): void {
    this.set({ choice, theme: current(choice) })
    this.show()
  }

  private show(): void {
    document.documentElement.dataset.theme = this.get().theme
  }
}
