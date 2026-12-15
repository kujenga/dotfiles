#!/usr/bin/env bash
# Isolated tests for sync.sh against a temporary $HOME directory.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_HOME="$(mktemp -d)"
trap 'rm -rf "$TMP_HOME"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# 1. -o copies missing files and creates shared agent symlinks.
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -o agents/AGENTS.md agents/skills/consult pi/agent/extensions/web-fetch.ts >/dev/null

[[ -f "$TMP_HOME/.agents/AGENTS.md" ]] || fail "missing ~/.agents/AGENTS.md"
[[ -f "$TMP_HOME/.agents/skills/consult/SKILL.md" ]] || fail "missing ~/.agents/skills/consult/SKILL.md"
[[ -f "$TMP_HOME/.pi/agent/extensions/web-fetch.ts" ]] || fail "missing ~/.pi/agent/extensions/web-fetch.ts"
[[ "$(readlink "$TMP_HOME/.claude/CLAUDE.md")" == "../.agents/AGENTS.md" ]] || fail "bad ~/.claude/CLAUDE.md symlink"
[[ "$(readlink "$TMP_HOME/.pi/agent/AGENTS.md")" == "../../.agents/AGENTS.md" ]] || fail "bad ~/.pi/agent/AGENTS.md symlink"
[[ "$(readlink "$TMP_HOME/.codex/AGENTS.md")" == "../.agents/AGENTS.md" ]] || fail "bad ~/.codex/AGENTS.md symlink"
[[ "$(readlink "$TMP_HOME/.claude/skills")" == "../.agents/skills" ]] || fail "bad ~/.claude/skills symlink"

# 2. -o does NOT overwrite existing files.
echo "local-custom" > "$TMP_HOME/.pi/agent/extensions/web-fetch.ts"
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -o home/pi/agent/extensions/web-fetch.ts >/dev/null
[[ "$(cat "$TMP_HOME/.pi/agent/extensions/web-fetch.ts")" == "local-custom" ]] || fail "-o overwrote an existing file"

# 3. -O overwrites existing files and normalizes leading ./, home/, and . paths.
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -O ./home/pi/agent/extensions/web-fetch.ts >/dev/null
cmp -s "$REPO_ROOT/home/pi/agent/extensions/web-fetch.ts" "$TMP_HOME/.pi/agent/extensions/web-fetch.ts" \
  || fail "-O failed to overwrite ~/.pi/agent/extensions/web-fetch.ts"

echo "PASS: sync.sh tests"
