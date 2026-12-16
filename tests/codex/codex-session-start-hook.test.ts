import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

/**
 * Source-level tests for src/hooks/codex/session-start.ts. Codex has
 * no async-hook mechanism, so this fast-path hook synchronously reads
 * creds, emits context on stdout, and SPAWNS a detached node process
 * running session-start-setup.js for the heavy work.
 *
 * Mocks: readStdin, loadCredentials, and child_process.spawn. The
 * spawn mock returns a fake child with a writable stdin and an
 * unref() method so the hook body can drive it end-to-end without
 * actually forking a process.
 */

const stdinMock = vi.fn();
const loadCredsMock = vi.fn();
const debugLogMock = vi.fn();
const spawnMock = vi.fn();
const autoPullSkillsMock = vi.fn();
const localManifestMock = vi.fn();

vi.mock("../../src/utils/stdin.js", () => ({ readStdin: (...a: any[]) => stdinMock(...a) }));
vi.mock("../../src/commands/auth.js", () => ({
  loadCredentials: (...a: any[]) => loadCredsMock(...a),
  healDriftedOrgToken: async (creds: unknown) => creds,
  resolveWorkspaceOverride: async (creds: unknown) => ({ creds }),
}));
vi.mock("../../src/utils/debug.js", () => ({
  log: (_t: string, msg: string) => debugLogMock(msg),
}));
// Stub the auto-pull so the hook test doesn't hit the real Deeplake API or
// touch the developer's ~/.deeplake/state/skillify timestamp file. Tests for
// the auto-pull module itself live in tests/claude-code/skillify-auto-pull.test.ts.
vi.mock("../../src/skillify/auto-pull.js", () => ({
  autoPullSkills: (...a: any[]) => autoPullSkillsMock(...a),
}));
vi.mock("../../src/skillify/local-manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/skillify/local-manifest.js")>();
  return {
    ...actual,
    countLocalManifestEntries: (...a: any[]) => localManifestMock(...a),
  };
});
// The notifications drain does its own network IO (org stats, backend pushes,
// goals). These cases are about the hook's OWN output shape, so the drain is
// stubbed to deliver nothing. Its merge into this hook's single JSON object is
// covered by tests/codex/codex-notifications-merge.test.ts.
vi.mock("../../src/notifications/index.js", () => ({
  drainSessionStart: async () => undefined,
  registerRule: () => undefined,
}));
vi.mock("../../src/notifications/state.js", () => ({ bumpSessionCount: () => 1 }));
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: (...a: any[]) => spawnMock(...a) };
});

function makeFakeChild() {
  const stdin = new EventEmitter() as any;
  stdin.write = vi.fn();
  stdin.end = vi.fn();
  return {
    stdin,
    unref: vi.fn(),
  };
}

async function runHook(env: Record<string, string | undefined> = {}): Promise<string | null> {
  delete process.env.HIVEMIND_WIKI_WORKER;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
  const collected: string[] = [];
  const originalLog = console.log;
  console.log = (...args: any[]) => { collected.push(args.join(" ")); };
  try {
    await import("../../src/hooks/codex/session-start.js");
    // The hook is async past several awaits; poll until it writes (or gives
    // up) rather than assuming a fixed number of microtask turns — a fixed
    // wait silently leaks one test's output into the next test's capture.
    for (let i = 0; i < 200 && collected.length === 0; i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    return collected.join("\n") || null;
  } finally {
    console.log = originalLog;
  }
}

beforeEach(() => {
  stdinMock.mockReset().mockResolvedValue({
    session_id: "sid-1", cwd: "/x", hook_event_name: "SessionStart", model: "gpt-5",
  });
  loadCredsMock.mockReset().mockReturnValue({
    token: "tok", orgId: "org-id", orgName: "acme", userName: "alice", workspaceId: "default",
  });
  debugLogMock.mockReset();
  spawnMock.mockReset().mockImplementation(() => makeFakeChild());
  autoPullSkillsMock.mockReset().mockResolvedValue({ pulled: 0, skipped: true, reason: "stubbed" });
  localManifestMock.mockReset().mockReturnValue(0);
});

afterEach(() => { vi.restoreAllMocks(); });

describe("codex session-start hook — guards", () => {
  it("returns immediately when HIVEMIND_WIKI_WORKER=1 (nested worker)", async () => {
    const out = await runHook({ HIVEMIND_WIKI_WORKER: "1" });
    expect(stdinMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(out).toBeNull();
  });

  it("emits not-logged-in context when creds are missing (no token)", async () => {
    loadCredsMock.mockReturnValue(null);
    const out = await runHook();
    // The setup worker now spawns UNCONDITIONALLY (it provisions graph-deps
    // before its own creds gate). But the graph-pull-worker stays creds-gated,
    // so exactly one spawn (session-start-setup.js) fires here.
    const setupCall = spawnMock.mock.calls.find(
      ([_cmd, args]) => Array.isArray(args) && args[0]?.includes?.("session-start-setup.js"),
    );
    expect(setupCall).toBeDefined();
    const pullCall = spawnMock.mock.calls.find(
      ([_cmd, args]) => Array.isArray(args) && args[0]?.includes?.("graph-pull-worker"),
    );
    expect(pullCall).toBeUndefined();
    // Codex hook now emits JSON, not plain text. Parse + assert on
    // additionalContext (single-line status). See AGENT_CHANNELS.md → Codex
    // for why we kept this minimal.
    const parsed = JSON.parse(out!.trim());
    expect(parsed.hookSpecificOutput.additionalContext).toContain("Hivemind: not logged in");
    expect(debugLogMock).toHaveBeenCalledWith(
      expect.stringContaining("no credentials found"),
    );
  });

  it("logs org name when creds are present", async () => {
    const out = await runHook();
    expect(debugLogMock).toHaveBeenCalledWith(
      expect.stringContaining("credentials loaded: org=acme"),
    );
    const parsed = JSON.parse(out!.trim());
    expect(parsed.hookSpecificOutput.additionalContext).toContain("Hivemind: logged in as org acme");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("workspace: default");
  });

  it("keeps additionalContext minimal — login line only, no rules/goals block (that lives in AGENTS.md)", async () => {
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    const ctx = parsed.hookSpecificOutput.additionalContext;
    // Codex has no model-only channel: additionalContext is user-visible, so
    // the proactive memory instruction lives in the silent ~/.codex/AGENTS.md
    // block (install-codex.ts), not here. Assert the EXACT logged-in context
    // (login line + optional version notice) so any leaked block — or extra
    // line that would clobber the TUI — fails the test.
    expect(ctx).toMatch(
      /^Hivemind: logged in as org acme \(workspace: default\)\.(\nHivemind v.+)?$/,
    );
  });

  it("falls back to orgId when orgName is missing", async () => {
    loadCredsMock.mockReturnValue({
      token: "tok", orgId: "org-uuid-123", userName: "alice", workspaceId: "staging",
    });
    const out = await runHook();
    expect(debugLogMock).toHaveBeenCalledWith(
      expect.stringContaining("credentials loaded: org=org-uuid-123"),
    );
    const parsed = JSON.parse(out!.trim());
    expect(parsed.hookSpecificOutput.additionalContext).toContain("Hivemind: logged in as org org-uuid-123");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("workspace: staging");
  });

  it("defaults workspace to 'default' when creds omit workspaceId", async () => {
    loadCredsMock.mockReturnValue({
      token: "tok", orgId: "o", orgName: "acme", userName: "alice",
    });
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    expect(parsed.hookSpecificOutput.additionalContext).toContain("workspace: default");
  });
});

describe("codex session-start hook — spawn async setup", () => {
  it("spawns session-start-setup.js and feeds the same stdin input", async () => {
    const fake = makeFakeChild();
    spawnMock.mockReturnValue(fake);
    await runHook();
    // Two spawns now: (a) session-start-setup.js, (b) graph-pull-worker
    // (gated on creds — which the default fixture provides). Find the
    // setup-spawn by argv pattern instead of asserting a strict count.
    const setupCall = spawnMock.mock.calls.find(
      ([_cmd, args]) => Array.isArray(args) && args[0]?.includes?.("session-start-setup.js"),
    );
    expect(setupCall).toBeDefined();
    const [cmd, args, opts] = setupCall!;
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toContain("session-start-setup.js");
    expect(opts.detached).toBe(true);
    expect(fake.stdin.write).toHaveBeenCalledWith(expect.stringContaining("sid-1"));
    expect(fake.stdin.end).toHaveBeenCalled();
    expect(fake.unref).toHaveBeenCalled();
    expect(debugLogMock).toHaveBeenCalledWith("spawned async setup process");
  });

  it("spawns the setup worker even when creds are missing (graph-deps is login-independent)", async () => {
    loadCredsMock.mockReturnValue({ token: "" });
    const fake = makeFakeChild();
    spawnMock.mockReturnValue(fake);
    await runHook();
    // session-start-setup.js MUST spawn (it provisions graph-deps before its
    // own creds gate). The graph-pull-worker MUST NOT (still creds-gated).
    const setupCall = spawnMock.mock.calls.find(
      ([_cmd, args]) => Array.isArray(args) && args[0]?.includes?.("session-start-setup.js"),
    );
    expect(setupCall).toBeDefined();
    expect(debugLogMock).toHaveBeenCalledWith("spawned async setup process");
    const pullCall = spawnMock.mock.calls.find(
      ([_cmd, args]) => Array.isArray(args) && args[0]?.includes?.("graph-pull-worker"),
    );
    expect(pullCall).toBeUndefined();
  });

  it("logs 'triggered (background)' on the auto-mine path when creds are missing and worker actually fires", async () => {
    // Covers the `auto.triggered ?` truthy path in the log line at line 54.
    loadCredsMock.mockReturnValue(null);
    vi.doMock("../../src/skillify/spawn-mine-local-worker.js", () => ({
      maybeAutoMineLocal: () => ({ triggered: true, reason: "spawned" }),
    }));
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith(expect.stringContaining("auto-mine: triggered"));
  });
});

describe("codex session-start hook — fatal catch", () => {
  it("catches a stdin throw and exits 0", async () => {
    stdinMock.mockRejectedValue(new Error("stdin boom"));
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await runHook();
    await new Promise(r => setImmediate(r));
    expect(debugLogMock).toHaveBeenCalledWith("fatal: stdin boom");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe("codex session-start hook — local mined skills systemMessage", () => {
  it("not logged in + 1 mined skill → systemMessage uses singular 'skill'", async () => {
    loadCredsMock.mockReturnValue(null);
    localManifestMock.mockReturnValue(1);
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    expect(parsed.systemMessage).toContain("1 skill mined");
    expect(parsed.systemMessage).not.toContain("1 skills");
  });

  it("not logged in + 5 mined skills → systemMessage uses plural 'skills'", async () => {
    loadCredsMock.mockReturnValue(null);
    localManifestMock.mockReturnValue(5);
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    expect(parsed.systemMessage).toContain("5 skills mined");
  });

  it("not logged in + 0 mined → no systemMessage emitted", async () => {
    loadCredsMock.mockReturnValue(null);
    localManifestMock.mockReturnValue(0);
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    expect(parsed.systemMessage).toBeUndefined();
  });

  it("logged in + N mined → no systemMessage (only shown to logged-out users)", async () => {
    localManifestMock.mockReturnValue(3);
    const out = await runHook();
    const parsed = JSON.parse(out!.trim());
    expect(parsed.systemMessage).toBeUndefined();
  });
});

describe("codex session-start hook — spawn pipes the hook input verbatim", () => {
  it("forwards the full CodexSessionStartInput JSON to the setup process stdin", async () => {
    // The detached setup process parses the SAME stdin input that was
    // fed to this hook. If the contract breaks (e.g. we re-serialize a
    // subset), the async setup would receive a different payload and
    // the placeholder row would have the wrong session/cwd. Assert the
    // exact JSON round-trips.
    const fake = makeFakeChild();
    spawnMock.mockReturnValue(fake);
    const customInput = {
      session_id: "custom-sid", cwd: "/custom/path",
      hook_event_name: "SessionStart", model: "gpt-5", source: "codex-cli",
    };
    stdinMock.mockResolvedValue(customInput);
    await runHook();
    const written = fake.stdin.write.mock.calls[0][0];
    expect(JSON.parse(written)).toMatchObject(customInput);
  });
});
