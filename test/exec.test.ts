import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { exec } from "../src/exec.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", { spy: true });

it.skipIf(process.platform !== "linux").each([
  { initNamespace: "pid:[52]", local: true },
  { initNamespace: "pid:[51]", local: false },
  { initNamespace: undefined, local: false },
])(
  "checks namespace identity without NStgid (init namespace: $initNamespace)",
  async ({ initNamespace, local }) => {
    vi.mocked(readFileSync).mockReturnValue(`Pid:\t${process.pid}\n`);
    vi.mocked(readlinkSync).mockImplementation((path) => {
      if (path === "/proc/self/ns/pid") return "pid:[52]";
      if (path === "/proc/1/ns/pid" && initNamespace) return initNamespace;
      throw new Error("PID namespace link unavailable");
    });
    vi.mocked(spawnSync).mockReturnValue({
      pid: 0,
      output: [],
      stdout: "1 0\n",
      stderr: "",
      status: 0,
      signal: null,
    });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const running = exec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        signal: controller.signal,
        keepTerminal: true,
      });
      controller.abort();
      await expect(running).rejects.toBe(controller.signal.reason);
      // Where /proc can't name this process's children, the command runs in its own group.
      expect(vi.mocked(spawn).mock.lastCall?.[2]).toMatchObject({ detached: !local });
      expect(spawnSync).toHaveBeenCalledTimes(local ? 1 : 0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.resetAllMocks();
      warn.mockRestore();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "runs the command in its own group when procfs reports PIDs from an ancestor namespace",
  async () => {
    vi.mocked(readFileSync).mockReturnValue(`NStgid:\t${process.pid}\t${process.pid}\n`);
    vi.mocked(readdirSync).mockReturnValue([]);
    vi.mocked(spawnSync).mockReturnValue({
      pid: 0,
      output: [],
      stdout: "",
      stderr: "",
      status: 1,
      signal: null,
    });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const running = exec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        signal: controller.signal,
        keepTerminal: true,
      });
      controller.abort();
      await expect(running).rejects.toBe(controller.signal.reason);
      expect(vi.mocked(spawn).mock.lastCall?.[2]).toMatchObject({ detached: true });
      expect(spawnSync).not.toHaveBeenCalled();
      expect(readdirSync).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "stops watching a command that keeps the terminal once it exits, while its output is still open",
  async () => {
    vi.mocked(readFileSync).mockReturnValue(`NStgid:\t${process.pid}\n`);
    try {
      // The helper outlives the command and holds its output, so `close` comes long after `exit`.
      const helper = "setTimeout(() => {}, 1500)";
      const command = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "inherit" }).unref()`;
      const before = new Set(process.listeners("SIGTERM"));
      const running = exec(process.execPath, ["-e", command], { keepTerminal: true });
      const child = vi.mocked(spawn).mock.results.at(-1)?.value as ChildProcess;
      const forward = process.listeners("SIGTERM").find((listener) => !before.has(listener));
      expect(forward).toBeDefined();
      let closed = false;
      child.once("close", () => (closed = true));

      await once(child, "exit");
      // Its PID may name another process now, so a signal to this program must not reach it.
      expect(closed).toBe(false);
      expect(process.listeners("SIGTERM")).not.toContain(forward);
      expect((await running).code).toBe(0);
      expect(spawnSync).not.toHaveBeenCalled();
    } finally {
      vi.resetAllMocks();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps watching a command whose group got the PID of an exited command that keeps the terminal",
  async () => {
    vi.mocked(readFileSync).mockReturnValue(`NStgid:\t${process.pid}\n`);
    const fake = () =>
      Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, kill: () => true });
    try {
      const before = new Set(process.listeners("SIGTERM"));
      const first = fake();
      vi.mocked(spawn).mockReturnValueOnce(first as unknown as ChildProcess);
      const foreground = exec("first", [], { keepTerminal: true });
      first.emit("exit", 0);

      // The second command gets the same PID while the first one's output is still open.
      const second = fake();
      vi.mocked(spawn).mockReturnValueOnce(second as unknown as ChildProcess);
      const grouped = exec("second", [], { shell: true });
      const forward = process.listeners("SIGTERM").find((listener) => !before.has(listener));
      expect(forward).toBeDefined();

      first.emit("close", 0);
      expect((await foreground).code).toBe(0);
      expect(process.listeners("SIGTERM")).toContain(forward);

      second.emit("close", 0);
      expect((await grouped).code).toBe(0);
      expect(process.listeners("SIGTERM")).not.toContain(forward);
    } finally {
      vi.resetAllMocks();
    }
  },
);

it("resolves with the spawn error when Node gives the child no streams (EMFILE)", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: null, stdout: null, stderr: null });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const result = exec("ssh", []);
  child.emit("error", Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }));
  expect((await result).spawnError).toBe("EMFILE");
});

describe("output tail truncation", () => {
  async function feed(
    chunks: readonly (string | Buffer)[],
    options: { maxOutput?: number; stderrHead?: number; stream?: "stdout" | "stderr" } = {},
  ) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: undefined,
      exitCode: null,
      kill: () => true,
    });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
    const pending = exec("fake", [], {
      maxOutput: options.maxOutput,
      stderrHead: options.stderrHead,
    });
    const target = options.stream === "stderr" ? stderr : stdout;
    for (const chunk of chunks) target.write(chunk);
    stdout.end();
    stderr.end();
    child.emit("close", 0);
    return pending;
  }

  it("keeps the exact tail across many small chunks and multiple trim cycles", async () => {
    const chunks = Array.from({ length: 250 }, (_, i) => `${String(i).padStart(3, "0")}-abcdefg\n`);
    const all = chunks.join("");
    const result = await feed(chunks, { maxOutput: 100 });
    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe(all.slice(-100));
  });

  it("truncates multi-MB single chunks and mixed chunk sizes identically", async () => {
    const mib = 1024 * 1024;
    const huge = `START${"x".repeat(3 * mib - 10)}END12`;
    const result = await feed([huge], { maxOutput: mib });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBe(mib);
    expect(result.stdout).toBe(huge.slice(-mib));

    const mixed = ["a".repeat(600_000), "b".repeat(2 * mib), "c".repeat(1234)];
    const expected = mixed.join("").slice(-mib);
    const mixedResult = await feed(mixed, { maxOutput: mib });
    expect(mixedResult.truncated).toBe(true);
    expect(mixedResult.stdout).toBe(expected);
  });

  it.each([
    { total: 9, truncated: false },
    { total: 10, truncated: false },
    { total: 11, truncated: true },
    { total: 20, truncated: true },
    { total: 21, truncated: true },
  ])("handles exact boundary length $total for maxOutput=10", async ({ total, truncated }) => {
    const text = Array.from({ length: total }, (_, i) => String(i % 10)).join("");
    // Feed in uneven chunks so boundaries land mid-chunk and between chunks.
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 3) chunks.push(text.slice(i, i + 3));
    const result = await feed(chunks, { maxOutput: 10 });
    expect(result.truncated).toBe(truncated);
    expect(result.stdout).toBe(text.slice(-10));
  });

  it("handles maxOutput=0 and stderrHead combinations", async () => {
    const empty = await feed([], { maxOutput: 0 });
    expect(empty.truncated).toBe(false);
    expect(empty.stdout).toBe("");

    const dropped = await feed(["abc", "def"], { maxOutput: 0 });
    expect(dropped.truncated).toBe(true);
    expect(dropped.stdout).toBe("");

    const headOnlyFits = await feed(["ab", "cde"], {
      maxOutput: 0,
      stderrHead: 5,
      stream: "stderr",
    });
    expect(headOnlyFits.truncated).toBe(false);
    expect(headOnlyFits.stderr).toBe("abcde");

    const headOnlyTrunc = await feed(["ab", "cdef"], {
      maxOutput: 0,
      stderrHead: 5,
      stream: "stderr",
    });
    expect(headOnlyTrunc.truncated).toBe(true);
    expect(headOnlyTrunc.stderr).toBe("abcde\n[...]\n");

    const headAndTail = await feed(["HEAD:", "01234", "56789", "TAIL!"], {
      maxOutput: 6,
      stderrHead: 5,
      stream: "stderr",
    });
    expect(headAndTail.truncated).toBe(true);
    expect(headAndTail.stderr).toBe("HEAD:\n[...]\n9TAIL!");
  });

  it("preserves exact UTF-16 tail for multi-byte UTF-8 split across chunk boundaries", async () => {
    const text = "café-日本語-🚀🎉-".repeat(20);
    const bytes = Buffer.from(text, "utf8");
    // Split every 5 bytes so multi-byte UTF-8 sequences cross chunk boundaries.
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += 5) chunks.push(bytes.subarray(i, i + 5));
    const result = await feed(chunks, { maxOutput: 40 });
    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe(text.slice(-40));
  });
});
