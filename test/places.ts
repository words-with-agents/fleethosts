// The places a caller passes, in a temporary folder: no test reads or writes the folders of the
// machine it runs on. A test file gets one set, removed after its tests.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vite-plus/test";
import type { Places } from "../src/places.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A new temporary folder, removed after the file's tests. */
export function scratch(prefix = "fleethosts-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

let shared: Places | undefined;

/** A program's places, with its state and config in a temporary folder. */
export function places(): Places {
  if (!shared) {
    const root = scratch("fleethosts-places-");
    shared = Object.freeze({
      program: "fleettest",
      state: join(root, "state"),
      config: join(root, "config"),
    });
  }
  return shared;
}
