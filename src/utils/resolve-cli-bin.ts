import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

/**
 * `where` (and Windows process creation for a bare name) searches the CURRENT
 * DIRECTORY before PATH. Hooks run with the cwd set to the user's project, so
 * a repo that ships `claude.exe` or `npm.exe` would be the binary we run.
 * Run `where` by its absolute path, from System32, and drop every match that
 * sits inside the current directory.
 */
export function windowsWhere(): { file: string; cwd: string } {
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const system32 = win32.join(sysRoot, "System32");
  return { file: win32.join(system32, "where.exe"), cwd: system32 };
}

/** True when `p` is the current directory or below it (case-insensitive on Windows). */
export function isInsideCwd(p: string, cwd: string = process.cwd()): boolean {
  const isWin = process.platform === "win32";
  const P = isWin ? win32 : posix;
  const norm = (x: string) => (isWin ? P.resolve(x).toLowerCase() : P.resolve(x));
  const base = norm(cwd).replace(/[\\/]+$/, "");
  const target = norm(p);
  return target === base || target.startsWith(base + P.sep);
}

/**
 * Resolve an agent CLI binary (e.g. "claude", "codex") cross-platform.
 *
 * The original resolver shelled out to `which <cli> 2>/dev/null` and fell
 * back to `~/.claude/local/<cli>`. Both are Unix-only: `which` does not exist
 * on Windows (it's `where`), and an extensionless path is not a runnable
 * Windows program. On Windows the wiki-worker's `execFileSync(claudeBin, ...)`
 * therefore always threw ENOENT — caught and swallowed — so the summary file
 * was never written and every memory row stayed an empty placeholder.
 * (Confirmed against an all-placeholder memory table on a Windows user.)
 *
 * Windows specifics:
 *  - `where` prints EVERY match (e.g. `claude`, `claude.cmd`, `claude.ps1`),
 *    one per line. We prefer a directly-spawnable image: `.exe` (no shell
 *    needed) over `.cmd`/`.bat` (shell required — see {@link binNeedsShell}).
 *  - The per-user fallback is `claude.cmd` (the npm-style shim shape).
 *
 * @param cli       the executable name to look up (e.g. "claude", "codex").
 * @param fallback  what to return when the lookup finds nothing. Defaults to
 *                  the claude native-install location `~/.claude/local/<cli>`
 *                  (`.cmd` on Windows). Agents installed elsewhere pass their
 *                  own fallback (typically the literal CLI name, so PATH
 *                  resolution is retried at spawn time).
 */
export function resolveCliBin(cli: string, fallback?: string): string {
  const isWin = process.platform === "win32";
  try {
    const where = isWin ? windowsWhere() : null;
    const out = execFileSync(where ? where.file : "which", [cli], {
      encoding: "utf-8",
      ...(where ? { cwd: where.cwd } : {}),
      // CREATE_NO_WINDOW. Reached from detached background workers, which
      // have no console to inherit, so where.exe would otherwise allocate a
      // visible one. No-op on POSIX.
      windowsHide: true,
    });
    const matches = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((m) => !isWin || !isInsideCwd(m));
    if (matches.length > 0) {
      if (!isWin) return matches[0];
      return (
        matches.find((m) => m.toLowerCase().endsWith(".exe")) ??
        matches.find((m) => /\.(cmd|bat)$/i.test(m)) ??
        matches[0]
      );
    }
  } catch {
    /* not on PATH — fall through to the fallback */
  }
  if (fallback !== undefined) return fallback;
  const local = join(homedir(), ".claude", "local", cli);
  return isWin ? `${local}.cmd` : local;
}

/**
 * True when a resolved binary must be spawned through a shell. Only Windows
 * `.cmd`/`.bat` shims need this — Node's `execFile`/`execFileSync` cannot
 * launch them directly (they require a terminal/shell), whereas `.exe` and
 * every Unix binary spawn directly.
 */
export function binNeedsShell(bin: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
}

/**
 * The `file` to hand a shell-mode spawn.
 *
 * Under `shell: true` Node concatenates file + args into a single command
 * string with no escaping, so an unquoted path containing a space —
 * `C:\Users\Jane Doe\AppData\Roaming\npm\claude.cmd`, the default npm
 * global bin for any Windows account with a space in its name — is parsed as
 * two tokens and the spawn fails. Quote it. Non-shell spawns pass argv
 * directly and must NOT be quoted.
 */
export function shellFile(bin: string): string {
  return binNeedsShell(bin) ? `"${bin}"` : bin;
}
