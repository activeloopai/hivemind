import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// scripts/sea/main.cjs exports its pieces when it does not run inside the executable.
const main = createRequire(import.meta.url)("../../../scripts/sea/main.cjs");

function payload(files: Array<{ p: string; data: string; m?: number }>): Buffer {
  const header = Buffer.from(JSON.stringify(files.map((f) => ({ p: f.p, m: f.m ?? 0o644, s: Buffer.byteLength(f.data) }))));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length, 0);
  return gzipSync(Buffer.concat([len, header, ...files.map((f) => Buffer.from(f.data))]));
}

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "hm-sea-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("the executable's entry point", () => {
  it("recognises the scripts it runs like node", () => {
    for (const f of ["/a/capture.js", "C:\\x\\server.mjs", "w.cjs", "X.JS"]) expect(main.SCRIPT_RE.test(f)).toBe(true);
    for (const f of ["install", "--version", "graph", "a.json"]) expect(main.SCRIPT_RE.test(f)).toBe(false);
  });

  it("decodes the payload format build.mjs writes", () => {
    const files = main.decodePayload(payload([{ p: "package.json", data: "{}" }, { p: "bundle/cli.js", data: "x", m: 0o755 }]));
    expect(files.map((f: { path: string }) => f.path)).toEqual(["package.json", "bundle/cli.js"]);
    expect(files[1].mode).toBe(0o755);
    expect(files[1].data.toString()).toBe("x");
  });

  it("refuses a payload path that leaves its root", () => {
    expect(() => main.safeJoin(join(home, "r"), "../evil")).toThrow(/escapes/);
    expect(() => main.safeJoin(join(home, "r"), "a/../../evil")).toThrow(/escapes/);
    expect(main.safeJoin(join(home, "r"), "bundle/cli.js")).toBe(join(home, "r", "bundle", "cli.js"));
  });

  it("unpacks once per build, verifies the hash, and keeps it for later runs", () => {
    const gz = payload([{ p: "package.json", data: '{"name":"@deeplake/hivemind"}' }, { p: "bundle/cli.js", data: "cli" }]);
    const info = { version: "1.0.0", sha256: createHash("sha256").update(gz).digest("hex") };
    let reads = 0;
    const root = main.ensureRuntime(info, () => { reads++; return gz; }, home);
    expect(root).toBe(join(home, "runtime", `1.0.0-${info.sha256.slice(0, 12)}`));
    expect(readFileSync(join(root, "bundle", "cli.js"), "utf-8")).toBe("cli");
    expect(main.ensureRuntime(info, () => { reads++; return gz; }, home)).toBe(root);
    expect(reads).toBe(1);
  });

  it("refuses a corrupt payload and leaves nothing behind", () => {
    const gz = payload([{ p: "package.json", data: "{}" }]);
    expect(() => main.ensureRuntime({ version: "1.0.0", sha256: "0".repeat(64) }, () => gz, home)).toThrow(/corrupt/);
    expect(existsSync(join(home, "runtime")) ? readdirSync(join(home, "runtime")) : []).toEqual([]);
  });

  it("keeps the current and the previous runtime, and clears stale temp dirs", () => {
    const rt = join(home, "runtime");
    for (const [n, age] of [["0.1.0-a", 300], ["0.2.0-b", 200], ["0.3.0-c", 100], [".tmp-1-dead", 3600]] as const) {
      mkdirSync(join(rt, n), { recursive: true });
      const t = Date.now() / 1000 - age;
      utimesSync(join(rt, n), t, t);
    }
    mkdirSync(join(rt, "0.4.0-d"));
    main.pruneRuntimes(rt, "0.4.0-d");
    expect(readdirSync(rt).sort()).toEqual(["0.3.0-c", "0.4.0-d"]);
  });
});
