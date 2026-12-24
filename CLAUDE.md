# node-red-mcp

An MCP server that lets AI assistants read and edit Node-RED flows. TypeScript,
Express, stdio and HTTP transports.

## Commands

Use the Yarn in the repository. A global Yarn 1.x refuses this project.

```bash
alias y='node .yarn/releases/yarn-stable-temp.cjs'
y install --immutable
y check:changed   # types, lint, format and tests for what changed only
y test            # all unit, contract and integration tests
y build
bash scripts/e2e-local.sh   # needs a `node-red` command
```

Which checks a change needs: `.claude/skills/verify-change`. Publishing a
version: `.claude/skills/release`.

## Where things are

- `src/server/`: MCP server, HTTP app, OAuth sign-in, SSE
- `src/services/`: Node-RED API client and WebSocket client
- `src/**/*.test.ts`, `test/`, `tests/`: vitest. `e2e/`: Playwright, HTTP only,
  no browser needed
- `docs/architecture/`: decision records
- `memory-bank/`: old notes from 2025. Do not rely on them.

## Rules

- This repository is public. Nothing about private servers, domains or sign-in
  details goes into code, issues, pull requests or commit messages. Report a
  security problem privately, never in an issue or a pull request.
- No keys or passwords in code, tests or examples. Tests make up their own
  values.
- Existing ways to connect (stdio, API key, Basic, JWT, OAuth) keep working, and
  a new version needs no extra setup from users.
- Work on a branch and open a pull request. Merge once the review bot approved
  it and CI passed once. Merge `main` into an approved branch only to resolve a
  real conflict.
- Do not rewrite published history, and do not delete files or branches without
  the owner's word.
