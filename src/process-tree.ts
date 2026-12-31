// Stopping commands that share our process group, with everything they started, by walking the
// process table instead of signaling a group.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/** Sends `signal`, ignoring a process that is already gone. */
export function kill(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone, or not ours to signal: either way there is nothing left to stop.
  }
}

/**
 * Whether a command in our process group can be stopped with everything it started. Linux lists
 * processes by PID, which only names ours when /proc shows this PID namespace.
 */
export const foregroundCancellable = () => process.platform !== "linux" || procfsUsesLocalPids();

function procfsUsesLocalPids(): boolean {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const namespacePids = /^NStgid:([^\r\n]*)/m.exec(status);
    if (namespacePids) return namespacePids[1]?.trim() === String(process.pid);

    const namespace = readlinkSync("/proc/self/ns/pid");
    return /^pid:\[\d+\]$/.test(namespace) && readlinkSync("/proc/1/ns/pid") === namespace;
  } catch {
    // Without /proc, or without access to PID 1's namespace, the PIDs can't be trusted.
    return false;
  }
}

function procfsProcesses(): [pid: number, parent: number][] {
  const processes: [number, number][] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const [, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (parent) processes.push([Number(entry), Number(parent)]);
    } catch (error) {
      // The process exited while the table was read, or belongs to someone else.
      // SAFETY: a failed process read is an ErrnoException.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES" && code !== "EPERM")
        throw error;
    }
  }
  return processes;
}

function processTable(): [pid: number, parent: number][] | undefined {
  if (process.platform === "linux" && !procfsUsesLocalPids()) {
    process.emitWarning(
      "Could not enumerate foreground Git helpers for cancellation (cannot verify the /proc PID namespace)",
    );
    return;
  }
  const failures: string[] = [];
  for (const command of ["/bin/ps", "ps", "/usr/bin/ps"]) {
    const result = spawnSync(command, ["-A", "-o", "pid=", "-o", "ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 1000,
      killSignal: "SIGKILL",
    });
    if (!result.error && result.status === 0 && result.stdout.trim()) {
      return result.stdout
        .trim()
        .split("\n")
        .flatMap((line): [number, number][] => {
          const [pid, parent] = line.trim().split(/\s+/).map(Number);
          return pid && parent !== undefined && Number.isInteger(parent) ? [[pid, parent]] : [];
        });
    }
    failures.push(
      `${command}: ${result.error?.message ?? (result.stderr.trim() || result.status)}`,
    );
  }
  if (process.platform === "linux") {
    try {
      return procfsProcesses();
    } catch (error) {
      failures.push(String(error));
    }
  }
  process.emitWarning(
    `Could not enumerate foreground Git helpers for cancellation (${failures.join("; ")})`,
  );
}

/**
 * Freezes the trees under `roots` before killing them, so nothing they start meanwhile escapes,
 * without signaling the caller's group. Reading the process table blocks for tens of milliseconds,
 * so all the roots share each read. Only for commands started where `foregroundCancellable()` holds.
 */
export function killForegroundTrees(roots: readonly number[]) {
  const stopped = new Set(roots);
  for (const root of roots) kill(root, "SIGSTOP");
  try {
    for (let previous = 0; previous < stopped.size;) {
      previous = stopped.size;
      const table = processTable();
      if (table === undefined) break;
      const children = new Map<number, number[]>();
      for (const [pid, parent] of table) {
        const siblings = children.get(parent);
        if (siblings) siblings.push(pid);
        else children.set(parent, [pid]);
      }
      for (const parent of stopped) {
        for (const pid of children.get(parent) ?? []) {
          if (stopped.has(pid)) continue;
          kill(pid, "SIGSTOP");
          stopped.add(pid);
        }
      }
    }
  } finally {
    for (const pid of [...stopped].reverse()) kill(pid, "SIGKILL");
  }
}
