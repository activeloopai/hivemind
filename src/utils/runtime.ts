/**
 * Which program runs hivemind's scripts: the standalone hivemind executable
 * (a Node single executable application that carries its own Node), or the
 * `node` of an npm install.
 *
 * Every hook command and MCP config we write goes through scriptCommand() /
 * scriptRunner(), so an install made by the executable names the executable by
 * its absolute path and never depends on a `node` being on the PATH of the
 * assistant that runs the hook (a desktop app started without nvm, an nvm
 * switch to an old Node, an installer's private Node).
 */

import { homedir } from "node:os";
import { join } from "node:path";

type SeaModule = { isSea(): boolean; getAsset(key: string, encoding: string): string };
type GetBuiltin = ((id: string) => unknown) | undefined;

const builtin: GetBuiltin = (id) => (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.(id);

export function isStandaloneBinary(getBuiltin: GetBuiltin = builtin): boolean {
  try {
    const sea = getBuiltin?.("node:sea") as SeaModule | undefined;
    return sea?.isSea() === true;
  } catch {
    return false;
  }
}

export interface PackInfo {
  name: string;
  sha256: string;
}

/** What scripts/sea/build.mjs stamped into the executable. */
export interface StandaloneBuildInfo {
  version: string;
  target: string;
  node?: string;
  packs?: { graph?: PackInfo; embed?: PackInfo };
}

/** The build facts of the running executable, or null outside it. */
export function standaloneBuildInfo(getBuiltin: GetBuiltin = builtin): StandaloneBuildInfo | null {
  if (!isStandaloneBinary(getBuiltin)) return null;
  try {
    const sea = getBuiltin?.("node:sea") as SeaModule;
    const info = JSON.parse(sea.getAsset("payload-info.json", "utf8"));
    return typeof info.version === "string" && typeof info.target === "string" ? info : null;
  } catch {
    return null;
  }
}

/** The program that runs a hivemind .js script: the executable's absolute path, or "node". */
export function scriptRunner(standalone: boolean = isStandaloneBinary(), execPath: string = process.execPath): string {
  return standalone ? execPath : "node";
}

/** A shell command line that runs one hivemind .js script. */
export function scriptCommand(scriptPath: string, standalone: boolean = isStandaloneBinary(), execPath: string = process.execPath): string {
  if (!standalone) return `node "${scriptPath}"`;
  // On Windows, a leading quote with 4 quotes total trips cmd.exe /c quote-stripping
  // and is a syntax error in PowerShell without `&`. A simple drive path without
  // spaces or metacharacters works unquoted in cmd.exe, PowerShell, and Git Bash.
  const runner = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]+$/.test(execPath) ? execPath : `"${execPath}"`;
  return `${runner} "${scriptPath}"`;
}

/** Where the installers put the standalone executable. */
export function standaloneBinaryPath(home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  return join(home, ".hivemind", "bin", platform === "win32" ? "hivemind.exe" : "hivemind");
}

/**
 * The tar that unpacks release archives. On Windows it is System32's bsdtar,
 * which reads .tar.gz and .zip; a GNU tar from Git Bash on PATH (hooks run
 * under it) cannot take C:\ paths.
 */
export function tarBin(platform: NodeJS.Platform = process.platform, systemRoot: string | undefined = process.env.SystemRoot): string {
  return platform === "win32" ? join(systemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
}
