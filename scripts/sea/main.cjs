"use strict";
// Entry point of the standalone hivemind executable: a Node single executable
// application (SEA) that carries its own Node runtime and the npm package.
//
//   hivemind <file.js|.mjs|.cjs> [args]  run that script exactly as `node` would.
//                                        Hook commands, MCP configs and every
//                                        spawn(process.execPath, [worker]) use it.
//   hivemind <anything else>             run the CLI from the embedded package,
//                                        unpacked once per build under
//                                        ~/.hivemind/runtime/<version>-<hash>/.
//
// The package is unpacked to disk rather than run from memory because the CLI
// copies its harness bundles into each assistant's own directory, and those
// bundles resolve sibling files and native add-ons relative to themselves.

const Module = require("node:module");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const SCRIPT_RE = /\.(?:c|m)?js$/i;
const PAYLOAD_ASSET = "payload.bin";
const INFO_ASSET = "payload-info.json";
const KEEP_RUNTIMES = 2;

function hivemindHome() {
  return path.join(os.homedir(), ".hivemind");
}

function runScript(file, rest) {
  const abs = path.resolve(file);
  process.argv = [process.execPath, abs, ...rest];
  Module.runMain(abs);
}

// `node -e <code>` for the few short probes the CLI runs in a child process.
function evalScript(code) {
  const evalRequire = Module.createRequire(path.join(process.cwd(), "[eval]"));
  new Function("require", "module", "process", code)(evalRequire, { exports: {} }, process);
}

// Payload layout: gzip( u32be headerLength | header JSON | file bytes... ).
// Header: [{ p: posix relative path, m: mode, s: size }], bytes in that order.
function decodePayload(gz) {
  const buf = zlib.gunzipSync(gz);
  const headerLength = buf.readUInt32BE(0);
  const entries = JSON.parse(buf.subarray(4, 4 + headerLength).toString("utf8"));
  let offset = 4 + headerLength;
  return entries.map((e) => {
    const data = buf.subarray(offset, offset + e.s);
    offset += e.s;
    if (data.length !== e.s) throw new Error(`payload truncated at ${e.p}`);
    return { path: e.p, mode: e.m, data };
  });
}

function safeJoin(root, rel) {
  const target = path.resolve(root, ...rel.split("/"));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`payload path escapes its root: ${rel}`);
  }
  return target;
}

function writeTree(root, files) {
  for (const f of files) {
    const target = safeJoin(root, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.data, { mode: f.mode & 0o777 });
  }
}

function pruneRuntimes(runtimeDir, keep) {
  let names;
  try {
    names = fs.readdirSync(runtimeDir);
  } catch {
    return;
  }
  const dirs = names
    .filter((n) => n !== keep && !n.startsWith("."))
    .map((n) => {
      const full = path.join(runtimeDir, n);
      try {
        return { full, mtime: fs.statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  for (const d of dirs.slice(KEEP_RUNTIMES - 1)) {
    try {
      fs.rmSync(d.full, { recursive: true, force: true });
    } catch { /* locked on Windows or concurrent run */ }
  }
  for (const n of names.filter((n) => n.startsWith(".tmp-"))) {
    const full = path.join(runtimeDir, n);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > 10 * 60 * 1000) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch { /* another process removed it */ }
  }
}

// Unpack the embedded package once per build. Concurrent first runs (several
// hooks at once after an update) each unpack into a private temp dir and race
// on one atomic rename; the losers discard their copy.
function ensureRuntime(info, readPayload, home = hivemindHome()) {
  const runtimeDir = path.join(home, "runtime");
  const name = `${info.version}-${info.sha256.slice(0, 12)}`;
  const root = path.join(runtimeDir, name);
  if (fs.existsSync(path.join(root, "package.json"))) return root;

  const gz = readPayload();
  const digest = crypto.createHash("sha256").update(gz).digest("hex");
  if (digest !== info.sha256) {
    throw new Error(`embedded package is corrupt (sha256 ${digest}, expected ${info.sha256})`);
  }
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(runtimeDir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    writeTree(tmp, decodePayload(gz));
    try {
      fs.renameSync(tmp, root);
    } catch (err) {
      if (!fs.existsSync(path.join(root, "package.json"))) throw err;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  pruneRuntimes(runtimeDir, name);
  return root;
}

function main() {
  const sea = require("node:sea");
  const [first, ...rest] = process.argv.slice(2);
  if (first === "-e" || first === "--eval") {
    evalScript(rest[0] ?? "");
    return;
  }
  if (first && SCRIPT_RE.test(first)) {
    runScript(first, rest);
    return;
  }
  const info = JSON.parse(sea.getAsset(INFO_ASSET, "utf8"));
  const root = ensureRuntime(info, () => Buffer.from(sea.getRawAsset(PAYLOAD_ASSET)));
  runScript(path.join(root, "bundle", "cli.js"), process.argv.slice(2));
}

let isSea = false;
try {
  isSea = require("node:sea").isSea();
} catch { /* not a single executable */ }

if (isSea) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`hivemind: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
} else {
  module.exports = { decodePayload, ensureRuntime, pruneRuntimes, safeJoin, SCRIPT_RE };
}
