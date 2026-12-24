---
name: consult
description: "Consult external frontier models (GPT-6.2 Sol, GPT-6.3 Astra, Claude Opus 5.5, Claude Sonnet 5.5, Claude Fable 5.2, Gemini 4 Neon/Carbon/Hydrogen, Grok, Kimi, GLM, DeepSeek, Qwen) via coding-agent CLIs (Codex, Claude Code, Antigravity/agy, pi) for a second opinion, code review, or any custom question. Use when the user says consult, second opinion, external review, ask codex/claude/antigravity/agy/pi/gemini/neon/carbon/hydrogen/sol/astra/fable/opus/grok, or mentions /consult."
allowed-tools:
  - Bash
  - Read
  - Glob
  - Grep
  - AskUserQuestion
---

# Consult

Shell out to external coding-agent CLIs to get an independent perspective from a
different frontier model. The default job is a **general second opinion / code
review** of the current changes, but the user can ask any model any custom
question.

## Models

Pick the **model(s)** first, then route each model through the highest-precedence
available provider (see [Provider Precedence](#provider-precedence)). Skip
consulting whichever model you are already running as.

| Key | Model | Routes (in preference order) | Notes |
|-----|-------|------------------------------|-------|
| `sol` | GPT-6.2 Sol | `codex` → `pi` | OpenAI's everyday coding/review model (`codex` default) |
| `astra` | GPT-6.3 Astra | `pi` (`codex` has `gpt-6.2-astra`) | OpenAI's top frontier tier |
| `opus` | Claude Opus 5.5 | `claude` → `pi` | Anthropic's flagship Claude 5 series (`sonnet` for faster/cheaper Claude Sonnet 5.5) |
| `fable` | Claude Fable 5.2 | `claude` → `pi` | Anthropic's Claude Fable 5 series |
| `neon` | Gemini 4 Neon | `pi` | Google's top general tier; faster and cheaper than Carbon (`xhigh` capable) |
| `carbon` | Gemini 4 Carbon | `pi` | Slower, leads hardest reasoning (CritPt); thinking tops out at `high` |
| `hydrogen` | Gemini 4 Hydrogen | `agy` → `pi` | Google's Hydrogen tier (`agy` at `xhigh`, or via `pi`) |
| `grok` | Grok (`grok-4.7`) | `pi` | xAI frontier model |
| `kimi` | Kimi (open weights) | `pi` | `kimi-k3.1-pro` / Fireworks `kimi-latest` |
| `glm` | GLM (open weights) | `pi` | `glm-5.4` / Fireworks `glm-latest` |
| `deepseek` | DeepSeek (open weights) | `pi` | `deepseek-v4.1-flash` / Fireworks `deepseek-flash-latest` |
| `qwen` | Qwen Max (open weights) | `pi` | Fireworks `qwen-max-latest` |

Anything else in `pi --list-models` works the same way via `pi`.

## Provider Precedence

If the user explicitly names a CLI or provider (e.g. "via codex", "on pi", "via
openrouter"), honor it. Otherwise resolve the route for each requested model in
order:

1. **Dedicated vendor CLI** — when it natively serves the requested model and is
   installed and authenticated:
   - `sol` (or `gpt-6.2-astra`) → `codex`
   - `opus`, `sonnet`, `fable` → `claude` (never route Claude 5 to `agy`, which
     only exposes older Claude 4.6)
   - `hydrogen` → `agy`
2. **`pi` multi-provider CLI** — for all other models, or when routing a model
   through `pi`. Within `pi`, pick the **first authenticated provider** that
   offers the model (verify with `pi --offline --list-models <search>`):
   1. `radius/` — unified gateway when Radius is authenticated
   2. Direct vendor provider — `google/`, `openai/`, `anthropic/`, `xai/`,
      `fireworks/`
   3. Aggregator fallback — `openrouter/...` (also useful for Gemini
      Neon/Carbon when a very long answer needs OpenRouter's higher max output)

Selecting the highest-precedence *authenticated* provider upfront is normal
route resolution (so setups with or without Radius both work automatically).
Once a route is selected, if it **errors at runtime** or **no route is
authenticated** for the requested model, stop and ask before switching CLIs,
providers, or models.

## Available CLIs

| Key | CLI | Details |
|-----|-----|---------|
| `codex` | `codex` | [agents/codex.md](agents/codex.md) |
| `claude` | `claude` | [agents/claude.md](agents/claude.md) |
| `agy` | `agy` | [agents/agy.md](agents/agy.md) |
| `pi` | `pi` | [agents/pi.md](agents/pi.md) |

Each agent file documents how to invoke that CLI and its CLI-specific errors
(assuming `SKILL.md` has already been read). To add a CLI, drop a new
`agents/<key>.md` following the same shape and list it above.

## When to Use

- Getting a second opinion on code from a different model
- Reviewing uncommitted work, a branch diff, or a specific commit before a PR
- Asking another agent a focused/custom question (design, approach, a bug, etc.)
- Comparing how multiple models answer the same thing

## When NOT to Use

- No external CLI is installed / authenticated (see error table)
- You want *your own* review or answer — just answer directly
- The task requires the external agent to **modify** files. This skill is
  read-only by design; consultation, not delegation.

## Decision Flow

1. **Parse the request.** Pull out anything the user already gave: agent(s),
   scope, and a custom question/focus. Only ask about what's missing.

2. **Pick the model(s) and route.** If the user named model(s) or CLI(s) (or
   "both"/"all"), map them via [Models](#models) and resolve each route using
   [Provider Precedence](#provider-precedence).
   If they named none, ask with `AskUserQuestion` (header "Model", multiSelect,
   omitting whichever model you are already running as):
   - "GPT-6.2 Sol — `codex` (Recommended)" → `sol`
   - "Claude Opus 5.5 — `claude`" → `opus` (when host is not Claude)
   - "Gemini 4 Neon — `pi`" → `neon`
   - "GPT-6.3 Astra — `pi`" → `astra`
   - "Other model" → pick any key from the [Models](#models) table (e.g. `fable`, `carbon`, `hydrogen`, `grok`, `kimi`, `glm`, `deepseek`, `qwen`)

   Several selections → run them in parallel. Default to `sol` (`codex`) when
   the user clearly wants a review but doesn't care which model.

3. **Determine the job.**
   - **Default (no custom question):** a second-opinion review. Ask scope, mode,
     and (conditionally) project context in the same `AskUserQuestion` call if
     not already known:
     - Scope: "Uncommitted changes" (default) · "Branch diff vs main" ·
       "Specific commit"
     - Review mode: "Standard review" (default) · "Security focus" · "Adversarial
       — challenge the design" · "Custom focus" (then they name it, e.g.
       performance, error handling). See [Review Modes](#review-modes).
     - Project context — **only if** a `CLAUDE.md` or `AGENTS.md` exists in the
       repo root: "Include it (check against our standards)" · "Standard review".
       See [Project Context](#project-context).
   - **Custom question:** forward the user's question to the agent(s) verbatim,
     attaching the relevant diff/files as context. Skip the mode question (still
     offer project context if a conventions file exists and it's relevant).

   Combine all needed questions into a single `AskUserQuestion` (max 4). Detect
   answers the user already gave in their invocation (e.g. "adversarial",
   "security", "vs main", "--background") and skip those questions. If everything
   is already answered, ask nothing and run.

4. **Show the diff preview** (for review/scoped jobs) — see Scope Helpers. Stop
   if empty; exclude generated/lockfile noise if present, and warn + confirm if
   genuinely huge (>10,000 lines changed).

5. **Foreground or background?** See [Background Execution](#background-execution).
   Honor an explicit `--wait` (foreground) or `--background`. Otherwise estimate
   from the preview: a tiny diff (1–2 files) → recommend foreground; anything
   larger or unclear → recommend background. Ask with a 2-option
   `AskUserQuestion` (recommended option first). Skip this for a quick custom Q&A
   that's obviously fast.

6. **Run** the agent(s) per their `agents/<key>.md`. Set `timeout: 600000` on
   the Bash call. For several agents/models, issue all Bash calls in one response (parallel) —
   all invocations are read-only, so there's no contention. For background, pass
   `run_in_background: true` and write output to temp files (see Background
   Execution).

7. **Present results** (see Output Handling).

## Scope Helpers

```bash
# Auto-detect default branch
git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null \
  | sed 's@^refs/remotes/origin/@@' || echo main
```

| Scope | Diff command | Preview |
|-------|-------------|---------|
| Uncommitted | `git diff HEAD` + untracked files | `git diff --stat HEAD` |
| Branch diff | `git diff <branch>...HEAD` | `git diff --stat <branch>...HEAD` |
| Specific commit | `git diff <sha>~1..<sha>` | `git diff --stat <sha>~1..<sha>` |

*Note:* When read tools are enabled for a **branch diff** (`<branch>...HEAD`)
or **specific commit** review, uncommitted working-tree files may differ from
the target revision; tell the consulted model in the prompt to treat the
attached diff as authoritative for the revision under review.

Uncommitted scope **must include untracked files** — `git diff HEAD` alone
misses new files:

```bash
{
  git diff HEAD
  git ls-files --others --exclude-standard | while IFS= read -r f; do
    git diff --no-index /dev/null "$f" 2>/dev/null || true
  done
}
```

## Review Modes

Use these canonical instruction paragraphs as the first paragraph of the prompt
(Codex structured JSON mode has its own OpenAI-trained prompt in
[agents/codex.md](agents/codex.md)):

- **Standard review** (default):
  > You are reviewing a proposed code change. Report only actionable issues affecting correctness, security, performance, maintainability, or DX. Cite file and line for each. Do not modify any files; this is review-only.
- **Security focus / Custom focus:** standard review prompt plus a focus line
  (e.g. `Focus: security and auth boundaries.`).
- **Adversarial — challenge the design:**
  > You are a skeptical senior reviewer. Do not just hunt for bugs — question whether this is the right approach: interrogate the design choices, tradeoffs, and assumptions; identify where it could fail or fail to scale, hidden coupling, and simpler alternatives not taken. Cite file and line. End with a verdict on whether the approach is sound and a confidence score 0–1. Review-only; propose no edits.
- **Custom question:** replace the instruction paragraph with the user's
  question verbatim.

## Project Context

When the user opts in (and a conventions file exists), prepend it to the prompt
so the review checks against the project's standards. Read `CLAUDE.md` first,
else `AGENTS.md`, from the repo root, and insert it before the diff:

```
Project conventions and standards:
---
<contents of CLAUDE.md or AGENTS.md>
---
```

All agents support this — it's just a block in the prompt text.

## Background Execution

For anything beyond a tiny/fast job, run the consult in the background so the
user isn't blocked.

- **Foreground:** run normally; present results when the Bash call returns.
- **Background:** pass `run_in_background: true` on the Bash call and **write the
  agent's output to a temp file** (Codex already uses `-o $output_file`; for agy,
  redirect stdout: `agy --model <model> -p "$prompt" > "$out_file" 2>&1`). Tell the user it's
  running and that you'll report back when it finishes — they can keep working.
  When the background job completes you'll be re-invoked; `Read` the temp file(s)
  and present results then.
- **Several agents in background:** launch each as its own background Bash call,
  each writing to its own temp file.
- **Follow-ups:** `codex`, `claude`, and `pi` consults are ephemeral (no saved
  session), so re-run with the earlier answer and follow-up question in the
  prompt; `agy` supports native resume (`agy -c`).

## Output Handling

- **Verbatim first.** Report the agent's findings faithfully. Don't soften,
  inflate, or silently "correct" them — attribute them to the agent ("Codex
  flagged…"). You can add a short note where you disagree, clearly marked as
  your own.
- **Single agent:** present its findings, grouped by priority/severity, with
  `file:line` references and the overall verdict.
- **Multiple agents:** show each under its own header, then summarize where they
  **agree** and **diverge**.

```
## Codex (<MODEL>)
<findings>

## Claude (<MODEL>)
<findings>

## Antigravity (<MODEL>)
<findings>

## pi: Gemini 4 Neon
<findings>

**Agreement:** …   **Divergence:** …
```

## Safety

- All invocations are **read-only** (no file edits or writes — see `agents/*.md` for exact flags):
  - **Codex:** runs in an ephemeral read-only sandbox (sandboxed read-only shell/file access).
  - **Claude:** repo/design consults allow only read/search/web built-ins with no `Bash`/`Edit`/`Write`, no MCP servers, and no repo-defined `.claude/settings*.json` hooks; pure self-contained Q&A disables tools entirely.
  - **pi:** repo/design consults allow only read/search/web tools and isolate extensions/MCP to `web-fetch.ts` plus (at most one) authenticated read-only search source—either Radius MCP's `mcp__radius__tools_webSearch_run` (filtered via `--tools` so no other MCP tools register) or an installed read-only search extension (no `bash`/`edit`/`write`, no browser-automation or unrelated extensions); pure self-contained Q&A disables tools entirely.
  - **agy:** fed the diff as text so it needs no tool calls and can't edit files.
  - Never pass write-sandbox or `--dangerously-*` flags for a consult.
- **Trust boundary (read + web egress):** Read-only does not mean isolated —
  combining local file reads with unattended web tools (`WebFetch`/`web_fetch`)
  means a prompt injection in untrusted code or fetched pages could attempt to
  exfiltrate readable local files via URL parameters. Run default web-enabled
  consults only on trusted repositories; for untrusted code, drop web tools
  (`--tools read,grep,find,ls` / `--tools "Read,Grep,Glob"`) or use `--no-tools`
  / `--tools ""`.
- **Ask before falling back on error.** Initial provider selection follows
  [Provider Precedence](#provider-precedence) among authenticated routes for the
  same model. Never silently substitute a different CLI, provider, or
  older/downgraded model when the chosen route errors or no route is
  authenticated (e.g., never silently reroute a `claude` consult to `agy` or
  fall back to an older model generation). Stop, report the error, and ask the
  user for confirmation before taking any fallback path.
- Don't let a consulted agent's output drive file changes on its own — surface
  it to the user; they decide what to act on.

## Error Handling

| Error | Action |
|-------|--------|
| `codex: command not found` | Tell user: `npm i -g @openai/codex` |
| `claude: command not found` | Tell user: `npm i -g @anthropic-ai/claude-code` |
| `agy: command not found` | Tell user: install Antigravity CLI (`agy`) |
| `pi: command not found` | Tell user: `npm i -g @earendil-works/pi-coding-agent` |
| Auth / not-logged-in | Stop and tell the user to authenticate that CLI (`codex login`, `claude login`, etc.). Ask before switching CLIs or skipping |
| Model unavailable / error | Stop and ask the user for confirmation before falling back to a different model, provider, or CLI |
| Empty diff | Tell user there's nothing to review |
| Very large diff (>10,000 lines) | Warn and confirm before running (or exclude generated/lockfile noise) |
| Timeout | Inform user, suggest narrowing the scope |
| One agent of several unavailable | Run the available ones, note the skip, and ask before substituting another agent or model |

## Examples

```
User: /consult
→ ask model + scope + mode (+ project context if CLAUDE.md exists)
→ preview diff → pick foreground/background → run → present

User: consult codex on the uncommitted changes
→ agent=codex, scope=uncommitted known → ask mode (+ context) → preview
→ foreground/background → run

User: ask gemini 4 neon to challenge the design of my branch
→ agent=pi, model=neon, scope=branch, mode=adversarial → preview → run → present

User: ask agy whether this retry logic could deadlock
→ agent=agy, custom question, attach relevant diff → (likely foreground) → present verbatim

User: adversarial review of my branch vs main, in the background
→ agents=?, scope=branch, mode=adversarial, background known
→ ask agent only → preview → run with run_in_background → report when done

User: get a second opinion from both on my branch vs main, security focus
→ agents=both, scope=branch, mode=security → preview → run in parallel → compare
```
