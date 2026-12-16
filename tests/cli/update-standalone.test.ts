import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectInstallKind, runUpdate } from "../../src/cli/update.js";

// `hivemind update` inside the standalone executable: replace the executable,
// then re-run the NEW executable's install to refresh every agent's hooks.

let dir: string;
let out: ReturnType<typeof vi.spyOn>;
let err: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hm-upd-"));
  out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  out.mockRestore();
  err.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});
const text = () => [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("");
const exe = "/home/u/.hivemind/bin/hivemind";
const base = {
  currentVersionOverride: "1.2.3",
  latestVersionOverride: "1.3.0",
  installKindOverride: { kind: "standalone" as const, installDir: dirname(exe) },
  exePathOverride: exe,
  binaryInfoOverride: { version: "1.2.3", target: "linux-x64" },
  removeShim: () => {},
};

describe("hivemind update — standalone executable", () => {
  it("is detected only inside the executable", () => {
    expect(detectInstallKind(undefined, true)).toEqual({ kind: "standalone", installDir: dirname(process.execPath) });
    expect(detectInstallKind(join("/usr/lib", "node_modules", "@deeplake", "hivemind", "bundle", "cli.js"), false).kind).toBe("npm-global");
  });

  it("replaces the executable with the new release, then re-runs its install", async () => {
    const replace = vi.fn().mockResolvedValue(undefined);
    const spawn = vi.fn();
    const code = await runUpdate({ ...base, lockPathOverride: join(dir, "lock"), replaceExecutable: replace, spawn });
    expect(code).toBe(0);
    expect(replace).toHaveBeenCalledWith(exe, "1.3.0", "linux-x64", expect.anything());
    expect(spawn.mock.calls).toEqual([[exe, ["install", "--skip-auth"]]]);
    expect(text()).toContain("Updated to 1.3.0");
  });

  it("keeps the current version and does not refresh hooks when the download fails", async () => {
    const spawn = vi.fn();
    const code = await runUpdate({
      ...base,
      lockPathOverride: join(dir, "lock"),
      replaceExecutable: vi.fn().mockRejectedValue(new Error("checksum mismatch for x")),
      spawn,
    });
    expect(code).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(text()).toContain("checksum mismatch");
    expect(text()).toContain("current version (1.2.3) is unchanged");
  });

  it("refuses when the executable does not say its platform", async () => {
    const replace = vi.fn();
    const code = await runUpdate({ ...base, binaryInfoOverride: null, lockPathOverride: join(dir, "lock"), replaceExecutable: replace, spawn: vi.fn() });
    expect(code).toBe(1);
    expect(replace).not.toHaveBeenCalled();
  });

  it("dry-run says what it would do and changes nothing", async () => {
    const replace = vi.fn();
    const spawn = vi.fn();
    const code = await runUpdate({ ...base, dryRun: true, replaceExecutable: replace, spawn });
    expect(code).toBe(0);
    expect(replace).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(text()).toContain(`(dry-run) Would download hivemind 1.3.0 for this platform and replace ${exe}`);
  });
});
