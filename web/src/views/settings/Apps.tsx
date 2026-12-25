// Apps connected over MCP with a token.

import type { LinkInfo } from '../../../../src/shared/protocol'
import { useCtl, useNow, useOffice } from '../../app/context'
import { Avatar } from '../../ui/Avatar'
import { ago } from '../../ui/format'
import { Icon } from '../../ui/icons'
import { LinkSettings } from '../AgentDialog'

function App(props: { link: LinkInfo }) {
  const now = useNow(15_000)
  const { link } = props
  const used = link.lastUsedAt === undefined ? 'Not used yet' : `Last used ${ago(now - link.lastUsedAt)}`
  return (
    <article class="card computer">
      <header>
        <Avatar agentId={link.agentId} size="s" presence />
        <h3>{link.name}</h3>
        <span class="hint">
          {link.client ? `${link.client}. ` : ''}
          {used}
        </span>
      </header>
      <LinkSettings link={link} onGone={() => {}} />
    </article>
  )
}

export function Apps() {
  const ctl = useCtl()
  const links = useOffice((s) => s.links)
  return (
    <>
      <div class="section-head">
        <p>Apps that joined over MCP. Each has its own token.</p>
        <button type="button" class="btn primary" onClick={() => ctl.open({ kind: 'connect', way: 'app' })}>
          <Icon.plus />
          Connect an app
        </button>
      </div>
      {links.map((l) => (
        <App key={l.linkId} link={l} />
      ))}
      {links.length === 0 ? (
        <p class="help">
          No app is connected yet. Grok Build (Cursor), Copilot, Codex, Gemini CLI, OpenCode and every other
          app that speaks MCP can join.
        </p>
      ) : null}
    </>
  )
}
