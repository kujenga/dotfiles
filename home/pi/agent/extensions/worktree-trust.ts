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

export type GitWorktreeInspector = (cwd: string) => Promise<GitWorktreeInfo | null>;
export type GitWorktreeListRunner = (mainRepoRoot: string) => Promise<PorcelainWorktreeEntry[]>;

export function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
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

export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    // Strip all GIT_* overrides (case-insensitively for Windows compatibility).
    if (key.toUpperCase().startsWith("GIT_")) {
      continue;
    }
    // Drop relative PATH entries (e.g. "." or "./bin") so an untrusted checkout cannot shadow git.
    if (key.toUpperCase() === "PATH") {
      env[key] = value
        .split(delimiter)
        .filter((entry) => entry.length > 0 && isAbsolute(entry))
        .join(delimiter);
      continue;
    }
    env[key] = value;
  }
  return env;
}

function stripTrailingNewline(line: string): string {
  return line.replace(/\r$/u, "");
}

export function resolveTrustedGitBinary(pathValue: string | undefined = process.env.PATH): string | null {
  if (!pathValue) {
    return null;
  }
  const binaryName = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) {
      continue;
    }
    const candidate = join(dir, binaryName);
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) {
        continue;
      }
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export const defaultGitWorktreeInspector: GitWorktreeInspector = async (cwd: string) => {
  const gitBin = resolveTrustedGitBinary();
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
        env: cleanGitEnv(),
      },
    );
    const raw = stdout.replace(/\r?\n$/u, "");
    const lines = raw.split(/\n/u).map(stripTrailingNewline);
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

export const defaultGitWorktreeListRunner: GitWorktreeListRunner = async (mainRepoRoot: string) => {
  const gitBin = resolveTrustedGitBinary();
  if (!gitBin) {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      [
        "-C",
        mainRepoRoot,
        "-c",
        "core.fsmonitor=",
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        env: cleanGitEnv(),
      },
    );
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
): Promise<WorktreeCandidate | null> {
  const info = await inspectWorktree(cwd);
  if (!info) {
    return null;
  }

  const canonicalCwd = canonicalizePath(cwd);
  const resolvedToplevel = canonicalizePath(resolve(cwd, info.toplevel));
  const resolvedGitDir = canonicalizePath(resolve(cwd, info.gitDir));
  const resolvedCommonDir = canonicalizePath(resolve(cwd, info.commonDir));

  // Ensure cwd is actually contained within the reported worktree toplevel.
  if (!isPathWithin(canonicalCwd, resolvedToplevel)) {
    return null;
  }

  // Only linked worktrees of a standard main checkout (<mainRepo>/.git) inherit trust.
  if (pathsMatch(resolvedGitDir, resolvedCommonDir) || basename(resolvedCommonDir) !== ".git") {
    return null;
  }

  // Require resolvedGitDir to be an admin entry directly under <commonDir>/worktrees/<id>.
  const worktreesAdminParent = canonicalizePath(join(resolvedCommonDir, "worktrees"));
  if (!pathsMatch(dirname(resolvedGitDir), worktreesAdminParent)) {
    return null;
  }

  const mainRepoRoot = canonicalizePath(dirname(resolvedCommonDir));
  if (pathsMatch(resolvedToplevel, mainRepoRoot)) {
    return null;
  }

  return {
    mainRepoRoot,
    toplevel: resolvedToplevel,
    gitDir: resolvedGitDir,
    commonDir: resolvedCommonDir,
  };
}

const MAX_GITDIR_POINTER_BYTES = 4096;

export function verifyGitdirBackPointer(candidate: WorktreeCandidate): boolean {
  const gitdirFile = join(candidate.gitDir, "gitdir");
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(gitdirFile, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_POINTER_BYTES) {
      return false;
    }
    const buf = Buffer.allocUnsafe(MAX_GITDIR_POINTER_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead === 0 || bytesRead > MAX_GITDIR_POINTER_BYTES) {
      return false;
    }
    const gitdirPointer = buf.subarray(0, bytesRead).toString("utf8").replace(/\r?\n$/u, "");
    if (gitdirPointer.length === 0) {
      return false;
    }
    const targetDotGit = canonicalizePath(resolve(candidate.gitDir, gitdirPointer));
    return pathsMatch(targetDotGit, join(candidate.toplevel, ".git"));
  } catch {
    return false;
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

export async function verifyWorktreeRegistration(
  candidate: WorktreeCandidate,
  listWorktrees: GitWorktreeListRunner = defaultGitWorktreeListRunner,
): Promise<boolean> {
  if (!verifyGitdirBackPointer(candidate)) {
    return false;
  }
  const entries = await listWorktrees(candidate.mainRepoRoot);
  const hasMainCheckout = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.mainRepoRoot),
  );
  const hasActiveWorktree = entries.some(
    (entry) => !entry.bare && !entry.prunable && pathsMatch(entry.path, candidate.toplevel),
  );
  return hasMainCheckout && hasActiveWorktree;
}

export async function resolveMainRepoRoot(
  cwd: string,
  inspectWorktree: GitWorktreeInspector = defaultGitWorktreeInspector,
  listWorktrees: GitWorktreeListRunner = defaultGitWorktreeListRunner,
): Promise<string | null> {
  const candidate = await inspectWorktreeCandidate(cwd, inspectWorktree);
  if (!candidate) {
    return null;
  }
  const verified = await verifyWorktreeRegistration(candidate, listWorktrees);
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

  const candidate = await inspectWorktreeCandidate(cwd, options?.inspectWorktree);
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

  const verified = await verifyWorktreeRegistration(candidate, options?.listWorktrees);
  if (!verified) {
    return { trusted: "undecided" };
  }

  return { trusted: "yes" };
}

export default function (pi: ExtensionAPI) {
  pi.on("project_trust", async (event): Promise<ProjectTrustEventResult> => {
    return evaluateWorktreeTrust(event.cwd);
  });
}
