// The JSON and hash helpers record.ts and tailscale.ts need. Private: no entry exports them.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A JSON file parsed, skipping the byte order mark some Windows editors write, or undefined when
 * it is missing or does not parse: a record the program rebuilds anyway.
 */
export function readJsonOrNothing(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8").replace(/^﻿/, "");
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

let owner: string | undefined;

/**
 * Where this process's pid means something: the host name, and on Linux the pid namespace too.
 * Machines and containers that share one HOME repeat pids, and a program that sweeps temporary
 * files left by a kill reads the writer from the name.
 */
function tempOwner(): string {
  if (owner !== undefined) return owner;
  let ns = "";
  if (process.platform === "linux")
    try {
      ns = `-ns${readlinkSync("/proc/self/ns/pid").replace(/\D/g, "")}`;
    } catch {
      // No /proc: the host name alone names the writer.
    }
  owner = `${
    hostname()
      .replace(/[^A-Za-z0-9-]/g, "-")
      .slice(0, 64) || "host"
  }${ns}`;
  return owner;
}

/** Whether `path` is a plain file, not a link to one, with exactly `text` in it. */
function holds(path: string, text: string): boolean {
  try {
    return lstatSync(path).isFile() && readFileSync(path).equals(Buffer.from(text));
  } catch {
    // Nothing there yet, or a file this process may not read: write it.
    return false;
  }
}

/**
 * Writes JSON through a temporary file, so a crash never leaves half a file. A file that already
 * holds it stays: on ext4, a rename over a file can wait a second for a busy disk.
 */
export function writeJson(path: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (holds(path, text)) return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${tempOwner()}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}
