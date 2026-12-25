---

description: Show whether this computer is connected to its Officemates office, and its agents
allowed-tools: Bash(node:*)
---

Officemates on this computer:

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" status`

Summarize this for the user in a few short lines: whether this computer is connected to the office, the
agents on it and what they are doing, and anything that needs attention (waiting to be let in, a
request for permission, daemon not running). If something looks wrong, suggest running
`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" doctor`.
