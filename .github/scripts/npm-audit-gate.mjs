#!/usr/bin/env node
// Fails when `npm audit --omit=dev` reports a high or critical advisory in a
// runtime dependency, unless that exact advisory (GHSA id) is listed in
// .github/npm-audit-accepted.json with a reason. Any new advisory fails, also
// a new one in a package that already has accepted advisories.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FAIL_LEVELS = new Set(["high", "critical"]);
const accepted = JSON.parse(readFileSync(new URL("../npm-audit-accepted.json", import.meta.url), "utf8")).advisories;

let raw;
try {
  raw = execFileSync("npm", ["audit", "--omit=dev", "--json"], { encoding: "utf8", maxBuffer: 64 << 20 });
} catch (err) {
  // npm audit exits non-zero when it finds anything; the JSON is still on stdout.
  raw = err.stdout;
  if (!raw) throw err;
}
const report = JSON.parse(raw);
if (report.error) {
  console.error(`npm audit failed: ${JSON.stringify(report.error)}`);
  process.exit(2);
}

const found = new Map();
for (const vuln of Object.values(report.vulnerabilities ?? {})) {
  for (const via of vuln.via) {
    if (typeof via !== "object" || !FAIL_LEVELS.has(via.severity)) continue;
    const id = via.url.split("/").pop();
    found.set(id, { pkg: via.name, severity: via.severity, title: via.title, url: via.url, range: via.range });
  }
}

const blocking = [];
for (const [id, adv] of found) {
  const entry = accepted[id];
  if (entry && entry.package === adv.pkg) {
    console.log(`accepted  ${adv.severity.padEnd(8)} ${adv.pkg} ${id}: ${entry.reason}`);
  } else {
    blocking.push([id, adv]);
  }
}
for (const id of Object.keys(accepted)) {
  if (!found.has(id)) console.log(`::notice::${id} is no longer reported by npm audit; remove it from .github/npm-audit-accepted.json`);
}
for (const [id, adv] of blocking) {
  console.log(`::error::${adv.severity} ${adv.pkg}@${adv.range} ${id}: ${adv.title} (${adv.url})`);
}
console.log(`${found.size} high/critical advisories in runtime dependencies, ${blocking.length} not accepted.`);
process.exit(blocking.length ? 1 : 0);
