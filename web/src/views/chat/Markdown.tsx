// Message text on screen: the parsed tree as elements, with the names of agents marked. Text from an agent
// only ever becomes text nodes and link addresses that were checked.

import type { ComponentChildren } from 'preact'
import { useMemo } from 'preact/hooks'
import { useNames } from '../../app/context'
import { type Block, type Inline, MARKS, parseMarkdown } from '../../chat/markdown'
import { findTags, type Named } from '../../chat/mentions'
import { CopyButton } from '../../ui/Copy'

type Agents = readonly Named[]

/**
 * Marks `@name` where somebody has that name. In a message a name stands on its own (`bdi`), so that a line
 * takes its direction from the words around it.
 */
export function markTags(text: string, agents: Agents, Mark: 'span' | 'bdi' = 'span'): ComponentChildren {
  const tags = findTags(text, agents).filter((t) => t.everyone || t.ids.length > 0)
  if (tags.length === 0) return text
  const out: ComponentChildren[] = []
  let from = 0
  for (const t of tags) {
    out.push(text.slice(from, t.start), <Mark class="tag">{text.slice(t.start, t.end)}</Mark>)
    from = t.end
  }
  out.push(text.slice(from))
  return out
}

function inline(n: Inline, agents: Agents): ComponentChildren {
  switch (n.t) {
    case 'text':
      return markTags(n.text, agents, 'bdi')
    case 'code':
      return <code dir="ltr">{n.text}</code>
    case 'strong':
      return <strong>{inlines(n.children, agents)}</strong>
    case 'em':
      return <em>{inlines(n.children, agents)}</em>
    case 'del':
      return <del>{inlines(n.children, agents)}</del>
    case 'br':
      return <br />
    case 'link':
      return (
        <a href={n.href} target="_blank" rel="noopener noreferrer">
          {inlines(n.children, agents)}
        </a>
      )
  }
}

const inlines = (nodes: readonly Inline[], agents: Agents): ComponentChildren[] =>
  nodes.map((n) => inline(n, agents))

function CodeBlock(props: { lang: string; text: string }) {
  return (
    <div class="code" dir="ltr">
      <div class="code-head">
        <span>{props.lang}</span>
        <CopyButton text={props.text} />
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to be reachable with the keyboard */}
      <pre tabIndex={0}>
        <code>{props.text}</code>
      </pre>
    </div>
  )
}

function Table(props: { block: Extract<Block, { t: 'table' }>; agents: Agents }) {
  const { head, align, rows } = props.block
  const at = (i: number) => ({ textAlign: align[i] ?? 'start' })
  return (
    <div class="table">
      <table>
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th dir="auto" style={at(i)}>
                {inlines(cell, props.agents)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr>
              {row.map((cell, i) => (
                <td dir="auto" style={at(i)}>
                  {inlines(cell, props.agents)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function List(props: { block: Extract<Block, { t: 'list' }>; agents: Agents }) {
  const { block } = props
  const items = block.items.map((it) => (
    <li dir="auto" class={it.checked === null ? '' : 'task'}>
      {it.checked === null ? null : (
        <input type="checkbox" checked={it.checked} disabled aria-label={it.checked ? 'Done' : 'Open'} />
      )}
      {within(it.children, props.agents)}
    </li>
  ))
  return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>
}

/** `dir`: the text decides by itself whether it runs from the left or from the right. */
function block(b: Block, agents: Agents, decides = true): ComponentChildren {
  const dir = decides ? 'auto' : undefined
  switch (b.t) {
    case 'p':
      return <p dir={dir}>{inlines(b.children, agents)}</p>
    case 'h':
      // Inside a message a heading is a bold line; the outline of the page stays with the page.
      return (
        <p dir={dir} class={`h${b.level}`}>
          {inlines(b.children, agents)}
        </p>
      )
    case 'marked':
      return (
        <div class="marked" data-mark={b.mark}>
          <span>{MARKS[b.mark]}</span>
          <p dir="auto">{inlines(b.children, agents)}</p>
        </div>
      )
    case 'pre':
      return <CodeBlock lang={b.lang} text={b.text} />
    case 'quote':
      return <blockquote dir="auto">{within(b.children, agents)}</blockquote>
    case 'hr':
      return <hr />
    case 'table':
      return <Table block={b} agents={agents} />
    case 'list':
      return <List block={b} agents={agents} />
  }
}

const blocks = (list: readonly Block[], agents: Agents): ComponentChildren[] =>
  list.map((b) => block(b, agents))

/** The first block decides the direction of the list item or quote around it, so it has none of its own. */
const within = (list: readonly Block[], agents: Agents): ComponentChildren[] =>
  list.map((b, i) => block(b, agents, i > 0))

export function Markdown(props: { text: string }) {
  const agents = useNames()
  const tree = useMemo(() => parseMarkdown(props.text), [props.text])
  return <div class="md">{blocks(tree, agents)}</div>
}
