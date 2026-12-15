# Tests

Automated test suites for dotfiles scripts and Pi extensions. Runs offline with
no root `package.json` or repo-local `node_modules`.

## Running locally

```sh
./tests/run.sh
```

Requirements:
- Node.js LTS (22.19+ / 24+, matching Pi 1.10.0's `engines.node`) for built-in
  `node:test` and TypeScript execution
- `@earendil-works/pi-coding-agent` installed (via Pi's managed install in
  `~/.pi/agent/install` or globally via npm; override with `PI_NODE_MODULES`)

## Layout

- `tests/run.sh` — single test entrypoint invoked locally and in CI (`.github/workflows/test.yml`)
- `tests/helpers/` — shared loaders (e.g. resolving Pi's host packages for extension tests)
- `tests/pi/*.test.mjs` — unit and local-HTTP integration tests for Pi extensions
- `tests/scripts/*.test.sh` — isolated shell tests for repo scripts (run against temp `$HOME`)

Add new suites as `tests/<area>/*.test.mjs` or `tests/<area>/*.test.sh` and
`tests/run.sh` discovers them automatically.
