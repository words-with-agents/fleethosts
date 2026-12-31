// Reaching a host over ssh: the command line, the script it carries, and where ssh's config sends it.
import { exec, type ExecOptions, type ExecResult } from "../exec.ts";
import { type Over, overWhen } from "../held.ts";
import { envName, type Places } from "../places.ts";
import { notInstalled, program } from "../program.ts";
import { directSsh } from "./connect.ts";
import { hostProblem, sshHostKey, sshTarget, tailnetHost } from "./names.ts";

export const quote = (script: string) => `'${script.replace(/'/g, `'\\''`)}'`;

// ConnectTimeout ends at the server's banner. Past it, a link that goes silent without closing would
// hold the caller, and every other host's result, for the whole command budget.
const aliveOptions = ["-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3"];

const sshOptions = (timeoutMs: number) => [
  // What a host prints is read whole, and it is mostly text, which a slow link carries faster compressed.
  "-o",
  "Compression=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  // A host that is off would otherwise hold a long command budget before it reads as unreachable.
  `ConnectTimeout=${Math.ceil(Math.min(timeoutMs, 10_000) / 1000)}`,
  ...aliveOptions,
];

function sshDestination(entry: string): string[] {
  if (!entry.startsWith("ssh://") || !entry.includes("[")) return ["--", entry];
  const { machine, user, port } = sshTarget(entry);
  return [...(user ? ["-l", user] : []), ...(port ? ["-p", port] : []), "--", machine];
}

/** The ssh to run: `ssh`, or the program `<PROGRAM>_SSH` names. */
const sshProgram = (places: Places) => {
  const variable = envName(places, "SSH");
  return { variable, ...program(variable, "ssh") };
};

/**
 * The command that runs `script` with sh on a host. sshd hands it to the user's login shell, which
 * may be fish, where `\\` in single quotes is an escape, or tcsh, which refuses a newline in them,
 * so the script goes as base64.
 */
export const shCommand = (places: Places, script: string) =>
  `sh -c 'e=${Buffer.from(script).toString("base64")}; if decoded=$(printf %s "$e" | base64 -d 2>/dev/null); then eval "$decoded"; else echo "${places.program}: could not decode the remote script with base64" >&2; exit 1; fi'`;

/** `sshRun`'s one-shot mode: `input` is sent as given and stdin is then closed. */
export interface SshOnce {
  /** Sent on stdin, then EOF. Keep secrets here, never in the remote command. */
  input: string;
  /** Deadline for connecting; `timeoutMs` still bounds the whole command. */
  connectTimeoutMs: number;
}

/**
 * Runs `remoteCommand` on `host` over ssh, or says why ssh could not try: the name is not one ssh
 * takes, or ssh is not installed. By default stdin gets one line and stays open, so a remote
 * command can watch it to learn that the connection dropped. With `once`, stdin carries `input`
 * and then ends, no terminal is allocated, the host key must already be known, and nothing is
 * forwarded.
 */
export async function sshRun(
  places: Places,
  host: string,
  remoteCommand: string,
  timeoutMs: number,
  { once }: { once?: SshOnce } = {},
): Promise<{ run: ExecResult } | { error: string }> {
  const tried = await sshAttempt(places, host, remoteCommand, timeoutMs, once);
  if ("error" in tried) return tried;
  const { run, warning } = tried;
  if (warning && (run.timedOut || (run.code === 255 && !run.stdout)))
    run.stderr = warning + run.stderr;
  return { run };
}

// runOnHosts can tell a remote exit 255 from a failed login by its private markers. `over` reads
// them too: one per ssh started, as a changed host key starts a second.
export async function sshAttempt(
  places: Places,
  host: string,
  remoteCommand: string,
  timeoutMs: number,
  once?: SshOnce,
  over?: () => Over,
): Promise<{ run: ExecResult; warning?: string } | { error: string }> {
  const problem = hostProblem(host);
  if (problem) return { error: problem };
  const { command, prefix, variable } = sshProgram(places);
  const args = [
    ...prefix,
    ...(once
      ? [
          "-T",
          "-S",
          "none",
          "-x",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "StdinNull=no",
          "-o",
          `ConnectTimeout=${Math.ceil(once.connectTimeoutMs / 1000)}`,
          ...aliveOptions,
          "-o",
          "ForwardAgent=no",
          "-o",
          "ClearAllForwardings=yes",
        ]
      : sshOptions(timeoutMs)),
    // hostProblem already refuses a leading "-"; this keeps ssh from reading any host as an option.
    ...sshDestination(host),
    remoteCommand,
  ];
  const deadline = performance.now() + timeoutMs;
  const runCommand = async (options: string[] = []): Promise<ExecResult> => {
    if (performance.now() >= deadline)
      return { code: null, stdout: "", stderr: "", timedOut: true, truncated: false };
    // Output is read whole. stderr keeps its start too, where the host's answered line is.
    const execOptions: ExecOptions = {
      // A process group lets a timeout or cancellation stop the proxy too.
      signal: options.length ? new AbortController().signal : undefined,
      timeoutMs: Math.max(1, deadline - performance.now()),
      maxOutput: 64 * 1024 * 1024,
      stderrHead: 64 * 1024,
      ...(once ? { input: once.input } : { input: "fleet\n", holdStdin: true }),
    };
    if (over) overWhen.set(execOptions, over());
    return exec(command, [...options, ...args], execOptions);
  };
  const direct =
    !once && !process.env[variable] && process.platform !== "win32"
      ? await directSsh(sshTarget(host).machine, args, deadline, runCommand)
      : undefined;
  const run = direct?.run ?? (await runCommand());
  if (run.spawnError === "ENOENT") return { error: notInstalled(command, "ssh", variable) };
  return direct ?? { run };
}

/**
 * Where `ssh -G` says `entry` goes once ssh's config is applied, or undefined when it goes through
 * a proxy, names no tailnet host, or ssh does not say within `budget`.
 */
async function effectiveDestination(
  places: Places,
  entry: string,
  remoteCommand: string,
  timeoutMs: number,
  budget: number,
) {
  if (hostProblem(entry) || budget <= 0) return undefined;
  const { command, prefix } = sshProgram(places);
  const run = await exec(
    command,
    [...prefix, "-G", ...sshOptions(timeoutMs), ...sshDestination(entry), remoteCommand],
    {
      timeoutMs: budget,
    },
  );
  if (run.code !== 0 || run.timedOut || run.truncated) return undefined;
  if (/^proxy(?:command|jump) (?!none\r?$)/im.test(run.stdout)) return undefined;
  const name = /^hostname (\S+)\r?$/m.exec(run.stdout)?.[1];
  if (!name || !tailnetHost(name.replace(/\.$/, ""))) return undefined;
  return {
    name,
    user: /^user (\S+)\r?$/m.exec(run.stdout)?.[1],
    port: /^port (\d+)\r?$/m.exec(run.stdout)?.[1],
    family: /^addressfamily (inet6?)\r?$/m.exec(run.stdout)?.[1],
  };
}

export type EffectiveDestination = NonNullable<Awaited<ReturnType<typeof effectiveDestination>>>;

/** `effectiveDestination` for each of `entries`, twelve `ssh -G` at a time; an entry ssh can't place is left out. */
export async function effectiveDestinations(
  places: Places,
  entries: ReadonlySet<string>,
  remoteCommand: string,
  timeoutMs: number,
  budget: number,
  scope: "shared" | "per-probe" = "shared",
) {
  const deadline = performance.now() + budget;
  const pending = entries.values();
  const found = new Map<string, EffectiveDestination>();
  await Promise.all(
    Array.from({ length: Math.min(12, entries.size) }, async () => {
      for (const entry of pending) {
        const remaining = scope === "per-probe" ? budget : deadline - performance.now();
        if (remaining <= 0) break;
        const target = await effectiveDestination(
          places,
          entry,
          remoteCommand,
          timeoutMs,
          remaining,
        );
        if (target) found.set(entry, target);
      }
    }),
  );
  return found;
}

export function endpointKey({ name, user, port }: EffectiveDestination) {
  return user && port ? JSON.stringify([sshHostKey(name), user, port]) : undefined;
}

export function retryRouteKey(target: EffectiveDestination) {
  const endpoint = endpointKey(target);
  return endpoint && JSON.stringify([endpoint, target.family]);
}

/**
 * The endpoint (machine, user and port) and the route (the endpoint and its address family) ssh's
 * config gives `host` for `remoteCommand`, each undefined when ssh cannot say for certain. A
 * retry compares them with the ones `resolveHosts` recorded, to run only on the machine it chose.
 */
export async function sshRoute(
  places: Places,
  host: string,
  remoteCommand: string,
  timeoutMs: number,
  budget: number,
): Promise<{ endpoint?: string; route?: string }> {
  const target = await effectiveDestination(places, host, remoteCommand, timeoutMs, budget);
  return target ? { endpoint: endpointKey(target), route: retryRouteKey(target) } : {};
}
