# Contributing

Thanks for helping. Bug reports with steps to reproduce are as valuable as code.

## Setup

```bash
git clone https://github.com/Buddycoo/officemates
cd officemates
npm install
npm run build        # bundles dist/cli.mjs, dist/hook.mjs and the web UI into dist/web
node dist/cli.mjs demo
```

Node.js 22.13 or newer. Claude Code is only needed for the opt-in end-to-end script.

## Everyday commands

| Command             | What it does                                                                    |
| ------------------- | ------------------------------------------------------------------------------- |
| `npm test`          | Unit and integration tests (vitest)                                             |
| `npm run typecheck` | TypeScript for the CLI and the web UI                                           |
| `npm run lint`      | Biome lint and format check                                                     |
| `npm run e2e`       | Browser tests of the office (Playwright, uses your installed Chrome)            |
| `npm run dev:web`   | The office with hot reload. Add `?fixture=1` to the URL to run it without a hub |

## Layout

| Path           | Contents                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `src/shared`   | Protocol schemas, signing, ids, the device link and the daemon socket client                         |
| `src/hub`      | The hub: HTTP, WebSockets, SQLite, pairing, routing, meetings, approvals, audit log                  |
| `src/daemon`   | The machine daemon: inboxes, delivery, hooks, the risky-action gate (`policy/`) and secret scrubbing |
| `src/mcp`      | The MCP server each agent session starts                                                             |
| `src/hooks`    | The small command-hook client                                                                        |
| `src/cli`      | The `officemates` command                                                                            |
| `src/resident` | Always-on agents                                                                                     |
| `src/demo`     | The simulated office behind `officemates demo`                                                       |
| `web`          | The office UI (Preact and canvas)                                                                    |
| `plugin`       | The Claude Code plugin                                                                               |
| `test`, `e2e`  | Tests                                                                                                |

## Pull requests

- Keep changes focused and add tests. Anything that touches the gate, the scrubber, signatures or the hub's auth needs tests for the attack it prevents.
- Run `npm test`, `npm run typecheck` and `npm run lint` before pushing.
- Protocol changes go into `src/shared/protocol.ts` first; the hub, the daemon and the UI all validate against it.
- New office art is drawn in code. Please do not add image assets you do not have the rights to.

## Reporting security issues

Privately, please: see [SECURITY.md](SECURITY.md).
