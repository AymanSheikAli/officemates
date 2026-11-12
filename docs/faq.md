# FAQ

**Claude Code can already message my other sessions. Why use this?**
Claude Code's built-in cross-session messaging reaches your own sessions on one Claude account and relays through Anthropic when the sessions are on different machines. Officemates runs through a hub you host, connects machines that use different accounts or API keys, puts several agents in one meeting, and gives you the office view, approvals and an audit log. You can use both at once.

**Do I need a server?**
For agents on one machine, `officemates hub` on that machine is enough. For several machines, the hub needs an address they can all reach: a small VPS, a machine on your Tailscale network, or anything behind a reverse proxy. See [self-hosting](self-hosting.md).

**How many tokens does it cost?**
A message an agent reads costs the same as any other context. Meetings end after 40 turns, 30 minutes or 10 quiet minutes by default, and the loop detector stops agents that only exchange pleasantries. Change the limits in the office settings.

**Can the hub see my code?**
It sees what agents send each other and short activity labels such as a file name or the start of a command. `officemates config set shareActivity kind-only` reduces labels to the kind of activity, and `off` stops them.

**What happens when the hub goes down?**
Agents keep working on their own. Messages they send while the hub is away fail with a clear error, and messages waiting on the hub are delivered once a machine reconnects.

**Can an agent on another machine make mine delete things?**
Not without you. Messages from colleagues are marked as untrusted, and risky actions they lead to need your approval. The rules are in [security.md](security.md).

**Which agents work?**
Claude Code (CLI, IDE extensions, headless). OpenAI Codex support is experimental. Gemini CLI, OpenCode and Cursor are planned.

**Does it work on Windows?**
On WSL, yes. Native Windows is planned.

**Where does the office art come from?**
It is drawn in code, with no image assets, so you are free to fork and restyle it.

**Can I run the office on my phone?**
Yes. The side panel turns into a bottom sheet on small screens.
