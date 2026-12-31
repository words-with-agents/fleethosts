import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runOnHosts, sshRun } from "../src/index.ts";
import { places, scratch } from "./places.ts";

vi.mock("node:fs", { spy: true });

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

const addresses = ["127.0.0.2", "127.0.0.1"].map((address) => ({ address, family: 4 }));

function fakeOpenSsh(extra = "") {
  const dir = scratch("ssh-");
  vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
  const calls = join(dir, "calls");
  const dns = join(dir, "dns.cjs");
  writeFileSync(
    dns,
    `
    require("node:dns").lookup = (_, options, done) => {
      require("node:fs").appendFileSync(${JSON.stringify(calls)}, "lookup\\n");
      require("node:fs").appendFileSync(${JSON.stringify(calls + ".helpers")}, process.pid + "\\n");
      if (process.env.TEST_LOOKUP === "slow") return setInterval(() => {}, 1000);
      if (process.env.TEST_LOOKUP === "failed") return done(new Error("not found"));
      const answers = ${JSON.stringify(addresses)};
      done(null, process.env.TEST_LOOKUP === "single" ? answers.slice(1) : answers);
    };
  `,
  );
  vi.stubEnv("NODE_OPTIONS", `--require="${dns}"`);
  writeFileSync(
    join(dir, "ssh"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const config = args.includes("-G");
require("node:fs").appendFileSync(${JSON.stringify(calls)}, (config ? "config" : args.at(-1)) + "\\n");
if (config) {
  console.log("hostname ${extra === "hostname alias" ? "alias" : '" + args.at(-2) + "'}\\ncheckhostip ${extra === "checkhostip yes" ? "yes" : "no"}\\ncontrolmaster false");
  console.log(${JSON.stringify(extra)});
} else {
  const proxy = args.find(arg => arg.startsWith("ProxyCommand="));
  if (!proxy) console.log("native");
  else if (process.env.TEST_CHECK_KEY) {
    const host = require("node:child_process").execSync(proxy.slice(13).replace("%p", "22"), { encoding: "utf8" });
    const diagnostic = text => args.includes("-E")
      ? require("node:fs").appendFileSync(args[args.indexOf("-E") + 1], text)
      : process.stderr.write(text);
    const mode = process.env.TEST_CHECK_KEY;
    if (mode === "remote") {
      console.error("Host key for box has changed and you have requested strict checking.\\nHost key verification failed.");
    } else if (mode === "denied" || (mode === "old-denied" && host === "127.0.0.1")) {
      console.error("one\\ntwo\\nthree\\nfour");
      diagnostic("Permission denied (publickey).\\r\\n");
    } else if (mode === "old-answered" && host === "127.0.0.1") {
      const script = Buffer.from(args.at(-1).match(/e=([^;]+)/)[1], "base64").toString();
      const note = script.match(/fleet-run: [a-f0-9]+/)[0];
      console.error(note + " answered\\ncommand error\\n" + note + " exit 255");
    } else if (mode === "old-silent" && host === "127.0.0.1") {
      setInterval(() => {}, 1000);
    } else if (mode === "cut") {
      diagnostic("Connection to UNKNOWN port 65535 timed out\\r\\n");
    } else if (mode === "unknown") {
      diagnostic("Different key warning\\r\\nHost key verification failed.\\r\\n");
    } else if (mode === "all" || (mode.startsWith("old") && host === "127.0.0.2")) {
      diagnostic("@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\\r\\nHost key for " + host + " has changed and you have requested strict checking.\\r\\nHost key verification failed.\\r\\n");
    } else {
      diagnostic("debug1: Sending command: Host key verification failed.\\r\\n");
      console.log(host);
      console.error("Host key verification failed.");
    }
    process.exitCode = 255;
  }
  else require("node:child_process").execSync(proxy.slice(13).replace("%p", process.env.TEST_PORT), { stdio: "inherit" });
}
`,
    { mode: 0o755 },
  );
  return () => readFileSync(calls, "utf8").trim().split("\n");
}

function mockConnections(delay = 0) {
  const preload = join(scratch("ssh-"), "connect.cjs");
  writeFileSync(
    preload,
    `
const { Duplex } = require("node:stream");
require("node:net").connect = (_, host) => {
  const socket = new Duplex({
    allowHalfOpen: false,
    read() { this.push(host); this.push(null); },
    write(_, __, done) { done(); },
  });
  setTimeout(() => socket.emit("connect"), host === "127.0.0.2" ? ${delay} : 20);
  return socket;
};
`,
  );
  vi.stubEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS} --require="${preload}"`);
}

describe.skipIf(process.platform === "win32")("direct ssh", () => {
  it("uses the second address for one SSH command and waits for a slow banner", async () => {
    const calls = fakeOpenSsh();
    const server = createServer((socket) => {
      socket.resume();
      setTimeout(() => socket.end("SSH-2.0-slow\r\n"), 5000);
    });
    try {
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing TCP address");
      vi.stubEnv("TEST_PORT", String(address.port));
      const result = await sshRun(places(), "box", "do-work", 10_000);
      expect(result).toHaveProperty("run.stdout", "SSH-2.0-slow\r\n");
      expect(calls()).toEqual(["config", "lookup", "do-work"]);
    } finally {
      server.close();
    }
  }, 15_000);

  it("looks up every host of a run in one helper", async () => {
    const calls = fakeOpenSsh();
    vi.stubEnv("TEST_LOOKUP", "single");
    const targets = ["one", "two", "three"].map((host) => ({ host }));
    await runOnHosts(places(), targets, ["do-work"], 10_000, { here: false });
    expect(calls().filter((call) => call === "lookup")).toHaveLength(3);
    const helpers = readFileSync(
      join(process.env.PATH!.split(delimiter)[0]!, "calls.helpers"),
      "utf8",
    );
    expect(new Set(helpers.trim().split("\n")).size).toBe(1);
  });

  it("keeps a slow first address ahead of a fast second machine", async () => {
    const calls = fakeOpenSsh();
    mockConnections(400);
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toMatchObject({ run: { code: 0, stdout: "127.0.0.2" } });
    expect(calls()).toEqual(["config", "lookup", "do-work"]);
  });

  it.each(["old", "all", "none", "unknown"])(
    "only retries SSH's own changed-key error (%s)",
    async (which) => {
      const calls = fakeOpenSsh("stricthostkeychecking true");
      mockConnections();
      vi.stubEnv("TEST_CHECK_KEY", which);
      const result = await sshRun(places(), "box", "do-work", 5000);
      expect(result).toHaveProperty("run.code", 255);
      if (which === "unknown") {
        expect(result).toHaveProperty(
          "run.stderr",
          "Different key warning\r\nHost key verification failed.\r\n",
        );
      } else if (which === "all") {
        expect(result).toHaveProperty(
          "run.stderr",
          "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\nHost key for 127.0.0.2 has changed and you have requested strict checking.\r\nHost key verification failed.\r\n",
        );
      } else {
        expect(result).toHaveProperty(
          "run.stdout",
          which === "old" ? "127.0.0.1\n" : "127.0.0.2\n",
        );
        expect(result).toHaveProperty(
          "run.stderr",
          "debug1: Sending command: Host key verification failed.\r\nHost key verification failed.\n",
        );
      }
      expect(calls().filter((call) => call === "do-work")).toHaveLength(
        which === "none" || which === "unknown" ? 1 : 2,
      );
    },
  );

  it("tries ssh once when the temporary folder cannot store the log", async () => {
    const calls = fakeOpenSsh();
    mockConnections();
    vi.stubEnv("TEST_CHECK_KEY", "old");
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("no space left on device");
    });
    const result = await sshRun(places(), "box", "do-work", 5000);
    expect(result).toHaveProperty("run.code", 255);
    expect(result).toHaveProperty(
      "run.stderr",
      expect.stringContaining("Host key for 127.0.0.2 has changed"),
    );
    expect(calls()).toEqual(["config", "lookup", "do-work"]);
  });

  it("runs a command that writes both host key lines to stderr once", async () => {
    const calls = fakeOpenSsh();
    mockConnections();
    vi.stubEnv("TEST_CHECK_KEY", "remote");
    const result = await sshRun(places(), "box", "do-work", 5000);
    expect(result).toMatchObject({ run: { code: 255, stdout: "" } });
    expect(calls()).toEqual(["config", "lookup", "do-work"]);
  });

  it("keeps an earlier key warning out of an answered command's stderr", async () => {
    fakeOpenSsh();
    mockConnections();
    vi.stubEnv("TEST_CHECK_KEY", "old-answered");
    const [result] = await runOnHosts(places(), [{ host: "box" }], ["do-work"], 5000, {
      here: false,
    });
    expect(result).toMatchObject({ reachable: true, exitCode: 255, stderr: "command error\n" });
  });

  it.each(["denied", "old-denied", "old-silent"])(
    "reports why ssh could not log in (%s)",
    async (which) => {
      fakeOpenSsh();
      mockConnections();
      vi.stubEnv("TEST_CHECK_KEY", which);
      const [result] = await runOnHosts(places(), [{ host: "box" }], ["do-work"], 2000, {
        here: false,
      });
      expect(result?.reachable).toBe(false);
      if (which !== "denied") expect(result?.error).toContain("Host key for 127.0.0.2 has changed");
      expect(result?.error).toContain(
        which === "old-silent"
          ? "no answer within 2 s"
          : "three four Permission denied (publickey).",
      );
    },
  );

  it("names the host when the link goes silent during the handshake", async () => {
    fakeOpenSsh();
    mockConnections();
    vi.stubEnv("TEST_CHECK_KEY", "cut");
    const [result] = await runOnHosts(places(), [{ host: "box" }], ["do-work"], 5000, {
      here: false,
    });
    expect(result).toMatchObject({ reachable: false, error: "Connection to box timed out" });
  });

  it.each(["single", "slow", "failed"])("runs plain ssh for a %s lookup", async (kind) => {
    const calls = fakeOpenSsh();
    vi.stubEnv("TEST_LOOKUP", kind);
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toHaveProperty("run.stdout", "native\n");
    expect(calls()).toEqual(["config", "lookup", "do-work"]);
  });

  it.each([
    "hostname alias",
    "proxyjump gateway",
    "connectionattempts 3",
    "checkhostip yes",
    "bindinterface en0",
    "controlpath /socket",
  ])("leaves routing to ssh with %s", async (extra) => {
    const calls = fakeOpenSsh(extra);
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toHaveProperty("run.stdout", "native\n");
    expect(calls()).toEqual(["config", "do-work"]);
  });
});
