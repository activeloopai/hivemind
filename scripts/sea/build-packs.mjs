#!/usr/bin/env node
// Build the prebuilt native add-on packs for the platform this runs on, with
// the Node that runs this script (it must be the Node the executable embeds:
// the add-ons are compiled for its ABI).
//
//   node scripts/sea/build-packs.mjs --target <target> [--out <dir>] [--only graph|embed]
//
// Output: <out>/hivemind-native-<kind>-<target>.tar.gz, each a `node_modules/`
// tree ready to unpack into ~/.hivemind/embed-deps. A pack that cannot be built
// on this platform (no onnxruntime build for musl, for one) is reported and
// skipped; the executable then says that feature is not available there.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const target = opt("--target");
if (!target) throw new Error("--target is required");
const outDir = resolve(opt("--out", join(root, "dist-bin")));
const only = opt("--only");
const isWin = process.platform === "win32";

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const optional = pkg.optionalDependencies ?? {};

function npm(cwd, npmArgs) {
  execFileSync(isWin ? "npm.cmd" : "npm", npmArgs, { cwd, stdio: "inherit", shell: isWin });
}

function graphSpecs() {
  return Object.entries(optional).filter(([n]) => n.startsWith("tree-sitter")).map(([n, v]) => `${n}@${v}`);
}

// onnxruntime-node ships every platform's binaries; keep only this one.
function pruneOnnxruntime(nodeModules) {
  const binRoot = join(nodeModules, "onnxruntime-node", "bin");
  if (!existsSync(binRoot)) return;
  const plat = process.platform;
  for (const napi of readdirSync(binRoot)) {
    const napiDir = join(binRoot, napi);
    for (const p of readdirSync(napiDir)) {
      if (p !== plat) { rmSync(join(napiDir, p), { recursive: true, force: true }); continue; }
      for (const a of readdirSync(join(napiDir, p))) {
        if (a !== process.arch) rmSync(join(napiDir, p, a), { recursive: true, force: true });
      }
    }
  }
}

function buildPack(kind) {
  const work = join(outDir, `.pack-${kind}-${target}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "hivemind-embed-deps", version: "1.0.0", private: true }));
  const base = ["install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund"];
  if (kind === "graph") {
    npm(work, [...base, "--ignore-scripts", ...graphSpecs()]);
    // Compiles from source where no prebuild matches; strict = fail if bindings still do not load.
    execFileSync(process.execPath, [join(root, "scripts", "ensure-tree-sitter.mjs")], {
      cwd: work, stdio: "inherit", env: { ...process.env, HIVEMIND_STRICT_POSTINSTALL: "1" },
    });
  } else {
    npm(work, [...base, `@huggingface/transformers@${optional["@huggingface/transformers"]}`]);
    pruneOnnxruntime(join(work, "node_modules"));
    execFileSync(process.execPath, ["--input-type=module", "-e", "await import('@huggingface/transformers'); await import('onnxruntime-node');"], { cwd: work, stdio: "inherit" });
  }
  const asset = join(outDir, `hivemind-native-${kind}-${target}.tar.gz`);
  execFileSync(isWin ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", ["-czf", asset, "-C", work, "node_modules"], { stdio: "inherit" });
  rmSync(work, { recursive: true, force: true });
  return asset;
}

mkdirSync(outDir, { recursive: true });
const results = {};
for (const kind of only ? [only] : ["graph", "embed"]) {
  try {
    results[kind] = buildPack(kind);
  } catch (err) {
    console.error(`pack ${kind} for ${target} not built: ${err.message}`);
    results[kind] = null;
  }
}
console.log(JSON.stringify(results));
