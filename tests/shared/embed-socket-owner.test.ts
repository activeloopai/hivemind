import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownedByCurrentUser } from "../../src/embeddings/protocol.js";
import { EmbedClient } from "../../src/embeddings/client.js";

/**
 * The embed socket lives in the shared /tmp. A socket another local user
 * created first must never be used: it would receive every captured event and
 * search query, and could return any vectors and any pid to kill.
 */
const dir = mkdtempSync(join(tmpdir(), "hm-embed-owner-"));
afterEach(() => vi.restoreAllMocks());

describe.skipIf(process.platform === "win32")("embed socket ownership", () => {
  it("ownedByCurrentUser: own file true, missing file false", () => {
    const f = join(dir, "own");
    writeFileSync(f, "");
    expect(ownedByCurrentUser(f)).toBe(true);
    expect(ownedByCurrentUser(join(dir, "missing"))).toBe(false);
  });

  it("ownedByCurrentUser: a file of another uid is refused", () => {
    const f = join(dir, "other");
    writeFileSync(f, "");
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    expect(ownedByCurrentUser(f)).toBe(false);
  });

  it("ownedByCurrentUser: a platform with no uid (Windows) skips the check", () => {
    const real = process.getuid;
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
    try {
      expect(ownedByCurrentUser(join(dir, "missing"))).toBe(true);
    } finally {
      Object.defineProperty(process, "getuid", { value: real, configurable: true });
    }
  });

  it("the client does not connect to a socket of another uid", async () => {
    const uid = process.getuid!();
    // Plant a file where the socket goes; a different current uid makes it foreign.
    writeFileSync(join(dir, `hivemind-embed-${uid}.sock`), "");
    const client = new EmbedClient({ socketDir: dir, autoSpawn: false, timeoutMs: 200 } as never);
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    await expect((client as unknown as { connectOnce(): Promise<unknown> }).connectOnce())
      .rejects.toThrow(/not owned by this user/);
  });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
