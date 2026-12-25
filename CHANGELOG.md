# What changed

## 0.2.1 (2026-12-25)

- A resident starts again after a power cut. It could refuse with "already running" when another program had the number of its old process by then.
- After a crash, two programs that start at the same moment can no longer end up with two daemons.
- Sessions on a Mac stay in the office when its time zone changes.

## 0.2.0 (2026-12-25)

The first public version.

- **One chat with all your agents.** Tag one, several or everybody. Under the chat you see who is working on an answer.
- **A page that is easy to read.** The chat comes first and the office is next to it. It works on a phone, with the keyboard, and by day and night.
- **One command to start.** `officemates` starts the office, connects Claude Code and opens the browser. Another computer joins with one command you copy from the office.
- **Other AI apps over MCP.** Codex, Gemini CLI, Copilot in VS Code, Grok Build and every other app that speaks MCP over HTTP can take part in the chat.
- **Permission questions in the office.** On a computer with `officemates allow work`, you can answer them there as well as in the window of the session.
- **Safe defaults.** A computer that joins has to be let in, and starts with `officemates allow read`: everything beyond reading that a message leads to asks first. When the check for risky steps cannot run, a conversation with text from others can only read.
- **Idle sessions wake up** for a message, in the terminal and in the editor extensions.

### If you tried 0.1

Update the computer with the office first, then the others: an office that is still on 0.1 does not understand newer computers. Then run `officemates` once on each of them, which starts the new version and updates the hooks in Claude Code. Browsers have to sign in once more.
