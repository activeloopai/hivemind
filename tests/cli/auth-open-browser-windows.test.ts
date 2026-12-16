import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openCommandFor } from "../../src/dashboard/open.js";

const AUTH_SRC = readFileSync(
  join(import.meta.dirname, "../../src/commands/auth.ts"),
  "utf-8",
);

// The device-flow login opened a new console window instead of a browser on
// Windows, for a reason this repo had already found and written down in
// dashboard/open.ts: under cmd.exe, `start "<url>"` treats its first quoted
// argument as the WINDOW TITLE. auth.ts had its own copy of the open logic and
// never got the fix, so Windows users installed fine and then could not log in
// — a drop-off indistinguishable from someone walking away.
describe("device-flow login opens a browser on Windows", () => {
  it("passes the URL via env var to PowerShell Start-Process so cmd.exe never parses & or metacharacters", () => {
    const url = "https://example.com/device?code=ABCD&foo=bar";
    const { command, args, env } = openCommandFor("win32", url);

    expect(command).toMatch(/powershell\.exe$/i);
    expect(args).toEqual(["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:HIVEMIND_OPEN_TARGET"]);
    expect(env).toEqual({ HIVEMIND_OPEN_TARGET: url });
  });

  // A unit test of openCommandFor cannot catch auth.ts keeping a second,
  // divergent implementation — which is exactly how this shipped. Assert the
  // caller actually routes through the shared helper.
  it("auth.ts delegates to the shared helper instead of building its own command", () => {
    // Match the import and the call, not the bare name: the explanation of this
    // bug lives in a comment in auth.ts, so a substring check for
    // "openInBrowser" would pass on a file that only talks about it.
    expect(AUTH_SRC).toMatch(
      /import\s*\{\s*openInBrowser\s*\}\s*from\s*["']\.\.\/dashboard\/open\.js["']/,
    );
    expect(AUTH_SRC).toMatch(/return\s+openInBrowser\(\s*url\s*\)\s*\.attempted/);
    expect(AUTH_SRC).not.toMatch(/start\s+"\$\{url\}"/);
    expect(AUTH_SRC).not.toMatch(/execSync\(\s*cmd/);
  });
});
