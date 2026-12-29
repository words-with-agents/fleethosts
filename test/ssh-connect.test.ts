import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { sshRun } from "../src/index.ts";
import { places, scratch } from "./places.ts";

afterEach(() => vi.unstubAllEnvs());

function fakeOpenSsh(extra = "", host = "box") {
  const dir = scratch("ssh-");
  vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  writeFileSync(
    join(dir, "getent"),
    "#!/bin/sh\necho '127.0.0.2 STREAM box'\necho '127.0.0.1 STREAM box'\n",
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, "ssh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const socket = args[args.indexOf("-S") + 1];
const record = value => fs.appendFileSync(${JSON.stringify(calls)}, value + "\\n");
if (args.includes("-G")) {
  console.log("hostname ${host}\\nport 22\\n${extra.startsWith("checkhostip") ? "" : "checkhostip no"}\\ncontrolmaster false\\nstricthostkeychecking yes");
  console.log(${JSON.stringify(extra)});
  if (args.includes("-N") && process.env.MATCH_SESSION) console.log("user other");
} else if (args.includes("-N")) {
  record(args.at(-1));
  if (process.env.REJECT_KEYS) { console.error("Host key verification failed."); process.exit(255); }
  if (args.some(arg => arg.includes("127.0.0.2"))) setTimeout(() => process.exit(1), 4000);
  else require("node:net").createServer().listen(socket);
} else {
  record(args.at(-1));
  if (args.includes("-S") && fs.statSync(socket).isSocket()) console.log("authenticated");
  else {
    const proxy = args.find(arg => arg.startsWith("ProxyCommand="));
    if (!proxy) console.log("native");
    else require("node:child_process").execSync(proxy.slice(13).replace("%p", process.env.TEST_PORT), { stdio: "inherit" });
  }
}
`,
    { mode: 0o755 },
  );
  return () => readFileSync(calls, "utf8").trim().split("\n");
}

describe.skipIf(process.platform !== "linux")("direct ssh", () => {
  it("runs the command once through the first authenticated address", async () => {
    const calls = fakeOpenSsh();
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toHaveProperty("run.stdout", "authenticated\n");
    expect(calls()).toEqual(["box", "box", "do-work"]);
  });

  it("lets a connected address take five seconds to send its SSH banner", async () => {
    const calls = fakeOpenSsh("", "127.0.0.1");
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
      expect(calls()).toEqual(["do-work"]);
    } finally {
      server.close();
    }
  }, 15_000);

  it("never sends the command if both host keys are rejected", async () => {
    const calls = fakeOpenSsh();
    vi.stubEnv("REJECT_KEYS", "1");
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toHaveProperty("run.code", 255);
    expect(calls()).toEqual(["box", "box"]);
  });

  it.each(["proxyjump gateway", "checkhostip yes", "bindinterface en0", "controlpath /socket", ""])(
    "leaves routing to ssh for a custom connection or session match (%s)",
    async (extra) => {
      const calls = fakeOpenSsh(extra);
      if (!extra) vi.stubEnv("MATCH_SESSION", "1");
      const result = await sshRun(places(), "box", "do-work", 3000);
      expect(result).toHaveProperty("run.stdout", "native\n");
      expect(calls()).toEqual(["do-work"]);
    },
  );
});
