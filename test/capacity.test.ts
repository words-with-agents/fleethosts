import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  capacityCommand,
  readCapacity,
  reserveCommand,
  type HostCapacity,
} from "../src/capacity.ts";
import { standardPlaces } from "../src/places.ts";

const MB = 1024 ** 2;
const places = standardPlaces("mytool");
let leases: string;
let held: ChildProcess[];

beforeEach(() => {
  leases = mkdtempSync(join(tmpdir(), "fleethosts-leases-"));
  held = [];
});
afterEach(async () => {
  await Promise.all(held.map(release));
  rmSync(leases, { recursive: true, force: true });
});

const env = () => ({ ...process.env, FLEETHOSTS_LEASES: leases });
const sh = (command: string) =>
  spawnSync("sh", ["-c", command], { env: env(), encoding: "utf8", input: "typed\n" });
const measured = (): HostCapacity => {
  const capacity = readCapacity(sh(capacityCommand(places)).stdout);
  if (capacity === undefined) throw new Error("no measurement");
  return capacity;
};
const reserve = (
  memoryBytes: number,
  argv: [string, ...string[]] = ["true"],
  keepFreeBytes?: number,
) => reserveCommand(places, { memoryBytes, keepFreeBytes, refusedExit: 200 }, argv);

/** Holds a reservation until `release`, and resolves with its id once it has it. */
async function hold(memoryBytes: number, script = 'echo "$FLEETHOSTS_LEASE"; exec cat') {
  const child = spawn("sh", ["-c", reserve(memoryBytes, ["sh", "-c", script])], { env: env() });
  held.push(child);
  const [id] = (await once(child.stdout, "data")) as [Buffer];
  return { child, id: id.toString().trim() };
}
async function release(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin!.end();
  await once(child, "exit");
}
const files = () => readdirSync(leases).filter((name) => !name.startsWith("."));

describe.skipIf(process.platform !== "linux")("on a host", () => {
  it("measures memory and disk", () => {
    const capacity = measured();
    expect(capacity.memoryBytes).toBeGreaterThan(0);
    expect(capacity.diskBytes).toBeGreaterThan(0);
    expect(capacity.reservedBytes).toBe(0);
  });

  it("passes stdin, quoted arguments, output and the exit code through", () => {
    const run = sh(
      reserve(MB, ["sh", "-c", 'read -r l; echo "$l $1"; exit 7', "sh", "it's $HOME"]),
    );
    expect([run.status, run.stdout, run.stderr]).toEqual([7, "typed it's $HOME\n", ""]);
    expect(files()).toEqual([]);
  });

  it("refuses memory that another reservation holds, and gives it back", async () => {
    const most = Math.floor(measured().memoryBytes * 0.6);
    const { child, id } = await hold(most);
    expect(files()).toEqual([id]);
    expect(measured().reservedBytes).toBe(most);
    const refused = sh(reserve(most, ["echo", "ran"]));
    expect([refused.status, refused.stdout]).toEqual([200, ""]);
    expect(refused.stderr).toMatch(/^mytool: -?\d+ MiB of unreserved memory, \d+ MiB needed\n$/);
    await release(child);
    expect(sh(reserve(most, ["echo", "ran"])).stdout).toBe("ran\n");
  });

  it("keeps memory free besides the reservation", () => {
    expect(sh(reserve(MB, ["true"], measured().memoryBytes * 2)).status).toBe(200);
  });

  it("never lets two that start at once take the same memory", async () => {
    const most = Math.floor(measured().memoryBytes * 0.6);
    const codes = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const child = spawn("sh", ["-c", reserve(most, ["sleep", "2"])], { env: env() });
        return ((await once(child, "exit")) as [number])[0];
      }),
    );
    expect(codes.filter((code) => code === 0).length).toBeLessThanOrEqual(1);
  });

  it("ignores a reservation whose process was killed, or whose pid another process has", async () => {
    const { child, id } = await hold(100 * MB, 'echo "$FLEETHOSTS_LEASE"; exec sleep 3');
    child.kill("SIGKILL");
    await once(child, "exit");
    writeFileSync(join(leases, `${process.pid}.1`), `${100 * MB} 0\n`);
    expect(files()).toContain(id);
    expect(measured().reservedBytes).toBe(0);
    expect(files()).toEqual([]);
  });

  it("stops counting memory once its processes use it, also in a new session", async () => {
    const fill = "const b = Buffer.alloc(200 * 1024 ** 2, 1); setTimeout(() => b, 30_000)";
    const { child, id } = await hold(
      1000 * MB,
      `echo "$FLEETHOSTS_LEASE"; setsid ${process.execPath} -e '${fill}' >/dev/null 2>&1 & p=$!; cat; kill $p`,
    );
    const used = () => Number(readFileSync(join(leases, id), "utf8").split(" ")[1]);
    await expect.poll(used, { timeout: 20_000, interval: 500 }).toBeGreaterThan(200 * MB);
    expect(measured().reservedBytes).toBeLessThan(800 * MB);
    await release(child);
  });

  it("skips files that are not reservations", () => {
    writeFileSync(join(leases, "1.x"), "9 0\n");
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!;
    writeFileSync(join(leases, `${process.pid}.${started}`), "lots 0\n");
    expect(measured().reservedBytes).toBe(0);
  });
});

describe("readCapacity", () => {
  it("finds the measurement between other lines, without pressure on an older kernel", () => {
    expect(readCapacity("motd\nfleethosts-capacity -5 10 20 - -\nmore\n")).toEqual({
      memoryBytes: -5,
      reservedBytes: 10,
      diskBytes: 20,
    });
    expect(readCapacity("nothing")).toBeUndefined();
  });
});
