/**
 * Prebuilt native add-on packs for the standalone executable.
 *
 * The code graph (tree-sitter parsers) and local embeddings
 * (@huggingface/transformers + onnxruntime-node + sharp) are native add-ons.
 * An npm install builds them with npm, and on linux-arm64 with a C++
 * compiler. The standalone executable has neither, so each release also
 * carries, per platform, a `node_modules` tree built by CI with the same Node
 * the executable embeds. Their SHA-256 values are baked into the executable
 * (payload-info.json, see scripts/sea/build.mjs), so a pack is trusted only
 * when it matches what this exact build expects.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_BASE_URL } from "./standalone.js";
import { standaloneBuildInfo, tarBin, type StandaloneBuildInfo } from "../utils/runtime.js";

export type PackKind = "graph" | "embed";
const SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_PACK_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_SHA256_RE = /^[0-9a-f]{64}$/i;

export interface PackDeps {
  info?: StandaloneBuildInfo | null;
  /** Download url to dest. Default: a child of this executable runs fetch(). */
  download?: (url: string, dest: string) => void;
  extract?: (archive: string, dir: string) => void;
}

// Synchronous on purpose: graph provisioning runs inside synchronous install
// code. The child is this same executable (`hivemind -e`), so no curl or node
// is needed on the machine.
const FETCH_TO_FILE = `
const fs = require("node:fs");
fetch(process.env.HIVEMIND_PACK_URL, { redirect: "follow", signal: AbortSignal.timeout(900000) })
  .then(async (r) => {
    if (!r.ok) throw new Error("HTTP " + r.status);
    fs.writeFileSync(process.env.HIVEMIND_PACK_DEST, Buffer.from(await r.arrayBuffer()));
  })
  .catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(2); });
`;

function defaultDownload(url: string, dest: string): void {
  const r = spawnSync(process.execPath, ["-e", FETCH_TO_FILE], {
    env: { ...process.env, HIVEMIND_PACK_URL: url, HIVEMIND_PACK_DEST: dest },
    encoding: "utf-8",
    windowsHide: true,
    timeout: 960_000,
  });
  if (r.status !== 0) throw new Error(`download of ${url} failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
}

function defaultExtract(archive: string, dir: string): void {
  execFileSync(tarBin(), ["-xzf", archive, "-C", dir], { stdio: "ignore", windowsHide: true });
}

/** True when the running executable has a prebuilt pack of this kind for its platform. */
export function hasNativePack(kind: PackKind, info: StandaloneBuildInfo | null = standaloneBuildInfo()): boolean {
  return info?.packs?.[kind] !== undefined;
}

/**
 * Download, verify and unpack one pack into `<sharedDir>/node_modules`.
 * Throws when this build has no pack of that kind or the bytes do not match.
 */
export function installNativePack(kind: PackKind, sharedDir: string, deps: PackDeps = {}): void {
  const info = deps.info !== undefined ? deps.info : standaloneBuildInfo();
  const pack = info?.packs?.[kind];
  if (!info || !pack) throw new Error(`no prebuilt ${kind} pack for this platform (${info?.target ?? "not the standalone executable"})`);
  if (!SAFE_VERSION_RE.test(info.version)) throw new Error(`invalid build version: ${info.version}`);
  if (!SAFE_PACK_NAME_RE.test(pack.name) || pack.name.includes("..")) throw new Error(`invalid pack name: ${pack.name}`);
  if (!SAFE_SHA256_RE.test(pack.sha256)) throw new Error(`invalid pack checksum for ${pack.name}`);
  const url = `${RELEASE_BASE_URL}/v${info.version}/${pack.name}`;
  const work = join(sharedDir, `.pack-${randomBytes(4).toString("hex")}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    const archive = join(work, pack.name);
    (deps.download ?? defaultDownload)(url, archive);
    const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (actual !== pack.sha256) throw new Error(`checksum mismatch for ${pack.name}: got ${actual}, expected ${pack.sha256}`);
    (deps.extract ?? defaultExtract)(archive, sharedDir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
