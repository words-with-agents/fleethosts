// Finding the tailscale CLI and reading its status, through fake CLIs in a temporary folder.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as execModule from "../src/exec.ts";
import { tailscaleFallbacks, tailscaleStatus } from "../src/index.ts";
import { places, scratch } from "./places.ts";

afterEach(() => vi.restoreAllMocks());

describe("finding the tailscale CLI", () => {
  it.skipIf(process.platform === "win32")(
    "finds usable installers off PATH and runs the Mac app in CLI mode",
    async () => {
      const dir = scratch();
      const cli = join(dir, "tailscale");
      const app = join(dir, "Tailscale.app", "Contents", "MacOS", "Tailscale");
      const broken = join(dir, "broken");
      const stopped = join(dir, "stopped");
      const missing = join(dir, "missing");
      const status = { BackendState: "Running", Self: {} };
      const printStatus = `echo '${JSON.stringify(status)}'\n`;
      try {
        mkdirSync(dirname(app), { recursive: true });
        writeFileSync(
          app,
          `#!/bin/sh\n[ "$TAILSCALE_BE_CLI:$FLEETTEST_TEST_APP" = 1:yes ] || exit 1\n${printStatus}`,
          { mode: 0o755 },
        );
        writeFileSync(cli, `#!/bin/sh\n[ "$TAILSCALE_BE_CLI" = 0 ] || exit 1\n${printStatus}`, {
          mode: 0o755,
        });
        writeFileSync(broken, `#!${missing}\n`, { mode: 0o755 });
        writeFileSync(stopped, "#!/bin/sh\necho 'not connected' >&2\nexit 1\n", { mode: 0o755 });
        vi.stubEnv("PATH", join(dir, "empty"));
        vi.stubEnv("FLEETTEST_TAILSCALE", undefined);
        vi.stubEnv("FLEETTEST_TEST_APP", "yes");
        vi.stubEnv("TAILSCALE_BE_CLI", "0");
        expect(await tailscaleStatus(places(), [], 5_000, [missing, broken, cli])).toEqual({
          status,
        });
        expect(await tailscaleStatus(places(), [], 5_000, [app])).toEqual({ status });
        expect(await tailscaleStatus(places(), [], 5_000, [stopped, cli])).toEqual({
          error: "`tailscale status` failed: not connected",
        });
        expect(await tailscaleStatus(places(), [], 5_000, [missing, broken])).toEqual({
          error: "tailscale is not installed, or not on PATH",
        });
        vi.stubEnv("FLEETTEST_TAILSCALE", "tailscale");
        expect(await tailscaleStatus(places(), [], 5_000, [cli])).toEqual({
          error: "tailscale is not installed, or not on PATH",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("looks where the Mac app and Homebrew install it, and in Program Files", () => {
    expect(tailscaleFallbacks("darwin")).toContain(
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    );
    expect(tailscaleFallbacks("darwin")).toContain("/opt/homebrew/bin/tailscale");
    expect(tailscaleFallbacks("win32", { ProgramFiles: "D:\\Apps" })).toEqual([
      join("D:\\Apps", "Tailscale", "tailscale.exe"),
    ]);
    expect(tailscaleFallbacks("linux")).toEqual([]);
  });

  it.each([
    { name: "empty", stderr: "", code: 1, expected: "`tailscale status` failed: exit 1" },
    {
      name: "whitespace-only",
      stderr: "  \t\r\n  \n ",
      code: 2,
      expected: "`tailscale status` failed: exit 2",
    },
    {
      name: "single line with surrounding whitespace",
      stderr: "\n\n  not logged in  \n\n",
      code: 1,
      expected: "`tailscale status` failed: not logged in",
    },
    {
      name: "single line with trailing CRLF and spaces",
      stderr: "  single line\r\n   ",
      code: 1,
      expected: "`tailscale status` failed: single line",
    },
    {
      name: "two lines",
      stderr: "first error\nsecond detail\n",
      code: 1,
      expected: "`tailscale status` failed: first error",
    },
    {
      name: "five lines with leading blank lines",
      stderr: "\n\nline1\nline2\nline3\nline4\nline5\n",
      code: 1,
      expected: "`tailscale status` failed: line1",
    },
    {
      name: "CRLF multi-line",
      stderr: "  first\r\nsecond\r\n",
      code: 1,
      expected: "`tailscale status` failed: first\r",
    },
    {
      name: "unicode whitespace",
      stderr: "\ufeff\u00a0daemon down\u00a0\nmore\n",
      code: 1,
      expected: "`tailscale status` failed: daemon down\u00a0",
    },
  ])(
    "extracts the first trimmed stderr line on failure ($name)",
    async ({ stderr, code, expected }) => {
      vi.spyOn(execModule, "exec").mockResolvedValueOnce({
        code,
        stdout: "",
        stderr,
        timedOut: false,
        truncated: false,
      });
      expect(await tailscaleStatus(places(), [], 5_000, [])).toEqual({ error: expected });
    },
  );
});
