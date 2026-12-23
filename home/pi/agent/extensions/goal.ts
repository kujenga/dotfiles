/**
 * Zero-dependency `/goal` extension for Pi.
 *
 * Pins a session objective outside conversation history and drives an outer
 * continuation loop via Pi's `agent_before_settle` boundary:
 * - State lives in custom session entries (`goal-state`), surviving compaction,
 *   `/reload`, forks, and `/tree` navigation.
 * - Never mutates `systemPrompt` (uses hidden `custom_message` entries at
 *   settled boundaries), keeping provider prompt caching intact.
 * - User owns intent: the agent cannot create or resume goals; it can only
 *   call `goal_complete` (evidence-gated, plus optional deterministic exit-0
 *   `--check` command) or `goal_blocked`.
 * - Safety defaults: bounded turn limit (`--turns`, default 15), auto-pause on
 *   session reload/resume or user abort (`Escape`). A `blocked` goal (where the
 *   agent explicitly asked for human input/approval) resumes on the user's next
 *   prompt; a `paused` goal always requires explicit `/goal resume`.
 */

import { spawn } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";

export const GOAL_ENTRY_TYPE = "goal-state";
export const GOAL_CONTINUE_TYPE = "goal-continue";
export const DEFAULT_MAX_TURNS = 15;
export const MAX_ALLOWED_TURNS = 200;
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
export const MAX_CHECK_OUTPUT_CHARS = 12_000;

export type GoalStatus = "active" | "paused" | "complete" | "blocked";

export interface GoalState {
  status: GoalStatus;
  objective: string;
  verifyCmd?: string;
  turns: number;
  maxTurns: number;
  startedAt: number;
  updatedAt: number;
  evidence?: string;
  reason?: string;
}

export interface VerifyCheckResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
}

export type VerifyRunner = (
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs?: number,
) => Promise<VerifyCheckResult>;

export interface GoalExtensionOptions {
  runCheck?: VerifyRunner;
  now?: () => number;
  checkTimeoutMs?: number;
}

export type ParsedGoalCommand =
  | { kind: "status" }
  | { kind: "pause" }
  | { kind: "clear" }
  | { kind: "resume"; addTurns?: number }
  | { kind: "start"; objective: string; maxTurns: number; verifyCmd?: string }
  | { kind: "error"; message: string };

/**
 * Read a single shell-like token starting at `start` (skipping leading spaces).
 * Used ONLY for subcommands and leading `--flag` values so prose objectives
 * containing apostrophes (e.g. "the repo's checks") or quotes are preserved verbatim.
 */
function readToken(
  input: string,
  start: number,
): { token: string; nextIndex: number; startIndex: number; error?: string } | null {
  let i = start;
  while (i < input.length && /\s/.test(input[i])) i++;
  if (i >= input.length) return null;

  const startIndex = i;
  let token = "";
  let quote: "'" | '"' | null = null;

  for (; i < input.length; i++) {
    const ch = input[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          token += next;
          i++;
        } else {
          token += ch;
        }
      } else {
        token += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) break;

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      token += input[++i];
      continue;
    }

    token += ch;
  }

  if (quote) {
    return {
      token: "",
      nextIndex: i,
      startIndex,
      error: `Unterminated ${quote} quote in /goal arguments.`,
    };
  }

  return { token, nextIndex: i, startIndex };
}

/**
 * Tokenize a flag/subcommand string with simple quote and backslash support.
 */
export function tokenizeArgs(input: string): { tokens: string[]; error?: string } {
  const tokens: string[] = [];
  let pos = 0;
  while (pos < input.length) {
    const res = readToken(input, pos);
    if (!res) break;
    if (res.error) return { tokens: [], error: res.error };
    tokens.push(res.token);
    pos = res.nextIndex;
  }
  return { tokens };
}

function parsePositiveInt(raw: string, flag: string): { value?: number; error?: string } {
  if (!/^\d+$/.test(raw)) {
    return { error: `${flag} expects a positive integer, got "${raw}".` };
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_ALLOWED_TURNS) {
    return { error: `${flag} must be between 1 and ${MAX_ALLOWED_TURNS}.` };
  }
  return { value: n };
}

export function parseGoalArgs(rawArgs: string): ParsedGoalCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: "status" };

  const lower = trimmed.toLowerCase();
  if (lower === "status") return { kind: "status" };
  if (lower === "pause") return { kind: "pause" };
  if (lower === "clear") return { kind: "clear" };

  if (lower === "resume" || /^resume\s/i.test(trimmed)) {
    const { tokens, error } = tokenizeArgs(trimmed);
    if (error) return { kind: "error", message: error };
    if (tokens.length === 1) return { kind: "resume" };
    if (tokens.length === 2 && !tokens[1].startsWith("-")) {
      const parsed = parsePositiveInt(tokens[1], "resume");
      if (parsed.error) return { kind: "error", message: parsed.error };
      return { kind: "resume", addTurns: parsed.value };
    }
    if (tokens.length === 3 && tokens[1] === "--turns") {
      const parsed = parsePositiveInt(tokens[2], "--turns");
      if (parsed.error) return { kind: "error", message: parsed.error };
      return { kind: "resume", addTurns: parsed.value };
    }
    if (tokens.length === 2 && tokens[1].startsWith("--turns=")) {
      const parsed = parsePositiveInt(tokens[1].slice("--turns=".length), "--turns");
      if (parsed.error) return { kind: "error", message: parsed.error };
      return { kind: "resume", addTurns: parsed.value };
    }
    return { kind: "error", message: "Usage: /goal resume [--turns N]" };
  }

  let maxTurns = DEFAULT_MAX_TURNS;
  let verifyCmd: string | undefined;
  let pos = 0;

  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++;
    if (pos >= trimmed.length) break;

    // Only parse leading `--...` flags; everything after them is verbatim prose.
    if (!trimmed.startsWith("--", pos)) break;

    const flagRes = readToken(trimmed, pos);
    if (!flagRes) break;
    if (flagRes.error) return { kind: "error", message: flagRes.error };

    const tok = flagRes.token;
    pos = flagRes.nextIndex;

    if (tok === "--") {
      break;
    }

    if (tok === "--turns") {
      const valRes = readToken(trimmed, pos);
      if (!valRes) return { kind: "error", message: "Missing value for --turns." };
      if (valRes.error) return { kind: "error", message: valRes.error };
      const parsed = parsePositiveInt(valRes.token, "--turns");
      if (parsed.error) return { kind: "error", message: parsed.error };
      maxTurns = parsed.value!;
      pos = valRes.nextIndex;
      continue;
    }

    if (tok.startsWith("--turns=")) {
      const parsed = parsePositiveInt(tok.slice("--turns=".length), "--turns");
      if (parsed.error) return { kind: "error", message: parsed.error };
      maxTurns = parsed.value!;
      continue;
    }

    if (tok === "--check") {
      const valRes = readToken(trimmed, pos);
      if (!valRes) return { kind: "error", message: "Missing value for --check." };
      if (valRes.error) return { kind: "error", message: valRes.error };
      const cmd = valRes.token.trim();
      if (!cmd) return { kind: "error", message: "--check command cannot be empty." };
      verifyCmd = cmd;
      pos = valRes.nextIndex;
      continue;
    }

    if (tok.startsWith("--check=")) {
      const cmd = tok.slice("--check=".length).trim();
      if (!cmd) return { kind: "error", message: "--check command cannot be empty." };
      verifyCmd = cmd;
      continue;
    }

    return {
      kind: "error",
      message: `Unknown flag "${tok}". Supported flags: --turns <N>, --check "<cmd>".`,
    };
  }

  const objective = trimmed.slice(pos).trim();
  if (!objective) {
    return {
      kind: "error",
      message: 'Usage: /goal [--turns N] [--check "<cmd>"] <objective>',
    };
  }

  return { kind: "start", objective, maxTurns, verifyCmd };
}

function isValidGoalState(data: unknown): data is GoalState {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  const validStatus =
    d.status === "active" ||
    d.status === "paused" ||
    d.status === "complete" ||
    d.status === "blocked";
  return (
    validStatus &&
    typeof d.objective === "string" &&
    typeof d.turns === "number" &&
    typeof d.maxTurns === "number" &&
    typeof d.startedAt === "number" &&
    typeof d.updatedAt === "number"
  );
}

/**
 * Reconstruct the latest GoalState on the current session branch.
 */
export function reconstructGoalState(
  entries: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>,
): GoalState | null {
  let state: GoalState | null = null;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === GOAL_ENTRY_TYPE) {
      if (entry.data === null) {
        state = null;
      } else if (isValidGoalState(entry.data)) {
        state = { ...entry.data };
      }
    }
  }
  return state;
}

export function formatFooterStatus(state: GoalState | null): string | undefined {
  if (!state) return undefined;
  switch (state.status) {
    case "active":
      return `🎯 ${state.turns}/${state.maxTurns}`;
    case "paused":
      return `🎯 paused (${state.turns}/${state.maxTurns})`;
    case "blocked":
      return `🎯 blocked (${state.turns}/${state.maxTurns})`;
    case "complete":
      return `🎯 achieved (${state.turns}/${state.maxTurns})`;
  }
}

export function formatGoalSummary(state: GoalState | null): string {
  if (!state) {
    return 'No active goal. Start one with: /goal [--turns N] [--check "<cmd>"] <objective>';
  }
  const lines = [
    `Goal [${state.status}] (${state.turns}/${state.maxTurns} continuations)`,
    `Objective: ${state.objective}`,
  ];
  if (state.verifyCmd) lines.push(`Check: ${state.verifyCmd}`);
  if (state.reason) lines.push(`Reason: ${state.reason}`);
  if (state.evidence) lines.push(`Evidence: ${state.evidence}`);
  return lines.join("\n");
}

const GOAL_INSTRUCTIONS =
  "Work autonomously. Call `goal_blocked` when you need human input or approval. Call `goal_complete` with concrete evidence only once the objective is met.";

function buildInitialPrompt(state: GoalState): string {
  const parts = [
    `Goal objective (max ${state.maxTurns} outer continuations):`,
    state.objective,
  ];
  if (state.verifyCmd) {
    parts.push(`Required verification check (enforced by goal_complete): \`${state.verifyCmd}\``);
  }
  if (/^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(state.objective)) {
    parts.push(
      "Note: /goal does not auto-expand leading slash skills — read the skill's SKILL.md from <available_skills> before executing it.",
    );
  }
  parts.push(GOAL_INSTRUCTIONS);
  return parts.join("\n\n");
}

function buildContinuationPrompt(state: GoalState): string {
  const parts = [
    `Goal still active (continuation ${state.turns}/${state.maxTurns}):`,
    state.objective,
  ];
  if (state.verifyCmd) {
    parts.push(`Required verification check: \`${state.verifyCmd}\``);
  }
  parts.push(GOAL_INSTRUCTIONS);
  return parts.join("\n\n");
}

function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 60) / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n\n... [${omitted} chars omitted] ...\n\n${text.slice(-half)}`;
}

/**
 * Run the user-configured `--check` verification command in a bounded subprocess.
 * Uses a detached process group on POSIX so timeouts/aborts clean up child processes.
 */
export function runVerifyCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
): Promise<VerifyCheckResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, exitCode: null, timedOut: false, aborted: true, output: "Aborted." });
      return;
    }

    const useProcessGroup = process.platform !== "win32";
    const child = spawn("/bin/sh", ["-lc", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
    });

    const chunks: string[] = [];
    let totalChars = 0;
    const captureCap = MAX_CHECK_OUTPUT_CHARS * 4;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killTree = () => {
      if (child.pid == null) return;
      try {
        if (useProcessGroup) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Process already exited.
      }
      setTimeout(() => {
        if (settled || child.pid == null) return;
        try {
          if (useProcessGroup) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Process already exited.
        }
      }, 2_000).unref();
    };

    const append = (buf: Buffer) => {
      if (totalChars >= captureCap) return;
      const str = buf.toString("utf8");
      chunks.push(str);
      totalChars += str.length;
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null, extraError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const rawOutput = (chunks.join("") + (extraError ? `\n${extraError}` : "")).trim();
      const output = truncateOutput(rawOutput, MAX_CHECK_OUTPUT_CHARS);
      resolve({
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        timedOut,
        aborted,
        output,
      });
    };

    child.on("error", (err) => finish(null, `Failed to spawn check command: ${err.message}`));
    child.on("close", (code) => finish(code));
  });
}

const GoalCompleteParams = Type.Object({
  evidence: Type.String({
    minLength: 1,
    description:
      "Concrete verification evidence proving the objective is met (commands run, observed results, files changed).",
  }),
});

const GoalBlockedParams = Type.Object({
  reason: Type.String({
    minLength: 1,
    description:
      "Clear explanation of the blocker and what decision or input is needed from the user.",
  }),
});

const SUBCOMMAND_COMPLETIONS: AutocompleteItem[] = [
  { value: "status", label: "status — show current goal" },
  { value: "pause", label: "pause — pause automatic continuation" },
  { value: "resume", label: "resume — resume a paused/blocked goal" },
  { value: "clear", label: "clear — remove the current goal" },
  { value: "--turns ", label: "--turns <N> — max outer continuations" },
  { value: '--check ""', label: '--check "<cmd>" — exit-0 verification command' },
];

export function createGoalExtension(options: GoalExtensionOptions = {}) {
  const runCheck = options.runCheck ?? runVerifyCommand;
  const now = options.now ?? (() => Date.now());
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  return function goalExtension(pi: ExtensionAPI) {
    let state: GoalState | null = null;
    // Set when another extension (e.g. pi-worktrunk) queues post-turn work that
    // awaits ctx.waitForIdle(); lets one settle boundary go idle without pausing.
    let yieldForQueuedWork = false;
    // In non-interactive modes (`pi -p "/goal ..."`), resolve once `agent_settled`
    // fires so the command handler keeps Pi alive until the goal loop settles.
    let pendingHeadlessSettle: (() => void) | null = null;

    const releaseHeadlessWaiter = () => {
      if (pendingHeadlessSettle) {
        const done = pendingHeadlessSettle;
        pendingHeadlessSettle = null;
        done();
      }
    };

    const syncFooter = (ctx: Pick<ExtensionContext, "ui">) => {
      ctx.ui.setStatus("goal", formatFooterStatus(state));
    };

    const persistState = (next: GoalState | null, ctx?: Pick<ExtensionContext, "ui">) => {
      state = next;
      pi.appendEntry(GOAL_ENTRY_TYPE, next);
      if (ctx) syncFooter(ctx);
    };

    const restoreFromBranch = (ctx: ExtensionContext, autoPauseActive: boolean) => {
      yieldForQueuedWork = false;
      const branch = ctx.sessionManager.getBranch();
      const restored = reconstructGoalState(branch);
      const lastEntry = branch.length > 0 ? branch[branch.length - 1] : undefined;
      const isWorktreeMove =
        lastEntry?.type === "custom_message" &&
        (lastEntry as { customType?: string }).customType === "pi-worktrunk";

      if (restored && restored.status === "active" && autoPauseActive && !isWorktreeMove) {
        const paused: GoalState = {
          ...restored,
          status: "paused",
          reason: "auto-paused on session restore",
          updatedAt: now(),
        };
        persistState(paused, ctx);
        ctx.ui.notify("Active goal was paused on restore. Run /goal resume to continue.", "info");
        return;
      }
      state = restored;
      syncFooter(ctx);
    };

    pi.on("session_start", async (event, ctx) => {
      const shouldAutoPause = event.reason === "startup" || event.reason === "resume";
      restoreFromBranch(ctx, shouldAutoPause);
    });

    pi.on("session_tree", async (_event, ctx) => {
      restoreFromBranch(ctx, true);
    });

    pi.on("session_shutdown", async () => {
      releaseHeadlessWaiter();
    });

    // Yield once when pi-worktrunk queues a post-turn worktree command so Pi can
    // reach idle and execute it instead of deadlocking ctx.waitForIdle().
    pi.on("tool_result", async (event) => {
      if (event.toolName === "worktrunk") {
        const details = event.details as { status?: unknown } | undefined;
        const firstText = event.content?.find((c) => c.type === "text")?.text ?? "";
        if (details?.status === "queued" || /^Queued wt\b/.test(firstText)) {
          yieldForQueuedWork = true;
        }
      }
    });

    // A reply resumes a blocked goal. Paused goals require explicit `/goal resume`.
    pi.on("before_agent_start", async (event, ctx) => {
      yieldForQueuedWork = false;
      if (state?.status === "blocked" && event.messageType === "user") {
        const resumed: GoalState = {
          ...state,
          status: "active",
          reason: undefined,
          updatedAt: now(),
        };
        persistState(resumed, ctx);
      }
    });

    pi.on("agent_before_settle", async (event, ctx) => {
      if (!state || state.status !== "active") return;
      if (yieldForQueuedWork) {
        yieldForQueuedWork = false;
        return;
      }

      if (state.turns >= state.maxTurns) {
        const paused: GoalState = {
          ...state,
          status: "paused",
          reason: `reached turn limit (${state.maxTurns})`,
          updatedAt: now(),
        };
        state = paused;
        syncFooter(ctx);
        ctx.ui.notify(
          `Goal paused after ${paused.turns}/${paused.maxTurns} continuations. Run /goal resume to add turns and continue.`,
          "warning",
        );
        return {
          entries: [
            ...event.entries,
            { type: "custom" as const, customType: GOAL_ENTRY_TYPE, data: paused },
          ],
        };
      }

      const next: GoalState = {
        ...state,
        turns: state.turns + 1,
        updatedAt: now(),
      };
      state = next;
      syncFooter(ctx);

      return {
        entries: [
          ...event.entries,
          { type: "custom" as const, customType: GOAL_ENTRY_TYPE, data: next },
          {
            type: "custom_message" as const,
            customType: GOAL_CONTINUE_TYPE,
            content: buildContinuationPrompt(next),
            display: false,
          },
        ],
        continue: true,
      };
    });

    pi.on("agent_settled", async (event, ctx) => {
      if (event.aborted && state?.status === "active") {
        const paused: GoalState = {
          ...state,
          status: "paused",
          reason: "aborted by user",
          updatedAt: now(),
        };
        persistState(paused, ctx);
        ctx.ui.notify("Goal paused after abort. Run /goal resume to continue.", "info");
      }
      releaseHeadlessWaiter();
    });

    pi.registerTool({
      name: "goal_complete",
      label: "goal_complete",
      description:
        "Mark the active /goal objective complete. Requires concrete verification evidence; if the user configured a --check command, this tool runs it and requires exit code 0.",
      parameters: GoalCompleteParams,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (!state || state.status !== "active") {
          return {
            isError: true,
            content: [{ type: "text", text: "No active goal to complete." }],
            details: {},
          };
        }

        const evidence = params.evidence.trim();
        if (!evidence) {
          return {
            isError: true,
            content: [{ type: "text", text: "Evidence must be non-empty." }],
            details: {},
          };
        }

        if (state.verifyCmd) {
          // Goal transitions replace the state object, even when the objective is unchanged.
          const checkedState = state;
          const check = await runCheck(state.verifyCmd, ctx.cwd, signal, checkTimeoutMs);
          if (state !== checkedState) {
            return {
              isError: true,
              content: [{ type: "text", text: "Goal changed during verification. Discarded the check result." }],
              details: {},
            };
          }
          if (!check.ok) {
            const statusDesc = check.aborted
              ? "aborted"
              : check.timedOut
                ? `timed out after ${Math.round(checkTimeoutMs / 1000)}s`
                : `exited with code ${check.exitCode ?? "unknown"}`;
            const body = check.output ? `\n\nOutput:\n${check.output}` : "";
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Verification check failed (\`${state.verifyCmd}\` ${statusDesc}). Goal remains active — fix the failure before calling goal_complete again.${body}`,
                },
              ],
              details: { verifyCmd: state.verifyCmd, exitCode: check.exitCode },
            };
          }
        }

        const completed: GoalState = {
          ...state,
          status: "complete",
          evidence,
          reason: undefined,
          updatedAt: now(),
        };
        persistState(completed, ctx);

        return {
          content: [
            {
              type: "text",
              text:
                `Goal marked complete (${completed.turns}/${completed.maxTurns} continuations).` +
                (completed.verifyCmd ? ` Check passed: \`${completed.verifyCmd}\`.` : ""),
            },
          ],
          details: { status: completed.status, turns: completed.turns },
        };
      },
    });

    pi.registerTool({
      name: "goal_blocked",
      label: "goal_blocked",
      description:
        "Pause the active /goal objective and return control to the user when blocked on an external constraint, missing decision, or unrecoverable failure.",
      parameters: GoalBlockedParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        if (!state || state.status !== "active") {
          return {
            isError: true,
            content: [{ type: "text", text: "No active goal to mark blocked." }],
            details: {},
          };
        }

        const reason = params.reason.trim();
        if (!reason) {
          return {
            isError: true,
            content: [{ type: "text", text: "Blocker reason must be non-empty." }],
            details: {},
          };
        }

        const blocked: GoalState = {
          ...state,
          status: "blocked",
          reason,
          updatedAt: now(),
        };
        persistState(blocked, ctx);
        ctx.ui.notify(`Goal blocked: ${reason}`, "warning");

        return {
          content: [{ type: "text", text: `Goal paused as blocked: ${reason}` }],
          details: { status: blocked.status, reason },
        };
      },
    });

    const dispatchGoalPrompt = async (
      prompt: string,
      ctx: { hasUI?: boolean; isIdle: () => boolean },
    ) => {
      // In non-interactive modes (`pi -p "/goal ..."`), `pi.sendUserMessage`
      // is fire-and-forget and `_preparePrompt` runs asynchronously before
      // `isIdle()` turns false, so awaiting `ctx.waitForIdle()` races. Wait
      // directly for `agent_settled` instead.
      const waitForSettle = !ctx.hasUI
        ? new Promise<void>((resolve) => {
            releaseHeadlessWaiter();
            pendingHeadlessSettle = resolve;
          })
        : null;

      if (ctx.isIdle()) {
        pi.sendUserMessage(prompt);
      } else {
        pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      }

      if (waitForSettle) {
        await waitForSettle;
      }
    };

    pi.registerCommand("goal", {
      description: 'Pin a session goal: /goal [--turns N] [--check "<cmd>"] <objective> | status | pause | resume | clear',
      getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
        const lower = prefix.trimStart().toLowerCase();
        const matches = SUBCOMMAND_COMPLETIONS.filter((item) =>
          item.value.toLowerCase().startsWith(lower),
        );
        return matches.length > 0 ? matches : null;
      },
      async handler(args, ctx) {
        const parsed = parseGoalArgs(args);

        switch (parsed.kind) {
          case "error":
            ctx.ui.notify(parsed.message, "error");
            return;

          case "status":
            ctx.ui.notify(formatGoalSummary(state), "info");
            return;

          case "pause": {
            if (!state || state.status !== "active") {
              ctx.ui.notify("No active goal to pause.", "info");
              return;
            }
            persistState(
              { ...state, status: "paused", reason: "paused by user", updatedAt: now() },
              ctx,
            );
            ctx.ui.notify("Goal paused. Run /goal resume to continue.", "info");
            return;
          }

          case "clear": {
            if (!state) {
              ctx.ui.notify("No goal to clear.", "info");
              return;
            }
            persistState(null, ctx);
            ctx.ui.notify("Goal cleared.", "info");
            return;
          }

          case "resume": {
            if (!state) {
              ctx.ui.notify("No goal to resume. Start one with /goal <objective>.", "warning");
              return;
            }
            if (state.status === "complete") {
              ctx.ui.notify("Goal is already complete. Start a new one with /goal <objective>.", "info");
              return;
            }
            if (state.status === "active" && parsed.addTurns === undefined) {
              ctx.ui.notify(formatGoalSummary(state), "info");
              return;
            }
            let maxTurns = state.maxTurns;
            if (parsed.addTurns !== undefined) {
              maxTurns = Math.min(MAX_ALLOWED_TURNS, state.turns + parsed.addTurns);
            } else if (state.turns >= state.maxTurns) {
              maxTurns = Math.min(MAX_ALLOWED_TURNS, state.turns + DEFAULT_MAX_TURNS);
            }
            if (maxTurns <= state.turns) {
              ctx.ui.notify(
                `Goal reached the safety cap (${MAX_ALLOWED_TURNS} continuations). Start a fresh /goal to continue.`,
                "warning",
              );
              return;
            }
            const wasActive = state.status === "active";
            const resumed: GoalState = {
              ...state,
              status: "active",
              maxTurns,
              reason: undefined,
              updatedAt: now(),
            };
            persistState(resumed, ctx);
            if (wasActive) {
              ctx.ui.notify(`Updated turn limit to ${resumed.maxTurns}.`, "info");
              return;
            }
            const prompt = buildContinuationPrompt(resumed);
            await dispatchGoalPrompt(prompt, ctx);
            return;
          }

          case "start": {
            const ts = now();
            const started: GoalState = {
              status: "active",
              objective: parsed.objective,
              verifyCmd: parsed.verifyCmd,
              turns: 0,
              maxTurns: parsed.maxTurns,
              startedAt: ts,
              updatedAt: ts,
            };
            persistState(started, ctx);
            const prompt = buildInitialPrompt(started);
            await dispatchGoalPrompt(prompt, ctx);
            return;
          }
        }
      },
    });
  };
}

export default createGoalExtension();
