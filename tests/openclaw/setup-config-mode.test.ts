import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * ~/.openclaw/openclaw.json holds channel bot tokens and model API keys. The
 * setup helpers rewrote it through a new tmp file and a .bak copy, both at the
 * umask default (0644), so a 0600 config became readable by other users.
 */

let TEMP_HOME = "";
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, homedir: () => TEMP_HOME };
});

beforeEach(() => { TEMP_HOME = mkdtempSync(join(tmpdir(), "oc-mode-")); });
afterEach(() => rmSync(TEMP_HOME, { recursive: true, force: true }));

function writeConfig(body: unknown): string {
  mkdirSync(join(TEMP_HOME, ".openclaw"), { recursive: true });
  const p = join(TEMP_HOME, ".openclaw", "openclaw.json");
  writeFileSync(p, JSON.stringify(body), { mode: 0o600 });
  return p;
}

const modes = () => readdirSync(join(TEMP_HOME, ".openclaw"))
  .map((f) => [f, statSync(join(TEMP_HOME, ".openclaw", f)).mode & 0o777] as const);

describe.skipIf(process.platform === "win32")("openclaw setup keeps the config private", () => {
  it("ensureHivemindAllowlisted keeps 0600 on the config and its backup", async () => {
    const { ensureHivemindAllowlisted } = await import("../../harnesses/openclaw/src/setup-config.js");
    writeConfig({ tools: { alsoAllow: ["other"] }, channels: { telegram: { botToken: "SECRET" } } });
    ensureHivemindAllowlisted();
    const m = modes();
    expect(m.length).toBeGreaterThanOrEqual(2);
    for (const [f, mode] of m) expect([f, mode]).toEqual([f, 0o600]);
  });

  it("toggleAutoUpdateConfig keeps 0600 on the config and its backup", async () => {
    const { toggleAutoUpdateConfig } = await import("../../harnesses/openclaw/src/setup-config.js");
    writeConfig({ plugins: { entries: { hivemind: { config: { autoUpdate: true } } } } });
    toggleAutoUpdateConfig(false);
    const m = modes();
    expect(m.length).toBeGreaterThanOrEqual(2);
    for (const [f, mode] of m) expect([f, mode]).toEqual([f, 0o600]);
  });
});
