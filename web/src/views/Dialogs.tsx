// Whatever lies over the page.

import { useCtl } from '../app/context'
import { useSelect } from '../app/observable'
import { AgentDialog } from './AgentDialog'
import { ConnectDialog } from './connect/ConnectDialog'
import { FileDialog } from './FileDialog'
import { MeetingDialog } from './MeetingDialog'

export function Dialogs() {
  const ctl = useCtl()
  const open = useSelect(ctl.dialog, (d) => d.open)
  const close = () => ctl.open(null)
  switch (open?.kind) {
    case 'connect':
      return <ConnectDialog way={open.way} onClose={close} />
    case 'agent':
      return <AgentDialog key={open.id} id={open.id} onClose={close} />
    case 'meeting':
      return <MeetingDialog invite={open.invite} onClose={close} />
    case 'file':
      return <FileDialog name={open.name} version={open.version} onClose={close} />
    default:
      return null
  }
}
