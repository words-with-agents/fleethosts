import type { LookupAddress } from "node:dns";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { sshRun } from "../src/index.ts";
import { places, scratch } from "./places.ts";

const lookup = vi.hoisted(() => vi.fn<() => Promise<LookupAddress[]>>());
vi.mock("node:dns/promises", () => ({ lookup }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const addresses = ["127.0.0.2", "127.0.0.1"].map((address) => ({ address, family: 4 }));

function fakeOpenSsh(extra = "") {
  const dir = scratch("ssh-");
  vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
  const calls = join(dir, "calls");
  writeFileSync(
    join(dir, "ssh"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const config = args.includes("-G");
require("node:fs").appendFileSync(${JSON.stringify(calls)}, (config ? "config" : args.at(-1)) + "\\n");
if (config) {
  console.log("hostname box\\ncheckhostip ${extra === "checkhostip yes" ? "yes" : "no"}\\ncontrolmaster false");
  console.log(${JSON.stringify(extra)});
} else {
  const proxy = args.find(arg => arg.startsWith("ProxyCommand="));
  if (!proxy) console.log("native");
  else require("node:child_process").execSync(proxy.slice(13).replace("%p", process.env.TEST_PORT), { stdio: "inherit" });
}
`,
    { mode: 0o755 },
  );
  return () => readFileSync(calls, "utf8").trim().split("\n");
}

describe.skipIf(process.platform === "win32")("direct ssh", () => {
  it("uses the second address for one SSH command and waits for a slow banner", async () => {
    const calls = fakeOpenSsh();
    lookup.mockResolvedValue(addresses);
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
      expect(calls().filter((call) => call !== "config")).toEqual(["do-work"]);
    } finally {
      server.close();
    }
  }, 15_000);

  it("keeps a slow first address ahead of a fast second machine", async () => {
    const calls = fakeOpenSsh();
    lookup.mockResolvedValue(addresses);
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
  setTimeout(() => socket.emit("connect"), host === "127.0.0.2" ? 400 : 20);
  return socket;
};
`,
    );
    vi.stubEnv("NODE_OPTIONS", `--require="${preload}"`);
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toMatchObject({ run: { code: 0, stdout: "127.0.0.2" } });
    expect(calls()).toEqual(["config", "do-work"]);
  });

  it.each(["single", "slow", "failed"])("runs plain ssh for a %s lookup", async (kind) => {
    const calls = fakeOpenSsh();
    if (kind === "single") lookup.mockResolvedValue(addresses.slice(1));
    if (kind === "slow") lookup.mockReturnValue(new Promise(() => {}));
    if (kind === "failed") lookup.mockRejectedValue(new Error("not found"));
    const result = await sshRun(places(), "box", "do-work", 3000);
    expect(result).toHaveProperty("run.stdout", "native\n");
    expect(calls()).toEqual(["do-work"]);
  });

  it.each(["proxyjump gateway", "checkhostip yes", "bindinterface en0", "controlpath /socket"])(
    "leaves routing to ssh with %s",
    async (extra) => {
      const calls = fakeOpenSsh(extra);
      lookup.mockResolvedValue(addresses);
      const result = await sshRun(places(), "box", "do-work", 3000);
      expect(result).toHaveProperty("run.stdout", "native\n");
      expect(calls().filter((call) => call !== "config")).toEqual(["do-work"]);
    },
  );
});
