import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeArchivePaths,
  assetName,
  cleanupBinDir,
  exeName,
  parseSha256File,
  PROFILE_MARKER,
  removeProfileLines,
  replaceExecutable,
  uninstallStandalone,
} from "../../../src/cli/standalone.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hm-standalone-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("release asset names", () => {
  it("match what scripts/sea/build.mjs produces", () => {
    expect(assetName("linux-arm64-musl")).toBe("hivemind-linux-arm64-musl.tar.gz");
    expect(assetName("windows-x64")).toBe("hivemind-windows-x64.zip");
    expect(exeName("darwin-arm64")).toBe("hivemind-darwin-arm64");
    expect(exeName("windows-arm64")).toBe("hivemind-windows-arm64.exe");
  });

  it("parse a sha256sum line and refuse anything else", () => {
    const h = "a".repeat(64);
    expect(parseSha256File(`${h}  hivemind-linux-x64.tar.gz\n`)).toBe(h);
    expect(parseSha256File(h.toUpperCase())).toBe(h);
    expect(parseSha256File("<html>Not Found</html>")).toBeNull();
    expect(parseSha256File("abc")).toBeNull();
  });

  it("refuses archive member paths that escape the extraction dir", () => {
    expect(() => assertSafeArchivePaths(["hivemind-linux-x64", ""])).not.toThrow();
    expect(() => assertSafeArchivePaths(["../evil"])).toThrow(/unsafe entry path/);
    expect(() => assertSafeArchivePaths(["/etc/passwd"])).toThrow(/unsafe entry path/);
    expect(() => assertSafeArchivePaths(["C:\\Windows\\evil.exe"])).toThrow(/unsafe entry path/);
  });
});

describe("replaceExecutable", () => {
  function setup(platform: NodeJS.Platform = "linux") {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const exe = join(binDir, platform === "win32" ? "hivemind.exe" : "hivemind");
    writeFileSync(exe, "old");
    const archive = Buffer.from("archive-bytes");
    const target = platform === "win32" ? "windows-x64" : "linux-x64";
    const urls: string[] = [];
    const deps = {
      platform,
      fetchBytes: async (url: string) => {
        urls.push(url);
        return url.endsWith(".sha256") ? Buffer.from(`${sha(archive)}  x\n`) : archive;
      },
      extract: (_archive: string, into: string) => writeFileSync(join(into, exeName(target)), "new"),
      runExe: () => "0.9.0\n",
    };
    return { binDir, exe, target, deps, urls, archive };
  }

  it("downloads the versioned asset, verifies it and swaps it in", async () => {
    const { exe, target, deps, urls } = setup();
    await replaceExecutable(exe, "0.9.0", target, deps);
    expect(readFileSync(exe, "utf-8")).toBe("new");
    expect(urls[0]).toBe("https://github.com/activeloopai/hivemind/releases/download/v0.9.0/hivemind-linux-x64.tar.gz");
    expect(urls[1]).toBe(`${urls[0]}.sha256`);
  });

  it("leaves the current executable when the checksum does not match", async () => {
    const { exe, target, deps } = setup();
    deps.fetchBytes = async (url: string) => (url.endsWith(".sha256") ? Buffer.from(`${"0".repeat(64)}  x`) : Buffer.from("tampered"));
    await expect(replaceExecutable(exe, "0.9.0", target, deps)).rejects.toThrow(/checksum mismatch/);
    expect(readFileSync(exe, "utf-8")).toBe("old");
  });

  it("leaves the current executable when the new one reports another version", async () => {
    const { exe, target, deps } = setup();
    deps.runExe = () => "0.8.9";
    await expect(replaceExecutable(exe, "0.9.0", target, deps)).rejects.toThrow(/expected 0.9.0/);
    deps.runExe = () => "10.9.0";
    await expect(replaceExecutable(exe, "0.9.0", target, deps)).rejects.toThrow(/expected 0.9.0/);
    expect(readFileSync(exe, "utf-8")).toBe("old");
  });

  it("rejects invalid release version or target before fetching", async () => {
    const { exe, target, deps, urls } = setup();
    await expect(replaceExecutable(exe, "99.0.0/../../evil", target, deps)).rejects.toThrow(/invalid release version/);
    await expect(replaceExecutable(exe, "0.9.0", "../evil", deps)).rejects.toThrow(/invalid release target/);
    expect(urls).toEqual([]);
  });

  it("refuses a symlink at the extracted executable path", async () => {
    const { exe, target, deps } = setup();
    deps.extract = (_archive: string, into: string) => symlinkSync("/bin/sh", join(into, exeName(target)));
    await expect(replaceExecutable(exe, "0.9.0", target, deps)).rejects.toThrow(/does not contain/);
    expect(readFileSync(exe, "utf-8")).toBe("old");
  });

  it("refuses an archive without the executable", async () => {
    const { exe, target, deps } = setup();
    deps.extract = () => {};
    await expect(replaceExecutable(exe, "0.9.0", target, deps)).rejects.toThrow(/does not contain/);
    expect(readFileSync(exe, "utf-8")).toBe("old");
  });

  it("on Windows moves the running .exe aside, and the next update removes it", async () => {
    const { binDir, exe, target, deps } = setup("win32");
    await replaceExecutable(exe, "0.9.0", target, deps);
    expect(readFileSync(exe, "utf-8")).toBe("new");
    const aside = (await import("node:fs")).readdirSync(binDir).filter((n) => n.includes(".old-"));
    expect(aside).toHaveLength(1);
    cleanupBinDir(binDir);
    expect((await import("node:fs")).readdirSync(binDir)).toEqual(["hivemind.exe"]);
  });
});

describe("removeProfileLines", () => {
  it("removes only the installer's marked PATH line", () => {
    const rc = join(dir, ".bashrc");
    writeFileSync(rc, `alias ll='ls -l'\nexport PATH="$HOME/.local/bin:$PATH" ${PROFILE_MARKER}\nexport EDITOR=vim\n`);
    expect(removeProfileLines(dir)).toEqual([rc]);
    expect(readFileSync(rc, "utf-8")).toBe("alias ll='ls -l'\nexport EDITOR=vim\n");
    expect(removeProfileLines(dir)).toEqual([]);
  });
});

describe("uninstallStandalone", () => {
  it("removes the executable, its link, its runtime and its PATH line (POSIX)", () => {
    const exe = join(dir, ".hivemind", "bin", "hivemind");
    mkdirSync(join(dir, ".hivemind", "bin"), { recursive: true });
    mkdirSync(join(dir, ".hivemind", "runtime", "1.0.0-abc"), { recursive: true });
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    mkdirSync(join(dir, ".deeplake"), { recursive: true });
    writeFileSync(exe, "bin");
    writeFileSync(join(dir, ".deeplake", "credentials.json"), "{}");
    symlinkSync(exe, join(dir, ".local", "bin", "hivemind"));
    writeFileSync(join(dir, ".zshrc"), `export PATH="$HOME/.local/bin:$PATH" ${PROFILE_MARKER}\n`);
    uninstallStandalone({ home: dir, exePath: exe, platform: "linux" });
    expect(existsSync(exe)).toBe(false);
    expect(existsSync(join(dir, ".hivemind", "bin"))).toBe(false);
    expect(existsSync(join(dir, ".hivemind", "runtime"))).toBe(false);
    expect(existsSync(join(dir, ".local", "bin", "hivemind"))).toBe(false);
    expect(readFileSync(join(dir, ".zshrc"), "utf-8")).not.toContain(PROFILE_MARKER);
    // Memory and credentials are the user's, as with an npm uninstall.
    expect(existsSync(join(dir, ".deeplake", "credentials.json"))).toBe(true);
  });

  it("removes a private-runtime launcher script at ~/.local/bin/hivemind", () => {
    const exe = join(dir, ".hivemind", "bin", "hivemind");
    mkdirSync(join(dir, ".hivemind", "bin"), { recursive: true });
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    writeFileSync(exe, "bin");
    const link = join(dir, ".local", "bin", "hivemind");
    writeFileSync(link, "#!/bin/sh\n# hivemind private-runtime launcher\nexec /x \"$@\"\n");
    uninstallStandalone({ home: dir, exePath: exe, platform: "linux" });
    expect(existsSync(link)).toBe(false);
  });

  it("skips an oversized file at ~/.local/bin/hivemind", () => {
    const exe = join(dir, ".hivemind", "bin", "hivemind");
    mkdirSync(join(dir, ".hivemind", "bin"), { recursive: true });
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    writeFileSync(exe, "bin");
    const link = join(dir, ".local", "bin", "hivemind");
    writeFileSync(link, "hivemind private-runtime launcher" + "x".repeat(5000));
    uninstallStandalone({ home: dir, exePath: exe, platform: "linux" });
    expect(existsSync(link)).toBe(true);
  });

  it("leaves a ~/.local/bin/hivemind that is not ours", () => {
    const exe = join(dir, ".hivemind", "bin", "hivemind");
    mkdirSync(join(dir, ".hivemind", "bin"), { recursive: true });
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    writeFileSync(exe, "bin");
    writeFileSync(join(dir, ".local", "bin", "hivemind"), "#!/bin/sh\necho someone else's\n");
    uninstallStandalone({ home: dir, exePath: exe, platform: "linux" });
    expect(existsSync(join(dir, ".local", "bin", "hivemind"))).toBe(true);
  });

  it("on Windows takes the bin dir off PATH and deletes the running .exe after exit", () => {
    const exe = join(dir, ".hivemind", "bin", "hivemind.exe");
    mkdirSync(join(dir, ".hivemind", "bin"), { recursive: true });
    writeFileSync(exe, "bin");
    const removed: string[] = [];
    const later: string[] = [];
    uninstallStandalone({
      home: dir, exePath: exe, platform: "win32",
      removeFromUserPath: (d) => removed.push(d),
      deleteLater: (f) => later.push(f),
    });
    expect(removed).toEqual([join(dir, ".hivemind", "bin")]);
    expect(later).toHaveLength(1);
    expect(later[0]).toMatch(/hivemind\.exe\.old-\d+$/);
    expect(existsSync(exe)).toBe(false);
  });
});
