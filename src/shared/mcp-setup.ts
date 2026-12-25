// How to add the office to an app that speaks MCP over HTTP. The office page and `officemates link` both
// show these. Checked against the documentation of each app in December 2026.

export type AppId = 'grok-build' | 'copilot' | 'codex' | 'gemini' | 'opencode' | 'other'

export interface AppSetup {
  id: AppId
  name: string
  /** `run`: a command for the terminal. `file`: belongs into the file `where`. `form`: typed into the app. */
  kind: 'run' | 'file' | 'form'
  where?: string
  text: string
  /** Opens the app, which then asks whether to add the server. */
  open?: string
}

/** The name the office gets in each app. */
const NAME = 'officemates'

const json = (value: unknown): string => JSON.stringify(value, null, 2)

/** Everything in the setup is ASCII, so this is the same in the browser and in Node. */
const base64 = (text: string): string => btoa(text)

export function appSetups(url: string, token: string): AppSetup[] {
  const bearer = `Bearer ${token}`
  const headers = { Authorization: bearer }
  const cursor = { url, headers }
  return [
    {
      id: 'grok-build',
      name: 'Grok Build (Cursor)',
      kind: 'file',
      where: '~/.cursor/mcp.json',
      text: json({ mcpServers: { [NAME]: cursor } }),
      open: `cursor://anysphere.cursor-deeplink/mcp/install?name=${NAME}&config=${encodeURIComponent(
        base64(JSON.stringify(cursor)),
      )}`,
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot in VS Code',
      kind: 'file',
      where: '~/.copilot/mcp-config.json',
      text: json({ mcpServers: { [NAME]: { type: 'http', url, headers, tools: ['*'] } } }),
    },
    {
      id: 'codex',
      name: 'Codex',
      kind: 'file',
      where: '~/.codex/config.toml',
      text: `[mcp_servers.${NAME}]\nurl = "${url}"\nhttp_headers = { Authorization = "${bearer}" }`,
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      kind: 'run',
      text: `gemini mcp add --scope user --transport http --header "Authorization: ${bearer}" ${NAME} ${url}`,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      kind: 'run',
      text: `opencode mcp add ${NAME} --url ${url} --header "Authorization=${bearer}"`,
    },
    {
      id: 'other',
      name: 'Another app',
      kind: 'form',
      text: `URL: ${url}\nHeader: Authorization: ${bearer}`,
    },
  ]
}
