/**
 * Inherit Pi project trust for linked git worktrees from their main repository.
 *
 * When switching into a sibling git worktree (e.g. via Worktrunk), Pi normally
 * prompts for project trust again if the repo has `.pi/` or `.agents/skills/`
 * resources, because sibling worktrees are not descendants of the main checkout
 * in `~/.pi/agent/trust.json`.
 *
 * This user/global extension handles `project_trust` by resolving the main
 * repository root via `git rev-parse` and returning `{ trusted: "yes" }`
 * (without `remember: true`) when:
 * - neither `cwd` nor any of its ancestors already has a saved decision in `trust.json`,
 * - the main repository (or an ancestor) is trusted in `trust.json`, and
 * - bidirectional git worktree metadata confirms `cwd` belongs to an active,
 *   non-prunable linked worktree of that non-bare main checkout.
 *
 * Note: like Pi's built-in trust for a main checkout, trust is inherited by any
 * branch checked out in a linked worktree (including PR branches).
 */

import { execFile } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ProjectTrustEventResult } from "@earendil-works/pi-coding-agent";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 3_000;
const MAX_GITDIR_POINTER_BYTES = 4_096;
const MAX_DOTGIT_BIRTHTIME_SKEW_MS = 5_000;

export interface GitWorktreeInfo {
  toplevel: string;
  gitDir: string;
  commonDir: string;
}

export interface PorcelainWorktreeEntry {
  path: string;
  bare: boolean;
  prunable: boolean;
}

export type GitWorktreeInspector = (cwd: string, gitBin?: string) => Promise<GitWorktreeInfo | null>;
export type GitWorktreeListRunner = (
  mainRepoRoot: string,
  commonDir?: string,
  gitBin?: string,
) => Promise<PorcelainWorktreeEntry[]>;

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

function isTrustedOwnerAndNotWorldWritable(uid: number, mode: number): boolean {
  if (typeof process.getuid !== "function") {
    return true;
  }
  const currentUid = process.getuid();
  if (uid !== 0 && uid !== currentUid) {
    return false;
  }
  // Reject world-writable files/directories (allow group-writable for umask 002 / Homebrew 775).
  return (mode & 0o002) === 0;
}

function findCheckoutRootHint(cwd: string): string | null {
  let current = strictCanonicalizePath(cwd);
  if (!current) {
    return null;
  }
  while (true) {
    try {
      statSync(join(current, ".git"));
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

export function resolveTrustedGitBinary(
  pathValue: string | undefined = process.env.PATH,
  untrustedCwd?: string,
): string | null {
  if (!pathValue) {
    return null;
  }
  const canonicalUntrustedRoot = untrustedCwd
    ? (findCheckoutRootHint(untrustedCwd) ?? strictCanonicalizePath(untrustedCwd))
    : null;
  const binaryName = process.platform === "win32" ? "git.exe" : "git";

  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) {
      continue;
    }
    const canonicalDir = strictCanonicalizePath(dir);
    if (!canonicalDir) {
      continue;
    }
    if (canonicalUntrustedRoot && isPathWithin(canonicalDir, canonicalUntrustedRoot)) {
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
      if (canonicalUntrustedRoot && isPathWithin(canonicalBin, canonicalUntrustedRoot)) {
        continue;
      }
      const binStat = statSync(canonicalBin);
      if (!binStat.isFile() || !isTrustedOwnerAndNotWorldWritable(binStat.uid, binStat.mode)) {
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

function stripTrailingCR(line: string): string {
  return line.replace(/\r$/u, "");
}

export const defaultGitWorktreeInspector: GitWorktreeInspector = async (cwd: string, providedGitBin?: string) => {
  const gitBin = providedGitBin ?? resolveTrustedGitBinary(process.env.PATH, cwd);
  if (!gitBin) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      [
        "-C",
        cwd,
        "-c",
        "core.fsmonitor=",
        "-c",
        "core.hooksPath=/dev/null",
        "rev-parse",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        env: cleanGitEnv(dirname(gitBin)),
      },
    );
    const raw = stdout.replace(/\r?\n$/u, "");
    const lines = raw.split(/\n/u).map(stripTrailingCR);
    if (lines.length !== 3 || lines.some((line) => line.length === 0)) {
      return null;
    }
    return {
      toplevel: lines[0],
      gitDir: lines[1],
      commonDir: lines[2],
    };
  } catch {
    return null;
  }
};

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
  commonDir?: string,
  providedGitBin?: string,
) => {
  const gitBin = providedGitBin ?? resolveTrustedGitBinary();
  if (!gitBin) {
    return [];
  }
  const args = ["-C", mainRepoRoot];
  if (commonDir) {
    args.push(`--git-dir=${commonDir}`);
  }
  args.push("-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain", "-z");

  try {
    const { stdout } = await execFileAsync(gitBin, args, {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      env: cleanGitEnv(dirname(gitBin)),
    });
    return parsePorcelainWorktreesZ(stdout);
  } catch {
    return [];
  }
};

export interface WorktreeCandidate {
  mainRepoRoot: string;
  toplevel: string;
  gitDir: string;
  commonDir: string;
}

export async function inspectWorktreeCandidate(
  cwd: string,
  inspectWorktree: GitWorktreeInspector = defaultGitWorktreeInspector,
  gitBin?: string,
): Promise<WorktreeCandidate | null> {
  const info = await inspectWorktree(cwd, gitBin);
  if (!info) {
    return null;
  }

  const canonicalCwd = strictCanonicalizePath(cwd);
  const resolvedToplevel = strictCanonicalizePath(resolve(cwd, info.toplevel));
  const resolvedGitDir = strictCanonicalizePath(resolve(cwd, info.gitDir));
  const resolvedCommonDir = strictCanonicalizePath(resolve(cwd, info.commonDir));

  if (!canonicalCwd || !resolvedToplevel || !resolvedGitDir || !resolvedCommonDir) {
    return null;
  }

  // Ensure cwd is actually contained within the reported worktree toplevel.
  if (!isPathWithin(canonicalCwd, resolvedToplevel)) {
    return null;
  }

  // Only linked worktrees of a standard main checkout (<mainRepo>/.git) inherit trust.
  if (pathsMatch(resolvedGitDir, resolvedCommonDir) || basename(resolvedCommonDir) !== ".git") {
    return null;
  }

  // Require resolvedGitDir to be an admin entry directly under <commonDir>/worktrees/<id>.
  const worktreesAdminParent = strictCanonicalizePath(join(resolvedCommonDir, "worktrees"));
  if (!worktreesAdminParent || !pathsMatch(dirname(resolvedGitDir), worktreesAdminParent)) {
    return null;
  }

  const mainRepoRoot = strictCanonicalizePath(dirname(resolvedCommonDir));
  if (!mainRepoRoot || pathsMatch(resolvedToplevel, mainRepoRoot)) {
    return null;
  }

  return {
    mainRepoRoot,
    toplevel: resolvedToplevel,
    gitDir: resolvedGitDir,
    commonDir: resolvedCommonDir,
  };
}

function readBoundedRegularFile(
  filePath: string,
): { content: string; birthtimeMs: number; uid: number; mode: number } | null {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_POINTER_BYTES) {
      return null;
    }
    const buf = Buffer.allocUnsafe(MAX_GITDIR_POINTER_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead === 0 || bytesRead > MAX_GITDIR_POINTER_BYTES) {
      return null;
    }
    return {
      content: buf.subarray(0, bytesRead).toString("utf8"),
      birthtimeMs: stat.birthtimeMs,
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

export function verifyGitdirBackPointer(candidate: WorktreeCandidate): boolean {
  const gitdirFile = join(candidate.gitDir, "gitdir");
  const file = readBoundedRegularFile(gitdirFile);
  if (!file) {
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
    const dotGitPath = join(candidate.toplevel, ".git");
    const dotGitFile = readBoundedRegularFile(dotGitPath);
    if (!dotGitFile || !isTrustedOwnerAndNotWorldWritable(dotGitFile.uid, dotGitFile.mode)) {
      return false;
    }

    const line = dotGitFile.content.replace(/\r?\n$/u, "");
    if (!line.startsWith("gitdir: ")) {
      return false;
    }
    const rawTarget = line.slice("gitdir: ".length);
    const resolvedTarget = strictCanonicalizePath(resolve(candidate.toplevel, rawTarget));
    if (!resolvedTarget || !pathsMatch(resolvedTarget, candidate.gitDir)) {
      return false;
    }

    // Reject stale admin entries reused by a much newer recreated `.git` file.
    const adminStat = statSync(candidate.gitDir);
    if (
      dotGitFile.birthtimeMs > 0 &&
      adminStat.birthtimeMs > 0 &&
      dotGitFile.birthtimeMs - adminStat.birthtimeMs > MAX_DOTGIT_BIRTHTIME_SKEW_MS
    ) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

export async function verifyWorktreeRegistration(
  candidate: WorktreeCandidate,
  listWorktrees: GitWorktreeListRunner = defaultGitWorktreeListRunner,
  gitBin?: string,
): Promise<boolean> {
  if (!verifyGitdirBackPointer(candidate) || !verifyForwardDotGit(candidate)) {
    return false;
  }
  const entries = await listWorktrees(candidate.mainRepoRoot, candidate.commonDir, gitBin);
  const hasMainCheckout = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.mainRepoRoot),
  );
  const hasActiveWorktree = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.toplevel),
  );
  if (!hasMainCheckout || !hasActiveWorktree) {
    return false;
  }
  // Re-verify pointers after async git listing to narrow filesystem swap races.
  return verifyGitdirBackPointer(candidate) && verifyForwardDotGit(candidate);
}

export async function resolveMainRepoRoot(
  cwd: string,
  inspectWorktree: GitWorktreeInspector = defaultGitWorktreeInspector,
  listWorktrees: GitWorktreeListRunner = defaultGitWorktreeListRunner,
): Promise<string | null> {
  const gitBin =
    inspectWorktree === defaultGitWorktreeInspector || listWorktrees === defaultGitWorktreeListRunner
      ? (resolveTrustedGitBinary(process.env.PATH, cwd) ?? undefined)
      : undefined;
  const candidate = await inspectWorktreeCandidate(cwd, inspectWorktree, gitBin);
  if (!candidate) {
    return null;
  }
  const verified = await verifyWorktreeRegistration(candidate, listWorktrees, gitBin);
  return verified ? candidate.mainRepoRoot : null;
}

export async function evaluateWorktreeTrust(
  cwd: string,
  options?: {
    agentDir?: string;
    inspectWorktree?: GitWorktreeInspector;
    listWorktrees?: GitWorktreeListRunner;
  },
): Promise<ProjectTrustEventResult> {
  let store: ProjectTrustStore;
  try {
    store = new ProjectTrustStore(options?.agentDir ?? getAgentDir());
    // Respect any explicit decision already saved for cwd (or its ancestors) before invoking git.
    if (store.getEntry(cwd) !== null) {
      return { trusted: "undecided" };
    }
  } catch {
    return { trusted: "undecided" };
  }

  const usesDefaultGit =
    options?.inspectWorktree === undefined || options?.listWorktrees === undefined;
  const gitBin = usesDefaultGit ? (resolveTrustedGitBinary(process.env.PATH, cwd) ?? undefined) : undefined;
  if (usesDefaultGit && !gitBin) {
    return { trusted: "undecided" };
  }

  const candidate = await inspectWorktreeCandidate(cwd, options?.inspectWorktree, gitBin);
  if (!candidate) {
    return { trusted: "undecided" };
  }

  // Check trust.json for mainRepoRoot before running `git worktree list` in it.
  try {
    const repoEntry = store.getEntry(candidate.mainRepoRoot);
    if (repoEntry?.decision !== true) {
      return { trusted: "undecided" };
    }
  } catch {
    return { trusted: "undecided" };
  }

  const verified = await verifyWorktreeRegistration(candidate, options?.listWorktrees, gitBin);
  if (!verified) {
    return { trusted: "undecided" };
  }

function hasUntrustedAncestorAgentsSkills(toplevel: string, store: ProjectTrustStore): boolean {
  const homeDir = strictCanonicalizePath(process.env.HOME || "");
  const userAgentsSkillsDir = homeDir ? join(homeDir, ".agents", "skills") : null;
  let current = dirname(toplevel);
  while (true) {
    const skillsDir = join(current, ".agents", "skills");
    if (!userAgentsSkillsDir || !pathsMatch(skillsDir, userAgentsSkillsDir)) {
      try {
        statSync(skillsDir);
        if (store.getEntry(current)?.decision !== true) {
          return true;
        }
      } catch {
        // Not present
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

  // Re-verify trust.json right before returning "yes" to narrow in-flight revocation races.
  try {
    if (store.getEntry(cwd) !== null) {
      return { trusted: "undecided" };
    }
    if (store.getEntry(candidate.mainRepoRoot)?.decision !== true) {
      return { trusted: "undecided" };
    }
    if (hasUntrustedAncestorAgentsSkills(candidate.toplevel, store)) {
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
