# AGENTS.md

## Project

`pi-language-reminder` is a Pi extension. On each request that follows a user message, tool results, or an extension's notification (a `custom` message), it asks a classifier model whether the next response is the reply to the user, and when the probability is above the threshold it adds a reminder of the reply language to that request through the `context_with_system` hook.

## Working approach

- The extension entry point is `extensions/pi-language-reminder.ts`. Pi loads every `.ts` file directly under `extensions/` as a separate extension, so supporting modules go in `src/`.
- Behavior users rely on (settings keys, defaults, when the reminder is added) is documented in the README. Update it with the code.

## Verification

- `npm test` runs `node --test --experimental-strip-types tests/*.test.ts` (Node 22.12+; no bun). Strip-only mode rejects TypeScript-only runtime syntax such as constructor parameter properties.
- `npm run typecheck` runs `tsc --noEmit -p tsconfig.json`.
- Both must pass before a change is complete.

## Test safety (non-negotiable)

- Tests must never touch the real `~/.pi/agent`. They replace `settingsDeps` with in-memory stubs that throw "test isolation violation" for any path other than `pi-language-reminder.json` under a temporary `PI_CODING_AGENT_DIR`, and the suite fails if any such path was tried. Tests of the real file writer use a directory under that temporary agent directory.

## Commits

- Conventional Commits.
- **No `git commit` without explicit user permission.**
