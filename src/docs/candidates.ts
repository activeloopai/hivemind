/**
 * Scope a refresh to the diff — turn "what changed in git" into "which docs
 * could possibly be stale", so per-commit work is O(diff), not O(all docs).
 *
 * Two steps:
 *   1. `changedFilesFromGit` — the files touched vs HEAD. Union of the working
 *      tree (uncommitted edits — the manual `docs refresh` case) and the last
 *      commit (HEAD~1..HEAD — the post-commit auto-refresh case). Returns null
 *      when git is unavailable, so the caller can fall back to a full scan.
 *   2. `expandToCandidateFiles` — the changed files PLUS every file that
 *      transitively CALLS a symbol in them (blast radius over the graph's
 *      reverse edges). Loading exactly these docs reproduces the full-scan
 *      impacted set: the direct hash pass flags the changed files' docs, and
 *      their caller docs are present to be flagged by the relational pass.
 */

import { execFileSync } from "node:child_process";
import { impactedNodes } from "../graph/render/impact.js";
import type { GraphSnapshot } from "../graph/types.js";

/** Run `git <args>` in `cwd`; returns stdout, or null on any failure. */
export type GitRunner = (args: string[]) => string | null;

export function defaultGit(cwd: string): GitRunner {
  return (args) => {
    try {
      return execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  };
}

/**
 * Collect NUL-delimited (`-z`) pathnames. Each entry is kept byte-for-byte:
 * no trimming, and `-z` also disables Git's C-style quoting, so paths with
 * spaces, newlines or non-ASCII characters come through as the real names.
 */
function collect(out: string | null, into: Set<string>): void {
  if (out === null) return;
  for (const f of out.split("\0")) {
    if (f !== "") into.add(f);
  }
}

/**
 * Files changed relative to HEAD. `null` means "no git signal" → full scan.
 * An empty array means git works but nothing changed.
 *
 * `--no-renames` reports a rename as delete + add, so BOTH the old path (whose
 * docs are now orphaned) and the new path are candidates.
 * Both diffs use repository-root paths even when diff.relative is enabled.
 */
export function changedFilesFromGit(cwd: string, git: GitRunner = defaultGit(cwd)): string[] | null {
  const workingTree = git(["diff", "--name-only", "-z", "--no-renames", "--no-relative", "HEAD"]);
  if (workingTree === null) return null; // not a repo / git missing
  const files = new Set<string>();
  collect(workingTree, files);
  // Untracked, non-ignored files — a brand-new file doesn't show in `git diff`
  // but is exactly the case that needs a fresh doc generated.
  collect(git(["ls-files", "--full-name", "-z", "--others", "--exclude-standard"]), files);
  // The last commit too, for the post-commit path where the tree is clean.
  collect(git(["diff", "--name-only", "-z", "--no-renames", "--no-relative", "HEAD~1", "HEAD"]), files);
  return [...files];
}

/**
 * Manual builds store source_file and doc IDs relative to the directory used
 * to build and load the snapshot. Keep Git's repository-wide inventory intact
 * above, but scope refresh to this graph and use its paths for lookup and generation.
 */
export function changedFilesForGraph(graphDir: string, git: GitRunner = defaultGit(graphDir)): string[] | null {
  const files = changedFilesFromGit(graphDir, git);
  if (!files?.length) return files;
  const out = git(["rev-parse", "--show-prefix"]);
  if (out === null) return null; // Unknown path base: fall back to a full scan.
  // Git includes the trailing slash. Remove only its output terminator, since
  // leading whitespace and embedded newlines are legal directory names.
  const prefix = out.replace(/\r?\n$/, "");
  if (!prefix) return files;
  return files.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
}

/**
 * Expand changed files to the candidate doc set: the changed files + the
 * transitive callers of any symbol they define. Result is a superset of the
 * files whose docs the full scan would flag — never smaller.
 */
export function expandToCandidateFiles(snap: GraphSnapshot, changedFiles: Iterable<string>): string[] {
  const changed = new Set(changedFiles);
  const out = new Set(changed);
  const seedIds = snap.nodes.filter((n) => changed.has(n.source_file)).map((n) => n.id);
  if (seedIds.length > 0) {
    const byId = new Map(snap.nodes.map((n) => [n.id, n]));
    for (const id of impactedNodes(snap, seedIds)) {
      const node = byId.get(id);
      if (node) out.add(node.source_file);
    }
  }
  return [...out];
}
