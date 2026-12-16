import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const launcher = join(__dirname, "..", "..", "..", "harnesses", "claude-code", "bin", "run-hook.sh");
const posix = process.platform !== "win32";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "hm-launch-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function fakeProgram(path: string, name: string) {
  writeFileSync(path, `#!/bin/sh\necho "${name} $*"\n`);
  chmodSync(path, 0o755);
}

describe.runIf(posix)("Claude Code / Codex plugin hook launcher", () => {
  it("is the same file for both plugins", () => {
    expect(readFileSync(launcher, "utf-8")).toBe(readFileSync(launcher.replace("claude-code", "codex"), "utf-8"));
  });

  it("runs the hook with the standalone executable when it is installed", () => {
    mkdirSync(join(home, ".hivemind", "bin"), { recursive: true });
    fakeProgram(join(home, ".hivemind", "bin", "hivemind"), "standalone");
    const out = execFileSync("sh", [launcher, "/p/bundle/capture.js"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf-8" });
    expect(out.trim()).toBe("standalone /p/bundle/capture.js");
  });

  it("falls back to node from PATH for an npm install", () => {
    mkdirSync(join(home, "path"));
    fakeProgram(join(home, "path", "node"), "node");
    const out = execFileSync("sh", [launcher, "/p/bundle/capture.js"], { env: { HOME: home, PATH: `${join(home, "path")}:/usr/bin:/bin` }, encoding: "utf-8" });
    expect(out.trim()).toBe("node /p/bundle/capture.js");
  });

  it("takes the .exe name Git Bash sees on Windows", () => {
    mkdirSync(join(home, ".hivemind", "bin"), { recursive: true });
    fakeProgram(join(home, ".hivemind", "bin", "hivemind.exe"), "exe");
    const out = execFileSync("sh", [launcher, "a.js"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf-8" });
    expect(out.trim()).toBe("exe a.js");
  });
});
