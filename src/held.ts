// Not waiting for what a command left running. `exec` waits until a command's output closes, and a
// daemon started without redirecting its output holds it open for as long as it lives.
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

/**
 * How `exec` learns that a command is over while its output is still open: it exits, or a function
 * given each piece of output says so.
 */
export type Over = "exit" | ((stream: "stdout" | "stderr", chunk: string) => boolean);

/** Kept apart from `ExecOptions`, which is public. Keyed by the options object of one `exec` call. */
export const overWhen = new WeakMap<object, Over>();

/** How long the output has to stay silent once the command is over. */
export const QUIET_MS = 1000;
/** How long a daemon that never falls silent is listened to once the command is over. */
export const LISTEN_MS = 5000;

/**
 * Reads the rest of `stream` and throws it away for as long as something holds it open, even after
 * this process ends: a write to a pipe nobody reads would kill the daemon.
 */
export function discardRest(stream: Readable | null) {
  if (!stream || stream.destroyed) return;
  spawn("cat", [], { stdio: [stream, "ignore", "ignore"], detached: true })
    // Without cat, as on Windows, the daemon keeps running until it writes.
    .on("error", () => {})
    .unref();
}
