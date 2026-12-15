/**
 * Mutation check. Each mutant in mutants.json seeds one bug:
 *  - into the TypeScript source: the conformance check must then fail
 *    (the inputs are strong enough to see the bug);
 *  - into the Lean model: the Lean build must then fail (the property is
 *    strong enough to refuse the bug).
 * A mutant that survives either side fails this check. Every file is put
 * back after each mutant.
 *
 *   npx tsx proofs/mutation/run.ts [--only ts|lean]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface Edit { file: string; from: string; to: string }
interface Mutant { name: string; ts?: Edit; lean?: Edit }

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const mutants: Mutant[] = JSON.parse(readFileSync(join(root, "proofs/mutation/mutants.json"), "utf8"));
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const leanDir = join(root, "proofs/lean");

function withEdit<T>(e: Edit, f: () => T): T {
  const path = join(root, e.file);
  const orig = readFileSync(path, "utf8");
  const n = orig.split(e.from).length - 1;
  if (n !== 1) throw new Error(`mutant text found ${n} times in ${e.file}: ${JSON.stringify(e.from)}`);
  writeFileSync(path, orig.replace(e.from, () => e.to));
  try {
    return f();
  } finally {
    writeFileSync(path, orig);
  }
}

const conform = () =>
  spawnSync("npx", ["tsx", "proofs/conformance/run.ts", "--cases", "400", "--seed", "7"], { cwd: root, encoding: "utf8" }).status;
const leanBuild = () => spawnSync("lake", ["build", "Hivemind"], { cwd: leanDir, encoding: "utf8" });

let survived = 0;
for (const m of mutants) {
  if (m.ts && only !== "lean") {
    const status = withEdit(m.ts, conform);
    const killed = status === 1;
    if (!killed) survived++;
    console.log(`${killed ? "killed  " : "SURVIVED"} ts   ${m.name}${killed ? "" : ` (conformance exit ${status})`}`);
  }
  if (m.lean && only !== "ts") {
    const r = withEdit(m.lean, leanBuild);
    const proofError = r.status !== 0 && /error:/.test(r.stdout + r.stderr) && !/unexpected token|unknown identifier/i.test(r.stdout + r.stderr);
    if (!proofError) survived++;
    console.log(`${proofError ? "killed  " : "SURVIVED"} lean ${m.name}${proofError ? "" : ` (lake exit ${r.status})`}`);
  }
}
// The unmutated tree must build and conform, or every kill above is meaningless.
execFileSync("lake", ["build"], { cwd: leanDir, stdio: "ignore" });
if (only !== "lean" && conform() !== 0) {
  console.log("unmutated code does not conform");
  process.exit(2);
}
console.log(survived === 0 ? "every mutant killed" : `${survived} mutant(s) survived`);
process.exit(survived === 0 ? 0 : 1);
