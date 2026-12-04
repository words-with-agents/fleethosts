import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { installedStateDir, placePaths, standardPlaces } from "../src/places.ts";

afterEach(() => vi.unstubAllEnvs());

it("keeps default state per program even when called from an installed CLI", () => {
  const installed = resolve("installed-state");
  const argv = process.argv;
  process.argv = [process.execPath, join(installed, "app", "cli.mjs")];
  vi.stubEnv("XDG_STATE_HOME", undefined);
  vi.stubEnv("LOCALAPPDATA", undefined);
  try {
    const first = placePaths(standardPlaces("first")).lock();
    const second = placePaths(standardPlaces("second")).lock();
    expect(first).not.toBe(second);
    expect(first).not.toBe(join(installed, "sync.lock"));
    expect(installedStateDir()).toBe(installed);
    expect(standardPlaces("first", installedStateDir()).state).toBe(installed);

    const xdg = resolve("xdg-state");
    vi.stubEnv("XDG_STATE_HOME", xdg);
    expect(standardPlaces("first", installedStateDir()).state).toBe(join(xdg, "first"));
  } finally {
    process.argv = argv;
  }
});
