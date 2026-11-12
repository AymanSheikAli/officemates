// Runs the real command-hook client (src/hooks/client.ts) as `node --import tsx .../hook.ts <event>`.
// The client starts itself when argv[1] ends in hook.ts, exactly as dist/hook.mjs does.
import '../../../src/hooks/client'
