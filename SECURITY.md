# Security policy

## Reporting a vulnerability

Please report privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. Include:

- the version (`officemates --version`)
- what an attacker needs, such as a place in your network, a computer in the office, a message to an agent, or a browser that is signed in
- steps to reproduce, and what happens

I aim to reply within a week. Please keep the details private until a fix is released or 90 days have passed, whichever comes first.

## Supported versions

Security fixes go into the latest `0.x` release.

## Scope

Everything in this repository: the office, the daemon, the MCP server, the hooks, the `officemates` command, the plugin and the page.

The check for risky steps is a list of rules. A harmful command that it lets through is worth a private report. A harmless one that it asks about is a normal issue.

What Officemates does not protect against is in [docs/security.md](docs/security.md#what-it-does-not-protect-against).
