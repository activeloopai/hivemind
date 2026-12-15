import { describe, expect, it, vi } from "vitest";

// Inside the standalone executable the CLI is the executable itself: no PATH
// lookup, no bundled cli.js run through a node.
vi.mock("../../src/utils/runtime.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/runtime.js")>()),
  isStandaloneBinary: () => true,
}));

describe("findHivemindLauncher in the standalone executable", () => {
  it("returns the running executable as the launcher", async () => {
    const { findHivemindLauncher } = await import("../../src/skillify/spawn-mine-local-worker.js");
    expect(findHivemindLauncher()).toEqual({ kind: "bin", path: process.execPath });
  });
});
