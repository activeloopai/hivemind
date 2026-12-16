#!/usr/bin/env node

// dist/src/cli/graph-deps.js
import { execFileSync as execFileSync4 } from "node:child_process";
import { existsSync as existsSync4, mkdirSync as mkdirSync5, readFileSync as readFileSync6, rmSync as rmSync5, statSync as statSync2, symlinkSync as symlinkSync2, utimesSync, writeFileSync as writeFileSync4 } from "node:fs";
import { randomBytes as randomBytes3 } from "node:crypto";
import { join as join7 } from "node:path";

// dist/src/cli/util.js
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, cpSync, rmSync, symlinkSync, unlinkSync, lstatSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
var HOME = homedir();
function pkgRoot() {
  let dir = fileURLToPath(new URL(".", import.meta.url));
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
      if (pkg.name === "@deeplake/hivemind" || pkg.name === "hivemind")
        return dir;
    } catch {
    }
    const parent = dirname(dir);
    if (parent === dir)
      break;
    dir = parent;
  }
  return fileURLToPath(new URL("..", import.meta.url));
}
function ensureDir(path, mode = 493) {
  if (!existsSync(path))
    mkdirSync(path, { recursive: true, mode });
}
function writeJson(path, obj) {
  ensureDir(dirname(path));
  writeFileSync(path, JSON.stringify(obj, null, 2) + "\n");
}
function claudeDesktopConfigDir() {
  if (process.platform === "darwin")
    return join(HOME, "Library", "Application Support", "Claude");
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(HOME, "AppData", "Roaming"), "Claude");
  return join(HOME, ".config", "Claude");
}
var PLATFORM_MARKERS = [
  { id: "claude", markerDir: join(HOME, ".claude") },
  { id: "codex", markerDir: join(HOME, ".codex") },
  { id: "claw", markerDir: join(HOME, ".openclaw") },
  { id: "cursor", markerDir: join(HOME, ".cursor") },
  { id: "hermes", markerDir: join(HOME, ".hermes") },
  // pi (badlogic/pi-mono coding-agent) — config at ~/.pi/agent/. pi exposes
  // a rich extension event API (session_start / input / tool_call /
  // tool_result / message_end / session_shutdown / etc.) — Tier 1 capable.
  { id: "pi", markerDir: join(HOME, ".pi") },
  // claude_cowork — Anthropic's agentic desktop assistant, hosted in the
  // Claude Desktop app. Registers the shared hivemind MCP server into
  // claude_desktop_config.json (recall-only; capture is the desktop app's
  // own concern). Marker is the OS-specific Claude Desktop config dir.
  { id: "claude_cowork", markerDir: claudeDesktopConfigDir() }
];
function log(msg) {
  process.stdout.write(msg + "\n");
}
function warn(msg) {
  process.stderr.write(msg + "\n");
}

// dist/src/cli/embeddings.js
import { copyFileSync, chmodSync as chmodSync2, existsSync as existsSync3, lstatSync as lstatSync4, readdirSync as readdirSync3, readFileSync as readFileSync5, readlinkSync as readlinkSync2, rmSync as rmSync4, statSync, unlinkSync as unlinkSync2 } from "node:fs";
import { execFileSync as execFileSync3, spawnSync as spawnSync2 } from "node:child_process";
import { userInfo } from "node:os";
import { join as join6 } from "node:path";

// dist/src/embeddings/protocol.js
import { lstatSync as lstatSync2 } from "node:fs";
var DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1e3;

// dist/src/user-config.js
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync, writeFileSync as writeFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";

// dist/src/cli/native-packs.js
import { execFileSync as execFileSync2, spawnSync } from "node:child_process";
import { createHash as createHash2, randomBytes as randomBytes2 } from "node:crypto";
import { mkdirSync as mkdirSync4, readFileSync as readFileSync4, rmSync as rmSync3 } from "node:fs";
import { join as join5 } from "node:path";

// dist/src/cli/standalone.js
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync as lstatSync3, mkdirSync as mkdirSync3, openSync, readdirSync as readdirSync2, readFileSync as readFileSync3, readlinkSync, readSync, renameSync as renameSync2, rmdirSync, rmSync as rmSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname3, join as join4, resolve } from "node:path";

// dist/src/utils/runtime.js
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
var builtin = (id) => process.getBuiltinModule?.(id);
function isStandaloneBinary(getBuiltin = builtin) {
  try {
    const sea = getBuiltin?.("node:sea");
    return sea?.isSea() === true;
  } catch {
    return false;
  }
}
function standaloneBuildInfo(getBuiltin = builtin) {
  if (!isStandaloneBinary(getBuiltin))
    return null;
  try {
    const sea = getBuiltin?.("node:sea");
    const info = JSON.parse(sea.getAsset("payload-info.json", "utf8"));
    return typeof info.version === "string" && typeof info.target === "string" ? info : null;
  } catch {
    return null;
  }
}
function tarBin(platform = process.platform, systemRoot = process.env.SystemRoot) {
  return platform === "win32" ? join3(systemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
}

// dist/src/cli/standalone.js
var RELEASE_BASE_URL = "https://github.com/activeloopai/hivemind/releases/download";

// dist/src/cli/native-packs.js
var SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
var SAFE_PACK_NAME_RE = /^[a-zA-Z0-9._-]+$/;
var SAFE_SHA256_RE = /^[0-9a-f]{64}$/i;
var FETCH_TO_FILE = `
const fs = require("node:fs");
fetch(process.env.HIVEMIND_PACK_URL, { redirect: "follow", signal: AbortSignal.timeout(900000) })
  .then(async (r) => {
    if (!r.ok) throw new Error("HTTP " + r.status);
    fs.writeFileSync(process.env.HIVEMIND_PACK_DEST, Buffer.from(await r.arrayBuffer()));
  })
  .catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(2); });
`;
function defaultDownload(url, dest) {
  const r = spawnSync(process.execPath, ["-e", FETCH_TO_FILE], {
    env: { ...process.env, HIVEMIND_PACK_URL: url, HIVEMIND_PACK_DEST: dest },
    encoding: "utf-8",
    windowsHide: true,
    timeout: 96e4
  });
  if (r.status !== 0)
    throw new Error(`download of ${url} failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
}
function defaultExtract(archive, dir) {
  execFileSync2(tarBin(), ["-xzf", archive, "-C", dir], { stdio: "ignore", windowsHide: true });
}
function installNativePack(kind, sharedDir, deps = {}) {
  const info = deps.info !== void 0 ? deps.info : standaloneBuildInfo();
  const pack = info?.packs?.[kind];
  if (!info || !pack)
    throw new Error(`no prebuilt ${kind} pack for this platform (${info?.target ?? "not the standalone executable"})`);
  if (!SAFE_VERSION_RE.test(info.version))
    throw new Error(`invalid build version: ${info.version}`);
  if (!SAFE_PACK_NAME_RE.test(pack.name) || pack.name.includes(".."))
    throw new Error(`invalid pack name: ${pack.name}`);
  if (!SAFE_SHA256_RE.test(pack.sha256))
    throw new Error(`invalid pack checksum for ${pack.name}`);
  const url = `${RELEASE_BASE_URL}/v${info.version}/${pack.name}`;
  const work = join5(sharedDir, `.pack-${randomBytes2(4).toString("hex")}`);
  mkdirSync4(work, { recursive: true, mode: 448 });
  try {
    const archive = join5(work, pack.name);
    (deps.download ?? defaultDownload)(url, archive);
    const actual = createHash2("sha256").update(readFileSync4(archive)).digest("hex");
    if (actual !== pack.sha256)
      throw new Error(`checksum mismatch for ${pack.name}: got ${actual}, expected ${pack.sha256}`);
    (deps.extract ?? defaultExtract)(archive, sharedDir);
  } finally {
    rmSync3(work, { recursive: true, force: true });
  }
}

// dist/src/cli/embeddings.js
var SHARED_DIR = join6(HOME, ".hivemind", "embed-deps");
var SHARED_NODE_MODULES = join6(SHARED_DIR, "node_modules");
var SHARED_DAEMON_PATH = join6(SHARED_DIR, "embed-daemon.js");

// dist/src/cli/graph-deps.js
function isGraphDepsInstalled(sharedNodeModules = SHARED_NODE_MODULES, specs = treeSitterSpecs()) {
  if (specs.length === 0)
    return false;
  return specs.every((s) => existsSync4(join7(sharedNodeModules, s.slice(0, s.lastIndexOf("@")))));
}
function treeSitterSpecs(pkgJsonPath = join7(pkgRoot(), "package.json")) {
  let opt = {};
  try {
    const pkg = JSON.parse(readFileSync6(pkgJsonPath, "utf8"));
    opt = pkg.optionalDependencies ?? {};
  } catch {
    return [];
  }
  return Object.keys(opt).filter((n) => n === "tree-sitter" || n.startsWith("tree-sitter-")).sort().map((n) => `${n}@${opt[n]}`);
}
function graphDepsReadyKey(specs) {
  return [
    specs.join("\n"),
    `platform=${process.platform}`,
    `arch=${process.arch}`,
    `abi=${process.versions.modules}`
  ].join("\n");
}
var LOCK_STALE_MS = 30 * 60 * 1e3;
var ATTEMPT_BACKOFF_MS = 6 * 60 * 60 * 1e3;
function linkRuntimeNodeModules(runtimeRoot = pkgRoot(), sharedNodeModules = SHARED_NODE_MODULES, platform = process.platform) {
  const link = join7(runtimeRoot, "node_modules");
  if (existsSync4(link) || !existsSync4(sharedNodeModules))
    return;
  try {
    symlinkSync2(sharedNodeModules, link, platform === "win32" ? "junction" : "dir");
  } catch {
  }
}
function ensureGraphDeps(deps = {}) {
  const standalone = deps.standalone ?? isStandaloneBinary();
  const runtimeRoot = deps.runtimeRoot ?? pkgRoot();
  const { sharedDir = SHARED_DIR, sharedNodeModules = SHARED_NODE_MODULES, specs = treeSitterSpecs(), runNpm = standalone ? standaloneRunNpm : defaultRunNpm, runHeal = defaultRunHeal, logFn = log, warnFn = warn } = deps;
  try {
    if (process.env.HIVEMIND_GRAPH_ON_STOP === "0") {
      logFn(`  Graph          provisioning skipped (HIVEMIND_GRAPH_ON_STOP=0)`);
      return;
    }
    if (specs.length === 0) {
      warnFn(`  Graph          no tree-sitter optionalDependencies found in package.json \u2014 skipping`);
      return;
    }
    const marker = join7(sharedDir, ".graph-deps");
    const attemptFile = join7(sharedDir, ".graph-deps.attempt");
    const wantKey = graphDepsReadyKey(specs);
    if (readMarker(marker) === wantKey && isGraphDepsInstalled(sharedNodeModules, specs)) {
      if (standalone)
        linkRuntimeNodeModules(runtimeRoot, sharedNodeModules);
      logFn(`  Graph          tree-sitter parsers already present at ${sharedDir}`);
      return;
    }
    if (recentlyFailed(attemptFile)) {
      logFn(`  Graph          skipping provision \u2014 a recent attempt failed (backing off ${ATTEMPT_BACKOFF_MS / 36e5}h)`);
      return;
    }
    ensureDir(sharedDir);
    const lockDir = join7(sharedDir, ".graph-deps.lock");
    const token = lockToken();
    if (!acquireLock(lockDir, token)) {
      logFn(`  Graph          another install holds the lock \u2014 skipping (will retry next session)`);
      return;
    }
    try {
      if (readMarker(marker) === wantKey && isGraphDepsInstalled(sharedNodeModules, specs)) {
        if (standalone)
          linkRuntimeNodeModules(runtimeRoot, sharedNodeModules);
        logFn(`  Graph          tree-sitter parsers already present at ${sharedDir}`);
        return;
      }
      try {
        rmSync5(marker, { force: true });
      } catch {
      }
      const pkgPath = join7(sharedDir, "package.json");
      if (!existsSync4(pkgPath)) {
        writeJson(pkgPath, { name: "hivemind-embed-deps", version: "1.0.0", private: true, dependencies: {} });
      }
      logFn(`  Graph          installing tree-sitter parsers into ${sharedDir} (code-graph; ~tens of MB)`);
      refreshLock(lockDir);
      runNpm(specs, sharedDir);
      refreshLock(lockDir);
      runHeal(sharedDir);
      writeFileSync4(marker, wantKey);
      clearAttempt(attemptFile);
      if (standalone)
        linkRuntimeNodeModules(runtimeRoot, sharedNodeModules);
    } finally {
      releaseLock(lockDir, token);
    }
  } catch (err) {
    recordFailure(join7(sharedDir, ".graph-deps.attempt"));
    warnFn(`  Graph          tree-sitter provisioning failed (${err instanceof Error ? err.message : String(err)}); code graph stays disabled \u2014 everything else works`);
  }
}
function readMarker(marker) {
  try {
    return existsSync4(marker) ? readFileSync6(marker, "utf8") : "";
  } catch {
    return "";
  }
}
function lockToken() {
  return `${process.pid}.${randomBytes3(8).toString("hex")}`;
}
function ownerFile(lockDir) {
  return join7(lockDir, "owner");
}
function acquireLock(lockDir, token) {
  const claim = () => {
    mkdirSync5(lockDir);
    writeFileSync4(ownerFile(lockDir), token);
    return true;
  };
  try {
    return claim();
  } catch {
    try {
      const age = Date.now() - statSync2(lockDir).mtimeMs;
      if (age < LOCK_STALE_MS)
        return false;
      rmSync5(lockDir, { recursive: true, force: true });
      return claim();
    } catch {
      return false;
    }
  }
}
function refreshLock(lockDir) {
  const now = /* @__PURE__ */ new Date();
  try {
    utimesSync(lockDir, now, now);
  } catch {
  }
  try {
    utimesSync(ownerFile(lockDir), now, now);
  } catch {
  }
}
function releaseLock(lockDir, token) {
  try {
    const owner = existsSync4(ownerFile(lockDir)) ? readFileSync6(ownerFile(lockDir), "utf8") : "";
    if (owner !== token)
      return;
    rmSync5(lockDir, { recursive: true, force: true });
  } catch {
  }
}
function recentlyFailed(attemptFile) {
  try {
    if (!existsSync4(attemptFile))
      return false;
    const { lastAttemptAt } = JSON.parse(readFileSync6(attemptFile, "utf8"));
    if (typeof lastAttemptAt !== "number")
      return false;
    return Date.now() - lastAttemptAt < ATTEMPT_BACKOFF_MS;
  } catch {
    return false;
  }
}
function recordFailure(attemptFile) {
  try {
    let failures = 0;
    try {
      const prev = JSON.parse(readFileSync6(attemptFile, "utf8"));
      if (typeof prev.failures === "number")
        failures = prev.failures;
    } catch {
    }
    writeFileSync4(attemptFile, JSON.stringify({ lastAttemptAt: Date.now(), failures: failures + 1 }));
  } catch {
  }
}
function clearAttempt(attemptFile) {
  try {
    rmSync5(attemptFile, { force: true });
  } catch {
  }
}
function standaloneRunNpm(_specs, cwd) {
  installNativePack("graph", cwd);
}
function defaultRunNpm(specs, cwd) {
  execFileSync4("npm", ["install", ...specs, "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund", "--ignore-scripts"], {
    cwd,
    stdio: "inherit"
  });
}
function defaultRunHeal(cwd, healScript = join7(pkgRoot(), "scripts", "ensure-tree-sitter.mjs")) {
  if (!existsSync4(healScript)) {
    throw new Error(`heal script missing at ${healScript} \u2014 cannot validate native bindings`);
  }
  execFileSync4(process.execPath, [healScript], {
    cwd,
    stdio: "inherit",
    env: { ...process.env, HIVEMIND_STRICT_POSTINSTALL: "1" }
  });
}

// dist/src/utils/debug.js
import { appendFileSync, mkdirSync as mkdirSync6 } from "node:fs";
import { dirname as dirname4, join as join8 } from "node:path";
import { homedir as homedir5 } from "node:os";
var LOG = join8(homedir5(), ".deeplake", "hook-debug.log");
function isDebug() {
  return process.env.HIVEMIND_DEBUG === "1";
}
function log2(tag, msg) {
  if (!isDebug())
    return;
  try {
    mkdirSync6(dirname4(LOG), { recursive: true });
    appendFileSync(LOG, `${(/* @__PURE__ */ new Date()).toISOString()} [${tag}] ${msg}
`);
  } catch {
  }
}

// dist/src/hooks/graph-deps-worker.js
var log3 = (msg) => log2("graph-deps-worker", msg);
try {
  ensureGraphDeps({ logFn: log3, warnFn: log3 });
} catch (e) {
  log3(`fatal: ${e?.message ?? e}`);
}
process.exit(0);
