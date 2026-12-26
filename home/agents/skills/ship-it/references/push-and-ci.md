# Push destination and PR readiness

## Resolve the destination

Identify the exact push remote and branch, including custom mappings. Check
`git remote get-url --push --all <remote>` and stop on multiple destinations or
ambiguity. Query the remote tip against the effective push endpoint when fetch
and push URLs differ.

Record the destination branch's live SHA (`remote_sha`) before local fixes.
Only a successful lookup can establish absence. Audit outgoing commits with
`git log -p --diff-merges=separate`, excluding only history confirmed present at
the destination.

With authenticated GitHub access, resolve the PR target separately from the
push repository. Check each repository with `gh repo view <repo> --json visibility`.
Only `PRIVATE` confirms private visibility; otherwise follow the public rules.
Without PR tooling, limit remote work to the authorized push.

Match PRs across all states by exact head repository and branch, including
paginated results. Stop on ambiguous matches or a closed or merged PR for this
work. Preserve existing PR metadata and draft status.

## Publish the verified commit

Reconfirm the single push endpoint, PR state and base before writing. Stop on
unexpected drift (retargeted PR, conflicts or moved remote tip — ordinary new
commits on the base branch alone are not drift). Skip the push if the destination
already has `verified_sha`. An empty lease asserts a new branch; for an existing
branch, verify fast-forward ancestry (`git merge-base --is-ancestor <remote_sha> <verified_sha>`)
unless a rewrite was authorized. Push through the named remote so tracking refs
update and `pushInsteadOf` cannot rewrite an already-resolved URL twice:

```bash
git push --no-follow-tags \
  --force-with-lease=refs/heads/<dest_branch>:<remote_sha> \
  <remote> <verified_sha>:refs/heads/<dest_branch>
```

Stop on lease rejection without refreshing or retrying. Only create a PR after
confirming the remote tip. Give `gh pr create` an explicit repo, base and head
so it cannot push implicitly.

## Check readiness

Bound the wait for CI. Verify the open PR still targets the reviewed base and
`headRefOid` equals `verified_sha`. Check for conflicts, drafts, unresolved
review threads and required approvals alongside CI. A required check can be
missing from `gh pr checks` while `mergeStateStatus` remains `BLOCKED`; never
claim merge readiness while `mergeStateStatus` is `BLOCKED` or unknown. Report
pending, failed, canceled, missing or unknown results accurately.
