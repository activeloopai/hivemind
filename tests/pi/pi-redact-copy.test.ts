import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The pi extension is raw .ts that pi compiles itself, so it cannot import
 * src/hooks/shared/redact.ts and carries a copy. Session rows are readable by
 * the whole org: a stale copy would store secrets the other harnesses mask.
 */
const root = join(__dirname, "..", "..");
const pi = readFileSync(join(root, "harnesses/pi/extension-source/hivemind.ts"), "utf-8");
const shared = readFileSync(join(root, "src/hooks/shared/redact.ts"), "utf-8");

describe("pi extension redaction", () => {
  it("carries an exact copy of src/hooks/shared/redact.ts", () => {
    const m = pi.match(/\/\/ BEGIN redact\.ts copy\n([\s\S]*?)\n\/\/ END redact\.ts copy/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe(shared.replace(/^export /gm, "").replace(/\n+$/, ""));
  });

  it("redacts the session row before the INSERT and the embedding", () => {
    expect(pi).toMatch(/const line = redactSecrets\(JSON\.stringify\(entry\)\);\n\s*const jsonForSql = sqlJsonb\(line\);/);
    const fn = pi.slice(pi.indexOf("const line = redactSecrets(JSON.stringify(entry));"));
    expect(fn.indexOf("await embed(line)")).toBeGreaterThan(0);
  });
});
