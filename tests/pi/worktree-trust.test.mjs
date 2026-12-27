import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  resolveTrustedGitBinary,
  verifyForwardDotGit,
  verifyGitdirBackPointer,
  verifyWorktreeRegistration,
} = ext;

function git(cwd, ...args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.toUpperCase().startsWith("GIT_")) {
      env[k] = v;
    }
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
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
  it("builds a minimal allowlisted git env and rejects untrusted git binaries", () => {
    const prevGitDir = process.env.GIT_DIR;
    const prevLd = process.env.LD_PRELOAD;
    const prevDyld = process.env.DYLD_INSERT_LIBRARIES;
    const prevDevDir = process.env.DEVELOPER_DIR;
    const prevPath = process.env.PATH;
    try {
      process.env.GIT_DIR = "/tmp/evil";
      process.env.LD_PRELOAD = "/tmp/evil.so";
      process.env.DYLD_INSERT_LIBRARIES = "/tmp/evil.dylib";
      process.env.DEVELOPER_DIR = "/tmp/evil-dev";

      const cleaned = cleanGitEnv("/usr/bin");
      assert.equal(cleaned.GIT_DIR, undefined);
      assert.equal(cleaned.LD_PRELOAD, undefined);
      assert.equal(cleaned.DYLD_INSERT_LIBRARIES, undefined);
      assert.equal(cleaned.DEVELOPER_DIR, undefined);
      assert.equal(cleaned.GIT_CONFIG_NOSYSTEM, "1");
      assert.equal(cleaned.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.equal(cleaned.PATH, "/usr/bin");

      assert.equal(resolveTrustedGitBinary([".", "./bin"].join(delimiter)), null);
      assert.ok(resolveTrustedGitBinary(prevPath)?.startsWith("/") || process.platform === "win32");
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevLd === undefined) delete process.env.LD_PRELOAD;
      else process.env.LD_PRELOAD = prevLd;
      if (prevDyld === undefined) delete process.env.DYLD_INSERT_LIBRARIES;
      else process.env.DYLD_INSERT_LIBRARIES = prevDyld;
      if (prevDevDir === undefined) delete process.env.DEVELOPER_DIR;
      else process.env.DEVELOPER_DIR = prevDevDir;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("skips git binaries in world-writable, group-writable, or untrustedToplevel PATH dirs", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-wt-gitbin-")));
    try {
      const writableBin = join(tempDir, "writable-bin");
      const groupBin = join(tempDir, "group-bin");
      const groupParent = join(tempDir, "group-parent");
      const nestedBin = join(groupParent, "bin");
      const wtDir = join(tempDir, "worktree");
      const wtBin = join(wtDir, "bin");
      const stickyBin = join(tempDir, "sticky-bin");
      mkdirSync(writableBin, { recursive: true });
      mkdirSync(stickyBin, { recursive: true });
      mkdirSync(groupBin, { recursive: true });
      mkdirSync(nestedBin, { recursive: true });
      mkdirSync(wtBin, { recursive: true });
      for (const dir of [writableBin, stickyBin, groupBin, nestedBin, wtBin]) {
        const fakeGit = join(dir, "git");
        writeFileSync(fakeGit, "#!/bin/sh\nexit 0\n", "utf8");
        chmodSync(fakeGit, 0o755);
      }
      chmodSync(writableBin, 0o777);
      chmodSync(stickyBin, 0o1777);
      chmodSync(groupBin, 0o775);
      chmodSync(groupParent, 0o775);

      assert.equal(resolveTrustedGitBinary([writableBin, stickyBin, groupBin, nestedBin, wtBin].join(delimiter), wtDir), null);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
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

  it("resolves main repo root from worktree and worktree subdir", () => {
    assert.equal(inspectWorktreeCandidate(worktree)?.mainRepoRoot, canonicalizePath(mainRepo));
    assert.equal(inspectWorktreeCandidate(worktreeSubdir)?.mainRepoRoot, canonicalizePath(mainRepo));
    assert.equal(inspectWorktreeCandidate(nonGitDir), null);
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

    assert.equal(inspectWorktreeCandidate(spoofedDir), null);
    assert.deepEqual(await evaluateWorktreeTrust(spoofedDir, { agentDir }), { trusted: "undecided" });
  });

  it("rejects a deleted worktree path recreated with a fake admin dir", async () => {
    writeTrust({ [mainRepo]: true });
    const staleWt = join(sandbox, "worktrees", "stale-wt");
    git(mainRepo, "worktree", "add", "-b", "stale-branch", staleWt);
    try {
      // Delete the worktree directory without pruning so `mainRepo` still has a stale registration.
      rmSync(staleWt, { recursive: true, force: true });

      const fakeAdmin = join(sandbox, "downloads", "stale-fake-admin");
      mkdirSync(staleWt, { recursive: true });
      mkdirSync(fakeAdmin, { recursive: true });
      writeFileSync(join(fakeAdmin, "HEAD"), "ref: refs/heads/main\n", "utf8");
      writeFileSync(join(fakeAdmin, "commondir"), `${join(mainRepo, ".git")}\n`, "utf8");
      writeFileSync(join(fakeAdmin, "gitdir"), `${join(staleWt, ".git")}\n`, "utf8");
      writeFileSync(join(staleWt, ".git"), `gitdir: ${fakeAdmin}\n`, "utf8");

      assert.equal(inspectWorktreeCandidate(staleWt), null);
      assert.deepEqual(await evaluateWorktreeTrust(staleWt, { agentDir }), { trusted: "undecided" });
    } finally {
      rmSync(staleWt, { recursive: true, force: true });
      git(mainRepo, "worktree", "prune");
    }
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

    const bareCandidate = inspectWorktreeCandidate(bareWorktree);
    assert.ok(bareCandidate);
    assert.equal(await verifyWorktreeRegistration(bareCandidate), false);
    assert.deepEqual(await evaluateWorktreeTrust(bareWorktree, { agentDir }), { trusted: "undecided" });
  });

  it("respects a saved denial even when accessed through a symlinked path", async () => {
    writeTrust({ [mainRepo]: true, [worktree]: false });
    const symlinkWt = join(sandbox, "wt-link");
    symlinkSync(worktree, symlinkWt);

    assert.deepEqual(await evaluateWorktreeTrust(symlinkWt, { agentDir }), { trusted: "undecided" });
  });

  it("respects a mirrored subdirectory denial in the main repo and blocks symlink/root bypasses", async () => {
    writeTrust({
      [mainRepo]: true,
      [join(mainRepo, "packages", "app")]: false,
    });

    assert.deepEqual(await evaluateWorktreeTrust(worktree, { agentDir }), { trusted: "yes" });
    assert.deepEqual(await evaluateWorktreeTrust(worktreeSubdir, { agentDir }), { trusted: "undecided" });

    // Denied mainRepo with trusted subpath must not authorize worktree or invoke listWorktrees.
    let listCalls = 0;
    writeTrust({
      [mainRepo]: false,
      [join(mainRepo, "packages", "app")]: true,
    });
    assert.deepEqual(
      await evaluateWorktreeTrust(worktreeSubdir, {
        agentDir,
        listWorktrees: async () => {
          listCalls++;
          return [];
        },
      }),
      { trusted: "undecided" },
    );
    assert.equal(listCalls, 0);

    // Symlink in mainRepo (even without parent denial) must fail closed on branch symlink-vs-dir divergence.
    const mainEscape = join(mainRepo, "escape");
    const wtEscape = join(worktree, "escape");
    symlinkSync(sandbox, mainEscape);
    mkdirSync(wtEscape, { recursive: true });
    try {
      writeTrust({ [mainRepo]: true });
      assert.deepEqual(await evaluateWorktreeTrust(wtEscape, { agentDir }), { trusted: "undecided" });
    } finally {
      rmSync(mainEscape, { force: true });
      rmSync(wtEscape, { recursive: true, force: true });
    }
  });

  it("returns undecided if main repo trust is revoked mid-evaluation", async () => {
    writeTrust({ [mainRepo]: true });

    const result = await evaluateWorktreeTrust(worktree, {
      agentDir,
      listWorktrees: async (root) => {
        writeTrust({ [mainRepo]: false });
        return [
          { path: root, bare: false, prunable: false },
          { path: worktree, bare: false, prunable: false },
        ];
      },
    });
    assert.deepEqual(result, { trusted: "undecided" });
  });

  it("returns undecided if a symlinked cwd is retargeted mid-evaluation", async () => {
    writeTrust({ [mainRepo]: true });
    const wtSub = join(worktree, "retarget-src");
    const otherDir = join(sandbox, "other-target");
    mkdirSync(wtSub, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const linkCwd = join(sandbox, "retarget-link");
    symlinkSync(wtSub, linkCwd);
    try {
      const result = await evaluateWorktreeTrust(linkCwd, {
        agentDir,
        listWorktrees: async (root) => {
          rmSync(linkCwd, { force: true });
          symlinkSync(otherDir, linkCwd);
          return [
            { path: root, bare: false, prunable: false },
            { path: worktree, bare: false, prunable: false },
          ];
        },
      });
      assert.deepEqual(result, { trusted: "undecided" });
    } finally {
      rmSync(linkCwd, { force: true });
      rmSync(wtSub, { recursive: true, force: true });
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("supports umask 002 group-writable worktree and .git while rejecting invalid back-pointers", async () => {
    const candidate = await inspectWorktreeCandidate(worktree);
    assert.ok(candidate);

    // Group-writable 0775/0664 (umask 002) should still pass forward .git check.
    chmodSync(worktree, 0o775);
    chmodSync(join(worktree, ".git"), 0o664);
    assert.equal(verifyForwardDotGit(candidate), true);

    // Negative coverage for verifyGitdirBackPointer: mismatched, empty, oversized, symlinked.
    const fakeAdminBase = join(sandbox, "fake-backptr");
    mkdirSync(fakeAdminBase, { recursive: true });

    const makeAdmin = (name) => {
      const dir = join(fakeAdminBase, name);
      mkdirSync(dir, { recursive: true });
      return { ...candidate, gitDir: dir };
    };

    const mismatch = makeAdmin("mismatch");
    writeFileSync(join(mismatch.gitDir, "gitdir"), `${join(sandbox, "other", ".git")}\n`, "utf8");
    assert.equal(verifyGitdirBackPointer(mismatch), false);

    const empty = makeAdmin("empty");
    writeFileSync(join(empty.gitDir, "gitdir"), "", "utf8");
    assert.equal(verifyGitdirBackPointer(empty), false);

    const oversized = makeAdmin("oversized");
    writeFileSync(join(oversized.gitDir, "gitdir"), "a".repeat(5000), "utf8");
    assert.equal(verifyGitdirBackPointer(oversized), false);

    const symlinked = makeAdmin("symlinked");
    symlinkSync(join(candidate.gitDir, "gitdir"), join(symlinked.gitDir, "gitdir"));
    assert.equal(verifyGitdirBackPointer(symlinked), false);
  });
});
