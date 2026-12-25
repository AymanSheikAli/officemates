# Contributing

Bug reports with steps to reproduce are as welcome as code. For a larger change, please open an issue first, so that nobody works for nothing.

## Start

You need Node.js 22.13 or newer.

```bash
git clone https://github.com/AymanSheikAli/officemates
cd officemates
npm install
npm run build
node dist/cli.mjs demo
```

`npm run dev:web` serves the page with hot reload. Open it with `?fixture=1` to work on it without an office.

## Check your change

| Command             | What it checks                                                                       |
| ------------------- | ------------------------------------------------------------------------------------ |
| `npm run lint`      | style and format (Biome). `npm run format` fixes the format                          |
| `npm run typecheck` | types of the program and the page                                                    |
| `npm test`          | everything but the browser. Real processes are started in temporary folders          |
| `npm run e2e`       | the page in a real browser (Playwright). Uses your installed Chrome                  |
| `npm run package`   | builds the file that people install. `npm run package:test` installs it and tries it |

`npm test` includes tests with the real Claude Code, in `test/real-cli`. They run when `~/.local/bin/claude` exists, talk to a stand-in for the API that runs on your computer, and use neither your login nor your settings. `OFFICEMATES_TEST_CLAUDE=<path>` picks another version.

## Where things are

| Folder              | What is in it                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `src/shared`        | the protocol, signatures, ids, limits, settings                                                    |
| `src/hub`           | the office: HTTP, WebSocket, database, delivery, meetings, approvals, sign-in, other apps over MCP |
| `src/daemon`        | the program on each computer: inboxes, hooks, tools, the check before each step                    |
| `src/daemon/policy` | what counts as a risky step, and the removal of secrets. `classify.ts` says how to add a rule      |
| `src/hooks`         | the small program behind the command hooks, and the check that works without the daemon            |
| `src/mcp`           | the MCP server of a session                                                                        |
| `src/cli`           | the `officemates` command                                                                          |
| `src/resident`      | agents without a terminal                                                                          |
| `src/demo`          | the made-up agents of `officemates demo`                                                           |
| `web`               | the page: `chat` and `state` hold the logic, `views` what you see, `office` the drawing            |
| `plugin`            | the plugin for Claude Code. `npm run build:plugin` puts the built program into it                  |
| `docs`              | the guides. `npm run pictures` draws the pictures in them from the demo                            |

[How it works](docs/how-it-works.md) explains how the parts play together.

## Pull requests

- One topic for each, with tests. A change to the check, the removal of secrets, signatures or sign-in needs a test for the attack it prevents.
- A change to the protocol starts in `src/shared/protocol.ts`. Computers are updated one after the other, so it has to work with the version before.
- After a change in `src`, run `npm run build:plugin` and commit what it writes to `plugin`. CI compares it with the source.
- The office is drawn in code. Please add no pictures, fonts or sounds without a license that allows it.

## Security problems

Please report them in private. [SECURITY.md](SECURITY.md) says how.
