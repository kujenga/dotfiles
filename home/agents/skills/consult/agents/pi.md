# pi — multi-provider frontier models

Non-interactive read-only consultation via `pi` across `radius/`, direct vendor
APIs (`google/`, `openai/`, `anthropic/`, `xai/`, `fireworks/`), and
`openrouter/`.

## Models & Provider Precedence

Pick the first authenticated provider for the requested model per
`SKILL.md → Provider Precedence` (`radius/` → direct vendor → `openrouter/...`).
Check authenticated providers offline with `pi --offline --list-models <search>`
(lists only authenticated providers, with no network calls or secret output).

| Key | Model | `radius` (1st) | Direct (2nd) | Fallback (3rd) / Notes |
|-----|-------|----------------|--------------|------------------------|
| `neon` | Gemini 4 Neon | `radius/gemini-4-neon` | `google/gemini-4-neon` | `openrouter/google/gemini-4-neon` (943.7K max out vs 65.5K direct) |
| `carbon` | Gemini 4 Carbon | `radius/gemini-4-carbon` | `google/gemini-4-carbon` | `openrouter/google/gemini-4-carbon`; thinking tops out at `high` |
| `hydrogen` | Gemini 4 Hydrogen | `radius/gemini-4-hydrogen` | `google/gemini-4-hydrogen` | |
| `astra` | GPT-6.3 Astra | `radius/gpt-6.3-astra` | `openai/gpt-6.3-astra` | `radius/gpt-6.2-astra` also available |
| `sol` | GPT-6.2 Sol | `radius/gpt-6.2-sol` | `openai/gpt-6.2-sol` | |
| `opus` | Claude Opus 5.5 | `radius/claude-opus-5-5` | `anthropic/claude-opus-5-5` | |
| `fable` | Claude Fable 5.2 | `radius/claude-fable-5-2` | `anthropic/claude-fable-5-2` | |
| `grok` | Grok | `radius/grok-4.7` | `xai/grok-4.7` | |
| `kimi` | Kimi | `radius/kimi-k3.1-pro` | `fireworks/accounts/fireworks/routers/kimi-latest` | Fireworks `*-latest` auto-tracks releases |
| `glm` | GLM | `radius/glm-5.4` | `fireworks/accounts/fireworks/routers/glm-latest` | |
| `deepseek` | DeepSeek | `radius/deepseek-v4.1-flash` | `fireworks/accounts/fireworks/routers/deepseek-flash-latest` | |
| `qwen` | Qwen Max | — | `fireworks/accounts/fireworks/routers/qwen-max-latest` | Not currently on Radius |

Anything else in `pi --list-models` works the same way.

## Web Tools Discovery (plugin-agnostic)

Keep `--no-extensions` on every consult so unrelated local extensions don't
leak in, and enable **only** read-only web fetch and (at most one) read-only
web search source. (`-e` accepts a `.ts`/`.js` file, a package directory
printed by `pi list`, or built-in extensions like `builtin:mcp` and
`builtin:tool-search`.)

1. **Fetch:** include `-e "$HOME/.pi/agent/extensions/web-fetch.ts"` when it
   exists (or another installed read-only web-fetch extension if `web-fetch.ts`
   isn't present; don't load two fetch extensions). If neither exists and Radius
   MCP is connected below, `mcp__radius__tools_webFetch_run` may be included
   instead.
2. **Search (enable at most one so the model has zero ambiguity):** check
   `pi mcp list --json`, `pi list`, and `ls "$HOME/.pi/agent/extensions/"` and
   pick the first usable read-only search source in order:
   1. **Radius MCP (`radius` server in `pi mcp list --json`)** — preferred when
      `state === "connected"` and its tools include `tools_webSearch_run`. Omit
      `--no-mcp`, pass `-e builtin:mcp -e builtin:tool-search`, and include
      `tool_search,mcp__radius__tools_webSearch_run` in `--tools`. Because
      `--tools` contains a `mcp__*` entry, Pi strictly filters MCP to **only**
      that named tool—no other MCP tools or servers (such as billing, models,
      or write tools) are registered. (`tool_search` is required because Pi
      MCP servers default to `codemode` exposure.)
   2. **Installed read-only web search extension** (e.g. `pi-web-access`,
      Brave, Exa, Tavily, Perplexity, Kagi, DuckDuckGo, legacy
      `@earendil-works/pi-radius-web-search`, or a local `*search*.ts`) — keep
      `--no-mcp`, pass `-e <path>`, and pass
      `--tools 'read,grep,find,ls,web_fetch,*search*,*Search*'`. Verify that any
      required API key / Radius auth is configured first so the model isn't
      given a broken tool; never load browser-automation or write-capable
      extensions. If a read-only search plugin uses a tool name without
      `search` in it, append that exact tool name after checking its source.
   3. **None available** — keep `--no-mcp` and omit search
      (`--tools 'read,grep,find,ls,web_fetch'`).

## Invocation

Write the instructions and the diff to a prompt file and attach it with
`@file`. Unlike agy, this sidesteps ARG_MAX, so large diffs work.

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

# Pick $model via Provider Precedence (`pi --offline --list-models <search>`),
# e.g. radius/gemini-4-neon or google/gemini-4-neon.
model="radius/gemini-4-neon"

# Assemble only the installed, authenticated read-only web extensions / MCP search:
ext_args=()
[[ -f "$HOME/.pi/agent/extensions/web-fetch.ts" ]] && \
  ext_args+=(-e "$HOME/.pi/agent/extensions/web-fetch.ts")

# Option A: Radius MCP search (when `pi mcp list --json` shows `radius` connected with `tools_webSearch_run`):
mcp_args=(-e builtin:mcp -e builtin:tool-search)
tools_arg='read,grep,find,ls,web_fetch,tool_search,mcp__radius__tools_webSearch_run'

# Option B: Installed search extension instead of Radius MCP:
# mcp_args=(--no-mcp)
# ext_args+=(-e "$search_ext")
# tools_arg='read,grep,find,ls,web_fetch,*search*,*Search*'

# Option C: No search available (fetch only):
# mcp_args=(--no-mcp)
# tools_arg='read,grep,find,ls,web_fetch'

pi -p --model "$model" --thinking high \
  --tools "$tools_arg" \
  --no-session --no-context-files --no-extensions "${ext_args[@]}" "${mcp_args[@]}" \
  --no-skills --offline \
  @"$prompt_file" "Follow the instructions in the attached file." \
  > "$out_file" 2>&1
```

If web access is unnecessary (or the repository is untrusted — see SKILL.md
Safety), omit `ext_args` and pass `--tools read,grep,find,ls --no-extensions --no-mcp`.
If web search or fetch was specifically needed for the prompt and no matching
source is available, ask the user before proceeding without it.

### Pure self-contained Q&A (no repo or web inspection)

When the prompt is completely self-contained and needs no file reads or web
fetches, disable tools entirely:

```bash
pi -p --model "$model" --thinking high \
  --no-tools --no-session --no-context-files --no-extensions --no-skills --no-mcp --offline \
  @"$prompt_file" "Follow the instructions in the attached file." \
  > "$out_file" 2>&1
```

Then `Read` `$out_file`. Swap the first paragraph per `SKILL.md → Review Modes`,
and swap `git diff HEAD` for branch/commit scope per `SKILL.md → Scope Helpers`.

- **Isolation flags:** `--no-session --no-context-files --no-skills` keep your
  local pi setup isolated (`--no-mcp` is also passed unless using Radius MCP's
  allowlisted search tool via `--tools`); `--offline` skips startup update
  checks (model calls and web/MCP tools still go out).
- **Thinking:** `--thinking` takes `off|minimal|low|medium|high|xhigh|max`
  (`high` for standard reviews; `xhigh`/`max` for adversarial/hard design).
- **Parallel / background:** run one Bash call per model (each with its own
  `$out_file`, adding `run_in_background: true` for background) and credit each
  result to the model, e.g. `## pi: Gemini 4 Neon`.

## Error handling

| Error | Action |
|-------|--------|
| `pi: command not found` | `npm i -g @earendil-works/pi-coding-agent` |
| "No models available" / no authenticated provider for the requested model | Tell user to log in: run `pi auth login <provider>` (or `/login` in `pi`), or set that provider's API key env var. For Radius, verify status with `pi auth check --provider radius` (do **not** run `pi auth print-bearer-token --provider radius` from an agent — it prints a live OAuth token to stdout; reserve that for manual debugging in the user's own shell) |
| Radius ToS not accepted (HTTP 403 / terms error) | Stop and tell the user to accept the latest Radius Terms of Service (via the Radius dashboard or `/login radius`), then retry. Ask before switching to a direct provider |
| No web search source available (neither connected Radius MCP nor an authenticated search extension) | Pass `--no-mcp`, omit any search `-e` flag, and keep `web_fetch` (`--tools read,grep,find,ls,web_fetch`). Only stop and ask if the prompt specifically required live web search |
| Missing `web-fetch.ts` | Sync `~/.pi/agent/extensions/web-fetch.ts` (via dotfiles `sync.sh`), use another installed read-only web-fetch extension, or omit fetch if unnecessary |
| Selected provider fails at runtime (quota, region, key) | Ask the user before retrying the same model via another provider (`google/`, `openai/`, `openrouter/...`, etc.) |
| Model not found | `pi update --models` to refresh model catalogs, then `pi --offline --list-models <search>` |
| Timeout | Narrow the scope, or lower `--thinking` |
