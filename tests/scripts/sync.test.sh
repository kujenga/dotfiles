#!/usr/bin/env bash
# Isolated tests for sync.sh against a temporary $HOME directory.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT
TMP_HOME="$TMP_ROOT/home"
mkdir -p "$TMP_HOME"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# 1. -o copies missing files and creates shared agent symlinks (with ~/.claude/skills as a real dir).
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -o agents/AGENTS.md agents/skills/consult pi/agent/extensions/web-fetch.ts >/dev/null

[[ -f "$TMP_HOME/.agents/AGENTS.md" ]] || fail "missing ~/.agents/AGENTS.md"
[[ -f "$TMP_HOME/.agents/skills/consult/SKILL.md" ]] || fail "missing ~/.agents/skills/consult/SKILL.md"
[[ -f "$TMP_HOME/.pi/agent/extensions/web-fetch.ts" ]] || fail "missing ~/.pi/agent/extensions/web-fetch.ts"
[[ "$(readlink "$TMP_HOME/.claude/CLAUDE.md")" == "../.agents/AGENTS.md" ]] || fail "bad ~/.claude/CLAUDE.md symlink"
[[ "$(readlink "$TMP_HOME/.pi/agent/AGENTS.md")" == "../../.agents/AGENTS.md" ]] || fail "bad ~/.pi/agent/AGENTS.md symlink"
[[ "$(readlink "$TMP_HOME/.codex/AGENTS.md")" == "../.agents/AGENTS.md" ]] || fail "bad ~/.codex/AGENTS.md symlink"
[[ ! -L "$TMP_HOME/.claude/skills" && -d "$TMP_HOME/.claude/skills" ]] || fail "~/.claude/skills should be a real directory"
[[ "$(readlink "$TMP_HOME/.claude/skills/consult")" == "../../.agents/skills/consult" ]] || fail "bad ~/.claude/skills/consult symlink"

# 2. -o does NOT overwrite existing files.
echo "local-custom" > "$TMP_HOME/.pi/agent/extensions/web-fetch.ts"
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -o home/pi/agent/extensions/web-fetch.ts >/dev/null
[[ "$(cat "$TMP_HOME/.pi/agent/extensions/web-fetch.ts")" == "local-custom" ]] || fail "-o overwrote an existing file"

# 3. -O overwrites existing files and normalizes leading ./, home/, and . paths.
HOME="$TMP_HOME" "$REPO_ROOT/sync.sh" -O ./home/pi/agent/extensions/web-fetch.ts >/dev/null
cmp -s "$REPO_ROOT/home/pi/agent/extensions/web-fetch.ts" "$TMP_HOME/.pi/agent/extensions/web-fetch.ts" \
  || fail "-O failed to overwrite ~/.pi/agent/extensions/web-fetch.ts"

# 4. -O refuses to replace a non-empty real ~/.claude/skills/<skill> directory (including dotfiles),
#    while preserving Claude-only siblings like synced/ and still updating ~/.agents/skills/.
TMP_REFUSE="$TMP_ROOT/refuse"
mkdir -p "$TMP_REFUSE/.agents/skills/consult" "$TMP_REFUSE/.claude/skills/consult" "$TMP_REFUSE/.claude/skills/synced"
echo "stale-consult" > "$TMP_REFUSE/.agents/skills/consult/SKILL.md"
echo "keep-local-dotfile" > "$TMP_REFUSE/.claude/skills/consult/.local"
echo "keep-bucket" > "$TMP_REFUSE/.claude/skills/synced/.bucket-test"
echo "keep-skill" > "$TMP_REFUSE/.claude/skills/synced/keep.txt"

if err="$(HOME="$TMP_REFUSE" "$REPO_ROOT/sync.sh" -O agents/skills/consult 2>&1 >/dev/null)"; then
  fail "-O should have failed when ~/.claude/skills/consult is a non-empty real directory"
fi
[[ "$err" == *"refusing to replace"* ]] || fail "unexpected refusal error: $err"
cmp -s "$REPO_ROOT/home/agents/skills/consult/SKILL.md" "$TMP_REFUSE/.agents/skills/consult/SKILL.md" \
  || fail "-O failed to update ~/.agents/skills/consult/SKILL.md before refusing link"
[[ ! -L "$TMP_REFUSE/.claude/skills/consult" && -d "$TMP_REFUSE/.claude/skills/consult" ]] \
  || fail "~/.claude/skills/consult should remain a real directory after refusal"
[[ "$(cat "$TMP_REFUSE/.claude/skills/consult/.local")" == "keep-local-dotfile" ]] \
  || fail "lost dotfile in refused ~/.claude/skills/consult directory"
[[ "$(cat "$TMP_REFUSE/.claude/skills/synced/.bucket-test")" == "keep-bucket" ]] \
  || fail "lost ~/.claude/skills/synced/.bucket-test"
[[ "$(cat "$TMP_REFUSE/.claude/skills/synced/keep.txt")" == "keep-skill" ]] \
  || fail "lost ~/.claude/skills/synced/keep.txt"

# 5. -O replaces an empty real ~/.claude/skills/<skill> directory with the symlink.
TMP_EMPTY="$TMP_ROOT/empty"
mkdir -p "$TMP_EMPTY/.claude/skills/consult"
HOME="$TMP_EMPTY" "$REPO_ROOT/sync.sh" -O agents/skills/consult >/dev/null
[[ "$(readlink "$TMP_EMPTY/.claude/skills/consult")" == "../../.agents/skills/consult" ]] \
  || fail "-O failed to replace empty ~/.claude/skills/consult directory with symlink"

# 6. -O replaces a regular ~/.claude/CLAUDE.md file and re-links a wrong ~/.claude/skills/<skill>
#    symlink without deleting files inside the old symlink target.
TMP_RELINK="$TMP_ROOT/relink"
TMP_SENTINEL="$TMP_ROOT/sentinel"
mkdir -p "$TMP_RELINK/.claude/skills" "$TMP_SENTINEL"
echo "sentinel" > "$TMP_SENTINEL/keep.txt"
echo "old-claude-md" > "$TMP_RELINK/.claude/CLAUDE.md"
ln -s "$TMP_SENTINEL" "$TMP_RELINK/.claude/skills/consult"

HOME="$TMP_RELINK" "$REPO_ROOT/sync.sh" -O agents/AGENTS.md agents/skills/consult >/dev/null
[[ "$(readlink "$TMP_RELINK/.claude/CLAUDE.md")" == "../.agents/AGENTS.md" ]] \
  || fail "-O failed to replace regular ~/.claude/CLAUDE.md with symlink"
[[ "$(readlink "$TMP_RELINK/.claude/skills/consult")" == "../../.agents/skills/consult" ]] \
  || fail "-O failed to re-link ~/.claude/skills/consult"
[[ "$(cat "$TMP_SENTINEL/keep.txt")" == "sentinel" ]] \
  || fail "-O deleted contents of old ~/.claude/skills/consult symlink target"

# 7. Refusal on an earlier link still updates subsequent links and exits non-zero.
TMP_EARLY="$TMP_ROOT/early"
mkdir -p "$TMP_EARLY/.claude/CLAUDE.md"
echo "keep-dir-entry" > "$TMP_EARLY/.claude/CLAUDE.md/keep.txt"
if err="$(HOME="$TMP_EARLY" "$REPO_ROOT/sync.sh" -O agents/AGENTS.md 2>&1 >/dev/null)"; then
  fail "-O should fail when ~/.claude/CLAUDE.md is a non-empty directory"
fi
[[ "$err" == *"refusing to replace"* ]] || fail "unexpected earlier refusal error: $err"
[[ "$(cat "$TMP_EARLY/.claude/CLAUDE.md/keep.txt")" == "keep-dir-entry" ]] \
  || fail "lost entry in refused ~/.claude/CLAUDE.md directory"
[[ "$(readlink "$TMP_EARLY/.pi/agent/AGENTS.md")" == "../../.agents/AGENTS.md" ]] \
  || fail "subsequent ~/.pi/agent/AGENTS.md symlink was skipped after earlier refusal"
[[ "$(readlink "$TMP_EARLY/.codex/AGENTS.md")" == "../.agents/AGENTS.md" ]] \
  || fail "subsequent ~/.codex/AGENTS.md symlink was skipped after earlier refusal"

# 8. -O refuses to replace a non-regular path (e.g. FIFO) and preserves it.
TMP_FIFO="$TMP_ROOT/fifo"
mkdir -p "$TMP_FIFO/.claude"
mkfifo "$TMP_FIFO/.claude/CLAUDE.md"
if err="$(HOME="$TMP_FIFO" "$REPO_ROOT/sync.sh" -O agents/AGENTS.md 2>&1 >/dev/null)"; then
  fail "-O should fail when ~/.claude/CLAUDE.md is a FIFO"
fi
[[ "$err" == *"refusing to replace"* ]] || fail "unexpected FIFO refusal error: $err"
[[ -p "$TMP_FIFO/.claude/CLAUDE.md" ]] || fail "FIFO at ~/.claude/CLAUDE.md was not preserved"

# 9. Legacy whole-directory ~/.claude/skills symlink: -o refuses without polluting ~/.agents/skills,
#    while -O converts ~/.claude/skills to a real directory with per-skill symlinks.
TMP_LEGACY="$TMP_ROOT/legacy"
mkdir -p "$TMP_LEGACY/.agents/skills/consult" "$TMP_LEGACY/.claude"
ln -s "../.agents/skills" "$TMP_LEGACY/.claude/skills"

if err="$(HOME="$TMP_LEGACY" "$REPO_ROOT/sync.sh" -o agents/skills/consult 2>&1 >/dev/null)"; then
  fail "-o should fail when ~/.claude/skills is a legacy symlink"
fi
[[ "$err" == *"refusing to create per-skill links through symlink"* ]] || fail "unexpected legacy -o error: $err"
[[ -L "$TMP_LEGACY/.claude/skills" ]] || fail "-o modified legacy ~/.claude/skills symlink"
[[ ! -e "$TMP_LEGACY/.agents/skills/consult/consult" && ! -L "$TMP_LEGACY/.agents/skills/consult/consult" ]] \
  || fail "-o created symlink loop inside ~/.agents/skills/consult"

HOME="$TMP_LEGACY" "$REPO_ROOT/sync.sh" -O agents/skills/consult >/dev/null
[[ ! -L "$TMP_LEGACY/.claude/skills" && -d "$TMP_LEGACY/.claude/skills" ]] \
  || fail "-O failed to convert legacy ~/.claude/skills symlink to real directory"
[[ "$(readlink "$TMP_LEGACY/.claude/skills/consult")" == "../../.agents/skills/consult" ]] \
  || fail "-O failed to create per-skill symlink ~/.claude/skills/consult"
[[ ! -e "$TMP_LEGACY/.agents/skills/consult/consult" && ! -L "$TMP_LEGACY/.agents/skills/consult/consult" ]] \
  || fail "-O created symlink loop inside ~/.agents/skills/consult"

# 10. Shared skill ship-it syncs to ~/.agents/skills/ and symlinks into ~/.claude/skills/,
#     without populating ~/.pi/agent/skills/.
TMP_SHARED_SKILL="$TMP_ROOT/shared-skill"
mkdir -p "$TMP_SHARED_SKILL"
HOME="$TMP_SHARED_SKILL" "$REPO_ROOT/sync.sh" -o agents/skills/ship-it >/dev/null
[[ -f "$TMP_SHARED_SKILL/.agents/skills/ship-it/SKILL.md" ]] || fail "missing ~/.agents/skills/ship-it/SKILL.md"
[[ -f "$TMP_SHARED_SKILL/.agents/skills/ship-it/references/folding.md" ]] || fail "missing ship-it reference file"
[[ "$(readlink "$TMP_SHARED_SKILL/.claude/skills/ship-it")" == "../../.agents/skills/ship-it" ]] \
  || fail "bad ~/.claude/skills/ship-it symlink"
[[ ! -e "$TMP_SHARED_SKILL/.pi/agent/skills/ship-it" && ! -L "$TMP_SHARED_SKILL/.pi/agent/skills/ship-it" ]] \
  || fail "shared skill ship-it should not sync to ~/.pi/agent/skills/ship-it"

echo "PASS: sync.sh tests"
