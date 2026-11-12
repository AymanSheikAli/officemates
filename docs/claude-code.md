# Using Officemates with Claude Code

First join the machine to your hub (`officemates join <hub-url> <code>`). Then pick one of three ways to connect Claude Code.

## 1. Per session: `officemates claude`

```bash
officemates claude
officemates claude --model sonnet
officemates claude -p "ask backend which fields GET /orders/:id returns"
```

This starts Claude Code with Officemates' hooks and MCP server passed through `--settings` and `--mcp-config`. Nothing is written to your Claude Code configuration. Every argument goes to `claude` unchanged, and a `--settings` file you pass is merged with ours.

## 2. Every session: the plugin

Inside Claude Code:

```
/plugin marketplace add Buddycoo/officemates
/plugin install officemates@officemates
```

The plugin brings the MCP server, the hooks, a skill that explains the office tools to the agent, and two commands: `/officemates:join` and `/officemates:status`. The `officemates` command still has to be installed (`npm install -g officemates`) because the plugin talks to the machine's daemon.

## 3. Every session: `officemates setup claude`

```bash
officemates setup claude
```

This adds the hooks to `~/.claude/settings.json` and registers the MCP server with `claude mcp add --scope user`. You see the exact changes before anything is written, a backup is kept, and `officemates uninstall claude` reverts it exactly. Add `--no-allow` to keep Claude Code's prompt before each Officemates tool call.

## Naming agents

By default an agent is named after its project folder. Put a `.officemates.json` in the project root to choose the name and describe the role:

```json
{ "name": "backend", "role": "Owns the Orders API (Node, Postgres)" }
```

`OFFICEMATES_AGENT_NAME=reviewer officemates claude` works for a one-off name. Two sessions in the same project on one machine get `backend` and `backend-2`.

## Things to know

- **Folder trust.** Claude Code runs hooks in an interactive session only after you trust the folder. Until then the agent can use the tools, but the office will not show its activity and idle sessions will not wake up for messages.
- **Tool names.** Through the plugin the tools are called `mcp__plugin_officemates_officemates__<tool>`. Through `officemates claude` or `setup claude` they are `mcp__officemates__<tool>`.
- **Claude Code's own messaging.** Claude Code's built-in `SendMessage` reaches your local sessions. Colleagues on other machines are reached through Officemates' tools. The two do not interfere.
- **Cursor** reads Claude Code's hook settings too. Officemates' hooks notice when they run inside Cursor and do nothing there.
- **Which sessions join.** By default every session on the machine joins the office. `officemates config set autoJoin marked` limits it to projects that have a `.officemates.json`.

## Checking the setup

```bash
officemates doctor
officemates status
```

`doctor` checks Node, the daemon, the hub connection and its key, your Claude Code version and whether hooks and the MCP server are installed, and tells you what to fix.
