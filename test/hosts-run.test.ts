// Running a command on hosts over ssh, through a fake ssh that runs it on this machine: no test
// reaches a real host. FLEETTEST_SSH names the fake, as the places' program is fleettest.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { runOnHosts, shCommand } from "../src/index.ts";
import { places, scratch } from "./places.ts";

const isWindows = process.platform === "win32";

/** A temporary folder for one test, with a home inside it. */
interface Machine {
  root: string;
  home: string;
}

function machine(): Machine {
  const root = scratch("fleethosts-run-");
  const home = join(root, "home");
  mkdirSync(home);
  return { root, home };
}

/**
 * A fake `ssh` for FLEETTEST_SSH: skips the options and the `--` after them, and runs the remote
 * command with `sh -c` on this machine for `box`, with FLEET_SIDE=remote. `box` stands for another
 * machine, which has no folder of this run, so the folder the command asks about is renamed for it;
 * `me` is this machine reached over ssh, and gets the command as it is; so does `twin`, a machine
 * of another name that shares this one's temp folder. `mac` is a `box` without `setsid`: its PATH
 * holds a shell, `sleep`, `touch`, `perl` and `base64` only. For `drops` the connection
 * drops a second in: the remote command and what it started are killed, and ssh exits 255.
 * `asleep` and `off` never connect and `far` is a `box` that takes five seconds to: each writes the
 * seconds ssh would spend connecting, under its ConnectTimeout, to the file `waited`, and waits
 * none of them. Any other host never answers, like a machine that dropped off the network.
 */
function fakeSsh(m: Machine): NodeJS.ProcessEnv {
  const script = join(m.root, "ssh.mjs");
  const elsewhere = join(m.root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "uname"), "#!/bin/sh\necho elsewhere\n", { mode: 0o755 });
  const bare = join(m.root, "bare");
  mkdirSync(bare);
  for (const tool of ["sh", "sleep", "touch", "perl", "base64"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found) symlinkSync(found, join(bare, tool));
  }
  writeFileSync(
    script,
    `import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, writeSync } from "node:fs";
const args = process.argv.slice(2);
const limit = Number(args.find((arg) => arg.startsWith("ConnectTimeout="))?.slice(15));
while (args[0] === "-o") args.splice(0, 2);
if (args[0] === "--") args.shift();
const [host, asked] = args;
const connects = { asleep: Infinity, off: Infinity, far: 5 }[host];
if (connects !== undefined) {
  appendFileSync(${JSON.stringify(join(m.root, "waited"))}, \`\${host} \${Math.min(connects, limit)}\\n\`);
  if (connects > limit) {
    writeSync(2, \`ssh: connect to host \${host} port 22: Connection timed out\\n\`);
    process.exit(255);
  }
}
const twin = host === "twin";
// The remote script goes as base64 (shCommand), so the folder is renamed inside it.
const elsewhere = (script) => script.replaceAll(/fleettest-run-\\w+/g, "fleettest-run-elsewhere");
const command =
  host === "me" || twin
    ? asked
    : asked.replace(/e=([A-Za-z0-9+/=]*);/, (_, e) =>
        \`e=\${Buffer.from(elsewhere(Buffer.from(e, "base64").toString())).toString("base64")};\`,
      );
if (host === "drops") {
  const run = spawn("sh", ["-c", command], { stdio: "inherit", detached: true });
  setTimeout(() => {
    process.kill(-run.pid, "SIGKILL");
    process.exit(255);
  }, 1000);
} else if (!["box", "mac", "me", "twin", "far"].includes(host)) setTimeout(() => {}, 1e9);
else {
  // sshd runs the command with the user's login shell.
  const run = spawnSync(process.env.FAKE_LOGIN_SHELL || "sh", ["-c", command], {
    stdio: "inherit",
    env: {
      ...process.env,
      FLEET_SIDE: "remote",
      FLEET_HOST: host,
      ...(twin ? { PATH: ${JSON.stringify(`${elsewhere}:`)} + process.env.PATH } : {}),
      ...(host === "mac" ? { PATH: ${JSON.stringify(bare)} } : {}),
    },
  });
  process.exit(run.status ?? 1);
}`,
  );
  return { FLEETTEST_SSH: script, FLEET_SIDE: "local" };
}

const which = (name: string) =>
  spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
/** The login shells on this machine that sshd could run the command with. */
const loginShells = isWindows
  ? [["sh", "sh"] as const]
  : ["sh", "bash", "zsh", "fish", "tcsh"].flatMap((name) => {
      const path = which(name);
      return path ? [[name, path] as const] : [];
    });

describe.skipIf(isWindows)("running a command on hosts", () => {
  it("recognizes the wire protocol with punctuation in the program name", async () => {
    const m = machine();
    vi.stubEnv("DESK_TOOLS_SSH", fakeSsh(m).FLEETTEST_SSH);
    try {
      const result = await runOnHosts(
        { ...places(), program: "desk+tools" },
        [{ host: "box" }],
        ["printf", "hello"],
        5_000,
        { here: false },
      );
      expect(result).toEqual([
        { host: "box", reachable: true, exitCode: 0, stdout: "hello", stderr: "" },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("kills a command on a host that ignores being told to stop, and what it started", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    const own = join(m.home, "command-wrote-after-the-deadline");
    const child = join(m.home, "child-wrote-after-the-deadline");
    const stubborn = `trap "" TERM; (sleep 5; touch ${child}-$FLEET_HOST) & sleep 5; touch ${own}-$FLEET_HOST`;
    const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;
    try {
      const results = await runOnHosts(
        places(),
        [{ host: "box" }, { host: "mac" }],
        ["sh", "-c", stubborn],
        1_000,
        { here: false },
      );
      for (const result of results) {
        expect(result).toMatchObject({ reachable: true });
        expect(result.exitCode).toBeUndefined();
      }
      await new Promise((resolve) => setTimeout(resolve, 5_500));
      expect(existsSync(`${own}-box`)).toBe(false);
      expect(existsSync(`${own}-mac`)).toBe(false);
      // What the command started stops with it: its process group comes from setsid, or from perl
      // on a host without it, such as macOS.
      expect(existsSync(`${child}-box`)).toBe(!has("setsid") && !has("perl"));
      expect(existsSync(`${child}-mac`)).toBe(!has("perl"));
    } finally {
      vi.unstubAllEnvs();
    }
  }, 15_000);

  it("still sees that a host answered after its command wrote more stderr than is kept", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    try {
      const [box] = await runOnHosts(
        places(),
        [{ host: "box" }],
        ["sh", "-c", "head -c 68000000 /dev/zero >&2; echo done"],
        30_000,
        { here: false },
      );
      expect(box).toMatchObject({ host: "box", reachable: true, exitCode: 0, stdout: "done\n" });
      // Where the middle went is a line of its own.
      expect(box!.stderr).toContain("\n[...]\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives no exit code when the connection drops before the command finished", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    try {
      expect(
        await runOnHosts(places(), [{ host: "drops" }], ["sleep", "10"], 30_000, { here: false }),
      ).toEqual([
        {
          host: "drops",
          reachable: true,
          stdout: "",
          stderr: "",
          error: "the connection dropped before the command finished",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives connecting ten seconds of a long deadline, and a host that connects the rest", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    const waited = () => readFileSync(join(m.root, "waited"), "utf8").trim().split("\n").sort();
    const unreachable = (host: string) => ({
      host,
      reachable: false,
      stdout: "",
      stderr: "",
      error: `ssh: connect to host ${host} port 22: Connection timed out`,
    });
    try {
      const hosts = [{ host: "asleep" }, { host: "off" }, { host: "far" }];
      expect(
        await runOnHosts(places(), hosts, ["printf", "hello"], 300_000, { here: false }),
      ).toEqual([
        unreachable("asleep"),
        unreachable("off"),
        { host: "far", reachable: true, exitCode: 0, stdout: "hello", stderr: "" },
      ]);
      expect(waited()).toEqual(["asleep 10", "far 5", "off 10"]);

      // A deadline under ten seconds is all the time connecting gets.
      expect(
        await runOnHosts(places(), [{ host: "far" }], ["printf", "hello"], 3_000, { here: false }),
      ).toEqual([unreachable("far")]);
      expect(waited()).toContain("far 3");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves out a host that turns out to be this machine when the command runs here", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    const ran = join(m.home, "ran");
    const count = ["sh", "-c", `echo x >> ${ran}; echo here`] as const;
    try {
      // Whatever it is called: an ssh alias, a MagicDNS name and an address all look like `me` here.
      const hosts = [{ host: "me" }, { host: "twin" }, { host: "box" }];
      const results = await runOnHosts(places(), hosts, count, 5_000);
      expect(results.map(({ host, exitCode }) => ({ host, exitCode }))).toEqual([
        { host: hostname(), exitCode: 0 },
        { host: "twin", exitCode: 0 },
        { host: "box", exitCode: 0 },
      ]);
      expect(readFileSync(ran, "utf8")).toBe("x\nx\nx\n");

      // Named alone, it is run on over ssh like any host.
      expect(await runOnHosts(places(), [{ host: "me" }], count, 5_000, { here: false })).toEqual([
        { host: "me", reachable: true, exitCode: 0, stdout: "here\n", stderr: "" },
      ]);
      expect(readFileSync(ran, "utf8")).toBe("x\nx\nx\nx\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the exit code when something the command left running writes stderr after it", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    try {
      const results = await runOnHosts(
        places(),
        [{ host: "box" }],
        ["sh", "-c", "(sleep 1; echo late >&2) & printf partial >&2; echo done; exit 4"],
        10_000,
        { here: false },
      );
      expect(results).toEqual([
        { host: "box", reachable: true, exitCode: 4, stdout: "done\n", stderr: "partial\nlate\n" },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("takes the exit code from its own line, not from one the command's stderr holds", async () => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    const forged = "fleettest-fleet: exit 0";
    try {
      const results = await runOnHosts(
        places(),
        [{ host: "box" }],
        ["sh", "-c", `(sleep 1; echo "${forged}" >&2; echo late >&2) & echo done; exit 4`],
        10_000,
        { here: false },
      );
      expect(results).toEqual([
        {
          host: "box",
          reachable: true,
          exitCode: 4,
          stdout: "done\n",
          stderr: `${forged}\nlate\n`,
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(loginShells)("runs the command whole from a %s login shell", async (_, shell) => {
    const m = machine();
    vi.stubEnv("FLEETTEST_SSH", fakeSsh(m).FLEETTEST_SSH);
    vi.stubEnv("FAKE_LOGIN_SHELL", shell);
    try {
      const results = await runOnHosts(
        places(),
        [{ host: "box" }],
        ["printf", "%s|", "it's", "a\\b", "$HOME", "two\nlines"],
        10_000,
        { here: false },
      );
      expect(results).toEqual([
        {
          host: "box",
          reachable: true,
          exitCode: 0,
          stdout: "it's|a\\b|$HOME|two\nlines|",
          stderr: "",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(isWindows)("the command ssh hands the login shell", () => {
  // Quotes, `$(...)`, backticks and backslashes, which a login shell must pass on unread.
  const spec = `https://h.example/a'$(touch P)\`touch Q\`"; \\ \\\\ '.git//m.json`;
  const script = [
    `spec='${spec.replaceAll("'", `'"'"'`)}'`,
    `printf '%s\\n' "$spec" "$HOME" '$PATH' "two words"`,
    'set -- a \'b c\' "d\\"e"',
    'for each in "$@"; do echo "[$each]"; done',
    "exit 0",
  ].join("\n");

  it.each(loginShells)("reaches sh byte for byte from a %s login shell", (_, shell) => {
    const m = machine();
    // A script that prints itself, so what sh read is what it prints.
    const run = spawnSync(shell, ["-c", shCommand(places(), `cat <<'EOF'\n${script}\nEOF`)], {
      cwd: m.root,
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toBe(`${script}\n`);
    for (const file of ["P", "Q"]) expect(existsSync(join(m.root, file))).toBe(false);
  });

  it.each(["missing", "broken"] as const)(
    "handles a %s base64 decoder without evaluating failed output",
    (mode) => {
      const m = machine();
      const bin = join(m.root, "decode-bin");
      mkdirSync(bin);
      const shell = which("sh");
      symlinkSync(shell, join(bin, "sh"));
      if (mode !== "missing") {
        const decoder = join(bin, "base64");
        writeFileSync(decoder, `#!/bin/sh\nprintf "printf partial"\nexit 1\n`);
        chmodSync(decoder, 0o755);
      }
      const run = spawnSync(shell, ["-c", shCommand(places(), "printf complete")], {
        env: { PATH: bin },
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("could not decode the remote script with base64");
    },
  );
});
