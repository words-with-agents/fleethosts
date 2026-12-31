// sshRun's command line and stdin, through a fake ssh that records what it was given: no test
// reaches a real host. FLEETTEST_SSH names the fake, as the places' program is fleettest.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { effectiveDestinations } from "../src/hosts/ssh.ts";
import { sshRun } from "../src/index.ts";
import { places, scratch } from "./places.ts";

const isWindows = process.platform === "win32";

interface Recorded {
  argv: string[];
  stdin: string;
  eof: boolean;
}

/** A fake ssh that records argv and stdin, then exits at EOF, after a watchdog line, or never. */
function fakeSsh(mode: "eof" | "linger" | "hang") {
  const root = scratch("fleethosts-ssh-");
  const script = join(root, "ssh.mjs");
  const record = join(root, "record.json");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { createReadStream, writeFileSync } from "node:fs";
const mode = ${JSON.stringify(mode)};
const state = { argv: process.argv.slice(2), stdin: "", eof: false };
const save = () => writeFileSync(${JSON.stringify(record)}, JSON.stringify(state));
save();
const stdin = createReadStream("", { fd: 0, encoding: "utf8" });
let linger;
stdin.on("data", (chunk) => {
  state.stdin += chunk;
  save();
  if (mode === "linger" && !linger && state.stdin.includes("\\n")) {
    linger = setTimeout(() => process.kill(process.pid), 400);
  }
});
stdin.on("end", () => { state.eof = true; save(); if (mode === "eof") process.exit(0); });
if (mode === "hang") setTimeout(() => {}, 1e9);
`,
  );
  chmodSync(script, 0o755);
  vi.stubEnv("FLEETTEST_SSH", script);
  return () => JSON.parse(readFileSync(record, "utf8")) as Recorded;
}

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(isWindows)("sshRun", () => {
  it("keeps the fleet watchdog line, an open stdin and the batch options by default", async () => {
    const read = fakeSsh("linger");
    const result = await sshRun(places(), "box", "true", 30_000);
    expect(result).toHaveProperty("run.timedOut", false);
    const { argv, stdin, eof } = read();
    expect(argv).toEqual([
      "-o",
      "Compression=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=5",
      "-o",
      "ServerAliveCountMax=3",
      "--",
      "box",
      "true",
    ]);
    expect(stdin).toBe("fleet\n");
    expect(eof).toBe(false);
  });

  it("sends one text and closes stdin when asked, and keeps it out of argv", async () => {
    const read = fakeSsh("eof");
    const secret = "123 456\nwith 'quotes' and $(subshell)";
    const result = await sshRun(places(), "box", "pair", 120_000, {
      once: { input: secret, connectTimeoutMs: 10_000 },
    });
    expect(result).toHaveProperty("run.code", 0);
    const { argv, stdin, eof } = read();
    expect(stdin).toBe(secret);
    expect(eof).toBe(true);
    expect(argv.join("\n")).not.toContain("456");
    expect(stdin).not.toContain("fleet");
  });

  it("locks the connection down and splits the connect and command deadlines", async () => {
    const read = fakeSsh("eof");
    await sshRun(places(), "box", "pair", 120_000, {
      once: { input: "x", connectTimeoutMs: 10_000 },
    });
    expect(read().argv).toEqual([
      "-T",
      "-S",
      "none",
      "-x",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "StdinNull=no",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=5",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ClearAllForwardings=yes",
      "--",
      "box",
      "pair",
    ]);
  });

  it("stops a command at its own deadline and reports it", async () => {
    fakeSsh("hang");
    const result = await sshRun(places(), "box", "pair", 300, {
      once: { input: "x", connectTimeoutMs: 10_000 },
    });
    expect(result).toHaveProperty("run.timedOut", true);
  });

  it("still refuses a host ssh would read as an option", async () => {
    const read = fakeSsh("eof");
    const result = await sshRun(places(), "-oProxyCommand=x", "pair", 1_000, {
      once: { input: "x", connectTimeoutMs: 10_000 },
    });
    expect(result).toHaveProperty("error");
    expect(() => read()).toThrow();
  });
});

it.skipIf(isWindows)("places each of many hosts, whatever the others' ssh -G does", async () => {
  const root = scratch("fleethosts-probes-");
  const script = join(root, "ssh");
  // A real ssh -G prints its answer with a final newline; one host here fails and two hang.
  writeFileSync(
    script,
    `#!/bin/sh
while [ "$1" != -- ]; do shift; done
[ "$3" = "$REMOTE_COMMAND" ] || exit 1
case $2 in
  *box-3.*) echo "hostname wrong"; exit 255 ;;
  *box-4.* | *box-20.*) sleep 60 ;;
  *box-5.*) echo "proxyjump hop" ;;
esac
printf 'hostname %s\\nuser worker\\nport 22\\n' "\${2#*@}"
`,
  );
  chmodSync(script, 0o755);
  vi.stubEnv("FLEETTEST_SSH", script);
  const remoteCommand = "it's \\ $(x)";
  vi.stubEnv("REMOTE_COMMAND", remoteCommand);
  const hosts = Array.from({ length: 60 }, (_, i) => `${i % 2 ? "" : "me@"}box-${i}.ts.net`);
  const found = await effectiveDestinations(
    places(),
    new Set(["-oProxyCommand=x", ...hosts]),
    remoteCommand,
    30_000,
    1500,
  );
  const lost = /box-(3|4|5|20)\./;
  expect(new Map([...found].map(([entry, { name }]) => [entry, name]))).toEqual(
    new Map(
      hosts.filter((host) => !lost.test(host)).map((host) => [host, host.replace("me@", "")]),
    ),
  );
});
