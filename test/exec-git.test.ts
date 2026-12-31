import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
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

  it("keeps the credentials of a URL out of a failed fetch's error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleethosts-git-test-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    await git(["init", "-q"], { cwd: dir });

    // Port 1 refuses the connection, so nothing leaves the machine.
    const error = await git(["fetch", "https://ana:hunter2-example@127.0.0.1:1/repo.git"], {
      cwd: dir,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).message).toContain("git fetch https://127.0.0.1:1/repo.git failed");
    // An uncaught error prints its properties too.
    expect(inspect(error, { depth: null })).not.toMatch(/hunter2-example|ana[:@]/);

    const printed = new GitError(["ls-remote", "ssh://ana:hunter2-example@host.example/repo"], {
      code: 128,
      stdout: "",
      stderr: "fatal: unable to access 'https://token-example@host.example/repo.git/'\n",
      timedOut: false,
      truncated: false,
    });
    expect(printed.message).toBe(
      "git ls-remote ssh://host.example/repo failed: fatal: unable to access 'https://host.example/repo.git/'",
    );
  });

  it("removes all userinfo while preserving @ in paths, queries and fragments", () => {
    const url = "https://user:p@ss@host/repo@ref";
    const error = new GitError(["fetch", url], {
      code: 128,
      stdout: `${url} https://host?contact=a@b`,
      stderr: `${url} https://host#tag@ref`,
      timedOut: false,
      truncated: false,
    });
    expect(error.args).toEqual(["fetch", "https://host/repo@ref"]);
    expect(error.result.stdout).toBe("https://host/repo@ref https://host?contact=a@b");
    expect(error.result.stderr).toBe("https://host/repo@ref https://host#tag@ref");
    expect(error.message).not.toContain("ss@");
  });

  it.each([
    ["HTTPS://Ana:hunter2-example@host/repo", "HTTPS://host/repo"],
    ["https://ana%40corp:hunter2%3Aexample@host/repo", "https://host/repo"],
    ["https://ana@corp:hunter2:example@host/repo", "https://host/repo"],
    ["'https://ana:hunter2@a/x','ssh://bo:hunter2@b/y'", "'https://a/x','ssh://b/y'"],
    ["1https://ana:hunter2@host _https://ana@host", "1https://host _https://host"],
  ])("removes the userinfo in %s", (stderr, scrubbed) => {
    const failed = { code: 128, stdout: "", stderr, timedOut: false, truncated: false };
    expect(new GitError(["fetch"], failed).result.stderr).toBe(scrubbed);
  });

  it.each(["a.", "ab-", "a://", "://a"])(
    "handles a very long line of %s without a pause",
    (unit) => {
      const stderr = unit.repeat(100_000 / unit.length);
      const failed = { code: 128, stdout: "", stderr, timedOut: false, truncated: false };
      const started = performance.now();
      const error = new GitError(["fetch"], failed);
      // Linear work takes about a millisecond; quadratic work takes several seconds.
      expect(performance.now() - started).toBeLessThan(1000);
      expect(error.result.stderr).toBe(stderr);
    },
  );

  it("removes credentials from the SSH destination in Git traces", () => {
    const error = new GitError(["ls-remote", "demo", "https://ana@host/repo"], {
      code: 128,
      stdout: "https://host/repo?contact=ana@host",
      stderr:
        "trace: run_command: unset GIT_CONFIG_PARAMETERS GIT_PREFIX; false ana:sec@ret@::1 'git-upload-pack'\ntrace: start_command: false 'ana:sec#ret@host.example' 'git-upload-pack'",
      timedOut: false,
      truncated: false,
    });
    expect(error.result.stdout).toBe("https://host/repo?contact=ana@host");
    expect(error.result.stderr).toBe(
      "trace: run_command: unset GIT_CONFIG_PARAMETERS GIT_PREFIX; false ::1 'git-upload-pack'\ntrace: start_command: false 'host.example' 'git-upload-pack'",
    );
    expect(error.message).not.toContain("ana:sec");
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
