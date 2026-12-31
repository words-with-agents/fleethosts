// Commands that keep the terminal are stopped by walking the process table, and reading it blocks
// the program, so commands that have to stop together share the read.
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exec, type ExecOptions, stopAll, withExecSignal } from "../src/exec.ts";

vi.mock("node:child_process", { spy: true });

const COMMANDS = 8;

/** A `sleep` argument no other process on the machine has, to find this test's processes by. */
let mark: string;
const marked = () => {
  const ps = spawnSync("ps", ["-A", "-o", "stat=", "-o", "args="], { encoding: "utf8" });
  expect(ps.status, ps.stderr).toBe(0);
  return ps.stdout.split("\n").filter((line) => line.includes(mark) && !line.startsWith("Z"));
};

const start = (script: string, options: ExecOptions = {}) =>
  Array.from({ length: COMMANDS }, () =>
    exec("sh", ["-c", script], { keepTerminal: true, ...options }).catch((error: unknown) => error),
  );

describe.skipIf(process.platform === "win32")("stopping commands that keep the terminal", () => {
  let next = 0;
  beforeEach(() => {
    mark = `600.${process.pid}${next++}`;
  });
  afterEach(() => {
    stopAll();
    vi.mocked(spawnSync).mockClear();
  });

  it.each(["abort", "stopAll"])(
    "reads the process table once for all of them on %s",
    async (how) => {
      const controller = new AbortController();
      const running = withExecSignal(controller.signal, () => start(`exec sleep ${mark}`));
      await expect.poll(() => marked().length).toBe(COMMANDS);
      vi.mocked(spawnSync).mockClear();

      if (how === "abort") controller.abort();
      else stopAll();
      expect(spawnSync).toHaveBeenCalledTimes(1);
      await Promise.all(running);
      expect(marked()).toEqual([]);
    },
  );

  it("reports a timeout for every command stopped by the first one's timeout", async () => {
    const running = start(`exec sleep ${mark}`, { timeoutMs: 500 });
    for (const result of await Promise.all(running))
      expect(result).toMatchObject({ code: null, timedOut: true });
    expect(marked()).toEqual([]);
  });

  it("leaves nothing behind when the commands keep starting children while they are stopped", async () => {
    const controller = new AbortController();
    // Each child starts one of its own and waits for it, so the trees are three deep.
    const running = withExecSignal(controller.signal, () =>
      start(`while :; do sh -c 'sleep ${mark} & wait' & sleep 0.02; done`),
    );
    await expect.poll(() => marked().length, { timeout: 10_000 }).toBeGreaterThan(COMMANDS * 6);

    controller.abort();
    await Promise.all(running);
    await expect.poll(marked).toEqual([]);
    // A loop that escaped would have started more by now.
    await sleep(200);
    expect(marked()).toEqual([]);
  });

  it("stops only the command whose own signal is aborted", async () => {
    const controllers = Array.from({ length: 3 }, () => new AbortController());
    const running = controllers.map(({ signal }) =>
      exec("sleep", [mark], { keepTerminal: true, signal }),
    );
    const outcomes = running.map((command) => command.catch((error: unknown) => error));
    await expect.poll(() => marked().length).toBe(3);

    controllers[1]!.abort();
    expect(await outcomes[1]).toBe(controllers[1]!.signal.reason);
    expect(marked()).toHaveLength(2);

    controllers[0]!.abort();
    controllers[2]!.abort();
    expect(await Promise.all(outcomes)).toEqual(controllers.map(({ signal }) => signal.reason));
    expect(marked()).toEqual([]);
  });
});
