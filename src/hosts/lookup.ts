// The addresses of the hosts one call connects to, from the OS resolver in a process we can stop.
import type { ChildProcess } from "node:child_process";
import { exec, type ExecResult } from "../exec.ts";

// Names a helper takes before one more helper starts for the rest.
const MAX_UNANSWERED = 64;

// Node waits for running lookups before it exits, so a helper whose caller died kills itself.
const ANSWER_NAMES = `
  let asked = 0;
  require("node:readline").createInterface({ input: process.stdin })
    .on("line", (name) => {
      const id = asked++;
      require("node:dns").lookup(name, { all: true }, (error, answers) =>
        console.log([id, ...(error ? [] : answers.map(({ address }) => address))].join(" ")));
    })
    .on("close", () => process.kill(process.pid, "SIGKILL"));
`;

interface Helper {
  child?: ChildProcess;
  ended: Promise<ExecResult>;
  asked: number;
  /** Includes names nobody waits for any more: each still holds a thread. */
  unanswered: number;
  waiting: Map<number, (ips: string[]) => void>;
}

function startHelper(names: number): Helper {
  const waiting: Helper["waiting"] = new Map();
  let child: ChildProcess | undefined;
  const ended = exec(process.execPath, ["-e", ANSWER_NAMES], {
    // getaddrinfo gets half of Node's threads. With two for each name, none waits for a thread that
    // a dead name holds.
    env: { ...process.env, UV_THREADPOOL_SIZE: String(names * 2) },
    holdStdin: true,
    onSpawn: (spawned) => (child = spawned),
  });
  const helper: Helper = { child, ended, asked: 0, unanswered: 0, waiting };
  let partial = "";
  child?.stdout?.on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const [id, ...ips] = line.split(" ");
      helper.unanswered--;
      waiting.get(Number(id))?.(ips);
    }
  });
  return helper;
}

/**
 * Looks up `hosts` names for one call: the addresses, none when the name has none in time, or how the
 * helper ended when something else stopped it. All names in flight share a helper, which keeps
 * getaddrinfo out of the caller's thread pool and is killed once nobody waits for it.
 */
export function nameLookup(hosts = 1) {
  const names = Math.min(hosts, MAX_UNANSWERED);
  let current: Helper | undefined;
  return async (name: string, timeoutMs: number): Promise<string[] | ExecResult> => {
    if (!current || current.unanswered >= names) current = startHelper(names);
    const helper = current;
    const id = helper.asked++;
    helper.unanswered++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<string[]>((resolve) => {
      helper.waiting.set(id, resolve);
      // A busy caller can reach the timer before it reads an answer that came in time: read first.
      timer = setTimeout(() => setImmediate(resolve, []), timeoutMs);
    });
    helper.child?.stdin?.write(`${name}\n`);
    try {
      return await Promise.race([answer, helper.ended]);
    } finally {
      clearTimeout(timer);
      helper.waiting.delete(id);
      if (!helper.waiting.size) {
        if (current === helper) current = undefined;
        helper.child?.kill("SIGKILL");
      }
    }
  };
}
