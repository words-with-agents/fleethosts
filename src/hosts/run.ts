// Running one command on many hosts at once, over ssh, and on this machine.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type ExecOptions, type ExecResult } from "../exec.ts";
import { overWhen } from "../held.ts";
import type { Places } from "../places.ts";
import type { FleetTarget } from "./resolve.ts";
import { quote, shCommand, sshAttempt } from "./ssh.ts";

/**
 * Runs `words` so that it stops when the connection drops. The command can be anything: one that
 * ignores SIGTERM, or leaves children running. ssh's stdin gets a line and stays open, and sshd
 * closes it when the connection goes; the command is then told to stop, and killed two seconds
 * later. It runs in a process group of its own, which `setsid` gives it, or `perl` where there is
 * none, as on macOS, and the whole group is stopped; a host with neither stops only the command.
 */
const stoppable = (words: string) =>
  `{ exec 3<&0; g=-; if command -v setsid >/dev/null 2>&1; then setsid sh -c ${quote(words)} </dev/null 3<&- & elif command -v perl >/dev/null 2>&1; then perl -e 'setpgrp(0, 0); exec @ARGV' sh -c ${quote(words)} </dev/null 3<&- & else g=; ${words} </dev/null 3<&- & fi; p=$!; { read -r _ && { while read -r _; do :; done; { sleep 2; kill -s KILL -- $g$p; } & kill -s TERM -- $g$p; }; } <&3 >/dev/null 2>&1 & w=$!; exec 3<&-; wait $p; s=$?; kill $w 2>/dev/null; exit $s; }`;

/**
 * Passes a stream on until ssh is gone, and then throws it away. ssh does not wait for what the
 * command left running, and a daemon that writes to a closed pipe is killed.
 */
const relay = `(trap '' PIPE; cat || exec cat >/dev/null)`;

/** Runs `script` with its stdout and its stderr each through a `relay`. */
const relayed = (script: string) =>
  `{ { { ${script}; } 2>&1 >&4 4>&- | ${relay} >&2 2>/dev/null 4>&-; } 4>&1 | ${relay} 2>/dev/null; }`;

/** Whether `line` is in a stream read in pieces, one of which may end in the middle of it. */
const finder = (line: RegExp) => {
  let found = false;
  let end = "";
  return (chunk = "") => {
    if (found) return true;
    const text = end + chunk;
    found = line.test(text);
    // Longer than any line of the run's own.
    end = text.slice(-100);
    return found;
  };
};

const isLineStart = (text: string, index: number): boolean => {
  if (index === 0) return true;
  const prev = text.charCodeAt(index - 1);
  return prev === 10 || prev === 13 || prev === 0x2028 || prev === 0x2029;
};

const isTrimSpace = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index);
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return code >= 0xa0 && text.charAt(index).trim().length === 0;
};

/** The last three lines of `text` after trimming, joined by spaces, without splitting the whole string. */
function lastThreeLines(text: string): string {
  let end = text.length;
  while (end > 0 && isTrimSpace(text, end - 1)) end--;
  if (end === 0) return "";
  let start = 0;
  while (start < end && isTrimSpace(text, start)) start++;
  const nl1 = text.lastIndexOf("\n", end - 1);
  if (nl1 < start) return text.slice(start, end);
  const nl2 = text.lastIndexOf("\n", nl1 - 1);
  if (nl2 < start) return `${text.slice(start, nl1)} ${text.slice(nl1 + 1, end)}`;
  const nl3 = text.lastIndexOf("\n", nl2 - 1);
  const firstStart = nl3 < start ? start : nl3 + 1;
  return `${text.slice(firstStart, nl2)} ${text.slice(nl2 + 1, nl1)} ${text.slice(nl1 + 1, end)}`;
}

interface ParsedRemoteStderr {
  self: boolean;
  answered: boolean;
  exitCode?: number;
  stderr: string;
}

/**
 * Splits a remote command's stderr from the `self`, `answered` and `exit` markers in a single
 * forward scan. The exit line may follow stderr that does not end in a newline, and something the
 * command left running may write after it.
 */
function parseRemoteStderr(rawStderr: string, note: string): ParsedRemoteStderr {
  const prefix = `${note} `;
  let answeredStart = -1;
  let answeredEnd = -1;
  let exitStart = -1;
  let exitEnd = -1;
  let exitCode: number | undefined;

  for (let pos = 0; ;) {
    const idx = rawStderr.indexOf(prefix, pos);
    if (idx === -1) break;
    const after = idx + prefix.length;
    pos = after;

    if (isLineStart(rawStderr, idx)) {
      if (rawStderr.startsWith("self", after)) {
        return { self: true, answered: false, stderr: "" };
      }
      if (answeredStart === -1 && rawStderr.startsWith("answered", after)) {
        answeredStart = idx;
        let end = after + 8;
        if (rawStderr.charCodeAt(end) === 13) end++;
        if (rawStderr.charCodeAt(end) === 10) end++;
        answeredEnd = end;
        continue;
      }
    }

    if (exitStart === -1 && rawStderr.startsWith("exit ", after)) {
      let cursor = after + 5;
      const digitStart = cursor;
      while (cursor < rawStderr.length) {
        const code = rawStderr.charCodeAt(cursor);
        if (code < 48 || code > 57) break;
        cursor++;
      }
      if (cursor > digitStart) {
        const digitEnd = cursor;
        if (rawStderr.charCodeAt(cursor) === 13) cursor++;
        if (rawStderr.charCodeAt(cursor) === 10) {
          exitStart = idx;
          exitEnd = cursor + 1;
          exitCode = Number(rawStderr.slice(digitStart, digitEnd));
        }
      }
    }
  }

  let stderr: string;
  if (exitStart === -1) {
    stderr =
      answeredStart === -1
        ? rawStderr
        : answeredStart === 0
          ? rawStderr.slice(answeredEnd)
          : `${rawStderr.slice(0, answeredStart)}${rawStderr.slice(answeredEnd)}`;
  } else if (answeredStart === -1) {
    const hasLater = exitEnd < rawStderr.length;
    const sep = hasLater && exitStart > 0 && rawStderr.charCodeAt(exitStart - 1) !== 10 ? "\n" : "";
    stderr = hasLater
      ? `${rawStderr.slice(0, exitStart)}${sep}${rawStderr.slice(exitEnd)}`
      : rawStderr.slice(0, exitStart);
  } else if (answeredEnd <= exitStart) {
    const hasLater = exitEnd < rawStderr.length;
    // When `answered` abuts `exit` without a newline, any separator inserted before `later`
    // is consumed as `answered`'s trailing newline.
    const sep =
      hasLater && answeredEnd < exitStart && rawStderr.charCodeAt(exitStart - 1) !== 10 ? "\n" : "";
    const mid = rawStderr.slice(answeredEnd, exitStart);
    if (answeredStart === 0 && !hasLater) {
      stderr = mid;
    } else {
      const head = answeredStart === 0 ? "" : rawStderr.slice(0, answeredStart);
      const tail = hasLater ? rawStderr.slice(exitEnd) : "";
      stderr = `${head}${mid}${sep}${tail}`;
    }
  } else {
    const sep = exitStart > 0 && rawStderr.charCodeAt(exitStart - 1) !== 10 ? "\n" : "";
    stderr = `${rawStderr.slice(0, exitStart)}${sep}${rawStderr.slice(exitEnd, answeredStart)}${rawStderr.slice(answeredEnd)}`;
  }

  return {
    self: false,
    answered: answeredStart !== -1,
    ...(exitCode !== undefined ? { exitCode } : {}),
    stderr,
  };
}

/** What a command run with `runOnHosts` gave on one machine. */
export interface RunResult {
  host: string;
  /** The host answered over ssh, or it is this machine. */
  reachable: boolean;
  /** How the command exited; absent when the host was not reached or the command did not finish. */
  exitCode?: number;
  stdout: string;
  /** What the command wrote to stderr, without the run's own lines. */
  stderr: string;
  /** Why there is no exit code. */
  error?: string;
  /** The output went past what is kept, so `stdout` and `stderr` hold only its end. */
  truncated?: true;
}

/**
 * Runs `argv` over ssh on every target and, unless `here` is false, directly on this machine, from
 * the home folder where ssh starts a command; all at once. This machine comes first. No name says
 * for certain that a target is this machine (an ssh alias, its MagicDNS name and an address all can
 * be), so when the command runs here each host is asked instead: one that has this machine's name
 * and the folder made for this run, which only this user here can own, is left out. A host that is
 * offline, does not answer or cannot be tried is unreachable, with no exit code; a command still
 * running after `timeoutMs` has none either. Here it is stopped then, with what it started; over
 * ssh see `stoppable`. A command that exited is not waited for any longer when something it left
 * running, such as a daemon, holds its output open: the result comes once that output has been
 * silent for a second, or after five seconds, with what was written until then, and what it left
 * keeps running. With `here` "leave out" the command runs on no host that is this
 * machine, here or over ssh. Pass a resolver to verify routes with the exact command SSH will run.
 */
export async function runOnHosts(
  places: Places,
  targets: readonly FleetTarget[] | ((remoteCommand: string) => Promise<readonly FleetTarget[]>),
  argv: readonly [string, ...string[]],
  timeoutMs = 30_000,
  { here = true }: { here?: boolean | "leave out" } = {},
): Promise<RunResult[]> {
  const after = `${Math.round(timeoutMs / 1000)} s`;
  const cut = (run: ExecResult) => (run.truncated ? { truncated: true as const } : {});
  const finished = (host: string, run: ExecResult): RunResult => ({
    host,
    reachable: true,
    // The deadline kills a command that is still running, so one with a code exited by itself.
    ...(run.code !== null
      ? { exitCode: run.code }
      : run.timedOut
        ? { error: `timed out after ${after}, so the command was stopped` }
        : { error: "the command ended on a signal" }),
    stdout: run.stdout,
    stderr: run.stderr,
    ...cut(run),
  });
  const local = async (): Promise<RunResult> => {
    const [command, ...args] = argv;
    const options: ExecOptions = {
      cwd: homedir(),
      timeoutMs,
      maxOutput: 64 * 1024 * 1024,
      // A signal gives the command a process group of its own, so the deadline stops what it started too.
      signal: new AbortController().signal,
    };
    overWhen.set(options, "exit");
    const run = await exec(command, args, options);
    // As sh says it, for a command it can't find or start.
    if (run.spawnError !== undefined)
      return {
        host: hostname(),
        reachable: true,
        exitCode: run.spawnError === "ENOENT" ? 127 : 126,
        stdout: "",
        stderr: `${command}: ${run.spawnError === "ENOENT" ? "command not found" : run.spawnError}\n`,
      };
    return finished(hostname(), run);
  };
  const words = argv.map(quote).join(" ");
  const own = here !== false ? await mkdtemp(join(tmpdir(), `${places.program}-run-`)) : undefined;
  // What this run tells fleet on stderr carries a random word, so nothing the command or what it
  // left running writes there can pass for it.
  const note = `fleet-run: ${randomBytes(8).toString("hex")}`;
  // A temp folder shared between machines shows the folder to both, so the name has to match too.
  const self =
    own === undefined
      ? ""
      : `if [ -O ${quote(own)} ] && [ "$(uname -n)" = ${quote(hostname())} ]; then echo "${note} self" >&2; exit 0; fi; `;
  const end = `${note} end`;
  // The command's own exit status goes to stderr too, since ssh exits 255 when the connection drops.
  // stdout gets a last word of its own: ssh carries the two apart, so one says nothing of the other.
  const remoteCommand = shCommand(
    places,
    `echo "${note} answered" >&2; ${self}${relayed(`(${stoppable(words)}); echo "${note} exit $?" >&2; printf %s "${end}"`)}`,
  );
  const over = () => {
    const exited = finder(new RegExp(`${note} exit \\d+\\r?\\n`));
    const ended = finder(new RegExp(end));
    return (stream: "stdout" | "stderr", chunk: string) =>
      stream === "stdout" ? ended(chunk) && exited() : exited(chunk) && ended();
  };
  const remote = async ({ host, offline, error }: FleetTarget): Promise<RunResult | undefined> => {
    const unreachable = (why: string): RunResult => ({
      host,
      reachable: false,
      stdout: "",
      stderr: "",
      error: why,
    });
    if (error !== undefined) return unreachable(error);
    if (offline) return unreachable("offline in Tailscale");
    const tried = await sshAttempt(places, host, remoteCommand, timeoutMs, undefined, over);
    if ("error" in tried) return unreachable(tried.error);
    const { run } = tried;
    const endAt = run.stdout.lastIndexOf(end);
    const stdout =
      endAt === -1 ? run.stdout : run.stdout.slice(0, endAt) + run.stdout.slice(endAt + end.length);
    const parsed = parseRemoteStderr(run.stderr, note);
    if (parsed.self) return undefined;
    const { answered, exitCode, stderr } = parsed;
    if (!answered) {
      const reason = run.timedOut
        ? `no answer within ${after}`
        : lastThreeLines(stderr) || `ssh exited ${run.code}`;
      const changed = /^Host key for .+ has changed and you have requested strict checking\./m.exec(
        tried.warning ?? stderr,
      )?.[0];
      return unreachable(changed && !reason.includes(changed) ? `${changed} ${reason}` : reason);
    }
    // An exit line that got here is the command's, whatever kept the connection open after it.
    if (exitCode !== undefined)
      return {
        host,
        reachable: true,
        exitCode,
        stdout,
        stderr,
        ...cut(run),
      };
    return {
      host,
      reachable: true,
      error: run.timedOut
        ? `timed out after ${after}, so the command was told to stop`
        : "the connection dropped before the command finished",
      stdout,
      stderr,
      ...cut(run),
    };
  };
  try {
    const resolved = typeof targets === "function" ? await targets(remoteCommand) : targets;
    const results = await Promise.all([
      ...(here === true ? [local()] : []),
      ...resolved.map(remote),
    ]);
    return results.filter((result) => result !== undefined);
  } finally {
    if (own !== undefined) await rm(own, { recursive: true, force: true });
  }
}
