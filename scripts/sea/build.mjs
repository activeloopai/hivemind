#!/usr/bin/env node
// Build the standalone hivemind executable for the platform this runs on.
//
//   npm run build && node scripts/sea/build.mjs [--node <path>] [--out <dir>] [--target <name>] [--packs <dir>]
//
// The node binary that runs this script (or --node) becomes the runtime inside
// the executable, so run it under the Node the release pins. Output:
//   <out>/hivemind-<target>[.exe]            the executable
//   <out>/hivemind-<target>.tar.gz|.zip      the release asset that wraps it
// The embedded package is exactly what `npm pack` would publish.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

export function defaultTarget(platform = process.platform, arch = process.arch, musl = isMusl()) {
  const os = platform === "win32" ? "windows" : platform;
  return `${os}-${arch}${musl ? "-musl" : ""}`;
}

function isMusl() {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.();
  return !report?.header?.glibcVersionRuntime;
}

const nodeBin = resolve(opt("--node", process.execPath));
const outDir = resolve(opt("--out", join(root, "dist-bin")));
const target = opt("--target", defaultTarget());
const packsDir = opt("--packs") ? resolve(opt("--packs")) : null;
const isWindows = target.startsWith("windows");
const isMac = target.startsWith("darwin");
const work = join(outDir, `.work-${target}`);
const exe = join(outDir, `hivemind-${target}${isWindows ? ".exe" : ""}`);

function run(cmd, cmdArgs, opts = {}) {
  execFileSync(cmd, cmdArgs, { stdio: "inherit", cwd: root, ...opts });
}

// What `npm pack` would publish: the package.json "files" entries plus the
// files npm always adds. (npm pack --dry-run itself runs the prepare build and
// mixes its output into the JSON, so it is not used.)
export function packFiles(dir = root) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const out = new Set(["package.json"]);
  for (const name of readdirSync(dir)) {
    if (/^(readme|license|licence)(\..*)?$/i.test(name)) out.add(name);
  }
  const walk = (rel) => {
    const full = join(dir, rel);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(full)) {
        if (name === "node_modules" || name === ".DS_Store" || name === ".git" || name.endsWith(".map")) continue;
        walk(`${rel}/${name}`);
      }
    } else {
      out.add(rel);
    }
  };
  for (const entry of pkg.files ?? []) walk(entry.replace(/\/+$/, ""));
  // Like npm: a nested package.json brings its README and LICENSE.
  for (const rel of [...out].filter((f) => f.endsWith("/package.json"))) {
    const sub = rel.slice(0, -"/package.json".length);
    for (const name of readdirSync(join(dir, sub))) {
      if (/^(readme|license|licence)(\..*)?$/i.test(name)) out.add(`${sub}/${name}`);
    }
  }
  return [...out].sort();
}

function buildPayload(files) {
  const header = [];
  const chunks = [];
  for (const rel of files) {
    const full = join(root, rel);
    const data = readFileSync(full);
    header.push({ p: rel.replace(/\\/g, "/"), m: statSync(full).mode & 0o777, s: data.length });
    chunks.push(data);
  }
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(headerBuf.length, 0);
  return gzipSync(Buffer.concat([len, headerBuf, ...chunks]), { level: 9 });
}

// The executable trusts a native pack only if it matches the SHA-256 recorded
// here at build time (see src/cli/native-packs.ts).
function packHashes() {
  const packs = {};
  if (!packsDir) return packs;
  for (const kind of ["graph", "embed"]) {
    const name = `hivemind-native-${kind}-${target}.tar.gz`;
    const file = join(packsDir, name);
    try {
      const data = readFileSync(file);
      packs[kind] = { name, sha256: createHash("sha256").update(data).digest("hex") };
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return packs;
}

function main() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (!statSync(join(root, "bundle", "cli.js"), { throwIfNoEntry: false })) {
    throw new Error("bundle/cli.js missing: run `npm run build` first");
  }
  const runtimeVersion = execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim();
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });

  const files = packFiles();
  const payload = buildPayload(files);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  writeFileSync(join(work, "payload.bin"), payload);
  writeFileSync(join(work, "payload-info.json"), JSON.stringify({ version: pkg.version, sha256, node: runtimeVersion, target, packs: packHashes() }));
  copyFileSync(join(root, "scripts", "sea", "main.cjs"), join(work, "main.cjs"));
  writeFileSync(join(work, "sea-config.json"), JSON.stringify({
    main: "main.cjs",
    output: "sea-prep.blob",
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: { "payload.bin": "payload.bin", "payload-info.json": "payload-info.json" },
  }));
  run(nodeBin, ["--experimental-sea-config", "sea-config.json"], { cwd: work });

  copyFileSync(nodeBin, exe);
  chmodSync(exe, 0o755);
  if (isMac) run("codesign", ["--remove-signature", exe]);
  const postject = join(root, "node_modules", "postject", "dist", "cli.js");
  run(process.execPath, [
    postject, exe, "NODE_SEA_BLOB", join(work, "sea-prep.blob"),
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ...(isMac ? ["--macho-segment-name", "NODE_SEA"] : []),
  ]);
  if (isMac) run("codesign", ["--sign", "-", exe]);

  const smoke = execFileSync(exe, ["--version"], { encoding: "utf8", env: { ...process.env, HOME: work, USERPROFILE: work } }).trim();
  if (!smoke.includes(pkg.version)) throw new Error(`built executable reports "${smoke}", expected ${pkg.version}`);

  const asset = archive();
  const assetSha = createHash("sha256").update(readFileSync(asset)).digest("hex");
  writeFileSync(`${asset}.sha256`, `${assetSha}  ${asset.split(/[\\/]/).pop()}\n`);
  rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify({ target, version: pkg.version, node: runtimeVersion, exe, asset, sha256: assetSha, files: files.length, payloadBytes: payload.length, packs: Object.keys(packHashes()) }));
}

// The release asset wraps the executable so the download is a third of its size
// and keeps its exec bit: tar.gz where tar is native, zip on Windows.
function archive() {
  const name = exe.split(/[\\/]/).pop();
  if (isWindows) {
    const zip = join(outDir, `hivemind-${target}.zip`);
    rmSync(zip, { force: true });
    if (process.platform === "win32") {
      run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -LiteralPath $env:SEA_EXE -DestinationPath $env:SEA_ZIP"], {
        env: { ...process.env, SEA_EXE: exe, SEA_ZIP: zip },
      });
    } else {
      run("zip", ["-j", "-9", zip, exe]);
    }
    return zip;
  }
  const tgz = join(outDir, `hivemind-${target}.tar.gz`);
  run("tar", ["-czf", tgz, "-C", outDir, name]);
  return tgz;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
