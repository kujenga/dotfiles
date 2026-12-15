/**
 * Helper to load Pi TypeScript extensions directly in Node's built-in test runner
 * against the real installed `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
 * and `typebox` packages (zero root package.json / node_modules required in dotfiles).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
let hooksRegistered = false;

function findPiNodeModules() {
  const candidates = [];

  if (process.env.PI_NODE_MODULES) {
    candidates.push(process.env.PI_NODE_MODULES);
  }

  // Managed Pi release install (~/.pi/agent/install/current-version)
  const piInstallDir = join(homedir(), ".pi", "agent", "install");
  const currentVersionFile = join(piInstallDir, "current-version");
  if (existsSync(currentVersionFile)) {
    const version = readFileSync(currentVersionFile, "utf8").trim();
    if (version) {
      candidates.push(join(piInstallDir, "releases", version, "node_modules"));
    }
  }

  // Global npm install (e.g. GitHub Actions `npm install -g @earendil-works/pi-coding-agent`)
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (npmRoot) candidates.push(npmRoot);
  } catch {
    // npm may not be available in all environments
  }

  for (const dir of candidates) {
    if (existsSync(join(dir, "@earendil-works", "pi-coding-agent", "package.json"))) {
      return dir;
    }
  }

  throw new Error(
    `Could not locate @earendil-works/pi-coding-agent in: ${candidates.join(", ") || "(none)"}. ` +
      `Install Pi or set PI_NODE_MODULES.`,
  );
}

function ensurePiModuleHooks() {
  if (hooksRegistered) return;

  const piNodeModules = findPiNodeModules();
  const piCodingAgentDir = join(piNodeModules, "@earendil-works", "pi-coding-agent");
  const codingAgentPkg = join(piCodingAgentDir, "package.json");
  const req = createRequire(codingAgentPkg);

  // Resolve peer/dependency packages from pi-coding-agent so both hoisted
  // (~/.pi/agent/install) and nested (npm install -g) layouts work in CI.
  const resolvePkgEntry = (pkgName, fallbackSubpath) => {
    try {
      return pathToFileURL(req.resolve(pkgName)).href;
    } catch {
      const pkgDir = dirname(req.resolve(`${pkgName}/package.json`));
      return pathToFileURL(join(pkgDir, fallbackSubpath)).href;
    }
  };

  const specifiers = new Map([
    ["@earendil-works/pi-coding-agent", pathToFileURL(join(piCodingAgentDir, "dist", "index.js")).href],
    ["@earendil-works/pi-tui", resolvePkgEntry("@earendil-works/pi-tui", "dist/index.js")],
    ["typebox", resolvePkgEntry("typebox", "build/esm/index.mjs")],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = specifiers.get(specifier);
      if (mapped) {
        return { url: mapped, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  hooksRegistered = true;
}

export async function loadPiExtension(repoRelativePath) {
  ensurePiModuleHooks();
  const absPath = resolve(REPO_ROOT, repoRelativePath);
  return import(pathToFileURL(absPath).href);
}
