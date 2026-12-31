import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { stopAll, withExecSignal } from "../src/exec.ts";
import { nameLookup } from "../src/hosts/lookup.ts";
import { scratch } from "./places.ts";

let pids: string;

// A dns.lookup that, like the real one, runs half as many lookups at once as Node has threads.
// Names starting with "dead" never answer.
beforeEach(() => {
  const dir = scratch("lookup-");
  pids = join(dir, "pids");
  const dns = join(dir, "dns.cjs");
  writeFileSync(
    dns,
    `
    require("node:fs").appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
    let free = process.env.UV_THREADPOOL_SIZE / 2;
    require("node:dns").lookup = (name, options, done) => {
      if (!free) return;
      if (name.startsWith("dead")) return free--;
      if (name === "missing") return done(new Error("not found"));
      done(null, [{ address: "192.0.2.1" }, { address: "192.0.2.2" }]);
    };
  `,
  );
  vi.stubEnv("NODE_OPTIONS", `--require="${dns}"`);
});
afterEach(() => vi.unstubAllEnvs());

const helpers = () => readFileSync(pids, "utf8").trim().split("\n").map(Number);
const started = () => vi.waitFor(() => expect(existsSync(pids)).toBe(true), 10_000);
const allGone = () =>
  vi.waitFor(() => {
    for (const pid of helpers()) expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }, 5000);

const ips = ["192.0.2.1", "192.0.2.2"];

describe("nameLookup", () => {
  it("answers every name in flight from one helper, then stops it", async () => {
    const names = ["one", "missing", "two", "one"];
    const lookup = nameLookup(names.length);
    expect(await Promise.all(names.map((name) => lookup(name, 10_000)))).toEqual([
      ips,
      [],
      ips,
      ips,
    ]);
    expect(helpers()).toHaveLength(1);
    await allGone();
  });

  it("answers the other names while more names stall than a helper has threads", async () => {
    const lookup = nameLookup(201);
    const stalled = Array.from({ length: 200 }, (_, at) => lookup(`dead${at}`, 10_000));
    const first = await Promise.race([lookup("one", 10_000), ...stalled]);
    expect(first).toEqual(ips);
    stopAll();
    await Promise.all(stalled);
    await allGone();
  });

  it("reads an answer that came in time while the caller was busy", async () => {
    const found = nameLookup()("one", 500);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    expect(await found).toEqual(ips);
  });

  it("gives up on a stalled name and stops the helper", async () => {
    const lookup = nameLookup();
    const stalled = lookup("dead", 3000);
    await started();
    expect(await stalled).toEqual([]);
    await allGone();
  });

  it("stops with the job's signal", async () => {
    const job = new AbortController();
    await withExecSignal(job.signal, async (settled) => {
      const stalled = nameLookup()("dead", 10_000);
      const stopped = expect(stalled).rejects.toThrow("cancelled");
      await started();
      job.abort(new Error("cancelled"));
      await stopped;
      await settled();
    });
    for (const pid of helpers()) expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  });

  it("says when stopAll stopped it", async () => {
    const stalled = nameLookup()("dead", 10_000);
    await started();
    stopAll();
    expect(await stalled).toMatchObject({ code: null, timedOut: false });
    await allGone();
  });
});
