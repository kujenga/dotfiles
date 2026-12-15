# pi — multi-provider frontier models

`pi` is a provider-agnostic coding agent, so one CLI reaches frontier models
from many vendors — with `radius` as the unified first-class provider (plus
direct `google/`, `openai/`, `xai/`, `fireworks/`, and `openrouter/` routes).
For repo/design consults, run it non-interactively with a **strictly read-only
tool allowlist** (`read,grep,find,ls,radius_web_search,web_fetch`, no
`bash`/`edit`/`write`). Reserve `--no-tools` for pure self-contained Q&A that
needs neither repo inspection nor web lookups.

## Models

Pass these as `--model <provider>/<id>`. `pi --list-models <search>` shows what
the logged-in providers offer. Prefer `radius/` when authenticated with Radius
(unified billing + `radius_web_search`); direct vendor routes are listed as
alternatives.

| Key | Model | `--model` | Notes |
|-----|-------|-----------|-------|
| `neon` | Gemini 4 Neon | `radius/gemini-4-neon` | Default for pi: tops Carbon on the Artificial Analysis index at `xhigh`, faster and cheaper per task. Direct: `google/gemini-4-neon`. Fallback: `openrouter/google/gemini-4-neon` (higher max output, 943.7K vs 65.5K, for very long answers) |
| `carbon` | Gemini 4 Carbon | `radius/gemini-4-carbon` | Slower, leads on the hardest reasoning (CritPt). Thinking tops out at `high`. Direct: `google/gemini-4-carbon` (same OpenRouter fallback pattern) |
| `astra` | GPT-6.3 Astra | `radius/gpt-6.3-astra` | OpenAI's top frontier tier (`radius/gpt-6.2-astra` also available). Direct: `openai/gpt-6.3-astra`. Codex covers the everyday `-sol` models |
| `fable` | Claude Fable 5.2 | `radius/claude-fable-5-2` | Anthropic's Claude Fable via Radius (use dedicated `claude` CLI when you want native Claude Code) |
| `grok` | Grok | `radius/grok-4.7` | Direct: `xai/grok-4.7` |
| `kimi` | Kimi (open weights) | `radius/kimi-k3.1-pro` | Direct: `fireworks/accounts/fireworks/routers/kimi-latest` |
| `glm` | GLM (open weights) | `radius/glm-5.4` | Direct: `fireworks/accounts/fireworks/routers/glm-latest` |
| `deepseek` | DeepSeek (open weights) | `radius/deepseek-v4.1-flash` | Direct: `fireworks/accounts/fireworks/routers/deepseek-flash-latest` |
| `qwen` | Qwen Max (open weights) | `fireworks/accounts/fireworks/routers/qwen-max-latest` | Fireworks `*-latest` router (not currently on Radius) |

Anything else in `pi --list-models` works the same way (`radius/...` and
`openrouter/...` cover most vendors). Skip consulting whichever model you are
already running as.

## Invocation

Write the instructions and the diff to a prompt file and attach it with
`@file`. Unlike agy, this sidesteps ARG_MAX, so large diffs work.

### Repo / design consult (default — strictly read-only tools)

Allow read-only repo inspection (`read,grep,find,ls`) plus read-only web lookup
(`radius_web_search,web_fetch`) while keeping all other local extensions out via
`--no-extensions` + explicit `-e` paths:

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

pi -p --model radius/gemini-4-neon --thinking high \
  --tools read,grep,find,ls,radius_web_search,web_fetch \
  --no-session --no-context-files --no-extensions \
  -e "$HOME/.pi/agent/npm/node_modules/@earendil-works/pi-radius-web-search/index.ts" \
  -e "$HOME/.pi/agent/extensions/web-fetch.ts" \
  --no-skills --no-mcp --offline \
  @"$prompt_file" "Follow the instructions in the attached file." \
  > "$out_file" 2>&1
```

If web access is unnecessary for the prompt, you may drop the web tools and `-e`
flags and pass `--tools read,grep,find,ls --no-extensions`. If web access was
expected but `@earendil-works/pi-radius-web-search` or `web-fetch.ts` is missing
on the machine, ask the user before dropping web tools (see Error handling).

### Pure self-contained Q&A (no repo or web inspection)

When the prompt is completely self-contained and needs no file reads or web
fetches, disable tools entirely:

```bash
pi -p --model radius/gemini-4-neon --thinking high \
  --no-tools --no-session --no-context-files --no-extensions --no-skills --no-mcp --offline \
  @"$prompt_file" "Follow the instructions in the attached file." \
  > "$out_file" 2>&1
```

Then `Read` `$out_file`. Swap the first paragraph depending on the job, as in
[agy.md](agy.md): the user's question verbatim for a custom question, plus a
focus line for security/custom focus, or the adversarial design-challenge
instruction. For branch/commit scope, use the matching diff command (see
SKILL.md → Scope Helpers).

- **Flags:** `--tools read,grep,find,ls,radius_web_search,web_fetch` enforces a
  strictly read-only allowlist (no `bash`, `edit`, or `write`). `--no-extensions`
  combined with explicit `-e` paths loads only the read-only web search and
  `web_fetch` extensions so unrelated local extensions don't leak in. The other
  `--no-*` flags keep your local pi setup (AGENTS.md/CLAUDE.md, skills, MCP
  servers) isolated. `--offline` skips startup update checks; model calls and
  web tools still go out.
- **Thinking:** `--thinking` takes `off|minimal|low|medium|high|xhigh|max`.
  Use `high` for reviews and `xhigh`/`max` for adversarial or hard design
  questions.
- **Several models:** run one Bash call per model in the same response
  (parallel), each writing its own `$out_file`, and title each result with
  its model, e.g. `## pi: Gemini 4 Neon`.
- **Background:** add `run_in_background: true`, then `Read` `$out_file` when
  the job completes.

Return the output verbatim and credit it to the model, not to "pi".

## Follow-ups

`--no-session` keeps consults ephemeral, so there is nothing to resume. For a
follow-up, re-run with the earlier answer and the new question added to the
prompt file.

## Error handling

| Error | Action |
|-------|--------|
| `pi: command not found` | `npm i -g @earendil-works/pi-coding-agent` |
| "No models available" / auth error for a provider | Tell user to log in: run `pi auth login <provider>` (or `/login` in `pi`), or set that provider's API key env var. For Radius, verify status with `pi auth check --provider radius` (do **not** run `pi auth print-bearer-token --provider radius` from an agent — it prints a live OAuth token to stdout; reserve that for manual debugging in the user's own shell) |
| Radius ToS not accepted (HTTP 403 / terms error) | Stop and tell the user to accept the latest Radius Terms of Service (via the Radius dashboard or `/login radius`), then retry. Ask before switching to a direct provider |
| Missing web search / fetch extension path | Verify `~/.pi/agent/extensions/web-fetch.ts` (via dotfiles `sync.sh`) and `pi install npm:@earendil-works/pi-radius-web-search`, or ask before dropping web tools to `--tools read,grep,find,ls` |
| Model fails on `radius/` or `google/` (quota, region, key) | Ask the user before retrying the same model via a direct provider (`google/`, `openai/`, etc.) or `openrouter/...` |
| Model not found | `pi update --models` to refresh model catalogs, then `pi --list-models <search>` |
| Timeout | Narrow the scope, or lower `--thinking` |
