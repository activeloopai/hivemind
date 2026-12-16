import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  isStandaloneBinary,
  scriptCommand,
  scriptRunner,
  standaloneBinaryPath,
  standaloneBuildInfo,
  tarBin,
} from "../../../src/utils/runtime.js";

const sea = (isSea: boolean, asset = '{"version":"1.2.3","target":"linux-x64","packs":{"graph":{"name":"g.tar.gz","sha256":"aa"}}}') =>
  (id: string) => (id === "node:sea" ? { isSea: () => isSea, getAsset: () => asset } : undefined);

describe("standalone runtime detection", () => {
  it("is the standalone executable only when node:sea says so", () => {
    expect(isStandaloneBinary(sea(true))).toBe(true);
    expect(isStandaloneBinary(sea(false))).toBe(false);
    expect(isStandaloneBinary(undefined)).toBe(false);
    expect(isStandaloneBinary(() => { throw new Error("no such builtin"); })).toBe(false);
  });

  it("is false under the node that runs this test", () => {
    expect(isStandaloneBinary()).toBe(false);
  });

  it("reads the build facts stamped into the executable", () => {
    expect(standaloneBuildInfo(sea(true))).toEqual({ version: "1.2.3", target: "linux-x64", packs: { graph: { name: "g.tar.gz", sha256: "aa" } } });
    expect(standaloneBuildInfo(sea(false))).toBeNull();
    expect(standaloneBuildInfo(sea(true, "not json"))).toBeNull();
    expect(standaloneBuildInfo(sea(true, '{"version":1}'))).toBeNull();
  });
});

describe("hook commands", () => {
  it("name the executable by absolute path inside the standalone build", () => {
    expect(scriptCommand("/h/.codex/hivemind/bundle/capture.js", true, "/h/.hivemind/bin/hivemind"))
      .toBe('"/h/.hivemind/bin/hivemind" "/h/.codex/hivemind/bundle/capture.js"');
    expect(scriptRunner(true, "/h/.hivemind/bin/hivemind")).toBe("/h/.hivemind/bin/hivemind");
  });

  it("keep node for an npm install", () => {
    expect(scriptCommand("/x/capture.js", false, "/usr/bin/node")).toBe('node "/x/capture.js"');
    expect(scriptRunner(false, "/usr/bin/node")).toBe("node");
  });

  it("omits quotes on simple Windows paths (safe in cmd.exe /c and PowerShell) and quotes paths with spaces", () => {
    expect(scriptCommand("C:\\Users\\alice\\.codex\\hivemind\\bundle\\capture.js", true, "C:\\Users\\alice\\.hivemind\\bin\\hivemind.exe"))
      .toBe('C:\\Users\\alice\\.hivemind\\bin\\hivemind.exe "C:\\Users\\alice\\.codex\\hivemind\\bundle\\capture.js"');
    expect(scriptCommand("C:\\Users\\Jane Doe\\.cursor\\hivemind\\bundle\\capture.js", true, "C:\\Users\\Jane Doe\\.hivemind\\bin\\hivemind.exe"))
      .toBe('"C:\\Users\\Jane Doe\\.hivemind\\bin\\hivemind.exe" "C:\\Users\\Jane Doe\\.cursor\\hivemind\\bundle\\capture.js"');
  });
});

describe("paths", () => {
  it("puts the executable under ~/.hivemind/bin, with .exe on Windows", () => {
    expect(standaloneBinaryPath("/home/a", "linux")).toBe(join("/home/a", ".hivemind", "bin", "hivemind"));
    expect(standaloneBinaryPath("/home/a", "win32")).toBe(join("/home/a", ".hivemind", "bin", "hivemind.exe"));
  });

  it("uses System32's tar on Windows, never a Git Bash tar from PATH", () => {
    expect(tarBin("linux")).toBe("tar");
    expect(tarBin("win32", "D:\\Win")).toBe(join("D:\\Win", "System32", "tar.exe"));
    expect(tarBin("win32", undefined)).toBe(join("C:\\Windows", "System32", "tar.exe"));
  });
});
