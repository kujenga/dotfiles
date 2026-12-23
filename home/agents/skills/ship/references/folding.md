# Folding fixes into linear history

For each fold, record the current tip (`before`) and the intended tree
(`git write-tree`). Only rewrite your own unmerged commits in `<mb>..<before>`.
Amend directly for a tip-only fix. Otherwise create all fixups before rebasing
so their targets stay stable.

Use `git commit --fixup=<sha>` for each group of related changes (never pass `-m`
with `--fixup=amend:<sha>`). If using `git-absorb`, pass `--base <mb>` with
`absorb.forceAuthor=false`, preview with `--dry-run --verbose` before applying,
and handle unmatched hunks manually. Stop if duplicate subjects make autosquash
ambiguous.

Plain fixups discard their messages. When a surviving commit needs an attribution
trailer, a reword fixup can supply it without opening an editor.

```bash
GIT_EDITOR='git interpret-trailers --in-place --trailer "Assisted-by: <Harness>:<model>"' \
  git commit --fixup=reword:<sha>
```

Autosquash once without moving other branches or stashing unrelated work.

```bash
GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash --no-update-refs --no-autostash <mb>
```

On conflict, abort only the rebase you started. Preserve the fixes and report
where work stopped. If the state is unclear, leave it untouched.

Verify a clean checkout, the intended tree at HEAD and no leftover
`fixup!`/`squash!`/`amend!` commits. Inspect `git range-diff <mb> <before> HEAD`
for misplaced changes and check the surviving messages against `/commit`. Run any
required hooks that absorb or rebase skipped.
