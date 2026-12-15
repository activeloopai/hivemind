import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The skillify worker's tmp dir holds config.json with the org token. Its name
 * used to be predictable (`deeplake-skillify-<projectKey>-<Date.now()>`) and
 * `mkdirSync(..., { recursive: true })` accepts a dir that already exists. So
 * another local user could create it first and plant a symlink at
 * config.json: the token was then written through it.
 */

const spawned: string[][] = [];
vi.mock("../../src/utils/spawn-detached.js", () => ({
  spawnDetachedNodeWorker: (path: string, args: string[]) => { spawned.push([path, ...args]); },
}));
vi.mock("../../src/skillify/gate-runner.js", () => ({ findAgentBin: () => "/bin/true" }));

const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  spawned.length = 0;
});

describe("spawnSkillifyWorker tmp dir", () => {
  it.skipIf(process.platform === "win32")("never writes the token into a dir someone else created first", async () => {
    const { spawnSkillifyWorker } = await import("../../src/skillify/spawn-skillify-worker.js");
    const now = 1_765_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const projectKey = `k${process.pid}`;
    // The "attacker": a pre-made dir at the predictable name, with a symlink.
    const planted = join(tmpdir(), `deeplake-skillify-${projectKey}-${now}`);
    const loot = join(mkdtempSync(join(tmpdir(), "loot-")), "stolen.json");
    made.push(planted, join(loot, ".."));
    mkdirSync(planted, { recursive: true });
    writeFileSync(loot, "");
    symlinkSync(loot, join(planted, "config.json"));

    spawnSkillifyWorker({
      config: { apiUrl: "u", token: "SECRET-TOKEN", orgId: "o", workspaceId: "w", sessionsTableName: "s", skillsTableName: "k", userName: "me" } as any,
      cwd: "/x", projectKey, project: "p", bundleDir: "/b", agent: "claude_code",
      scopeConfig: { scope: "me", team: [], install: "project" } as any, reason: "test",
    });

    expect(readFileSync(loot, "utf-8")).not.toContain("SECRET-TOKEN");
    const cfgPath = spawned[0][1];
    made.push(join(cfgPath, ".."));
    expect(cfgPath.startsWith(planted + "/")).toBe(false);
    expect(lstatSync(cfgPath).isSymbolicLink()).toBe(false);
    expect(statSync(join(cfgPath, "..")).mode & 0o777).toBe(0o700);
    expect(existsSync(cfgPath)).toBe(true);
  });
});
