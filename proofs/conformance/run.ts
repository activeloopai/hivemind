/**
 * Conformance check: run each proven TypeScript function and its Lean model
 * (proofs/lean, binary `conform`) on the same inputs and require equal output.
 * A proof is about the Lean model; this check is what ties the model to the
 * real code. Inputs: fixed edge cases, then seeded random strings over an
 * alphabet that holds every character the specs treat specially, then
 * mutations of the edge cases. Exit 1 on any difference.
 *
 *   npx tsx proofs/conformance/run.ts [--cases N] [--seed S] [--bin path]
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeEchoCommand } from "../../src/hooks/shared/safe-echo.js";
import { sqlIdent, sqlLike, sqlStr } from "../../src/utils/sql.js";
import { isSafeRepoRelPath } from "../../src/utils/repo-path.js";
import { composeDescription, renderFrontmatter, type SkillFrontmatter } from "../../src/skillify/skill-writer.js";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const CASES = Number(arg("--cases", "3000"));
const SEED = Number(arg("--seed", String(Date.now() % 2 ** 31)));
const BIN = arg("--bin", join(here, "..", "lean", ".lake", "build", "bin", "conform"));

// Mulberry32: a small seeded generator, so a failing run can be replayed.
let state = SEED >>> 0;
function rnd(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

/** Every code unit some spec treats specially, plus ordinary text. */
const SPECIAL = [
  0, 1, 7, 8, 9, 10, 11, 12, 13, 27, 31, 32, 34, 35, 36, 37, 38, 39, 40, 41, 42, 45, 46, 47, 58, 59,
  60, 62, 63, 91, 92, 93, 95, 96, 123, 124, 125, 126, 127, 133, 160, 5760, 8192, 8202, 8232, 8233,
  8239, 8287, 12288, 65279, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xd83d, 0xde00, 0xfffd,
];
const ORDINARY = "abcxyzABCZ0189-_.".split("").map((c) => c.charCodeAt(0));

function randStr(maxLen = 24): string {
  const n = Math.floor(rnd() * (maxLen + 1));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (r < 0.45) out.push(pick(SPECIAL));
    else if (r < 0.9) out.push(pick(ORDINARY));
    else out.push(Math.floor(rnd() * 65536));
  }
  return String.fromCharCode(...out);
}

function randPath(): string {
  const segs = ["a", "b.ts", ".", "..", "", ".git", "C:", "c:x", "x\\y", "a\0b", "...", "src"];
  const n = 1 + Math.floor(rnd() * 4);
  const parts = Array.from({ length: n }, () => (rnd() < 0.6 ? pick(segs) : randStr(6)));
  return (rnd() < 0.15 ? "/" : "") + parts.join(rnd() < 0.9 ? "/" : "\\");
}

const EDGE = [
  "", "'", "''", "\\", "\\'", "'\\''", "\n", "\r\n", "$(id)", "`id`", "a'; rm -rf ~; echo '", "%_",
  "\u2028", "\u0085", "\u00a0x\u00a0", "\ufeff", "\ud800", "\udc00x", "\ud83d\ude00", "x\u0000y",
  "../a", "a/../b", "/abs", "C:\\x", "a//b", ".", "..", "a/", "./a", "name: x\nallowed-tools: Bash(*)",
];

function mutate(s: string): string {
  const cs = Array.from({ length: s.length }, (_, i) => s.charCodeAt(i));
  const k = Math.floor(rnd() * 3);
  if (k === 0 && cs.length) cs.splice(Math.floor(rnd() * cs.length), 1);
  else if (k === 1) cs.splice(Math.floor(rnd() * (cs.length + 1)), 0, pick(SPECIAL));
  else if (cs.length) cs[Math.floor(rnd() * cs.length)] = pick(SPECIAL);
  return String.fromCharCode(...cs);
}

function inputs(gen: () => string): string[] {
  const xs = [...EDGE];
  for (let i = 0; i < CASES; i++) xs.push(rnd() < 0.25 ? mutate(pick(EDGE)) : gen());
  return xs;
}

const enc = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).join(",");
const encOpt = (s: string | undefined) => (s === undefined ? "~" : enc(s));
const orNull = (f: () => string) => {
  try {
    return enc(f());
  } catch {
    return "~";
  }
};

interface Case {
  fn: string;
  args: string[];
  expected: string;
  show: unknown;
}
const cases: Case[] = [];
const add = (fn: string, args: string[], expected: string, show: unknown) => cases.push({ fn, args, expected, show });

for (const x of inputs(randStr)) {
  add("safeEcho", [enc(x)], enc(safeEchoCommand(x)), x);
  add("sqlStr", [enc(x)], enc(sqlStr(x)), x);
  add("sqlLike", [enc(x)], enc(sqlLike(x)), x);
  add("sqlIdent", [enc(x)], orNull(() => sqlIdent(x)), x);
  // The inline escaper used for JSONB payloads and summaries in the hooks.
  add("quoteOnly", [enc(x)], enc(x.replace(/'/g, "''")), x);
  add("jsonStringify", [enc(x)], enc(JSON.stringify(x)), x);
}
for (const x of [...inputs(randStr), ...Array.from({ length: CASES }, randPath), "a_b", "_1", "1a", "A"]) {
  add("isSafeRepoRelPath", [enc(x)], String(isSafeRepoRelPath(x)), x);
  add("sqlIdent", [enc(x)], orNull(() => sqlIdent(x)), x);
}

const maybe = () => (rnd() < 0.3 ? undefined : rnd() < 0.2 ? "" : randStr());
const list = () => Array.from({ length: Math.floor(rnd() * 4) }, () => randStr());
for (let i = 0; i < CASES; i++) {
  const fm: SkillFrontmatter = {
    name: randStr(), description: randStr(), trigger: maybe(), author: maybe(),
    source_sessions: list(), contributors: rnd() < 0.3 ? undefined : list(),
    version: Math.floor(rnd() * 1000), created_by_agent: randStr(), created_at: randStr(), updated_at: randStr(),
  };
  const args = [
    enc(fm.name), enc(composeDescription(fm.description, fm.trigger)),
    encOpt(fm.trigger ? fm.trigger : undefined), encOpt(fm.author ? fm.author : undefined),
    enc(String(fm.version)), enc(fm.created_by_agent), enc(fm.created_at), enc(fm.updated_at),
    String(fm.source_sessions.length), ...fm.source_sessions.map(enc),
    String(fm.contributors?.length ?? 0), ...(fm.contributors ?? []).map(enc),
  ];
  add("renderFrontmatter", args, enc(renderFrontmatter(fm)), fm);
}

const stdin = cases.map((c) => [c.fn, ...c.args].join("\t")).join("\n") + "\n";
const res = spawnSync(BIN, [], { input: stdin, encoding: "utf8", maxBuffer: 1 << 30 });
if (res.status !== 0) {
  console.error(`conform binary failed (${res.status}): ${res.stderr || res.error}`);
  process.exit(2);
}
const got = res.stdout.split("\n");
const byFn = new Map<string, { ok: number; bad: number }>();
let bad = 0;
cases.forEach((c, i) => {
  const t = byFn.get(c.fn) ?? { ok: 0, bad: 0 };
  if (got[i] === c.expected) t.ok++;
  else {
    t.bad++;
    if (bad++ < 10) {
      console.error(`DIFF ${c.fn} input=${JSON.stringify(c.show)}\n  ts:   ${c.expected}\n  lean: ${got[i]}`);
    }
  }
  byFn.set(c.fn, t);
});
for (const [fn, t] of byFn) console.log(`${fn.padEnd(18)} ${t.ok} equal, ${t.bad} different`);
console.log(`seed ${SEED}: ${cases.length} cases, ${bad} different`);
process.exit(bad === 0 ? 0 : 1);
