import { join } from "node:path";

/**
 * Whether `rel` is a plain repo-relative path: forward slashes only, no empty,
 * `.` or `..` segment, no leading `/`, no drive letter, no backslash, no NUL.
 *
 * Graph snapshots come from the shared codebase table, which any org member
 * can write, so a node's `source_file` is untrusted: joined to the repo root,
 * `../../.ssh/id_rsa` would read a file outside the repo into a model prompt.
 * A path that passes stays strictly inside the root under POSIX and Windows
 * path rules (proved in proofs/lean/Hivemind/RepoPath.lean).
 */
export function isSafeRepoRelPath(rel: string): boolean {
  if (typeof rel !== "string" || rel === "") return false;
  if (/[\\\0]/.test(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** `join(repoRoot, rel)` when `rel` is a safe repo-relative path, else null. */
export function repoFilePath(repoRoot: string, rel: string): string | null {
  return isSafeRepoRelPath(rel) ? join(repoRoot, rel) : null;
}
