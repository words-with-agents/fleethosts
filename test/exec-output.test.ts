// Commands that time out or print without end.
import { describe, expect, it } from "vite-plus/test";
import { exec } from "../src/exec.ts";

describe("hooks and commands", () => {
  it("H1. a command that times out returns on time even when it left a child holding its output", async () => {
    const started = Date.now();
    // A shell command whose child starts a grandchild that inherits its output, then both wait 6s.
    const child = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit' }); setTimeout(() => {}, 6000)`;
    const run = await exec(`"${process.execPath}" -e "${child}"`, [], {
      shell: true,
      timeoutMs: 500,
    });
    expect(run.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("H2. a hook that prints without end is not buffered whole in memory", async () => {
    // 64 MB is enough to show exec keeps everything; the real risk is a hook printing gigabytes.
    const print = `const block = Buffer.alloc(1 << 20, 120); for (let i = 0; i < 64; i++) process.stdout.write(block)`;
    const run = await exec(`"${process.execPath}" -e "${print}"`, [], {
      shell: true,
      timeoutMs: 60_000,
    });
    expect(run.code).toBe(0);
    expect(run.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  });
});
