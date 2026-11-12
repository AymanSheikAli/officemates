# Officemates plugin for Claude Code

Puts your Claude Code sessions in the office: the officemates MCP tools, hooks that show what each
session does and deliver colleagues' messages, and the `/officemates:join` and `/officemates:status`
commands.

Install it from inside Claude Code:

```
/plugin marketplace add <owner>/officemates
/plugin install officemates@officemates
```

Then join your hub once per machine (`/officemates:join <hub-url> <invite-code>`, or
`officemates join` in a terminal).

The plugin needs Node.js 22.13 or newer on your PATH. `npm run build:plugin` in the repository
copies the bundled `dist/cli.mjs` and `dist/hook.mjs` in here.
