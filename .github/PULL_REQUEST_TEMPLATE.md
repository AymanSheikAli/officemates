## What this changes

<!-- One or two sentences, and the issue it closes if there is one (Closes #123). -->

## Why

## How I tested it

<!-- Commands you ran, and what you checked by hand (a real Claude Code session, the office in a browser). -->

- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run e2e` (if the page changed)

## Checklist

- [ ] Tests cover the change. A change to the check, the removal of secrets, signatures or sign-in includes a test for the attack it prevents.
- [ ] Protocol changes start in `src/shared/protocol.ts` and stay compatible, or say why they cannot.
- [ ] The guides say what is true after the change.
- [ ] No secrets, tokens, codes or sign-in links in code, tests, pictures or logs.
