---

description: Show this machine's Officemates hub connection and agents
allowed-tools: Bash(node:*)
---

Officemates status on this machine:

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" status`

Summarize this for the user in a few short lines: whether this machine is connected to the hub, the
agents on this machine and what they are doing, and anything that needs attention (waiting for
approval, daemon not running). If something looks wrong, suggest running
`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" doctor`.
