import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSymbolSource } from "../../src/docs/anchors.js";
import { generateDocs } from "../../src/docs/generate.js";
import { generateWikiPages, wikiGroupEligible } from "../../src/docs/wiki-generate.js";
import { isSafeRepoRelPath } from "../../src/utils/repo-path.js";
import type { GraphNode, GraphSnapshot } from "../../src/graph/types.js";

// A graph snapshot can come from the shared codebase table, which any org
// member can write. Its source_file values must never reach a file outside
// the repo, or that file goes into a model prompt and then into a shared doc.

const SECRET = "AWS_SECRET_ACCESS_KEY=planted-secret-123";
let home: string;
let repo: string;

const node = (source_file: string): GraphNode => ({
  id: `${source_file}:leak:function`, label: "leak", kind: "function", source_file,
  source_location: "L1-L1", language: "typescript", exported: true,
} as GraphNode);
const snap = (files: string[]): GraphSnapshot => ({ nodes: files.map(node), links: [] } as unknown as GraphSnapshot);
const hostile = ["../secret.txt", "pkg/../../secret.txt", "/etc/hostname", "..\\secret.txt", "./../secret.txt"];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "untrusted-src-"));
  repo = join(home, "repo");
  mkdirSync(join(repo, "pkg"), { recursive: true });
  writeFileSync(join(home, "secret.txt"), SECRET + "\n");
  writeFileSync(join(repo, "pkg", "ok.ts"), "export function ok() {}\n");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("untrusted graph source_file", () => {
  it("readSymbolSource refuses paths that leave the repo", () => {
    for (const f of hostile) expect(readSymbolSource(node(f), repo)).toBeNull();
    expect(readSymbolSource(node("pkg/ok.ts"), repo)).toBe("export function ok() {}");
  });

  it("generateDocs never puts an outside file in the prompt", async () => {
    const prompts: string[] = [];
    await generateDocs({
      query: async () => [], tableName: "docs", snap: snap(hostile), repoRoot: repo, existing: new Set(),
      generate: async (input) => { prompts.push(JSON.stringify(input)); return "doc"; },
    });
    expect(prompts.join("")).not.toContain("planted-secret");
  });

  it("generateWikiPages never puts an outside file in the prompt", async () => {
    const run = vi.fn(async (_prompt: string) => "page");
    await generateWikiPages({
      query: async () => [], tableName: "docs", snap: snap(hostile), repoRoot: repo,
      minGroupFiles: 0, existing: new Set(), run,
    });
    for (const [prompt] of run.mock.calls) expect(prompt).not.toContain("planted-secret");
  });

  it("wikiGroupEligible does not stat outside files", () => {
    expect(wikiGroupEligible(hostile, repo, 1, 1)).toBe(false);
  });

  it("isSafeRepoRelPath accepts plain relative paths only", () => {
    for (const p of ["a", "pkg/ok.ts", "a/b/c.d.ts", ".github/x.yml", "a..b/c"]) expect(isSafeRepoRelPath(p)).toBe(true);
    for (const p of [...hostile, "", "a//b", "a/", "a/./b", "C:x", "c:/x", "a\0b", ".", ".."]) {
      expect(isSafeRepoRelPath(p)).toBe(false);
    }
  });
});
