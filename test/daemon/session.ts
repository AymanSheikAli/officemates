import { vi } from 'vitest'
import type { Answer } from '../../src/daemon/answers'
import { Handoff } from '../../src/daemon/ipc-server'
import type { LocalAgent } from '../../src/daemon/registry'
import type { InboxItem } from '../../src/daemon/types'
import type { HookResult, ToolResult } from '../../src/shared/ipc'
import { TEAM_ROOM_ID } from '../../src/shared/protocol'
import { inject, type UnitCore, unitAgent, unitCore } from './unit-core'

// A Claude Code session, hook by hook, in the order Claude Code 2.1.316 runs them.

type Options = Parameters<typeof unitCore>[0]

export class Session {
  readonly answers: Omit<Answer, 'id'>[] = []
  private turns = 0

  private constructor(
    readonly u: UnitCore,
    readonly agent: LocalAgent,
  ) {
    vi.spyOn(u.core.answers, 'post').mockImplementation((a) => void this.answers.push(a))
  }

  static async open(o: Options = {}): Promise<Session> {
    const u = unitCore({ operatorTrust: 'user', ...o })
    u.core.mirror.policy = { ...u.core.mirror.policy, operatorTrust: 'user' }
    return new Session(u, await unitAgent(u))
  }

  async hook(event: string, payload: Record<string, unknown> = {}, delivered = true): Promise<string> {
    const r = await this.u.hooks.hook(
      {
        vendor: 'claude-code',
        event,
        payload: {
          hook_event_name: event,
          session_id: 'sess-1',
          permission_mode: 'default',
          prompt_id: `p${this.turns}`,
          ...payload,
        },
        via: 'mcp_tool',
        agentId: this.agent.agentId,
        pid: 1000,
        ppid: 4242,
        env: {},
      },
      this.u.conn,
    )
    const result = (r instanceof Handoff ? r.result : r) as HookResult
    if (r instanceof Handoff) r.done(delivered)
    const out = JSON.parse(result.stdout ?? '{}') as { hookSpecificOutput?: { additionalContext?: string } }
    return out.hookSpecificOutput?.additionalContext ?? ''
  }

  /** The operator writes in the office chat. */
  say(text: string): InboxItem {
    return inject(this.u, this.agent, {
      from: { kind: 'operator', operatorId: 'o_0123456789abcdef' },
      to: { kind: 'room', roomId: TEAM_ROOM_ID },
      text,
    })
  }

  colleagueSays(text: string): InboxItem {
    return inject(this.u, this.agent, { text })
  }

  /** The idle session is woken; the wake text becomes the next prompt. */
  async wake(): Promise<string> {
    const r = await this.u.hooks.listen(
      { pid: 2000, ppid: 4242, env: { CLAUDE_PID: '4242' }, sessionId: 'sess-1', timeoutMs: 60_000 },
      this.u.conn,
    )
    if (!(r instanceof Handoff)) throw new Error('not woken')
    r.done(true)
    const text = (r.result as HookResult).stderr ?? ''
    this.turns++
    await this.hook('UserPromptSubmit', { prompt: `<system-reminder>\n${text}\n</system-reminder>` })
    return text
  }

  async userPrompt(prompt: string): Promise<string> {
    this.turns++
    return this.typeIntoTurn(prompt)
  }

  /** The user types while the turn runs: Claude Code reports it under the same prompt id. */
  typeIntoTurn(prompt: string): Promise<string> {
    return this.hook('UserPromptSubmit', { prompt })
  }

  stop(finalText: string, payload: Record<string, unknown> = {}): Promise<string> {
    return this.hook('Stop', { stop_hook_active: 'false', last_assistant_message: finalText, ...payload })
  }

  /** Any other tool, from its first hook to its last. */
  async use(tool_name: string, tool_input: Record<string, unknown> = {}): Promise<void> {
    await this.hook('PreToolUse', { tool_name, tool_input, tool_use_id: 't2' })
    await this.hook('PostToolUse', { tool_name, tool_input, tool_use_id: 't2' })
  }

  async tool(name: string, args: Record<string, unknown>, subagent?: string): Promise<ToolResult> {
    const call = {
      tool_name: `mcp__officemates__${name}`,
      tool_input: args,
      tool_use_id: 't1',
      ...(subagent ? { agent_id: subagent } : {}),
    }
    await this.hook('PreToolUse', call)
    const r = await this.u.tools.call({ agentId: this.agent.agentId, name, args }, this.u.conn)
    if (r instanceof Handoff) r.done(true)
    await this.hook('PostToolUse', call)
    return (r instanceof Handoff ? r.result : r) as ToolResult
  }

  /** The hub takes what the agent sends; returns what it got. */
  hubTakes() {
    const sent: { target: unknown; type: string; text: string; replyTo?: string }[] = []
    vi.spyOn(this.u.core, 'sendEnvelope').mockImplementation(async (_agent, target, type, text, opts) => {
      sent.push({ target, type, text, ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}) })
      return { id: opts?.id ?? 'm_sent', deliveredTo: 0, queued: 0 }
    })
    return sent
  }
}
