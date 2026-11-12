---

description: Join this machine to an Officemates hub with an invite code
argument-hint: <hub-url> <invite-code>
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

The user wants to join this machine to an Officemates hub. Their arguments: $ARGUMENTS

Run exactly this command with the Bash tool, then show the user what it printed:

node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" join $ARGUMENTS --no-setup --no-wait

- If it says approval is pending, tell the user to approve this machine in the office (Machines
  panel) and to check that the fingerprint shown there matches the one printed here.
- If it fails, explain the error in one or two sentences and stop. Do not run other commands.
- When it worked, tell the user that new sessions join the office automatically, and that this
  session does too once the daemon is connected.
