// A default office answers on its own computer only. Whatever is meant for another one says so before it is
// copied.

import { REPO_URL } from '../../../../src/shared/install'
import { Icon } from '../../ui/icons'

/** The address in this link or command works only on the computer the office runs on. */
export const onlyHere = (text: string): boolean =>
  /https?:\/\/(localhost|127\.[\d.]+|\[::1\])([:/\s]|$)/.test(text)

export function OnlyHere() {
  return (
    <p class="only-here">
      <Icon.alert />
      <span>
        Only this computer can reach the office right now.{' '}
        <a href={`${REPO_URL}/blob/main/docs/self-hosting.md`} target="_blank" rel="noopener noreferrer">
          How to open it to other computers and phones
        </a>
      </span>
    </p>
  )
}
