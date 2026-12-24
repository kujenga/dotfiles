import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadPiExtension } from "../helpers/load-pi-extension.mjs";

const ext = await loadPiExtension("home/pi/agent/extensions/worktree-trust.ts");
const {
  canonicalizePath,
  cleanGitEnv,
  evaluateWorktreeTrust,
  inspectWorktreeCandidate,
  parsePorcelainWorktreesZ,
  resolveMainRepoRoot,
  resolveTrustedGitBinary,
  verifyWorktreeRegistration,
} = ext;

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

describe("worktree-trust extension registration", () => {
  it("registers a project_trust handler via default export", () => {
    const handlers = [];
    ext.default({
      on(event, handler) {
        handlers.push({ event, handler });
      },
    });
    assert.equal(handlers.length, 1);
    assert.equal(handlers[0].event, "project_trust");
    assert.equal(typeof handlers[0].handler, "function");
  });
});

describe("git env and porcelain parsing helpers", () => {
  it("strips all GIT_* env vars and relative PATH entries", () => {
    const prevGitDir = process.env.GIT_DIR;
    const prevGitCfg = process.env.GIT_CONFIG_PARAMETERS;
    const prevPath = process.env.PATH;
    try {
      process.env.GIT_DIR = "/tmp/evil";
      process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=evil'";
      process.env.PATH = [".", "./bin", "/usr/bin", "/bin"].join(delimiter);

      const cleaned = cleanGitEnv();
      assert.equal(cleaned.GIT_DIR, undefined);
      assert.equal(cleaned.GIT_CONFIG_PARAMETERS, undefined);
      assert.equal(cleaned.PATH, ["/usr/bin", "/bin"].join(delimiter));
      assert.equal(resolveTrustedGitBinary([".", "./bin"].join(delimiter)), null);
      assert.ok(resolveTrustedGitBinary(prevPath)?.startsWith("/") || process.platform === "win32");
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevGitCfg === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevGitCfg;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("parses NUL-delimited worktree list --porcelain -z including bare and prunable flags", () => {
    const sample = [
      "worktree /tmp/repo",
      "HEAD 1111",
      "branch refs/heads/main",
      "",
      "worktree /tmp/repo-wt",
      "HEAD 2222",
      "branch refs/heads/feat",
      "prunable gitdir file points to non-existent location",
      "",
      "worktree /tmp/bare.git",
      "bare",
      "",
    ].join("\0");

    assert.deepEqual(parsePorcelainWorktreesZ(sample), [
      { path: canonicalizePath("/tmp/repo"), bare: false, prunable: false },
      { path: canonicalizePath("/tmp/repo-wt"), bare: false, prunable: true },
      { path: canonicalizePath("/tmp/bare.git"), bare: true, prunable: false },
    ]);
  });
});

describe("git worktree trust inheritance (integration)", () => {
  let sandbox;
  let repoParent;
  let mainRepo;
  let worktree;
  let worktreeSubdir;
  let nonGitDir;
  let agentDir;

  before(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "pi-worktree-trust-git-")));
    repoParent = join(sandbox, "projects");
    mainRepo = join(repoParent, "demo");
    worktree = join(sandbox, "worktrees", "demo-feature");
    worktreeSubdir = join(worktree, "packages", "app");
    nonGitDir = join(sandbox, "plain-dir");
    agentDir = join(sandbox, "agent");

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(join(sandbox, "worktrees"), { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    git(mainRepo, "-c", "init.defaultBranch=main", "init");
    git(mainRepo, "config", "user.email", "test@example.com");
    git(mainRepo, "config", "user.name", "Test User");
    writeFileSync(join(mainRepo, "README.md"), "# demo\n", "utf8");
    git(mainRepo, "add", "README.md");
    git(mainRepo, "commit", "-m", "init");
    git(mainRepo, "worktree", "add", "-b", "feature", worktree);
    mkdirSync(worktreeSubdir, { recursive: true });
  });

  after(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function writeTrust(entries) {
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify(entries, null, 2), "utf8");
  }

  it("resolves main repo root from worktree and worktree subdir", async () => {
    assert.equal(await resolveMainRepoRoot(worktree), canonicalizePath(mainRepo));
    assert.equal(await resolveMainRepoRoot(worktreeSubdir), canonicalizePath(mainRepo));
    assert.equal(await resolveMainRepoRoot(nonGitDir), null);
  });

  it("returns trusted: yes for a linked worktree when main repo is trusted", async () => {
    writeTrust({ [mainRepo]: true });

    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "yes" });
    assert.deepEqual(await evaluateWorktreeTrust(worktreeSubdir, { agentDir }), { trusted: "yes" });
  });

  it("returns trusted: yes when an ancestor of the main repo is trusted", async () => {
    writeTrust({ [repoParent]: true });

    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "yes" });
  });

  it("returns trusted: undecided for the main repo itself", async () => {
    writeTrust({ [mainRepo]: true });

    assert.deepEqual(await evaluateWorktreeTrust(mainRepo, { agentDir }), { trusted: "undecided" });
  });

  it("returns trusted: undecided when main repo is explicitly untrusted", async () => {
    writeTrust({ [mainRepo]: false });

    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "undecided" });
  });

  it("returns trusted: undecided when the worktree has its own explicit decision", async () => {
    writeTrust({
      [mainRepo]: true,
      [worktree]: false,
    });

    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "undecided" });
  });

  it("returns trusted: undecided when outside a git repo or trust.json is missing/invalid", async () => {
    writeTrust({ [mainRepo]: true });
    assert.deepEqual(await evaluateWorktreeTrust(nonGitDir, { agentDir }), { trusted: "undecided" });

    writeTrust({ [mainRepo]: true, [worktree]: "false" });
    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "undecided" });

    rmSync(join(agentDir, "trust.json"), { force: true });
    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "undecided" });
  });

  it("rejects a spoofed .git/commondir pointing at a trusted repo", async () => {
    writeTrust({ [mainRepo]: true });
    const spoofedDir = join(sandbox, "downloads", "spoofed");
    const fakeAdmin = join(sandbox, "downloads", "fake-admin");
    mkdirSync(spoofedDir, { recursive: true });
    mkdirSync(fakeAdmin, { recursive: true });
    writeFileSync(join(fakeAdmin, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(join(fakeAdmin, "commondir"), `${join(mainRepo, ".git")}\n`, "utf8");
    writeFileSync(join(fakeAdmin, "gitdir"), `${join(spoofedDir, ".git")}\n`, "utf8");
    writeFileSync(join(spoofedDir, ".git"), `gitdir: ${fakeAdmin}\n`, "utf8");

    assert.equal(await resolveMainRepoRoot(spoofedDir), null);
    assert.deepEqual(await evaluateWorktreeTrust(spoofedDir, { agentDir }), { trusted: "undecided" });
  });

  it("rejects a deleted worktree path recreated with a fake admin dir", async () => {
    writeTrust({ [mainRepo]: true });
    const staleWt = join(sandbox, "worktrees", "stale-wt");
    git(mainRepo, "worktree", "add", "-b", "stale-branch", staleWt);
    // Delete the worktree directory without pruning so `mainRepo` still has a stale registration.
    rmSync(staleWt, { recursive: true, force: true });

    const fakeAdmin = join(sandbox, "downloads", "stale-fake-admin");
    mkdirSync(staleWt, { recursive: true });
    mkdirSync(fakeAdmin, { recursive: true });
    writeFileSync(join(fakeAdmin, "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(join(fakeAdmin, "commondir"), `${join(mainRepo, ".git")}\n`, "utf8");
    writeFileSync(join(fakeAdmin, "gitdir"), `${join(staleWt, ".git")}\n`, "utf8");
    writeFileSync(join(staleWt, ".git"), `gitdir: ${fakeAdmin}\n`, "utf8");

    assert.equal(await resolveMainRepoRoot(staleWt), null);
    assert.deepEqual(await evaluateWorktreeTrust(staleWt, { agentDir }), { trusted: "undecided" });

    // Clean up stale worktree registration
    rmSync(staleWt, { recursive: true, force: true });
    git(mainRepo, "worktree", "prune");
  });

  it("rejects a worktree whose registration is marked prunable in worktree list", async () => {
    const candidate = await inspectWorktreeCandidate(worktree);
    assert.ok(candidate);

    const verified = await verifyWorktreeRegistration(candidate, async () => [
      { path: candidate.mainRepoRoot, bare: false, prunable: false },
      { path: candidate.toplevel, bare: false, prunable: true },
    ]);
    assert.equal(verified, false);
  });

  it("does not inherit trust for a bare repository worktree (including one named .git)", async () => {
    const bareParent = join(sandbox, "bare-host");
    const bareRepo = join(bareParent, ".git");
    const bareWorktree = join(sandbox, "worktrees", "bare-wt");
    mkdirSync(bareParent, { recursive: true });
    git(sandbox, "clone", "--bare", mainRepo, bareRepo);
    git(bareRepo, "worktree", "add", "-b", "bare-branch", bareWorktree);
    writeTrust({ [bareParent]: true, [bareRepo]: true });

    assert.equal(await resolveMainRepoRoot(bareWorktree), null);
    assert.deepEqual(await evaluateWorktreeTrust(bareWorktree, { agentDir }), { trusted: "undecided" });
  });
});
