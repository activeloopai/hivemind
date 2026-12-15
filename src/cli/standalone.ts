/**
 * The standalone hivemind executable: update and uninstall.
 *
 * Update: download the release asset
 * for this platform from GitHub, check its SHA-256, check that the new
 * executable runs and reports the expected version, then swap it in place.
 *
 * The swap is a rename, so a hook that is running the old executable keeps
 * its open file. Windows cannot replace a running .exe but can rename it, so
 * there the old file moves aside first and is removed by the next update.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { tarBin } from "../utils/runtime.js";

export const RELEASE_BASE_URL = "https://github.com/activeloopai/hivemind/releases/download";

export function assetName(target: string): string {
  return `hivemind-${target}.${target.startsWith("windows") ? "zip" : "tar.gz"}`;
}

export function exeName(target: string): string {
  return `hivemind-${target}${target.startsWith("windows") ? ".exe" : ""}`;
}

/** First field of a `sha256sum` line: 64 hex characters, or null. */
export function parseSha256File(text: string): string | null {
  const m = /^([0-9a-f]{64})\b/i.exec(text.trim());
  return m ? m[1].toLowerCase() : null;
}

export interface SelfUpdateDeps {
  fetchBytes?: (url: string) => Promise<Buffer>;
  /** Unpack an archive into a directory (tar handles both .tar.gz and, on Windows 10+, .zip). */
  extract?: (archive: string, dir: string) => void;
  /** Run the executable and return its stdout. */
  runExe?: (exe: string, args: string[]) => string;
  platform?: NodeJS.Platform;
  log?: (msg: string) => void;
}

async function defaultFetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function defaultExtract(archive: string, dir: string): void {
  execFileSync(tarBin(), ["-xf", archive, "-C", dir], { stdio: "ignore", windowsHide: true });
}

function defaultRunExe(exe: string, args: string[]): string {
  return execFileSync(exe, args, { encoding: "utf-8", timeout: 60_000, windowsHide: true });
}

/** Remove what an earlier update left beside the executable (moved-aside .exe, temp dirs). */
export function cleanupBinDir(binDir: string): void {
  let names: string[];
  try { names = readdirSync(binDir); } catch { return; }
  for (const n of names) {
    if (n.startsWith(".update-") || n.includes(".old-")) {
      try { rmSync(join(binDir, n), { recursive: true, force: true }); } catch { /* still running (Windows) */ }
    }
  }
}

/**
 * Replace `exePath` with the release `version` for `target`. Throws with a
 * message the user can act on; never leaves `exePath` missing.
 */
export async function replaceExecutable(
  exePath: string,
  version: string,
  target: string,
  deps: SelfUpdateDeps = {},
): Promise<void> {
  const fetchBytes = deps.fetchBytes ?? defaultFetchBytes;
  const extract = deps.extract ?? defaultExtract;
  const runExe = deps.runExe ?? defaultRunExe;
  const platform = deps.platform ?? process.platform;
  const log = deps.log ?? (() => {});

  const binDir = dirname(exePath);
  cleanupBinDir(binDir);
  const name = assetName(target);
  const url = `${RELEASE_BASE_URL}/v${version}/${name}`;
  log(`Downloading ${url}`);
  const [archive, shaText] = await Promise.all([fetchBytes(url), fetchBytes(`${url}.sha256`)]);
  const expected = parseSha256File(shaText.toString("utf-8"));
  if (!expected) throw new Error(`${url}.sha256 is not a SHA-256 checksum`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${name}: got ${actual}, expected ${expected}`);

  const work = join(binDir, `.update-${randomBytes(4).toString("hex")}`);
  mkdirSync(work, { recursive: true });
  try {
    const archivePath = join(work, name);
    writeFileSync(archivePath, archive);
    extract(archivePath, work);
    const fresh = join(work, exeName(target));
    if (!existsSync(fresh)) throw new Error(`${name} does not contain ${exeName(target)}`);
    if (platform !== "win32") chmodSync(fresh, 0o755);
    const reported = runExe(fresh, ["--version"]).trim();
    if (!reported.includes(version)) throw new Error(`the downloaded executable reports "${reported}", expected ${version}`);

    if (platform === "win32") {
      const aside = `${exePath}.old-${Date.now()}`;
      renameSync(exePath, aside);
      try {
        renameSync(fresh, exePath);
      } catch (err) {
        renameSync(aside, exePath);
        throw err;
      }
    } else {
      renameSync(fresh, exePath);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The line the installers add to a shell profile when ~/.local/bin is not on PATH. */
export const PROFILE_MARKER = "# added by the hivemind installer";

/** Remove the installer's PATH lines from the shell profiles; returns the files changed. */
export function removeProfileLines(home: string): string[] {
  const changed: string[] = [];
  for (const rel of [".profile", ".bashrc", ".bash_profile", ".zshrc", join(".config", "fish", "config.fish")]) {
    const file = join(home, rel);
    let text: string;
    try { text = readFileSync(file, "utf-8"); } catch { continue; }
    const kept = text.split("\n").filter((line) => !line.includes(PROFILE_MARKER));
    if (kept.length !== text.split("\n").length) {
      writeFileSync(file, kept.join("\n"));
      changed.push(file);
    }
  }
  return changed;
}

export interface StandaloneUninstallDeps {
  home?: string;
  exePath?: string;
  platform?: NodeJS.Platform;
  /** Windows: take a directory off the user PATH. */
  removeFromUserPath?: (dir: string) => void;
  /** Windows: delete a file once this process has exited. */
  deleteLater?: (file: string) => void;
  log?: (msg: string) => void;
}

function defaultRemoveFromUserPath(dir: string): void {
  const script =
    "$d = $env:HIVEMIND_BIN_DIR; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); " +
    "if ($p) { $n = ($p -split ';' | Where-Object { $_ -and ($_.TrimEnd('\\') -ne $d.TrimEnd('\\')) }) -join ';'; " +
    "[Environment]::SetEnvironmentVariable('Path', $n, 'User') }";
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore", windowsHide: true, env: { ...process.env, HIVEMIND_BIN_DIR: dir },
  });
}

function defaultDeleteLater(file: string): void {
  const child = spawn("cmd.exe", ["/d", "/c", `ping -n 3 127.0.0.1 >nul & del /f /q "${file}"`], {
    detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

function isOurLink(link: string, exePath: string): boolean {
  try {
    if (lstatSync(link).isSymbolicLink()) return resolve(dirname(link), readlinkSync(link)) === exePath;
    return readFileSync(link, "utf-8").includes("hivemind private-runtime launcher");
  } catch {
    return false;
  }
}

/**
 * Remove the standalone executable and what only it uses: the unpacked
 * package (~/.hivemind/runtime), its PATH entry and the executable itself.
 * Memory, credentials and logs stay, as with an npm uninstall.
 */
export function uninstallStandalone(deps: StandaloneUninstallDeps = {}): void {
  const home = deps.home ?? homedir();
  const exePath = deps.exePath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const log = deps.log ?? (() => {});
  const binDir = dirname(exePath);

  rmSync(join(home, ".hivemind", "runtime"), { recursive: true, force: true });
  log(`  hivemind       removed ${join(home, ".hivemind", "runtime")}`);

  if (platform === "win32") {
    try { (deps.removeFromUserPath ?? defaultRemoveFromUserPath)(binDir); log(`  hivemind       removed ${binDir} from your PATH`); }
    catch { log(`  hivemind       could not edit your PATH; remove ${binDir} from it by hand`); }
    const aside = `${exePath}.old-${Date.now()}`;
    renameSync(exePath, aside);
    (deps.deleteLater ?? defaultDeleteLater)(aside);
  } else {
    const link = join(home, ".local", "bin", "hivemind");
    if (isOurLink(link, exePath)) {
      rmSync(link, { force: true });
      log(`  hivemind       removed ${link}`);
    }
    for (const f of removeProfileLines(home)) log(`  hivemind       removed the PATH line from ${f}`);
    rmSync(exePath, { force: true });
  }
  cleanupBinDir(binDir);
  try { rmdirSync(binDir); } catch { /* not empty, or already gone */ }
  log(`  hivemind       removed ${exePath}`);
}
