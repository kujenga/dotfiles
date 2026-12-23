import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadPiExtension } from "../helpers/load-pi-extension.mjs";

const ext = await loadPiExtension("home/pi/agent/extensions/goal.ts");
const {
  DEFAULT_MAX_TURNS,
  GOAL_CONTINUE_TYPE,
  GOAL_ENTRY_TYPE,
  MAX_ALLOWED_TURNS,
  createGoalExtension,
  formatFooterStatus,
  parseGoalArgs,
  reconstructGoalState,
  runVerifyCommand,
  tokenizeArgs,
} = ext;

function createHarness(options = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const entries = [];
  const sentMessages = [];
  const notifications = [];
  const statuses = [];
  let idle = true;
  let hasUI = true;

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage(content, opts) {
      sentMessages.push({ content, opts });
    },
  };

  const ctx = {
    cwd: process.cwd(),
    get hasUI() {
      return hasUI;
    },
    isIdle: () => idle,
    sessionManager: {
      getBranch: () => entries,
    },
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };

  createGoalExtension(options)(pi);

  return {
    handlers,
    tools,
    commands,
    entries,
    sentMessages,
    notifications,
    statuses,
    ctx,
    setHasUI(v) {
      hasUI = v;
    },
    setIdle(v) {
      idle = v;
    },
    async emit(eventName, event) {
      let result;
      for (const fn of handlers.get(eventName) || []) {
        result = await fn(event, ctx);
      }
      return result;
    },
    async runCommand(args) {
      const cmd = commands.get("goal");
      assert.ok(cmd, "expected /goal command to be registered");
      return cmd.handler(args, ctx);
    },
    async runTool(name, params, signal) {
      const tool = tools.get(name);
      assert.ok(tool, `expected tool ${name} to be registered`);
      return tool.execute("call-1", params, signal, () => {}, ctx);
    },
  };
}

describe("goal extension registration", () => {
  it("registers /goal command and only evidence-reporting tools", () => {
    const h = createHarness();
    assert.ok(h.commands.has("goal"));
    assert.deepEqual([...h.tools.keys()].sort(), ["goal_blocked", "goal_complete"]);
    assert.equal(h.tools.has("create_goal"), false);
    assert.equal(h.tools.has("resume_goal"), false);
  });

  it("provides autocomplete suggestions for subcommands and flags", () => {
    const h = createHarness();
    const cmd = h.commands.get("goal");
    const all = cmd.getArgumentCompletions("");
    assert.ok(Array.isArray(all) && all.length >= 6);
    const res = cmd.getArgumentCompletions("re");
    assert.deepEqual(
      res.map((r) => r.value),
      ["resume"],
    );
    assert.equal(cmd.getArgumentCompletions("zzz"), null);
  });
});

describe("argument parsing", () => {
  it("parses status, pause, clear, and resume forms", () => {
    assert.deepEqual(parseGoalArgs(""), { kind: "status" });
    assert.deepEqual(parseGoalArgs("   status  "), { kind: "status" });
    assert.deepEqual(parseGoalArgs("pause"), { kind: "pause" });
    assert.deepEqual(parseGoalArgs("clear"), { kind: "clear" });
    assert.deepEqual(parseGoalArgs("resume"), { kind: "resume" });
    assert.deepEqual(parseGoalArgs("resume 10"), { kind: "resume", addTurns: 10 });
    assert.deepEqual(parseGoalArgs("resume --turns 8"), { kind: "resume", addTurns: 8 });
    assert.deepEqual(parseGoalArgs("resume --turns=12"), { kind: "resume", addTurns: 12 });
  });

  it("parses start objectives with --turns, quoted --check, and -- terminator", () => {
    assert.deepEqual(parseGoalArgs("Fix auth bug"), {
      kind: "start",
      objective: "Fix auth bug",
      maxTurns: DEFAULT_MAX_TURNS,
      verifyCmd: undefined,
    });

    assert.deepEqual(
      parseGoalArgs('--turns 25 --check "npm test && npm run lint" Migrate auth to OAuth2'),
      {
        kind: "start",
        objective: "Migrate auth to OAuth2",
        maxTurns: 25,
        verifyCmd: "npm test && npm run lint",
      },
    );

    assert.deepEqual(
      parseGoalArgs("--turns=5 --check='./tests/run.sh' -- --turns should stay literal"),
      {
        kind: "start",
        objective: "--turns should stay literal",
        maxTurns: 5,
        verifyCmd: "./tests/run.sh",
      },
    );

    assert.deepEqual(
      parseGoalArgs(
        "Create a branch, verify it with the repo's checks, and don't break \"legacy\" paths",
      ),
      {
        kind: "start",
        objective:
          "Create a branch, verify it with the repo's checks, and don't break \"legacy\" paths",
        maxTurns: DEFAULT_MAX_TURNS,
        verifyCmd: undefined,
      },
    );

    assert.deepEqual(
      parseGoalArgs('--turns 20 --check "npm test" Fix the repo\'s parser without breaking it\'s API'),
      {
        kind: "start",
        objective: "Fix the repo's parser without breaking it's API",
        maxTurns: 20,
        verifyCmd: "npm test",
      },
    );
  });

  it("rejects malformed flags, out-of-range turns, and unterminated quotes", () => {
    assert.equal(parseGoalArgs("--unknown foo").kind, "error");
    assert.equal(parseGoalArgs("--turns 0 foo").kind, "error");
    assert.equal(parseGoalArgs(`--turns ${MAX_ALLOWED_TURNS + 1} foo`).kind, "error");
    assert.equal(parseGoalArgs('--check "" foo').kind, "error");
    assert.equal(parseGoalArgs('--check "unterminated foo').kind, "error");
    assert.equal(parseGoalArgs("--turns 5").kind, "error");
    assert.ok(tokenizeArgs('"unclosed').error);
  });
});

describe("state reconstruction", () => {
  it("replays latest custom goal-state entry and honors null clear", () => {
    const base = {
      status: "active",
      objective: "Ship feature",
      turns: 2,
      maxTurns: 10,
      startedAt: 1,
      updatedAt: 2,
    };
    assert.equal(reconstructGoalState([]), null);
    assert.deepEqual(
      reconstructGoalState([
        { type: "message", content: "ignored" },
        { type: "custom", customType: GOAL_ENTRY_TYPE, data: base },
        { type: "custom", customType: GOAL_ENTRY_TYPE, data: { ...base, status: "paused", turns: 3 } },
      ]),
      { ...base, status: "paused", turns: 3 },
    );
    assert.equal(
      reconstructGoalState([
        { type: "custom", customType: GOAL_ENTRY_TYPE, data: base },
        { type: "custom", customType: GOAL_ENTRY_TYPE, data: null },
      ]),
      null,
    );
  });
});

describe("goal outer loop and tool gating", () => {
  it("starts a goal, continues on agent_before_settle, and stops at maxTurns", async () => {
    const h = createHarness({ now: () => 1000 });
    await h.runCommand("--turns 2 Migrate API to v2");

    assert.equal(h.sentMessages.length, 1);
    assert.match(h.sentMessages[0].content, /Migrate API to v2/);
    assert.equal(h.sentMessages[0].opts, undefined);
    assert.equal(h.statuses.at(-1).text, "🎯 0/2");

    // Continuation 1
    const r1 = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(r1.continue, true);
    assert.equal(r1.entries.length, 2);
    assert.equal(r1.entries[0].customType, GOAL_ENTRY_TYPE);
    assert.equal(r1.entries[0].data.turns, 1);
    assert.equal(r1.entries[1].customType, GOAL_CONTINUE_TYPE);
    assert.equal(r1.entries[1].display, false);
    assert.equal(h.statuses.at(-1).text, "🎯 1/2");

    // Continuation 2
    const r2 = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(r2.continue, true);
    assert.equal(r2.entries[0].data.turns, 2);

    // Hit turn limit -> pauses without continuing
    const r3 = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(r3.continue, undefined);
    assert.equal(r3.entries[0].data.status, "paused");
    assert.equal(h.statuses.at(-1).text, "🎯 paused (2/2)");

    // Further settles do nothing while paused
    const r4 = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(r4, undefined);

    // Resuming adds a fresh allowance and kicks off a turn
    await h.runCommand("resume 3");
    assert.equal(h.sentMessages.length, 2);
    assert.equal(h.statuses.at(-1).text, "🎯 2/5");
  });

  it("uses followUp delivery when /goal starts while agent is busy", async () => {
    const h = createHarness();
    h.setIdle(false);
    await h.runCommand("Finish refactor");
    assert.equal(h.sentMessages.length, 1);
    assert.deepEqual(h.sentMessages[0].opts, { deliverAs: "followUp" });
  });

  it("gates goal_complete on non-empty evidence and --check command exit code", async () => {
    let checkCalls = 0;
    let shouldPass = false;
    const h = createHarness({
      runCheck: async (cmd) => {
        checkCalls++;
        assert.equal(cmd, "npm test");
        return shouldPass
          ? { ok: true, exitCode: 0, timedOut: false, aborted: false, output: "all green" }
          : { ok: false, exitCode: 1, timedOut: false, aborted: false, output: "1 failing test" };
      },
    });

    // Rejects when no goal is active
    const noGoal = await h.runTool("goal_complete", { evidence: "did it" });
    assert.equal(noGoal.isError, true);

    await h.runCommand('--check "npm test" Fix failing tests');

    // Rejects whitespace-only evidence
    const emptyEv = await h.runTool("goal_complete", { evidence: "   " });
    assert.equal(emptyEv.isError, true);
    assert.equal(checkCalls, 0);

    // Fails when --check returns non-zero -> goal stays active
    const failRes = await h.runTool("goal_complete", { evidence: "edited auth.ts" });
    assert.equal(failRes.isError, true);
    assert.equal(checkCalls, 1);
    assert.match(failRes.content[0].text, /exited with code 1/);
    assert.match(failRes.content[0].text, /1 failing test/);
    const stillActive = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(stillActive.continue, true);

    // Passes when --check returns 0 -> goal transitions to complete & loop stops
    shouldPass = true;
    const passRes = await h.runTool("goal_complete", { evidence: "fixed parser, npm test passed" });
    assert.equal(passRes.isError, undefined);
    assert.equal(checkCalls, 2);
    assert.equal(h.statuses.at(-1).text, "🎯 achieved (1/15)");
    const afterDone = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(afterDone, undefined);
  });

  it("rejects an in-flight goal_complete when a replacement goal needs its own check", async () => {
    const first = Promise.withResolvers();
    const checks = [];
    const h = createHarness({
      runCheck: async (cmd) => {
        checks.push(cmd);
        if (cmd === "npm test") await first.promise;
        return { ok: true, exitCode: 0, timedOut: false, aborted: false, output: "" };
      },
    });
    await h.runCommand('--check "npm test" Fix tests');
    const pending = h.runTool("goal_complete", { evidence: "tests passed" });
    assert.deepEqual(checks, ["npm test"]);

    h.setIdle(false);
    await h.runCommand('--check "npm run lint" Fix lint');
    first.resolve();
    assert.equal((await pending).isError, true);
    const active = reconstructGoalState(h.entries);
    assert.equal(active.objective, "Fix lint");
    assert.equal(active.status, "active");
    assert.equal(active.evidence, undefined);

    const result = await h.runTool("goal_complete", { evidence: "lint passed" });
    assert.equal(result.isError, undefined);
    assert.deepEqual(checks, ["npm test", "npm run lint"]);
    const completed = reconstructGoalState(h.entries);
    assert.equal(completed.status, "complete");
    assert.equal(completed.evidence, "lint passed");
  });

  for (const command of ["pause", "clear"]) {
    it(`rejects an in-flight goal_complete after /goal ${command}`, async () => {
      const check = Promise.withResolvers();
      const h = createHarness({ runCheck: () => check.promise });
      await h.runCommand('--check "npm test" Fix tests');
      const pending = h.runTool("goal_complete", { evidence: "tests passed" });
      await h.runCommand(command);
      check.resolve({ ok: true, exitCode: 0, timedOut: false, aborted: false, output: "" });
      assert.equal((await pending).isError, true);
      const state = reconstructGoalState(h.entries);
      if (command === "clear") assert.equal(state, null);
      else assert.equal(state.status, "paused");
    });
  }

  it("discards a failed check cleanly after /goal clear without crashing", async () => {
    const check = Promise.withResolvers();
    const h = createHarness({ runCheck: () => check.promise });
    await h.runCommand('--check "npm test" Fix tests');
    const pending = h.runTool("goal_complete", { evidence: "tests ran" });
    await h.runCommand("clear");
    check.resolve({ ok: false, exitCode: 1, timedOut: false, aborted: false, output: "failed" });
    const res = await pending;
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Goal changed during verification/);
    assert.equal(reconstructGoalState(h.entries), null);
  });

  it("handles goal_blocked, abort auto-pause, and session restore auto-pause", async () => {
    const h = createHarness();
    await h.runCommand("Deploy migration");

    // Aborting pauses active goal
    await h.emit("agent_settled", { aborted: true });
    assert.equal(h.statuses.at(-1).text, "🎯 paused (0/15)");
    assert.equal(await h.emit("agent_before_settle", { entries: [] }), undefined);

    // Resume then mark blocked
    await h.runCommand("resume");
    const blockedRes = await h.runTool("goal_blocked", { reason: "Need staging DB credentials" });
    assert.equal(blockedRes.isError, undefined);
    assert.equal(h.statuses.at(-1).text, "🎯 blocked (0/15)");
    assert.equal(await h.emit("agent_before_settle", { entries: [] }), undefined);

    // Custom/extension messages do NOT reactivate a blocked goal
    await h.emit("before_agent_start", { messageType: "custom" });
    assert.equal(h.statuses.at(-1).text, "🎯 blocked (0/15)");

    // A real user prompt automatically reactivates a blocked goal
    await h.emit("before_agent_start", { messageType: "user" });
    assert.equal(h.statuses.at(-1).text, "🎯 0/15");

    // Paused goals NEVER auto-reactivate on user prompts — require explicit /goal resume
    await h.runCommand("pause");
    assert.equal(h.statuses.at(-1).text, "🎯 paused (0/15)");
    await h.emit("before_agent_start", { messageType: "user" });
    assert.equal(h.statuses.at(-1).text, "🎯 paused (0/15)");

    // Resume, then simulate reload (stays active) vs startup/resume (auto-pauses)
    await h.runCommand("resume");
    await h.emit("session_start", { reason: "reload" });
    assert.equal(h.statuses.at(-1).text, "🎯 0/15");

    await h.emit("session_start", { reason: "resume" });
    assert.equal(h.statuses.at(-1).text, "🎯 paused (0/15)");

    // Clear resets footer to undefined
    await h.runCommand("clear");
    assert.equal(h.statuses.at(-1).text, undefined);
    assert.equal(formatFooterStatus(null), undefined);
  });

  it("yields to queued pi-worktrunk turns and stays active across worktree session moves", async () => {
    const h = createHarness();
    await h.runCommand("/ship reviewers=sol,opus rounds=5");

    // Leading /ship skill includes explicit skill-loading reminder
    assert.match(h.sentMessages[0].content, /<available_skills>/);

    // Queued worktrunk tool result yields once on agent_before_settle without pausing or bumping turns
    await h.emit("tool_result", {
      toolName: "worktrunk",
      details: { status: "queued" },
      content: [{ type: "text", text: "Queued wt switch --create feat." }],
    });
    const yielded = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(yielded, undefined);
    assert.equal(h.statuses.at(-1).text, "🎯 0/15");

    // Worktrunk session move ends with a pi-worktrunk custom_message -> resume keeps goal active
    h.entries.push({ type: "custom_message", customType: "pi-worktrunk", content: "" });
    await h.emit("session_start", { reason: "resume" });
    assert.equal(h.statuses.at(-1).text, "🎯 0/15");

    // Next normal settle continues the goal loop
    const cont = await h.emit("agent_before_settle", { entries: [] });
    assert.equal(cont.continue, true);
    assert.equal(cont.entries[0].data.turns, 1);
  });

  it("waits for agent_settled in non-interactive mode (hasUI=false) so pi -p does not abort", async () => {
    const h = createHarness();

    // Interactive TUI: command handler resolves immediately without waiting for settle
    await h.runCommand("Interactive task");
    assert.equal(h.sentMessages.length, 1);

    // Non-interactive print mode: command handler stays pending until agent_settled fires
    h.setHasUI(false);
    let settled = false;
    const pending = h.runCommand("Headless task").then(() => {
      settled = true;
    });

    await Promise.resolve();
    assert.equal(settled, false);

    await h.emit("agent_settled", { aborted: false });
    await pending;
    assert.equal(settled, true);
  });
});

describe("runVerifyCommand subprocess execution", () => {
  it("returns ok=true on exit 0 and captures failure output on non-zero exit", async () => {
    const pass = await runVerifyCommand("printf 'hello ok\\n'", process.cwd());
    assert.equal(pass.ok, true);
    assert.equal(pass.exitCode, 0);
    assert.equal(pass.output, "hello ok");

    const fail = await runVerifyCommand("printf 'boom\\n' >&2; exit 3", process.cwd());
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 3);
    assert.equal(fail.output, "boom");
  });

  it("enforces timeout and AbortSignal cleanly", async () => {
    const timed = await runVerifyCommand("sleep 5", process.cwd(), undefined, 100);
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const aborted = await runVerifyCommand("sleep 5", process.cwd(), ac.signal, 5_000);
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);
  });
});
