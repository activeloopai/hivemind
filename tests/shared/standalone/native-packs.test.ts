import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasNativePack, installNativePack } from "../../../src/cli/native-packs.js";
import { ensureGraphDeps, linkRuntimeNodeModules } from "../../../src/cli/graph-deps.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hm-packs-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const bytes = Buffer.from("pack-bytes");
const info = {
  version: "0.9.0",
  target: "linux-arm64",
  packs: { graph: { name: "hivemind-native-graph-linux-arm64.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex") } },
};

describe("native packs", () => {
  it("knows which packs this build carries", () => {
    expect(hasNativePack("graph", info)).toBe(true);
    expect(hasNativePack("embed", info)).toBe(false);
    expect(hasNativePack("graph", null)).toBe(false);
  });

  it("downloads the pack of this exact release, checks the baked-in hash, unpacks it", () => {
    const urls: string[] = [];
    let unpackedInto = "";
    installNativePack("graph", dir, {
      info,
      download: (url, dest) => { urls.push(url); writeFileSync(dest, bytes); },
      extract: (_archive, into) => { unpackedInto = into; },
    });
    expect(urls).toEqual(["https://github.com/activeloopai/hivemind/releases/download/v0.9.0/hivemind-native-graph-linux-arm64.tar.gz"]);
    expect(unpackedInto).toBe(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses bytes that do not match and unpacks nothing", () => {
    let unpacked = false;
    expect(() => installNativePack("graph", dir, {
      info,
      download: (_url, dest) => writeFileSync(dest, "evil"),
      extract: () => { unpacked = true; },
    })).toThrow(/checksum mismatch/);
    expect(unpacked).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("says when this platform has no pack", () => {
    expect(() => installNativePack("embed", dir, { info })).toThrow(/no prebuilt embed pack for this platform \(linux-arm64\)/);
    expect(() => installNativePack("graph", dir, { info: null })).toThrow(/not the standalone executable/);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
  });

  it("rejects invalid version, pack name, or checksum metadata", () => {
    expect(() => installNativePack("graph", dir, { info: { ...info, version: "../bad" } })).toThrow(/invalid build version/);
    expect(() => installNativePack("graph", dir, {
      info: { ...info, packs: { graph: { name: "../evil.tar.gz", sha256: info.packs.graph.sha256 } } },
    })).toThrow(/invalid pack name/);
    expect(() => installNativePack("graph", dir, {
      info: { ...info, packs: { graph: { name: "g.tar.gz", sha256: "not-hex" } } },
    })).toThrow(/invalid pack checksum/);
  });

  it("links runtime node_modules to shared embed-deps node_modules when present", () => {
    const rt = join(dir, "runtime");
    const sharedDir = join(dir, "embed-deps");
    const sharedNm = join(sharedDir, "node_modules");
    mkdirSync(rt, { recursive: true });
    // No-op when shared node_modules does not exist yet.
    linkRuntimeNodeModules(rt, sharedNm);
    expect(existsSync(join(rt, "node_modules"))).toBe(false);
    // Standalone ensureGraphDeps links on install and on the already-present fast path.
    ensureGraphDeps({
      sharedDir,
      sharedNodeModules: sharedNm,
      specs: ["tree-sitter@^0.21.1"],
      standalone: true,
      runtimeRoot: rt,
      runNpm: (_specs, cwd) => { mkdirSync(join(cwd, "node_modules", "tree-sitter"), { recursive: true }); },
      runHeal: () => {},
      logFn: () => {},
      warnFn: () => {},
    });
    expect(readlinkSync(join(rt, "node_modules"))).toBe(sharedNm);
    // Simulate a new runtime unpacked after upgrade: fast path still links it.
    const rt2 = join(dir, "runtime-2");
    mkdirSync(rt2, { recursive: true });
    ensureGraphDeps({
      sharedDir,
      sharedNodeModules: sharedNm,
      specs: ["tree-sitter@^0.21.1"],
      standalone: true,
      runtimeRoot: rt2,
      runNpm: () => { throw new Error("should hit fast path"); },
      runHeal: () => { throw new Error("should hit fast path"); },
      logFn: () => {},
      warnFn: () => {},
    });
    expect(readlinkSync(join(rt2, "node_modules"))).toBe(sharedNm);
    // Idempotent repeat call.
    linkRuntimeNodeModules(rt2, sharedNm);
    expect(readlinkSync(join(rt2, "node_modules"))).toBe(sharedNm);
  });
});
