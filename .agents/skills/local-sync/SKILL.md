---
name: local-sync
description: |
  Safely sync dotfiles between this repository (`home/`) and `$HOME` (`~`).
  Inspects diffs and git history before syncing to distinguish stale local files
  from local changes worth preserving, and supports merging/splicing in both directions.
  Use when asked to sync out, sync in, update local config from the repo, or reconcile
  differences between `home/` and `$HOME`.
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
---

# Sync: Reconcile `home/` and `$HOME`

Reconcile `home/<path>` and `$HOME/.<path>` using `./sync.sh` (`-o` copies missing files out, `-O` overwrites `$HOME` and refreshes shared agent symlinks, no flag copies `$HOME` into `home/`). Local-only files like `~/.pi/agent/auth.json` are ignored unless added to `home/`.

## Workflow

### 1. Fetch Latest Remote State

Run `git fetch` and `git status -sb` first so comparisons reflect the latest upstream `main`. If behind `origin/main`, let the user know (or `git pull --rebase` if the tree is clean and the user wants to sync against latest `main` first).

### 2. Inspect Tracked Diffs

Never run `./sync.sh -O` or `./sync.sh` blindly. Compare tracked files under `home/` against `$HOME` (avoid `diff -ru` on `$HOME/.<dir>` so local-only credentials are never read):

```bash
while IFS= read -r -d '' f; do
  rel="${f#home/}"
  [ -e "$HOME/.$rel" ] && diff -u "$HOME/.$rel" "$f" || echo "MISSING_LOCAL: $rel"
done < <(find "home" -type f -print0 | sort -z)
```

Scope `find` to `"home/<dir>"` when syncing a specific subdirectory.

### 3. Classify Each Differing File

For each differing **file**, check if `$HOME/.<path>` matches an ancestor commit in `home/<path>`'s git history byte-for-byte:

```bash
local_hash=$(git hash-object "$HOME/.<path>")
for rev in $(git rev-list HEAD -- "home/<path>"); do
  rev_hash=$(git rev-parse "$rev:home/<path>" 2>/dev/null) || continue
  if [ "$local_hash" = "$rev_hash" ]; then
    echo "EXACT MATCH at $rev: $(git log -1 --oneline "$rev")"
    break
  fi
done
```

Classify each file into one of three cases:

1. **Missing locally**: `$HOME/.<path>` does not exist.
   - **Default**: Copy out with `./sync.sh -o <path>` (or `-O` if shared agent symlinks need refreshing) and report what was synced.
2. **Older than repo (exact history match)**: `$HOME/.<path>` matches an earlier commit of `home/<path>` byte-for-byte, confirming no unique local edits.
   - **Default**: Sync out per verified file with `./sync.sh -O <path>` (pass explicit file paths, not an unclassified directory) and report what was updated.
3. **Local has unique or diverged edits**: `$HOME/.<path>` does not match any ancestor commit of `home/<path>`.
   - **Do not overwrite.** Summarize the diff and ask whether to:
     - Sync into `home/<path>` (`./sync.sh <path>`),
     - Overwrite `$HOME/.<path>` (`./sync.sh -O <path>`),
     - Splice both sides (e.g., preview a 3-way merge with `git merge-file -p` against a `mktemp` copy of the last-synced commit, or edit hunks directly), or
     - **Leave as-is** (some local drift is expected and doesn't need to be "fixed").

### 4. Privacy & Post-Sync Checks

- **Privacy**: Before syncing local changes *into* `home/`, verify the diff contains no machine-specific, personal, or private information (`AGENTS.md`).
- **Reload reminders**: Mention `/reload` if `home/pi/agent/extensions/*.ts` changed, or `source ~/.zshrc` if shell config changed.
- Do not commit or push changes unless the user asks.
