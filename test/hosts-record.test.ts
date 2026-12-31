import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { type Places, recordedHosts, recordHosts } from "../src/index.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Another program's places, in a fresh folder: `hosts.json` belongs to whoever passes them. */
function places(): Places {
  const root = mkdtempSync(join(tmpdir(), "hosts-record-"));
  made.push(root);
  return { program: "deskhosts", state: join(root, "state"), config: join(root, "config") };
}

describe("recorded hosts", () => {
  it("are undefined until a fleet is recorded, then the entries as given", () => {
    const at = places();
    expect(recordedHosts(at)).toBeUndefined();
    recordHosts(at, ["vps", "maxi@100.105.98.81", "tag:servers"]);
    expect(JSON.parse(readFileSync(join(at.state, "hosts.json"), "utf8"))).toMatchObject({
      version: 1,
      hosts: ["vps", "maxi@100.105.98.81", "tag:servers"],
    });
    expect(recordedHosts(at)).toEqual(["vps", "maxi@100.105.98.81", "tag:servers"]);
    // An empty fleet is a fleet: no host to run on, which is not the same as no record.
    recordHosts(at, []);
    expect(recordedHosts(at)).toEqual([]);
  });

  it("rejects a record written by another config profile sharing the state directory", () => {
    const at = places();
    recordHosts(at, ["work-box"]);
    expect(recordedHosts({ ...at, config: join(at.config, "personal") })).toBeUndefined();
    expect(recordedHosts(at)).toEqual(["work-box"]);
  });

  it("replace the file whole, leaving no temporary file", () => {
    const at = places();
    recordHosts(at, ["a", "b"]);
    recordHosts(at, ["c"]);
    expect(recordedHosts(at)).toEqual(["c"]);
    expect(readdirSync(at.state)).toEqual(["hosts.json"]);
  });

  it("leave the file alone while the fleet is the same", () => {
    const at = places();
    const file = join(at.state, "hosts.json");
    recordHosts(at, ["a", "b"]);
    const before = lstatSync(file);
    recordHosts(at, ["a", "b"]);
    const after = lstatSync(file);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(readdirSync(at.state)).toEqual(["hosts.json"]);
  });

  it.each<[string, (file: string) => void]>([
    // The same length, so only the bytes tell it apart.
    ["damaged", (file) => writeFileSync(file, readFileSync(file, "utf8").replace("vps", "vpx"))],
    ["cut short", (file) => writeFileSync(file, readFileSync(file).subarray(0, 20))],
    ["private", (file) => chmodSync(file, 0o600)],
    ["unreadable", (file) => chmodSync(file, 0o000)],
    [
      "a link to the same text",
      (file) => {
        renameSync(file, `${file}.real`);
        symlinkSync(`${file}.real`, file);
      },
    ],
  ])("replace a file that is %s, though the fleet is the same", (_, change) => {
    const at = places();
    const file = join(at.state, "hosts.json");
    recordHosts(at, ["vps"]);
    const text = readFileSync(file, "utf8");
    const { mode } = lstatSync(file);
    change(file);
    recordHosts(at, ["vps"]);
    expect(lstatSync(file).mode).toBe(mode);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it.each([
    ["not JSON", "{"],
    ["another version", JSON.stringify({ version: 2, hosts: ["vps"] })],
    ["no version", JSON.stringify({ hosts: ["vps"] })],
    ["hosts that are not a list", JSON.stringify({ version: 1, hosts: "vps" })],
    ["a host that is not a string", JSON.stringify({ version: 1, hosts: ["vps", 7] })],
    ["a list at the top", JSON.stringify(["vps"])],
  ])("are undefined for a file with %s", (_, text) => {
    const at = places();
    mkdirSync(at.state, { recursive: true });
    writeFileSync(join(at.state, "hosts.json"), text);
    expect(recordedHosts(at)).toBeUndefined();
  });

  it("are undefined when hosts.json cannot be read as a file", () => {
    const at = places();
    mkdirSync(join(at.state, "hosts.json"), { recursive: true });
    expect(recordedHosts(at)).toBeUndefined();
  });
});
