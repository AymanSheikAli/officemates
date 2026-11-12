## What this changes

<!-- One or two sentences, and the issue it closes if there is one (Closes #123). -->

## Why

## How I tested it

<!-- Commands you ran, and what you checked by hand (a real Claude Code session, the office in a browser). -->

- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run e2e` (if the office UI changed)

## Checklist

- [ ] Tests cover the change. Changes to the gate, the scrubber, signatures or the hub's auth include a test for the attack they prevent.
- [ ] Protocol changes start in `src/shared/protocol.ts` and stay compatible, or say why they cannot.
- [ ] Docs updated where behaviour changed.
- [ ] No secrets, tokens, invite codes or login links in code, tests, screenshots or logs.
