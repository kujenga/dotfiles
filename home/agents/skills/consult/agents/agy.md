# Antigravity (Google) — `agy`

Independent review / consultation via Google's Antigravity CLI, run
non-interactively in print mode. Use this for Google's Gemini 4 Hydrogen tier;
do **not** use `agy` as a fallback for Claude (it only exposes older Claude 4.6
models, not the Claude 5 series).

- **Model:** `gemini-4-hydrogen-xhigh`, the only Gemini 4 tier agy offers;
  Neon and Carbon go through pi. The suffix sets thinking effort
  (`-low|-medium|-high|-xhigh`). `agy models` lists what the account has; ask
  the user for confirmation before dropping `--model` or switching models if
  this one is unavailable.

- **Non-interactive flag:** `-p` / `--print` (alias `--prompt`) — runs one prompt
  and prints the response, then exits.
- **Print timeout:** defaults to `0s` (waits until completion); pass
  `--print-timeout` if you want a hard cap. Set `timeout: 600000` on the Bash
  call regardless.
- **Read-only by design here:** feed the diff/context *as text in the prompt* so
  agy needs no tool calls and can't touch files. Do **not** pass
  `--dangerously-skip-permissions`.

## Invocation

Build the full instructions + diff into the prompt and pass it as the `-p`
argument. (agy print mode takes the prompt as an argument, not stdin.)

```bash
prompt="$(
  printf '%s\n\n' 'You are reviewing a proposed code change. Report only actionable issues affecting correctness, security, performance, maintainability, or DX. Cite file and line for each. Do not modify any files; this is review-only.'
  # Optional project context (when the user opts in and CLAUDE.md/AGENTS.md exists):
  # printf 'Project conventions and standards:\n---\n'; cat CLAUDE.md; printf '\n---\n\n'
  printf 'Diff to review:\n---\n'
  git diff HEAD
  printf '\n---\n'
)"
agy --model gemini-4-hydrogen-xhigh -p "$prompt"
```

Swap the first paragraph for custom/focus/adversarial jobs per
`SKILL.md → Review Modes`, and swap `git diff HEAD` for branch/commit scope per
`SKILL.md → Scope Helpers`. Return stdout verbatim under Antigravity.

**Background:** redirect stdout to a temp file and pass `run_in_background:
true`: `agy --model gemini-4-hydrogen-xhigh -p "$prompt" > "$out_file" 2>&1`,
then `Read` `$out_file` when done.

## Caveats

- **ARG_MAX:** the diff is passed as a CLI argument, so extremely large diffs can
  fail with "Argument list too long". The skill already warns above ~2000 lines —
  narrow the scope (branch/commit/path) rather than dumping a huge diff.
- agy normally runs agentically in the cwd. We deliberately avoid that here by
  inlining the diff, so the review reflects exactly what we send and nothing on
  disk gets modified.

## Follow-ups

To continue a prior agy consultation in a later turn:

```bash
agy -c -p "<follow-up question>"          # continue most recent conversation
agy --conversation <ID> -p "<follow-up>"  # resume a specific conversation
```

## Error handling

| Error | Action |
|-------|--------|
| `agy: command not found` | Tell user to install the Antigravity CLI (`agy`) |
| Auth / not signed in | Tell user to sign in to Antigravity |
| "Argument list too long" | Narrow the diff scope (see ARG_MAX caveat) |
| Hang until print-timeout | Prompt likely triggered a tool call — ensure context is inlined as text, not requested via files |
| Timeout | Narrow the scope or raise `--print-timeout` |
