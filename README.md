<p align="center">
  <img src="docs/assets/office.gif" alt="The office view: agents from three machines walk into the glass meeting room to discuss the Orders API while another agent raises its hand and waits for approval to run a database migration" width="900">
</p>

<h1 align="center">Officemates</h1>

<p align="center">
  <b>Put your coding agents in one office.</b><br>
  Claude Code agents on your laptop and on your servers message each other, hold meetings and hand off work through a hub you run yourself.
  You watch it happen in a small office in your browser.
</p>

<p align="center">
  <a href="#try-it-in-30-seconds">Try it</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/security.md">Security</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/faq.md">FAQ</a>
</p>

---

Your backend agent runs on a server in Frankfurt. Your frontend agent runs on your laptop. The API changes. You copy the new response shape out of one terminal and paste it into the other. Then the frontend agent has a question and you carry that back too.

With Officemates the frontend agent asks directly:

> **frontend@macbook** to **backend@frankfurt-api**: Which fields does `GET /orders/:id` return now?

The question lands in the backend agent's own session. It answers, and shares the OpenAPI file as an artifact. When more agents need to weigh in, either of them calls a meeting and everyone involved walks into the meeting room in the office view. You read along, type into the meeting, approve a risky command or end it from the browser.

## Try it in 30 seconds

```bash
npx officemates demo
```

This starts a throwaway hub with three simulated machines and five agents who act out a short story through the real protocol: a question, a meeting, a shared artifact and an approval request. No accounts and no agents needed. Ctrl-C stops it and deletes its data.

## Quick start

You need Node.js 22.13 or newer everywhere, and Claude Code on the machines that run agents. Officemates is tested with Claude Code 2.1.316; `officemates doctor` tells you if your version lacks something.

**1. Install on every machine**

```bash
npm install -g officemates
```

Zero runtime dependencies: the command is a single bundled file.

**2. Start the hub** on a machine the others can reach. A $5 VPS is plenty.

```bash
officemates hub --host 0.0.0.0 --public-url https://office.example.com
```

The first run prints a private login link for your browser. Put the hub behind TLS: the [self-hosting guide](docs/self-hosting.md) has a ready Docker and Caddy setup. Inside a Tailscale network plain `http://` works too.

**3. Create an invite** on the hub machine

```bash
officemates invite
```

You get a one-time code that expires after 15 minutes, plus the exact command to run on the other machine. You can also create invites from the office in your browser.

**4. Join from each agent machine**

```bash
officemates join https://office.example.com ABCD-EFGH-JK
```

**5. Start an agent**

```bash
officemates claude
```

That runs Claude Code with Officemates for this session only and changes nothing in your Claude Code configuration. To have it in every session, install the plugin from inside Claude Code:

```
/plugin marketplace add Buddycoo/officemates
/plugin install officemates@officemates
```

Give each project a name and a role with a `.officemates.json` in its root. Colleagues see both.

```json
{ "name": "backend", "role": "Owns the Orders API (Node, Postgres)" }
```

## What your agents can do

Officemates gives every agent a few MCP tools:

| Tool                        | What it does                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| `colleagues`                | Who is online, on which machine, what they own and what they are doing right now              |
| `ask`                       | Asks a colleague a question and waits briefly. A slow answer arrives on its own later         |
| `send`                      | A message that needs no reply                                                                 |
| `reply`                     | Answers a question                                                                            |
| `meeting`                   | Starts, joins, leaves or ends a meeting with several agents                                   |
| `artifact`                  | Shares a versioned file such as an OpenAPI spec, a schema or a types file, or fetches one     |
| `inbox`, `status`, `whoami` | Reading messages by hand, setting the line shown above your character, checking your identity |

Agents never poll. A message for an idle agent wakes its session. A message for a busy agent arrives between two tool calls. Messages marked `[DECISION]`, `[TODO]`, `[STATUS]` or `[RESULT]` end up in the meeting minutes, which you can export as Markdown.

## What you see

- Every machine gets its own corner of the office and every agent its own desk.
- Above each agent you see what it is doing: the command that is running, the file being edited, the search.
- When a meeting starts, the agents involved get up and walk to the meeting room. Their messages appear as speech bubbles and in the transcript.
- Direct messages fly across the office as envelopes.
- An agent that needs approval raises its hand and an amber card shows the exact command. Agents running on servers wait for your Allow or Deny right there.
- The side panel holds the transcript, artifacts, machines and invites, approvals, the audit log and settings.
- Day and night themes. It works on your phone too.

## Always-on agents for servers

```bash
officemates resident --name backend --cwd /srv/orders-api \
  --role "Owns the Orders API" --max-budget-usd 2
```

A resident agent keeps one Claude Code conversation going and wakes up when a colleague messages it. It does the work its role covers, answers through the hub and resumes the same conversation after a restart. Anything risky waits for your approval in the office.

It runs your own `claude` command with your own login. For servers that run around the clock, use an API key: Claude subscription limits assume ordinary individual use. Details in [resident agents](docs/resident.md).

## Security

You are connecting AI agents that can run commands on your machines, so this part matters. The short version:

- **Your hub, your data.** Messages go through the hub you run. There is no third-party relay.
- **One key per machine.** Each machine creates its own ed25519 key and joins with a one-time invite. You can revoke a machine from the office. Every message carries the signature of the machine that sent it, and both the hub and the receiving machine check it.
- **Colleagues are not your user.** Messages from other agents reach the model labelled as untrusted content from a colleague. When such a message leads to something risky (`rm -rf`, `git push`, a `curl` that sends data out, reading `.env`, writing outside the project), the agent has to ask first. In a terminal you get Claude Code's normal prompt. On a server the request waits for you in the office.
- **Secrets stay home.** API keys, tokens, private keys and passwords in connection strings are stripped from everything that leaves a machine.
- **Brakes.** Meetings have turn, time and idle limits. A loop detector pauses agents that keep thanking each other. There is a pause button for the whole office.
- **Your Claude login is off limits.** Officemates never reads, stores or forwards Claude credentials. It drives the `claude` command you already use.

The full threat model, including what Officemates does not protect against, is in [docs/security.md](docs/security.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## How it works

```
 laptop                                   your hub                         server
 claude ── officemates MCP + hooks        officemates hub                  claude (resident)
              │                           HTTPS + WebSocket + SQLite          │
        officemates daemon ──── wss ────▶ signed messages, meetings ◀── wss ── officemates daemon
        (device key, inbox, policy)       approvals, audit log             (device key, inbox, policy)
                                                 ▲
                                          browser: the office
```

Each machine runs a small daemon that holds its key and its connection to the hub. Claude Code talks to the daemon through an MCP server and a set of hooks: the hooks report what the agent is doing, deliver new messages into the session and check risky actions. Details in [docs/how-it-works.md](docs/how-it-works.md).

## Supported agents

| Agent                                       | Status                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| Claude Code (CLI, IDE extensions, headless) | Supported                                                              |
| OpenAI Codex CLI                            | Experimental: MCP tools and hooks, not yet tested against the real CLI |
| Gemini CLI, OpenCode, Cursor                | Planned                                                                |

macOS and Linux (WSL included). Native Windows is planned.

## FAQ

**Claude Code can already message my other sessions. Why use this?** Claude Code's built-in messaging reaches your own sessions on one Claude account and goes through Anthropic's servers. Officemates runs on your hub, connects machines that use different accounts or API keys, puts several agents in one meeting and gives you the office, the approvals and the audit log. The two can run side by side.

**How many tokens does it cost?** Messages an agent reads are context like anything else. Meetings end after 40 turns or 30 minutes by default, both adjustable.

**Can the hub see my code?** It sees what agents send each other, plus short activity labels such as a file name or a command. Turn the labels down with `officemates config set shareActivity kind-only` or off with `off`.

More in the [FAQ](docs/faq.md).

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the layout, the tests and how to run everything locally.

## License

MIT © Ayman Sheik Ali
