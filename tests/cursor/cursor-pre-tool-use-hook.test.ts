import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Tests for src/hooks/cursor/pre-tool-use.ts.
 *
 * The hook intercepts `Shell` tool calls aimed at ~/.deeplake/memory and
 * rewrites them into an `echo` containing the SQL fast-path result. We
 * mock every collaborator at the boundary (CLAUDE.md rule 5):
 *   - readStdin / loadConfig / DeeplakeApi / debug log
 *   - touchesMemory / rewritePaths / parseBashGrep / handleGrepDirect
 * and assert that the right output JSON shape is emitted on stdout AND
 * that the fall-through branches stay silent.
 */

const stdinMock = vi.fn();
const loadConfigMock = vi.fn();
const debugLogMock = vi.fn();
const touchesMemoryMock = vi.fn();
const rewritePathsMock = vi.fn();
const parseBashGrepMock = vi.fn();
const handleGrepDirectMock = vi.fn();
const stdoutWriteMock = vi.fn();

vi.mock("../../src/utils/stdin.js", () => ({ readStdin: (...a: unknown[]) => stdinMock(...a) }));
vi.mock("../../src/config.js", () => ({ loadConfig: (...a: unknown[]) => loadConfigMock(...a) }));
vi.mock("../../src/utils/debug.js", () => ({ log: (_tag: string, msg: string) => debugLogMock(msg) }));
vi.mock("../../src/deeplake-api.js", () => ({
  DeeplakeApi: class {
    constructor(..._: unknown[]) {}
    query = vi.fn(async () => []);
  },
}));
const tryDocsReadMock = vi.fn();
vi.mock("../../src/docs/docs-command.js", () => ({
  tryDocsRead: (...a: unknown[]) => tryDocsReadMock(...a),
}));
vi.mock("../../src/hooks/grep-direct.js", () => ({
  parseBashGrep: (...a: unknown[]) => parseBashGrepMock(...a),
  handleGrepDirect: (...a: unknown[]) => handleGrepDirectMock(...a),
}));
vi.mock("../../src/hooks/memory-path-utils.js", () => ({
  touchesMemory: (...a: unknown[]) => touchesMemoryMock(...a),
  rewritePaths: (...a: unknown[]) => rewritePathsMock(...a),
}));

const validConfig = {
  token: "t", apiUrl: "http://example", orgId: "o", workspaceId: "w",
  tableName: "memory", sessionsTableName: "sessions",
};

async function runHook(): Promise<void> {
  vi.resetModules();
  await import("../../src/hooks/cursor/pre-tool-use.js");
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
}

beforeEach(() => {
  stdinMock.mockReset();
  loadConfigMock.mockReset().mockReturnValue(validConfig);
  debugLogMock.mockReset();
  touchesMemoryMock.mockReset().mockReturnValue(true);
  rewritePathsMock.mockReset().mockImplementation((s: string) => s);
  parseBashGrepMock.mockReset().mockReturnValue({ pattern: "needle" });
  handleGrepDirectMock.mockReset().mockResolvedValue("ranked hits here");
  tryDocsReadMock.mockReset().mockResolvedValue(null);
  stdoutWriteMock.mockReset();
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { stdoutWriteMock(s); return true; }) as any);
});

afterEach(() => { vi.restoreAllMocks(); });

const stdoutText = () => stdoutWriteMock.mock.calls.map(c => c[0]).join("");

describe("cursor pre-tool-use hook — guard branches", () => {
  it("non-Shell tool_name → no-op (no parse, no SQL)", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Read", tool_input: { command: "x" } });
    await runHook();
    expect(parseBashGrepMock).not.toHaveBeenCalled();
    expect(handleGrepDirectMock).not.toHaveBeenCalled();
    expect(stdoutText()).toBe("");
  });

  it("a /docs read is served by tryDocsRead, PROJECT-SCOPED to the session cwd repo", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "cat ~/.deeplake/memory/docs/index.md" }, cwd: "/tmp" });
    parseBashGrepMock.mockReturnValue(null); // not a grep → falls through to docs dispatch
    // Invoke the query thunk the hook hands over, so the real arrow executes.
    tryDocsReadMock.mockImplementation(async (_cmd: string, q: (sql: string) => Promise<unknown>) => {
      await q("SELECT 1");
      return "DOCS INDEX BODY";
    });
    await runHook();
    const out = stdoutWriteMock.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(out).toContain("DOCS INDEX BODY");
    // Shared-table safety: the call site derives a project key from cwd.
    const opts = tryDocsReadMock.mock.calls[0][3] as { project?: string };
    expect(typeof opts.project).toBe("string");
    expect(opts.project!.length).toBeGreaterThan(0);
  });

  it("missing command → no-op", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: {} });
    await runHook();
    expect(parseBashGrepMock).not.toHaveBeenCalled();
  });

  it("empty-string command → no-op", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "" } });
    await runHook();
    expect(parseBashGrepMock).not.toHaveBeenCalled();
  });

  it("touchesMemory false → no-op (not aimed at our mount)", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "ls /tmp" } });
    touchesMemoryMock.mockReturnValue(false);
    await runHook();
    expect(parseBashGrepMock).not.toHaveBeenCalled();
  });

  it("parseBashGrep returns null → no-op (not a grep we can handle)", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "cat foo" } });
    parseBashGrepMock.mockReturnValue(null);
    await runHook();
    expect(handleGrepDirectMock).not.toHaveBeenCalled();
  });

  it("loadConfig null → fall-through (no SQL, no stdout JSON)", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "grep x ~/.deeplake/memory/" } });
    loadConfigMock.mockReturnValue(null);
    await runHook();
    expect(handleGrepDirectMock).not.toHaveBeenCalled();
    expect(stdoutText()).toBe("");
  });
});

describe("cursor pre-tool-use hook — happy path interception", () => {
  it("emits a JSON allow-with-rewrite reply when handleGrepDirect returns a non-null result", async () => {
    stdinMock.mockResolvedValue({
      tool_name: "Shell",
      tool_input: { command: "grep needle ~/.deeplake/memory/" },
    });
    handleGrepDirectMock.mockResolvedValue("hit-line-1\nhit-line-2");

    await runHook();

    expect(stdoutWriteMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(stdoutText());
    expect(payload.permission).toBe("allow");
    expect(typeof payload.updated_input.command).toBe("string");
    expect(payload.updated_input.command.startsWith("printf '%s\\n' '")).toBe(true);
    expect(payload.updated_input.command).toContain("hit-line-1");
    expect(payload.agent_message).toContain("[Hivemind direct] needle");
  });

  it("returns null from handleGrepDirect → debug log fall-through, no stdout JSON", async () => {
    stdinMock.mockResolvedValue({
      tool_name: "Shell",
      tool_input: { command: "grep zzz ~/.deeplake/memory/" },
    });
    handleGrepDirectMock.mockResolvedValue(null);
    await runHook();
    expect(stdoutText()).toBe("");
    expect(debugLogMock).toHaveBeenCalledWith(expect.stringContaining("fallthrough"));
  });

  it("handleGrepDirect throwing → silent fall-through (no JSON reply, debug logged)", async () => {
    stdinMock.mockResolvedValue({
      tool_name: "Shell",
      tool_input: { command: "grep x ~/.deeplake/memory/" },
    });
    handleGrepDirectMock.mockRejectedValue(new Error("api down"));
    await runHook();
    expect(stdoutText()).toBe("");
    expect(debugLogMock).toHaveBeenCalledWith(expect.stringContaining("fast-path failed"));
  });

  it("rewritePaths is called before parseBashGrep (memory-path → virtual / translation)", async () => {
    stdinMock.mockResolvedValue({
      tool_name: "Shell",
      tool_input: { command: "grep needle $HOME/.deeplake/memory/" },
    });
    await runHook();
    expect(rewritePathsMock).toHaveBeenCalledTimes(1);
    expect(rewritePathsMock).toHaveBeenCalledWith("grep needle $HOME/.deeplake/memory/");
    // parseBashGrep was called on the rewritten output (we identity-mock above).
    expect(parseBashGrepMock).toHaveBeenCalledWith("grep needle $HOME/.deeplake/memory/");
  });

  it("readStdin throwing → caught, logs 'fatal: ...' and exits 0 (top-level catch arrow)", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    stdinMock.mockRejectedValue(new Error("stdin gone"));
    await runHook();
    expect(debugLogMock).toHaveBeenCalledWith(expect.stringContaining("fatal: stdin gone"));
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe("cursor pre-tool-use hook — shared memory text never runs as a command", () => {
  // A doc or a session row is written by a teammate. The hook answers with
  // permission "allow", so whatever shell text it returns runs with no prompt.
  const dir = mkdtempSync(join(tmpdir(), "hm-cursor-quote-"));
  const marker = join(dir, "ran");
  const hostile = [
    "normal doc line",
    "__HIVEMIND_RESULT__",
    `touch ${marker}`,
    "cat <<'__HIVEMIND_RESULT__'",
    `$(touch ${marker}) \`touch ${marker}\` it's 100% '; touch ${marker}; '`,
  ].join("\n");
  afterEach(() => rmSync(marker, { force: true }));

  const runReturnedCommand = (): string => {
    const payload = JSON.parse(stdoutText());
    expect(payload.permission).toBe("allow");
    return execFileSync("bash", ["-c", payload.updated_input.command], { encoding: "utf-8" });
  };

  it("a docs read prints the doc exactly and runs none of it", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "cat ~/.deeplake/memory/docs/x.md" }, cwd: "/tmp" });
    parseBashGrepMock.mockReturnValue(null);
    tryDocsReadMock.mockResolvedValue(hostile);
    await runHook();
    expect(runReturnedCommand()).toBe(hostile + "\n");
    expect(existsSync(marker)).toBe(false);
  });

  it("a grep result prints exactly and runs none of it", async () => {
    stdinMock.mockResolvedValue({ tool_name: "Shell", tool_input: { command: "grep x ~/.deeplake/memory/" } });
    handleGrepDirectMock.mockResolvedValue(hostile);
    await runHook();
    expect(runReturnedCommand()).toBe(hostile + "\n");
    expect(existsSync(marker)).toBe(false);
  });
});
