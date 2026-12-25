import { useCtl } from '../../app/context'
import { useSelect } from '../../app/observable'
import { Choice } from '../../ui/Switch'

export function Look() {
  const ctl = useCtl()
  const choice = useSelect(ctl.theme, (t) => t.choice)
  return (
    <section class="card">
      <Choice
        legend="Colors"
        value={choice}
        options={[
          { value: 'auto', label: 'Same as this device' },
          { value: 'day', label: 'Day' },
          { value: 'night', label: 'Night' },
        ]}
        onChange={(c) => ctl.theme.choose(c)}
      />
    </section>
  )
}
