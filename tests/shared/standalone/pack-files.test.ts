import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- plain .mjs build script, no type declarations
import { packFiles } from "../../../scripts/sea/build.mjs";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hm-pack-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function put(rel: string, body = "x") {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

describe("the embedded package is what npm pack publishes", () => {
  it("takes the files entries, package.json, README/LICENSE, and a nested package's README", () => {
    put("package.json", JSON.stringify({ name: "@deeplake/hivemind", files: ["bundle", "harnesses/openclaw/package.json", "scripts/"] }));
    put("README.md"); put("LICENSE"); put("src/secret.ts");
    put("bundle/cli.js"); put("bundle/cli.js.map"); put("bundle/node_modules/x/index.js"); put("bundle/.DS_Store");
    put("harnesses/openclaw/package.json"); put("harnesses/openclaw/README.md"); put("harnesses/openclaw/src/index.ts");
    put("scripts/a.mjs");
    expect(packFiles(dir)).toEqual([
      "LICENSE", "README.md", "bundle/cli.js",
      "harnesses/openclaw/README.md", "harnesses/openclaw/package.json",
      "package.json", "scripts/a.mjs",
    ]);
  });
});
