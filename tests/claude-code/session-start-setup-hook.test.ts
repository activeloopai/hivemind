import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Source-level tests for src/hooks/session-start-setup.ts. This hook
 * handles three things on a fresh session: table setup, userName
 * backfill, and version check + auto-update. Mocks the boundaries:
 * readStdin, loadCredentials, saveCredentials, loadConfig, DeeplakeApi,
 * global fetch (for the GitHub version lookup), and execSync (for the
 * claude-plugin update call).
 */

const stdinMock = vi.fn();
const loadCredsMock = vi.fn();
const saveCredsMock = vi.fn();
const loadConfigMock = vi.fn();
const debugLogMock = vi.fn();
const ensureTableMock = vi.fn();
const ensureSessionsTableMock = vi.fn();
const autoUpdateMock = vi.fn();
const embedWarmupMock = vi.fn();
const spawnDetachedMock = vi.fn();
const recoveryMock = vi.fn();

vi.mock("../../src/utils/stdin.js", () => ({ readStdin: (...a: any[]) => stdinMock(...a) }));
vi.mock("../../src/commands/auth.js", () => ({
  loadCredentials: (...a: any[]) => loadCredsMock(...a),
  saveCredentials: (...a: any[]) => saveCredsMock(...a),
}));
vi.mock("../../src/config.js", () => ({ loadConfig: (...a: any[]) => loadConfigMock(...a) }));
vi.mock("../../src/utils/debug.js", () => ({
  log: (_t: string, msg: string) => debugLogMock(msg),
  utcTimestamp: () => "2026-04-17 00:00:00 UTC",
}));
vi.mock("../../src/deeplake-api.js", () => ({
  DeeplakeApi: class {
    ensureTable() { return ensureTableMock(); }
    ensureSessionsTable(t: string) { return ensureSessionsTableMock(t); }
  },
}));
vi.mock("../../src/hooks/shared/autoupdate.js", () => ({
  autoUpdate: (...a: any[]) => autoUpdateMock(...a),
}));
// The hook no longer provisions graph-deps inline: a cold npm install +
// native compile can exceed the ~120s hook timeout, so it spawns a DETACHED
// worker via spawnDetachedNodeWorker. Mock that boundary and assert the hook
// spawns graph-deps-worker.js (and BEFORE the credentials gate).
vi.mock("../../src/capture-recovery/trigger.js", () => ({
  maybeSpawnCaptureRecovery: (...a: any[]) => recoveryMock(...a),
}));
vi.mock("../../src/utils/spawn-detached.js", () => ({
  spawnDetachedNodeWorker: (...a: any[]) => spawnDetachedMock(...a),
}));
vi.mock("../../src/embeddings/client.js", () => ({
  EmbedClient: class {
    async warmup() { return embedWarmupMock(); }
  },
}));
// `embeddingsDisabled()` walks the real filesystem looking for
// @huggingface/transformers, which is no longer in this repo's node_modules
// (it's installed once into ~/.hivemind/embed-deps via `hivemind embeddings
// install`). Without this mock the warmup branch is never reached and every
// assertion below would land on the "skipped: no-transformers" log line. We
// still honor the EMBEDDINGS_DISABLED_FOR_TEST env so the master-flag branch
// test below behaves like the production user-disabled path.
vi.mock("../../src/embeddings/disable.js", () => ({
  embeddingsDisabled: () => process.env.EMBEDDINGS_DISABLED_FOR_TEST === "1",
  embeddingsStatus: () =>
    process.env.EMBEDDINGS_DISABLED_FOR_TEST === "1" ? "user-disabled" : "enabled",
}));

// We also need to control global.fetch for the GitHub version lookup.
const originalFetch = global.fetch;
const fetchMock = vi.fn();

// Env keys touched by tests in this file. Recorded so afterEach() can
// restore them — without this, a test that sets e.g.
// EMBEDDINGS_DISABLED_FOR_TEST=1 would leak the disabled state into
// every later test in the same vitest worker (next runHook() call without
// that key wouldn't clear it, since runHook() only updates the keys
// passed in). That's exactly the order-dependence CodeRabbit flagged.
const TOUCHED_ENV_KEYS = [
  "HIVEMIND_WIKI_WORKER",
  "HIVEMIND_EMBED_WARMUP",
  "EMBEDDINGS_DISABLED_FOR_TEST",
] as const;
const _origEnv: Record<string, string | undefined> = {};

async function runHook(env: Record<string, string | undefined> = {}): Promise<void> {
  for (const k of TOUCHED_ENV_KEYS) {
    if (!(k in _origEnv)) _origEnv[k] = process.env[k];
  }
  delete process.env.HIVEMIND_WIKI_WORKER;
  for (const [k, v] of Object.entries(env)) {
    if (!(k in _origEnv)) _origEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
  global.fetch = fetchMock;
  await import("../../src/hooks/session-start-setup.js");
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
}

const validConfig = {
  token: "t", orgId: "o", orgName: "acme", workspaceId: "default",
  userName: "alice", apiUrl: "http://example", tableName: "memory",
  sessionsTableName: "sessions",
};

beforeEach(() => {
  stdinMock.mockReset().mockResolvedValue({ session_id: "sid-1", cwd: "/x" });
  loadCredsMock.mockReset().mockReturnValue({
    token: "tok", orgId: "o", orgName: "acme", userName: "alice",
  });
  saveCredsMock.mockReset();
  loadConfigMock.mockReset().mockReturnValue(validConfig);
  debugLogMock.mockReset();
  ensureTableMock.mockReset().mockResolvedValue(undefined);
  ensureSessionsTableMock.mockReset().mockResolvedValue(undefined);
  autoUpdateMock.mockReset().mockResolvedValue(undefined);
  embedWarmupMock.mockReset().mockResolvedValue(true);
  spawnDetachedMock.mockReset();
  fetchMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ version: "0.0.1" }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  global.fetch = originalFetch;
  // Restore env keys the tests may have mutated via runHook(), so later
  // tests in this file (and other test files in the same worker) start
  // from a clean process.env.
  for (const [k, v] of Object.entries(_origEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(_origEnv)) delete _origEnv[k];
});

describe("session-start-setup hook — guards", () => {
  it("returns without reading stdin when HIVEMIND_WIKI_WORKER=1", async () => {
    await runHook({ HIVEMIND_WIKI_WORKER: "1" });
    expect(stdinMock).not.toHaveBeenCalled();
  });

  it("returns when no credentials are loaded", async () => {
    loadCredsMock.mockReturnValue(null);
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith("no credentials");
    expect(ensureTableMock).not.toHaveBeenCalled();
  });

  it("returns when credentials have no token", async () => {
    loadCredsMock.mockReturnValue({ token: "", userName: "alice" });
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith("no credentials");
  });
});

describe("session-start-setup hook — graph-deps provisioning (detached worker)", () => {
  const spawnedGraphDeps = () =>
    spawnDetachedMock.mock.calls.find(([p]) => typeof p === "string" && p.endsWith("graph-deps-worker.js"));

  it("spawns the graph-deps worker detached once on the happy path (NOT inline)", async () => {
    await runHook();
    expect(spawnedGraphDeps()).toBeDefined();
  });

  it("spawns graph-deps even when there are NO credentials (local, login-independent)", async () => {
    loadCredsMock.mockReturnValue(null);
    await runHook();
    // The worker spawn must fire BEFORE the credentials early-return.
    expect(spawnedGraphDeps()).toBeDefined();
    expect(debugLogMock).toHaveBeenCalledWith("no credentials");
  });

  it("spawns the graph-deps worker BEFORE loadCredentials (ordering)", async () => {
    let graphAt = -1;
    let credsAt = -1;
    let counter = 0;
    spawnDetachedMock.mockImplementation((p: string) => { if (p.endsWith("graph-deps-worker.js")) graphAt = counter++; });
    loadCredsMock.mockImplementation(() => { credsAt = counter++; return { token: "tok", userName: "alice" }; });
    await runHook();
    expect(graphAt).toBeGreaterThanOrEqual(0);
    expect(credsAt).toBeGreaterThanOrEqual(0);
    expect(graphAt).toBeLessThan(credsAt);
  });

  it("the detached spawn does not block the rest of the hook (table setup still runs)", async () => {
    // spawnDetachedNodeWorker is fire-and-forget: the hook proceeds to its
    // credentialed table-setup work without awaiting the worker.
    await runHook();
    expect(spawnedGraphDeps()).toBeDefined();
    expect(ensureTableMock).toHaveBeenCalled();
  });
});

describe("session-start-setup hook — userName backfill", () => {
  it("backfills userName via node:os when missing and saves creds", async () => {
    loadCredsMock.mockReturnValue({ token: "tok", orgId: "o", orgName: "acme" });
    await runHook();
    expect(saveCredsMock).toHaveBeenCalled();
    expect(debugLogMock).toHaveBeenCalledWith(
      expect.stringMatching(/^backfilled userName: /),
    );
  });

  it("does not call saveCredentials when userName already set", async () => {
    // Default creds in beforeEach have userName=alice.
    await runHook();
    expect(saveCredsMock).not.toHaveBeenCalled();
  });
});

describe("session-start-setup hook — table setup", () => {
  it("ensures both tables on the happy path", async () => {
    await runHook();
    expect(ensureTableMock).toHaveBeenCalled();
    expect(ensureSessionsTableMock).toHaveBeenCalledWith("sessions");
    expect(debugLogMock).toHaveBeenCalledWith("setup complete");
  });

  it("swallows setup errors and logs them", async () => {
    ensureTableMock.mockRejectedValue(new Error("table boom"));
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith("setup failed: table boom");
  });

  it("skips setup entirely when session_id is empty", async () => {
    stdinMock.mockResolvedValue({ session_id: "", cwd: "/x" });
    await runHook();
    expect(ensureTableMock).not.toHaveBeenCalled();
  });

  it("skips setup when loadConfig returns null", async () => {
    loadConfigMock.mockReturnValue(null);
    await runHook();
    expect(ensureTableMock).not.toHaveBeenCalled();
  });
});

describe("session-start-setup hook — centralized autoupdate", () => {
  // The autoUpdate helper is exhaustively tested in autoupdate.test.ts.
  // Here we only verify the hook calls it correctly (right agent ID) and
  // doesn't reach for the legacy version-check / execSync / GitHub-raw
  // probe.

  it("invokes autoUpdate exactly once with agent: 'claude'", async () => {
    await runHook();
    expect(autoUpdateMock).toHaveBeenCalledTimes(1);
    expect(autoUpdateMock.mock.calls[0][1]).toEqual({ agent: "claude" });
  });

  it("does not call fetch (legacy GitHub-raw version probe)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("should not be called"));
    await runHook();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("autoUpdate fires BEFORE the table-setup ensureTable call", async () => {
    let autoUpdateAt = -1;
    let ensureTableAt = -1;
    let counter = 0;
    autoUpdateMock.mockImplementation(async () => { autoUpdateAt = counter++; });
    ensureTableMock.mockImplementation(async () => { ensureTableAt = counter++; });
    await runHook();
    expect(autoUpdateAt).toBeGreaterThanOrEqual(0);
    expect(ensureTableAt).toBeGreaterThanOrEqual(0);
    expect(autoUpdateAt).toBeLessThan(ensureTableAt);
  });
});

describe("session-start-setup hook — embed daemon warmup", () => {
  it("calls EmbedClient.warmup() by default and logs the outcome", async () => {
    await runHook();
    expect(embedWarmupMock).toHaveBeenCalledTimes(1);
    expect(debugLogMock).toHaveBeenCalledWith("embed daemon warmup: ok");
  });

  it("logs 'failed' when warmup returns false", async () => {
    embedWarmupMock.mockResolvedValue(false);
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith("embed daemon warmup: failed");
  });

  it("logs the thrown message when warmup rejects", async () => {
    embedWarmupMock.mockRejectedValue(new Error("daemon spawn failed"));
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith(
      expect.stringContaining("embed daemon warmup threw: daemon spawn failed"),
    );
  });

  it("skips warmup when HIVEMIND_EMBED_WARMUP=false", async () => {
    await runHook({ HIVEMIND_EMBED_WARMUP: "false" });
    expect(embedWarmupMock).not.toHaveBeenCalled();
    expect(debugLogMock).toHaveBeenCalledWith(
      "embed daemon warmup skipped via HIVEMIND_EMBED_WARMUP=false",
    );
  });

  it("skips warmup when the user has disabled embeddings in config", async () => {
    await runHook({ EMBEDDINGS_DISABLED_FOR_TEST: "1" });
    expect(embedWarmupMock).not.toHaveBeenCalled();
    expect(debugLogMock).toHaveBeenCalledWith(
      "embed daemon warmup skipped: embeddings disabled in ~/.deeplake/config.json (run `hivemind embeddings enable` to opt in)",
    );
  });
});

describe("session-start-setup hook — fatal catch", () => {
  it("catches a stdin throw and exits 0", async () => {
    stdinMock.mockRejectedValue(new Error("stdin boom"));
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await runHook();
    await new Promise(r => setImmediate(r));
    expect(debugLogMock).toHaveBeenCalledWith("fatal: stdin boom");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

// (Version-helper edge cases — fetch ok:false, missing version field,
// isNewer comparison — are tested at the layer they belong to:
// `src/cli/update.ts` and the autoUpdate helper itself, not in the
// per-agent setup hook.)

describe("session-start-setup hook — .hivemind collect:false", () => {
  let hmDir = "";
  afterEach(() => { if (hmDir) rmSync(hmDir, { recursive: true, force: true }); hmDir = ""; });

  it("does nothing in a collect:false tree — no worker spawn, no creds, no table setup", async () => {
    hmDir = mkdtempSync(join(tmpdir(), "setup-hivemind-"));
    writeFileSync(join(hmDir, ".hivemind"), JSON.stringify({ collect: false }));
    stdinMock.mockResolvedValue({ session_id: "sid-1", cwd: hmDir });
    await runHook();
    expect(spawnDetachedMock).not.toHaveBeenCalled();
    expect(loadCredsMock).not.toHaveBeenCalled();
    expect(ensureTableMock).not.toHaveBeenCalled();
  });

  it("falls back to process.cwd() when stdin has no cwd", async () => {
    stdinMock.mockResolvedValue({ session_id: "sid-1" });
    await runHook();
    const workers = spawnDetachedMock.mock.calls.map(([p]) => basename(String(p)));
    expect(workers).toEqual(["graph-deps-worker.js", "recall-sync-worker.js"]);
  });
});

describe("session-start-setup hook — proactive-recall cache sync", () => {
  it("spawns the recall-sync worker with the session cwd once logged in", async () => {
    stdinMock.mockResolvedValue({ session_id: "sid-1", cwd: "/repo/x" });
    await runHook();
    const call = spawnDetachedMock.mock.calls.find(([p]) => String(p).endsWith("recall-sync-worker.js"));
    expect(call?.[1]).toEqual(["/repo/x"]);
  });

  it("does not spawn the recall-sync worker without credentials", async () => {
    loadCredsMock.mockReturnValue(null);
    stdinMock.mockResolvedValue({ session_id: "sid-1", cwd: "/repo/x" });
    await runHook();
    expect(spawnDetachedMock.mock.calls.some(([p]) => String(p).endsWith("recall-sync-worker.js"))).toBe(false);
  });

  it("always runs capture-gap recovery for other sessions once logged in", async () => {
    recoveryMock.mockClear();
    stdinMock.mockResolvedValue({ session_id: "sid-9", cwd: "/repo/x" });
    await runHook();
    expect(recoveryMock).toHaveBeenCalledTimes(1);
    const [bundleDir, sessionId, , opts] = recoveryMock.mock.calls[0];
    expect(typeof bundleDir).toBe("string");
    expect(sessionId).toBe("sid-9");
    expect(opts).toEqual({ intervalMs: 0 });
  });

  it("does not run recovery without credentials", async () => {
    recoveryMock.mockClear();
    loadCredsMock.mockReturnValue(null);
    stdinMock.mockResolvedValue({ session_id: "sid-9", cwd: "/repo/x" });
    await runHook();
    expect(recoveryMock).not.toHaveBeenCalled();
  });
});
