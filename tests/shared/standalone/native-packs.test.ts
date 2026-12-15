import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasNativePack, installNativePack } from "../../../src/cli/native-packs.js";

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
});
