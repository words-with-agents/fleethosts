import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { GitError, git, gitOut, notInstalled, program } from "../src/exec.ts";

describe("program and notInstalled", () => {
  it("resolves fallback, binary override, and js/mjs scripts via node", () => {
    const key = "FLEETHOSTS_TEST_PROGRAM";
    const previous = process.env[key];
    onTestFinished(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });

    delete process.env[key];
    expect(program(key, "ssh")).toEqual({ command: "ssh", prefix: [] });

    process.env[key] = "/usr/local/bin/custom-ssh";
    expect(program(key, "ssh")).toEqual({ command: "/usr/local/bin/custom-ssh", prefix: [] });

    process.env[key] = "/tmp/fake-ssh.mjs";
    expect(program(key, "ssh")).toEqual({
      command: process.execPath,
      prefix: ["/tmp/fake-ssh.mjs"],
    });

    process.env[key] = "/tmp/fake-ssh.js";
    expect(program(key, "ssh")).toEqual({
      command: process.execPath,
      prefix: ["/tmp/fake-ssh.js"],
    });
  });

  it("formats missing-binary messages differently for fallback vs env override", () => {
    expect(notInstalled("ssh", "ssh", "APP_SSH")).toBe("ssh is not installed, or not on PATH");
    expect(notInstalled("/opt/ssh", "ssh", "APP_SSH")).toBe(
      "/opt/ssh, which APP_SSH names, is not installed or not on PATH",
    );
  });
});

describe("GitError, git, and gitOut", () => {
  it("formats GitError messages for ENOENT, timeout, and stderr/stdout failure", () => {
    const enoent = new GitError(["status"], {
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
      spawnError: "ENOENT",
    });
    expect(enoent.message).toMatch(/git is not installed/);
    expect(enoent.args).toEqual(["status"]);

    const timedOut = new GitError(["fetch", "origin"], {
      code: null,
      stdout: "",
      stderr: " stalled \n",
      timedOut: true,
      truncated: false,
    });
    expect(timedOut.message).toBe(
      "git fetch origin did not finish in time, so it was stopped: stalled",
    );

    const fromStdout = new GitError(["rev-parse", "HEAD"], {
      code: 128,
      stdout: "  stdout detail\n",
      stderr: "",
      timedOut: false,
      truncated: false,
    });
    expect(fromStdout.message).toBe("git rev-parse HEAD failed: stdout detail");
  });

  it("sanitizes GIT_CONFIG, enforces noFetch env, forwards indexFile, and handles allowFail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleethosts-git-test-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const saved = {
      GIT_CONFIG: process.env.GIT_CONFIG,
      GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL,
      GIT_NO_LAZY_FETCH: process.env.GIT_NO_LAZY_FETCH,
    };
    onTestFinished(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    process.env.GIT_CONFIG = "/nonexistent/poisoned.gitconfig";
    process.env.GIT_ALLOW_PROTOCOL = "https:ssh";
    process.env.GIT_NO_LAZY_FETCH = "0";

    await git(["init", "-q"], { cwd: dir });
    expect(await gitOut(["rev-parse", "--is-inside-work-tree"], dir)).toBe("true");

    const script =
      "console.log(JSON.stringify({ config: process.env.GIT_CONFIG ?? null, protocol: process.env.GIT_ALLOW_PROTOCOL ?? null, noLazy: process.env.GIT_NO_LAZY_FETCH ?? null, index: process.env.GIT_INDEX_FILE ?? null }))";
    const indexFile = join(dir, "custom.index");
    const envJson = await git(
      [
        "-c",
        `alias.envdump=!${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
        "envdump",
      ],
      { cwd: dir, noFetch: true, indexFile },
    );
    expect(JSON.parse(envJson.stdout.trim())).toEqual({
      config: null,
      protocol: "",
      noLazy: "1",
      index: indexFile,
    });

    const allowed = await git(["rev-parse", "--verify", "refs/heads/does-not-exist"], {
      cwd: dir,
      allowFail: true,
    });
    expect(allowed.code).not.toBe(0);

    await expect(
      git(["rev-parse", "--verify", "refs/heads/does-not-exist"], { cwd: dir }),
    ).rejects.toThrow(GitError);

    const aborted = new AbortController();
    aborted.abort(new Error("stop git"));
    await expect(git(["status"], { cwd: dir, signal: aborted.signal })).rejects.toThrow("stop git");
  });
});
