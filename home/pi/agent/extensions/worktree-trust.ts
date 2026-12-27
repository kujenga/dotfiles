/**
 * Inherit Pi project trust for linked git worktrees from their main repository.
 *
 * When switching into a sibling git worktree (e.g. via Worktrunk), Pi normally
 * prompts for project trust again if the repo has `.pi/` or `.agents/skills/`
 * resources, because sibling worktrees are not descendants of the main checkout
 * in `~/.pi/agent/trust.json`.
 *
 * This user/global extension handles `project_trust` without spawning any
 * subprocess in the untrusted `cwd`:
 * - Walks up from canonical `cwd` to the nearest `.git` regular file (`O_NOFOLLOW | O_NONBLOCK`).
 * - Verifies `gitdir:` points into `<mainRepo>/.git/worktrees/<id>` and that
 *   `<admin>/gitdir` points back to `<toplevel>/.git`.
 * - Checks `ProjectTrustStore` for `cwd` (respecting any saved decision) and
 *   for `<mainRepo>/<relative-subpath>` (so both main-repo grants and
 *   subdirectory denials like `main/vendor: false` apply).
 * - Only after `mainRepo` is confirmed trusted, runs `git worktree list --porcelain -z`
 *   in `mainRepo` to verify non-bare, non-prunable registration.
 *
 * Note: like Pi's built-in trust for a main checkout, trust is inherited by any
 * branch checked out in a linked worktree (including PR branches). Deleted
 * worktrees should be removed with `git worktree remove` / `wt remove` / `git worktree prune`.
 */

import { execFile } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ProjectTrustEventResult } from "@earendil-works/pi-coding-agent";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 3_000;
const MAX_POINTER_BYTES = 4_096;

export interface PorcelainWorktreeEntry {
  path: string;
  bare: boolean;
  prunable: boolean;
}

export interface WorktreeCandidate {
  canonicalCwd: string;
  mainRepoRoot: string;
  toplevel: string;
  gitDir: string;
  commonDir: string;
}

export type GitWorktreeListRunner = (mainRepoRoot: string, untrustedToplevel?: string) => Promise<PorcelainWorktreeEntry[]>;

const realpathNative = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;

export function strictCanonicalizePath(targetPath: string): string | null {
  try {
    return realpathNative(resolve(targetPath));
  } catch {
    return null;
  }
}

export function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  return strictCanonicalizePath(resolved) ?? resolved;
}

function pathsMatch(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return resolve(a).toLowerCase() === resolve(b).toLowerCase();
  }
  return resolve(a) === resolve(b);
}

function isTrustedOwnerAndNotWorldWritable(uid: number, mode: number): boolean {
  if (typeof process.getuid !== "function") {
    return true;
  }
  const currentUid = process.getuid();
  if (uid !== 0 && uid !== currentUid) {
    return false;
  }
  return (mode & 0o002) === 0;
}

function isTrustedBinaryAndAncestors(targetPath: string): boolean {
  if (typeof process.getuid !== "function") {
    return true;
  }
  const currentUid = process.getuid();
  let current = targetPath;
  let isLeaf = true;
  while (true) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        return false;
      }
      if (stat.uid !== 0 && stat.uid !== currentUid) {
        return false;
      }
      // Only strict ancestors (e.g. /tmp) may be sticky group/world-writable; the binary
      // and its immediate directory must never be group- or world-writable.
      const isStickyAncestor = !isLeaf && stat.isDirectory() && (stat.mode & 0o1000) !== 0;
      if (!isStickyAncestor && (stat.mode & 0o022) !== 0) {
        return false;
      }
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
    isLeaf = false;
  }
}

export function cleanGitEnv(gitBinDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  if (gitBinDir && isAbsolute(gitBinDir)) {
    env.PATH = gitBinDir;
  } else if (process.env.PATH) {
    env.PATH = process.env.PATH.split(delimiter)
      .filter((entry) => entry.length > 0 && isAbsolute(entry))
      .join(delimiter);
  }
  for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "SystemRoot", "WINDIR", "COMSPEC"]) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function isPathWithin(child: string, parent: string): boolean {
  const normChild = canonicalizePath(child);
  const normParent = canonicalizePath(parent);
  if (pathsMatch(normChild, normParent)) {
    return true;
  }
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  if (process.platform === "win32") {
    return normChild.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return normChild.startsWith(prefix);
}

export function resolveTrustedGitBinary(
  pathValue: string | undefined = process.env.PATH,
  untrustedToplevel?: string,
): string | null {
  if (!pathValue) {
    return null;
  }
  const canonicalUntrusted = untrustedToplevel ? strictCanonicalizePath(untrustedToplevel) : null;
  if (untrustedToplevel && !canonicalUntrusted) {
    return null;
  }
  const binaryName = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) {
      continue;
    }
    const canonicalDir = strictCanonicalizePath(dir);
    if (!canonicalDir) {
      continue;
    }
    if (canonicalUntrusted && isPathWithin(canonicalDir, canonicalUntrusted)) {
      continue;
    }
    const candidate = join(dir, binaryName);
    try {
      const dirStat = statSync(canonicalDir);
      if (!dirStat.isDirectory() || !isTrustedOwnerAndNotWorldWritable(dirStat.uid, dirStat.mode)) {
        continue;
      }
      const canonicalBin = strictCanonicalizePath(candidate);
      if (!canonicalBin) {
        continue;
      }
      if (canonicalUntrusted && isPathWithin(canonicalBin, canonicalUntrusted)) {
        continue;
      }
      const binStat = statSync(canonicalBin);
      if (
        !binStat.isFile() ||
        !isTrustedBinaryAndAncestors(canonicalDir) ||
        !isTrustedBinaryAndAncestors(dirname(canonicalBin)) ||
        !isTrustedBinaryAndAncestors(canonicalBin)
      ) {
        continue;
      }
      accessSync(canonicalBin, constants.X_OK);
      return canonicalBin;
    } catch {
      continue;
    }
  }
  return null;
}

function readBoundedRegularFile(filePath: string): { content: string; uid: number; mode: number } | null {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_POINTER_BYTES) {
      return null;
    }
    const buf = Buffer.allocUnsafe(MAX_POINTER_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead === 0 || bytesRead > MAX_POINTER_BYTES) {
      return null;
    }
    return {
      content: buf.subarray(0, bytesRead).toString("utf8"),
      uid: stat.uid,
      mode: stat.mode,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function parsePorcelainWorktreesZ(stdout: string): PorcelainWorktreeEntry[] {
  const tokens = stdout.split("\0");
  const entries: PorcelainWorktreeEntry[] = [];
  let current: PorcelainWorktreeEntry | null = null;

  for (const token of tokens) {
    if (token === "") {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (token.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = {
        path: canonicalizePath(token.slice("worktree ".length)),
        bare: false,
        prunable: false,
      };
    } else if (current) {
      if (token === "bare") {
        current.bare = true;
      } else if (token === "prunable" || token.startsWith("prunable ")) {
        current.prunable = true;
      }
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

export const defaultGitWorktreeListRunner: GitWorktreeListRunner = async (
  mainRepoRoot: string,
  untrustedToplevel?: string,
) => {
  const gitBin = resolveTrustedGitBinary(process.env.PATH, untrustedToplevel);
  if (!gitBin) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", mainRepoRoot, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain", "-z"],
      {
        cwd: mainRepoRoot,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        env: cleanGitEnv(dirname(gitBin)),
      },
    );
    return parsePorcelainWorktreesZ(stdout);
  } catch {
    return [];
  }
};

function findNearestDotGit(startDir: string): string | null {
  let current = startDir;
  while (true) {
    const dotGit = join(current, ".git");
    try {
      lstatSync(dotGit);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }
}

export function verifyGitdirBackPointer(candidate: WorktreeCandidate): boolean {
  try {
    for (const dir of [
      candidate.mainRepoRoot,
      candidate.commonDir,
      dirname(candidate.gitDir),
      candidate.gitDir,
    ]) {
      const stat = statSync(dir);
      if (!stat.isDirectory() || !isTrustedOwnerAndNotWorldWritable(stat.uid, stat.mode)) {
        return false;
      }
    }
  } catch {
    return false;
  }
  const file = readBoundedRegularFile(join(candidate.gitDir, "gitdir"));
  if (!file || !isTrustedOwnerAndNotWorldWritable(file.uid, file.mode)) {
    return false;
  }
  const gitdirPointer = file.content.replace(/\r?\n$/u, "");
  if (gitdirPointer.length === 0) {
    return false;
  }
  const targetDotGit = strictCanonicalizePath(resolve(candidate.gitDir, gitdirPointer));
  return targetDotGit !== null && pathsMatch(targetDotGit, join(candidate.toplevel, ".git"));
}

export function verifyForwardDotGit(candidate: WorktreeCandidate): boolean {
  try {
    const toplevelStat = statSync(candidate.toplevel);
    if (!toplevelStat.isDirectory() || !isTrustedOwnerAndNotWorldWritable(toplevelStat.uid, toplevelStat.mode)) {
      return false;
    }
    const dotGitFile = readBoundedRegularFile(join(candidate.toplevel, ".git"));
    if (!dotGitFile || !isTrustedOwnerAndNotWorldWritable(dotGitFile.uid, dotGitFile.mode)) {
      return false;
    }
    const line = dotGitFile.content.replace(/\r?\n$/u, "");
    if (!line.startsWith("gitdir: ")) {
      return false;
    }
    const resolvedTarget = strictCanonicalizePath(resolve(candidate.toplevel, line.slice("gitdir: ".length)));
    return resolvedTarget !== null && pathsMatch(resolvedTarget, candidate.gitDir);
  } catch {
    return false;
  }
}

/**
 * Pure-filesystem linked worktree discovery (no git subprocess in untrusted cwd).
 */
export function inspectWorktreeCandidate(cwd: string): WorktreeCandidate | null {
  const canonicalCwd = strictCanonicalizePath(cwd);
  if (!canonicalCwd) {
    return null;
  }

  const toplevel = findNearestDotGit(canonicalCwd);
  if (!toplevel) {
    return null;
  }

  const dotGitFile = readBoundedRegularFile(join(toplevel, ".git"));
  if (!dotGitFile) {
    return null;
  }

  const line = dotGitFile.content.replace(/\r?\n$/u, "");
  if (!line.startsWith("gitdir: ")) {
    return null;
  }

  const resolvedGitDir = strictCanonicalizePath(resolve(toplevel, line.slice("gitdir: ".length)));
  if (!resolvedGitDir) {
    return null;
  }

  const worktreesDir = dirname(resolvedGitDir);
  if (basename(worktreesDir) !== "worktrees") {
    return null;
  }

  const resolvedCommonDir = strictCanonicalizePath(dirname(worktreesDir));
  if (!resolvedCommonDir || basename(resolvedCommonDir) !== ".git") {
    return null;
  }

  const mainRepoRoot = strictCanonicalizePath(dirname(resolvedCommonDir));
  if (!mainRepoRoot || pathsMatch(toplevel, mainRepoRoot)) {
    return null;
  }

  const candidate: WorktreeCandidate = {
    canonicalCwd,
    mainRepoRoot,
    toplevel,
    gitDir: resolvedGitDir,
    commonDir: resolvedCommonDir,
  };

  if (!verifyForwardDotGit(candidate) || !verifyGitdirBackPointer(candidate)) {
    return null;
  }

  return candidate;
}

export async function verifyWorktreeRegistration(
  candidate: WorktreeCandidate,
  listWorktrees: GitWorktreeListRunner = defaultGitWorktreeListRunner,
): Promise<boolean> {
  const entries = await listWorktrees(candidate.mainRepoRoot, candidate.toplevel);
  const hasMainCheckout = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.mainRepoRoot),
  );
  const hasActiveWorktree = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.toplevel),
  );
  if (!hasMainCheckout || !hasActiveWorktree) {
    return false;
  }
  return verifyForwardDotGit(candidate) && verifyGitdirBackPointer(candidate);
}

function isMainRepoSubpathTrusted(store: ProjectTrustStore, candidate: WorktreeCandidate): boolean {
  if (store.getEntry(candidate.mainRepoRoot)?.decision !== true) {
    return false;
  }
  const relSubpath = relative(candidate.toplevel, candidate.canonicalCwd);
  if (!relSubpath) {
    return true;
  }
  let current = candidate.mainRepoRoot;
  for (const segment of relSubpath.split(sep)) {
    if (!segment || segment === ".") {
      continue;
    }
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        // Any symlink encountered here means mainRepo and worktree diverged on symlink vs dir.
        return false;
      }
    } catch {
      // Non-existent path in mainRepoRoot is fine; still check store prefix below.
    }
    if (store.getEntry(current)?.decision !== true) {
      return false;
    }
  }
  return true;
}

export async function evaluateWorktreeTrust(
  cwd: string,
  options?: {
    agentDir?: string;
    listWorktrees?: GitWorktreeListRunner;
  },
): Promise<ProjectTrustEventResult> {
  let store: ProjectTrustStore;
  try {
    store = new ProjectTrustStore(options?.agentDir ?? getAgentDir());
    // Respect any explicit decision already saved for cwd (or its ancestors) before inspecting git.
    if (store.getEntry(cwd) !== null) {
      return { trusted: "undecided" };
    }
  } catch {
    return { trusted: "undecided" };
  }

  const candidate = inspectWorktreeCandidate(cwd);
  if (!candidate) {
    return { trusted: "undecided" };
  }

  // Verify mainRepoRoot and every mirrored subpath prefix are trusted before running git.
  try {
    if (!isMainRepoSubpathTrusted(store, candidate)) {
      return { trusted: "undecided" };
    }
  } catch {
    return { trusted: "undecided" };
  }

  const verified = await verifyWorktreeRegistration(candidate, options?.listWorktrees);
  if (!verified) {
    return { trusted: "undecided" };
  }

  // Re-verify cwd identity and trust.json right before returning "yes" to narrow in-flight races.
  try {
    const reCanonicalCwd = strictCanonicalizePath(cwd);
    if (!reCanonicalCwd || !pathsMatch(reCanonicalCwd, candidate.canonicalCwd)) {
      return { trusted: "undecided" };
    }
    if (store.getEntry(cwd) !== null || !isMainRepoSubpathTrusted(store, candidate)) {
      return { trusted: "undecided" };
    }
  } catch {
    return { trusted: "undecided" };
  }

  return { trusted: "yes" };
}

export default function (pi: ExtensionAPI) {
  pi.on("project_trust", async (event): Promise<ProjectTrustEventResult> => {
    return evaluateWorktreeTrust(event.cwd);
  });
}
