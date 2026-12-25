// Adding an AI. Two ways, picked by what the person uses: Claude Code on a computer, which is installed once
// there, or any other app that speaks MCP, which gets an address and a token.

import type { ComponentChildren } from 'preact'
import { useCtl } from '../../app/context'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/icons'
import { ConnectApp } from './ConnectApp'
import { ConnectComputer } from './ConnectComputer'

function Way(props: {
  icon: ComponentChildren
  title: string
  children: ComponentChildren
  onClick(): void
}) {
  return (
    <button type="button" class="way" onClick={props.onClick}>
      {props.icon}
      <span>
        <b>{props.title}</b>
        <span class="help">{props.children}</span>
      </span>
      <Icon.chevron />
    </button>
  )
}

export function ConnectDialog(props: { way: 'computer' | 'app' | null; onClose(): void }) {
  const ctl = useCtl()
  const go = (way: 'computer' | 'app' | null) => ctl.open({ kind: 'connect', way })
  if (props.way === null)
    return (
      <Dialog title="What do you want to connect?" onClose={props.onClose}>
        <div class="ways">
          <Way icon={<Icon.computer />} title="Claude Code" onClick={() => go('computer')}>
            One command per computer. It answers you here even when it is idle, and asks you before risky
            steps.
          </Way>
          <Way icon={<Icon.plug />} title="Another AI app" onClick={() => go('app')}>
            Grok Build, Copilot, Codex, Gemini CLI, OpenCode and others that speak MCP. You paste one setting
            into the app.
          </Way>
        </div>
      </Dialog>
    )
  return (
    <Dialog
      title={props.way === 'computer' ? 'Connect Claude Code' : 'Connect another AI app'}
      onClose={props.onClose}
    >
      {props.way === 'computer' ? <ConnectComputer /> : <ConnectApp />}
      <p class="other-way">
        <button type="button" class="link" onClick={() => go(props.way === 'computer' ? 'app' : 'computer')}>
          {props.way === 'computer' ? 'Connect another AI app instead' : 'Connect Claude Code instead'}
        </button>
      </p>
    </Dialog>
  )
}
