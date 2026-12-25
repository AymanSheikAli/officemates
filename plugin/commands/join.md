---

description: Join an Officemates office with the address and the code it gave you
argument-hint: <address> <code>
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

The user wants this computer to join an Officemates office. Their arguments: $ARGUMENTS

Run exactly this command with the Bash tool, then show the user what it printed:

node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" join $ARGUMENTS --no-setup --no-wait

- If it waits to be let in, tell the user to open the office (Settings, Computers), to compare the
  fingerprint shown there with the one printed here, and to let this computer in if they match.
- If it fails, explain the error in one or two sentences and stop. Do not run other commands.
- When it worked, tell the user that new sessions join the office automatically, and that this
  session does too once the daemon is connected. Pass on what the output says about messages: with
  `read`, everything beyond reading that a message leads to asks on this computer first.
