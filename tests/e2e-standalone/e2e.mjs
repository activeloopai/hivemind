// End-to-end check of an installed standalone hivemind executable, on a
// machine with no Node. The installed executable runs this file itself
// (`hivemind e2e.mjs`), so the check needs nothing the user would not have.
//
// Steps, each recorded with its result and time in $E2E_OUT (JSON):
//   no-node         `node` is not on PATH (skipped with E2E_ALLOW_NODE=1)
//   cli             `hivemind --version` runs and reports E2E_EXPECT_VERSION
//   hook-start      median start of the pre-tool-use hook (runs on every tool call)
//   plugin-hooks    the Claude Code plugin's hooks go through bin/run-hook.sh
//   capture         a real Claude Code session (model replies from
//                   mock-anthropic.mjs) lands in the sessions table, once per event
//   recall          a second session's `grep` of ~/.deeplake/memory returns the
//                   first session's text (served by the pre-tool-use hook)
//   uninstall       `hivemind uninstall` removes the plugin, the executable and
//                   the unpacked package (E2E_UNINSTALL=1)
//
// Environment: E2E_TOKEN, E2E_WORKSPACE (Deeplake; E2E_ORG optional), E2E_CLAUDE (path
// of the claude executable), E2E_OUT, E2E_EXPECT_VERSION, E2E_PLATFORM.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const exe = process.execPath;
const isWin = process.platform === "win32";
const env = process.env;
const results = [];
const out = env.E2E_OUT ?? join(mkdtempSync(join(tmpdir(), "hivemind-e2e-")), "result.json");
const marker = `HMBIN${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const apiUrl = env.HIVEMIND_API_URL ?? "https://api.deeplake.ai";
// The org id is a claim of the token; E2E_ORG overrides it.
const orgId = env.E2E_ORG || JSON.parse(Buffer.from((env.E2E_TOKEN ?? "..").split(".")[1] ?? "", "base64url").toString() || "{}").org_id;

function save() {
  writeFileSync(out, JSON.stringify({ platform: env.E2E_PLATFORM ?? `${process.platform}-${process.arch}`, marker, results }, null, 2));
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ step: name, ok: true, ms: Date.now() - t0, detail });
    console.log(`PASS ${name} (${Date.now() - t0} ms) ${detail ? JSON.stringify(detail) : ""}`);
  } catch (err) {
    results.push({ step: name, ok: false, ms: Date.now() - t0, error: String(err?.message ?? err) });
    console.log(`FAIL ${name} (${Date.now() - t0} ms) ${err?.message ?? err}`);
  }
  save();
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf-8", windowsHide: true, timeout: 300_000, ...opts });
  if (r.error) throw r.error;
  return r;
}

function must(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function query(sql) {
  const res = await fetch(`${apiUrl}/workspaces/${env.E2E_WORKSPACE}/tables/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.E2E_TOKEN}`, "X-Activeloop-Org-Id": orgId, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`query HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function rowsOf(resp) {
  if (Array.isArray(resp)) return resp;
  if (Array.isArray(resp?.rows) && Array.isArray(resp?.columns)) {
    return resp.rows.map((r) => Object.fromEntries(resp.columns.map((c, i) => [c.name ?? c, r[i]])));
  }
  return resp?.data ?? resp?.rows ?? [];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startMock() {
  const child = spawn(exe, [join(here, "mock-anthropic.mjs")], { env: { ...env }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("mock model server did not start")), 10_000);
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        const n = Number.parseInt(buf.slice(0, nl).trim(), 10);
        if (!Number.isInteger(n) || n < 1 || n > 65535) reject(new Error(`invalid mock port: ${buf.slice(0, nl)}`));
        else resolve(n);
      }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`mock model server exited ${code}`)); });
  });
  return { child, port };
}

async function fetchMockRequests(port) {
  const res = await fetch(`http://127.0.0.1:${port}/__requests`);
  if (!res.ok) throw new Error(`mock requests HTTP ${res.status}`);
  return await res.json();
}

// The PATH the assistant gets: the user's own, with no node anywhere on it.
function claudeEnv(port) {
  return {
    ...env,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: "sk-ant-e2e-mock",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    HIVEMIND_WORKSPACE_ID: env.E2E_WORKSPACE,
    HIVEMIND_DEBUG: "1",
  };
}

function runClaude(prompt, port) {
  const t0 = Date.now();
  const r = run(env.E2E_CLAUDE ?? "claude", ["-p", prompt, "--dangerously-skip-permissions"], {
    env: claudeEnv(port), input: "", cwd: env.E2E_PROJECT_DIR ?? homedir(),
  });
  return { status: r.status, ms: Date.now() - t0, stdout: r.stdout.trim().slice(-300), stderr: r.stderr.trim().slice(-500) };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// The plugin version Claude Code runs (its cache also keeps older versions).
function findPluginRoot() {
  try {
    const record = JSON.parse(readFileSync(join(homedir(), ".claude", "plugins", "installed_plugins.json"), "utf-8"));
    const entries = record.plugins?.["hivemind@hivemind"] ?? [];
    const user = entries.find((e) => e.scope === "user") ?? entries[0];
    return user?.installPath && existsSync(join(user.installPath, "bundle", "capture.js")) ? user.installPath : null;
  } catch {
    return null;
  }
}

const mock = await startMock();

await step("no-node", () => {
  if (env.E2E_ALLOW_NODE === "1") return "skipped: E2E_ALLOW_NODE=1";
  const r = spawnSync(isWin ? "where" : "sh", isWin ? ["node"] : ["-c", "command -v node"], { encoding: "utf-8", windowsHide: true });
  must(r.status !== 0, `node is on PATH: ${r.stdout.trim()}`);
  return "node is not on PATH";
});

await step("cli", () => {
  const times = [];
  let version = "";
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    const r = run(exe, ["--version"]);
    times.push(Date.now() - t0);
    must(r.status === 0, `exit ${r.status}: ${r.stderr}`);
    version = r.stdout.trim();
  }
  if (env.E2E_EXPECT_VERSION) must(version === env.E2E_EXPECT_VERSION, `version ${version}, expected ${env.E2E_EXPECT_VERSION}`);
  return { exe, version, medianMs: median(times) };
});

await step("plugin-hooks", () => {
  const root = findPluginRoot();
  must(root, "the hivemind Claude Code plugin is not installed");
  const hooks = readFileSync(join(root, "hooks", "hooks.json"), "utf-8");
  must(hooks.includes("bin/run-hook.sh"), "plugin hooks do not go through bin/run-hook.sh");
  must(!/"node \\"/.test(hooks), "a plugin hook still runs a bare node");
  return { root };
});

await step("hook-start", () => {
  const root = findPluginRoot();
  must(root, "no plugin");
  const event = JSON.stringify({ session_id: "e2e", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(homedir(), "x.txt") }, cwd: homedir() });
  const times = [];
  for (let i = 0; i < 15; i++) {
    const t0 = Date.now();
    const r = run(exe, [join(root, "bundle", "pre-tool-use.js")], { input: event });
    times.push(Date.now() - t0);
    must(r.status === 0, `exit ${r.status}: ${r.stderr}`);
  }
  return { medianMs: median(times), minMs: Math.min(...times) };
});

// Codex and Cursor hooks are written by `hivemind install` itself (Claude Code's
// come from its plugin). Each must name this executable by absolute path, appear
// once (an upgrade from npm must not leave the node entry beside it), and run.
await step("agent-hooks", () => {
  const checked = {};
  for (const agent of ["codex", "cursor"]) {
    const file = join(homedir(), `.${agent}`, "hooks.json");
    if (!existsSync(file)) continue;
    const hooks = JSON.parse(readFileSync(file, "utf-8")).hooks ?? {};
    const commands = [];
    for (const [event, entries] of Object.entries(hooks)) {
      const flat = entries.flatMap((e) => (Array.isArray(e.hooks) ? e.hooks : [e]));
      const ours = flat.map((h) => h.command).filter((c) => typeof c === "string" && /hivemind[\\/]bundle[\\/]/.test(c));
      must(ours.length > 0, `${agent} ${event}: no hivemind hook`);
      must(new Set(ours).size === ours.length, `${agent} ${event}: duplicate hivemind hooks ${JSON.stringify(ours)}`);
      for (const c of ours) {
        must(c.startsWith(`"${exe}" `) || c.startsWith(`${exe} `), `${agent} ${event}: hook does not run this executable: ${c}`);
        commands.push(c);
      }
    }
    // One real run through the shell the agent uses, with no node on PATH.
    const sessionStart = commands.find((c) => /session-start\.js"$/.test(c));
    must(sessionStart, `${agent}: no session-start hook`);
    const t0 = Date.now();
    const r = run(isWin ? "cmd.exe" : "sh", isWin ? ["/d", "/s", "/c", `"${sessionStart}"`] : ["-c", sessionStart], {
      input: JSON.stringify({ session_id: `e2e-${agent}`, hook_event_name: "SessionStart", cwd: homedir() }),
      timeout: 60_000, windowsVerbatimArguments: isWin,
    });
    must(r.status === 0, `${agent} session-start hook exited ${r.status}: ${r.stderr.slice(-300)}`);
    checked[agent] = { hooks: commands.length, sessionStartMs: Date.now() - t0 };
  }
  return Object.keys(checked).length ? checked : "no codex or cursor here";
});

let captured = null;
await step("capture", async () => {
  const session = runClaude(`Remember the test word ${marker}. RUN: echo ${marker}-tool`, mock.port);
  must(session.status === 0, `claude exited ${session.status}: ${session.stderr}`);
  const deadline = Date.now() + 120_000;
  let rows = [];
  while (Date.now() < deadline) {
    try {
      rows = rowsOf(await query(`SELECT id, path, message::text AS message, agent FROM "sessions" WHERE message::text LIKE '%${marker}%'`));
    } catch (err) {
      // The session-start hook creates the table in the background on first use.
      if (!/does not exist/.test(String(err))) throw err;
    }
    const kinds = new Set(rows.map((r) => JSON.parse(r.message).type));
    if (kinds.has("user_message") && kinds.has("tool_call")) break;
    await sleep(3000);
  }
  const msgs = rows.map((r) => JSON.parse(r.message));
  const prompts = msgs.filter((m) => m.type === "user_message");
  const tools = msgs.filter((m) => m.type === "tool_call");
  if (prompts.length !== 1 || tools.length !== 1) {
    const log = join(homedir(), ".deeplake", "hook-debug.log");
    const lines = existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((l) => /capture|fail|error/i.test(l)).slice(-25) : [];
    console.log(`claude: ${JSON.stringify(session)}\nhook log:\n${lines.join("\n")}`);
  }
  must(prompts.length === 1, `expected the prompt captured once, found ${prompts.length}`);
  must(tools.length === 1, `expected the tool call captured once, found ${tools.length}`);
  captured = { rows: rows.length, types: msgs.map((m) => m.type), path: rows[0]?.path };
  return { claudeMs: session.ms, ...captured };
});

await step("recall", async () => {
  const before = (await fetchMockRequests(mock.port)).length;
  const session = runClaude(`RUN: grep -r ${marker} ~/.deeplake/memory/sessions/`, mock.port);
  must(session.status === 0, `claude exited ${session.status}: ${session.stderr}`);
  const entries = (await fetchMockRequests(mock.port)).slice(before);
  const results = entries.flatMap((entry) => {
    const body = entry.body ?? {};
    return (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result"));
  });
  const text = results.map((b) => (typeof b.content === "string" ? b.content : JSON.stringify(b.content))).join("\n");
  must(text.includes(`Remember the test word ${marker}`), `the grep did not return the first session's prompt: ${text.slice(0, 400)}`);
  return { claudeMs: session.ms, excerpt: text.slice(0, 200) };
});

if (env.E2E_UNINSTALL === "1") {
  await step("uninstall", () => {
    const r = run(exe, ["uninstall"]);
    must(r.status === 0, `exit ${r.status}: ${r.stderr}`);
    const plugins = run(env.E2E_CLAUDE ?? "claude", ["plugin", "list"], { env: claudeEnv(mock.port) });
    must(!/hivemind@hivemind/.test(plugins.stdout), "the plugin is still installed");
    must(!existsSync(join(homedir(), ".hivemind", "runtime")), "~/.hivemind/runtime is still there");
    if (!isWin) must(!existsSync(exe), `${exe} is still there`);
    return { removed: [exe, join(homedir(), ".hivemind", "runtime")] };
  });
}

mock.child.kill();
save();
const failed = results.filter((r) => !r.ok).map((r) => r.step);
console.log(failed.length ? `E2E FAILED: ${failed.join(", ")}` : "E2E PASSED");
process.exit(failed.length ? 1 : 0);
