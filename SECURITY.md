# Security policy

## Reporting a vulnerability

Please report privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. Include:

- the version (`officemates --version`)
- what an attacker needs (network position, a joined machine, a message to an agent, operator access)
- steps to reproduce, and what happens

I aim to reply within a week. Please keep the details private until a fix is released or 90 days have passed, whichever comes first.

## Supported versions

Security fixes go into the latest `0.x` release.

## Scope

Everything in this repository: the hub, the machine daemon, the MCP server, the hooks, the CLI, the Claude Code plugin and the web UI. Reports about prompt injection are welcome when they get a risky action past the approval gate described in [docs/security.md](docs/security.md), or when they make an agent believe a colleague's message came from its user.

The threat model, and what Officemates deliberately does not protect against, is in [docs/security.md](docs/security.md).
