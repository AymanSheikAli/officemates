import { useEffect } from 'preact/hooks'
import { useCtl, useOffice } from '../app/context'
import type { Toast } from '../state/reducer'
import { Icon } from './icons'

/** Errors stay longer: they are read twice. */
const SHOW_MS = { info: 5000, warn: 8000, error: 10_000 }

function ToastItem({ toast }: { toast: Toast }) {
  const ctl = useCtl()
  useEffect(() => {
    // From when it came: it may be drawn anew, inside a dialog that opened meanwhile.
    const left = toast.at + SHOW_MS[toast.level] - ctl.now()
    const id = setTimeout(() => ctl.store.dismissToast(toast.id), Math.max(0, left))
    return () => clearTimeout(id)
  }, [ctl, toast])
  return (
    <li class={toast.level}>
      {toast.level === 'info' ? <Icon.info /> : <Icon.alert />}
      <span>{toast.text}</span>
      <button
        type="button"
        class="btn icon quiet small"
        aria-label="Dismiss"
        onClick={() => ctl.store.dismissToast(toast.id)}
      >
        <Icon.close />
      </button>
    </li>
  )
}

/** Both lists are always there: screen readers only tell what is added to one they know already. */
export function Toasts() {
  const toasts = useOffice((s) => s.toasts)
  const draw = (t: Toast) => <ToastItem key={t.id} toast={t} />
  return (
    <div class="toasts">
      <ul aria-live="assertive">{toasts.filter((t) => t.level === 'error').map(draw)}</ul>
      <ul aria-live="polite">{toasts.filter((t) => t.level !== 'error').map(draw)}</ul>
    </div>
  )
}
