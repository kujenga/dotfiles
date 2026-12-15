# Claude Code (Anthropic) — `claude`

Independent review / consultation via Anthropic's Claude Code CLI, run
non-interactively in print mode with a **strictly read-only tool allowlist**
for repo/design consults (and `--tools ""` for pure self-contained Q&A). Useful
when the host agent is a non-Claude model (e.g. `pi` on Gemini/GPT, or Codex).

- **Model:** Claude 5 series via Claude Code aliases — `opus` (default; latest
  Claude 5 Opus), `sonnet` (faster/cheaper Claude 5 Sonnet), or `fable` / a full
  Claude 5 model ID (e.g. `claude-fable-5-2`) if requested. Do **not** fall back
  to Claude 4 models (e.g. `claude-opus-4-6-thinking` on `agy`).
- **Effort:** `--effort high` for standard reviews; `--effort xhigh` for
  adversarial or hard design reviews.
- **Read-only & ephemeral:**
  - Repo/design consults: `--tools "Read,Grep,Glob,WebSearch,WebFetch" --permission-mode dontAsk --allowedTools "Read,Grep,Glob,WebSearch,WebFetch" --strict-mcp-config --setting-sources user` (no `Bash`, `Edit`, or `Write`; `dontAsk` prevents interactive permission prompts; `--strict-mcp-config` without `--mcp-config` disables configured MCP servers; `--setting-sources user` skips repository-defined `.claude/settings*.json` shell hooks).
  - Pure self-contained Q&A (no repo or web inspection needed): `--tools "" --strict-mcp-config --setting-sources user`.
  - `--no-session-persistence` avoids writing session files. Never pass
    `--dangerously-skip-permissions`.
- Set `timeout: 600000` on the Bash call.

## Invocation

Write the instructions and diff to a temp file and pipe it on stdin to
`claude -p` (avoids `ARG_MAX` limits on large diffs — and note that `--tools` is
variadic, so always pipe prompts on stdin or place `--` before a positional prompt):

### Repo / design consult (default — strictly read-only tools)

```bash
prompt_file="$(mktemp)"; out_file="$(mktemp)"
{
  printf '%s\n\n' 'You are reviewing a proposed code change. Report only actionable issues affecting correctness, security, performance, maintainability, or DX. Cite file and line for each. Do not modify any files; this is review-only.'
  # Optional project context (when the user opts in and CLAUDE.md/AGENTS.md exists):
  # printf 'Project conventions and standards:\n---\n'; cat CLAUDE.md; printf '\n---\n\n'
  printf 'Diff to review:\n---\n'
  git diff HEAD
  printf '\n---\n'
} > "$prompt_file"

claude -p --model opus --effort high \
  --tools "Read,Grep,Glob,WebSearch,WebFetch" \
  --permission-mode dontAsk \
  --allowedTools "Read,Grep,Glob,WebSearch,WebFetch" \
  --strict-mcp-config \
  --setting-sources user \
  --no-session-persistence \
  < "$prompt_file" > "$out_file" 2>&1
```

Use `--effort xhigh` for adversarial design-challenge reviews.

### Pure self-contained Q&A (no repo or web inspection)

```bash
claude -p --model opus --effort high --tools "" --strict-mcp-config --setting-sources user --no-session-persistence \
  < "$prompt_file" > "$out_file" 2>&1
```

Then `Read` `$out_file`. Swap the first paragraph depending on the job (see
SKILL.md → Review Modes):

- **Custom question** — replace it with the user's question verbatim.
- **Security / Custom focus** — append a focus line to it.
- **Adversarial** — replace it with the design-challenge instruction: *"You are a
  skeptical senior reviewer. Do not just hunt for bugs — question whether this is
  the right approach: interrogate the design choices, tradeoffs, and assumptions;
  identify where it could fail or fail to scale, hidden coupling, and simpler
  alternatives not taken. Cite file and line. End with a verdict on whether the
  approach is sound and a confidence score 0–1. Review-only; propose no edits."*

For **branch/commit** scope, replace `git diff HEAD` with the matching diff
command (see SKILL.md Scope Helpers).

- **Background:** add `run_in_background: true`, then `Read` `$out_file` when
  the job completes.

Return the output verbatim and attribute findings to Claude (`## Claude (<MODEL>)`).

## Follow-ups

`--no-session-persistence` keeps consults ephemeral, so there is nothing to
resume. For a follow-up, re-run with the earlier answer and the new question
added to the prompt file.

## Error handling

| Error | Action |
|-------|--------|
| `claude: command not found` | Tell user to install Claude Code (`npm i -g @anthropic-ai/claude-code` or https://claude.ai/code) |
| Auth / not logged in | Stop and tell user to authenticate (`claude login`). Do **not** silently reroute to `agy` (which only has older Claude 4.6 models) or another CLI — ask the user how they want to proceed |
| Nested session error (`CLAUDECODE` env var) | Only consult `claude` from a non-Claude host; if explicitly requested inside Claude Code, unset `CLAUDECODE` |
| Timeout | Narrow the diff scope, or ask the user before switching to `--model sonnet` |
