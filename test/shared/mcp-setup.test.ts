import { describe, expect, it } from 'vitest'
import { appSetups } from '../../src/shared/mcp-setup'

const URL_ = 'https://office.example.test/mcp'
const TOKEN = 'omk_0123456789abcdefghijABCDEFGHIJ-_0123456789a'
const setups = appSetups(URL_, TOKEN)
const of = (id: string) => setups.find((s) => s.id === id)

describe('appSetups', () => {
  it('puts the address and the token into every setup', () => {
    for (const s of setups) {
      expect(s.text, s.id).toContain(URL_)
      expect(s.text, s.id).toContain(`Bearer ${TOKEN}`)
      if (s.kind === 'file') expect(s.where, s.id).toMatch(/^~\//)
    }
  })

  it('writes JSON that can be pasted into the files of Grok Build and Copilot', () => {
    const server = { url: URL_, headers: { Authorization: `Bearer ${TOKEN}` } }
    expect(JSON.parse(of('grok-build')?.text ?? '')).toEqual({ mcpServers: { officemates: server } })
    expect(JSON.parse(of('copilot')?.text ?? '')).toEqual({
      mcpServers: { officemates: { type: 'http', ...server, tools: ['*'] } },
    })
  })

  it('makes a link that carries the same settings', () => {
    const link = new URL(of('grok-build')?.open ?? '')
    expect(link.protocol).toBe('cursor:')
    expect(link.searchParams.get('name')).toBe('officemates')
    expect(JSON.parse(Buffer.from(link.searchParams.get('config') ?? '', 'base64').toString())).toEqual({
      url: URL_,
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
  })

  it('needs no escaping in a shell or in TOML', () => {
    expect(TOKEN).toMatch(/^[\w-]+$/)
    expect(of('codex')?.text.split('\n')).toEqual([
      '[mcp_servers.officemates]',
      `url = "${URL_}"`,
      `http_headers = { Authorization = "Bearer ${TOKEN}" }`,
    ])
    expect(of('gemini')?.text).toContain(`--header "Authorization: Bearer ${TOKEN}"`)
    expect(of('opencode')?.text).toContain(`--header "Authorization=Bearer ${TOKEN}"`)
  })
})
