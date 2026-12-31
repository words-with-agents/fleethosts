// Reaching a host over ssh: the command line, the script it carries, and where ssh's config sends it.
import { exec, type ExecResult } from "../exec.ts";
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

// runOnHosts can tell a remote exit 255 from a failed login by its private markers.
export async function sshAttempt(
  places: Places,
  host: string,
  remoteCommand: string,
  timeoutMs: number,
  once?: SshOnce,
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
    return exec(command, [...options, ...args], {
      // A process group lets a timeout or cancellation stop the proxy too.
      signal: options.length ? new AbortController().signal : undefined,
      timeoutMs: Math.max(1, deadline - performance.now()),
      maxOutput: 64 * 1024 * 1024,
      stderrHead: 64 * 1024,
      ...(once ? { input: once.input } : { input: "fleet\n", holdStdin: true }),
    });
  };
  const direct =
    !once && !process.env[variable] && process.platform !== "win32"
      ? await directSsh(sshTarget(host).machine, args, deadline, runCommand)
      : undefined;
  const run = direct?.run ?? (await runCommand());
  if (run.spawnError === "ENOENT") return { error: notInstalled(command, "ssh", variable) };
  return direct ?? { run };
}

/** Where `ssh -G` printed that a host goes, or undefined through a proxy or to no tailnet host. */
function parseDestination(stdout: string) {
  if (/^proxy(?:command|jump) (?!none\r?$)/im.test(stdout)) return undefined;
  const name = /^hostname (\S+)\r?$/m.exec(stdout)?.[1];
  if (!name || !tailnetHost(name.replace(/\.$/, ""))) return undefined;
  return {
    name,
    user: /^user (\S+)\r?$/m.exec(stdout)?.[1],
    port: /^port (\d+)\r?$/m.exec(stdout)?.[1],
    family: /^addressfamily (inet6?)\r?$/m.exec(stdout)?.[1],
  };
}

export type EffectiveDestination = NonNullable<ReturnType<typeof parseDestination>>;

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
  return parseDestination(run.stdout);
}

/**
 * Asks `ssh -G` about `entries` from one sh, which starts it several times faster than Node does.
 * Returns the output for each entry ssh finished with, in order, undefined where it failed: fewer
 * than `entries` when one of them used up `budget`.
 */
async function probeInShell(
  places: Places,
  entries: readonly string[],
  remoteCommand: string,
  timeoutMs: number,
  budget: number,
) {
  const { command, prefix } = sshProgram(places);
  const probe = [command, ...prefix, "-G", ...sshOptions(timeoutMs)].map(quote).join(" ");
  const script = [
    // A NUL ends each answer, since no line ssh prints can hold one.
    `command=$1; probe() { ${probe} "$@" "$command"; printf '\\n%s\\0' "$?"; }`,
    ...entries.map((entry) => `probe ${sshDestination(entry).map(quote).join(" ")}`),
  ].join("\n");
  const run = await exec("sh", ["-c", script, "sh", remoteCommand], {
    timeoutMs: budget,
    // A process group, so the deadline stops the ssh that hangs and not only its sh.
    signal: new AbortController().signal,
    // A cut answer would shift the ones after it to the wrong entry.
    maxOutput: Number.POSITIVE_INFINITY,
  });
  return run.stdout
    .split("\0")
    .slice(0, -1)
    .map((answer) => (answer.endsWith("\n0") ? answer : undefined));
}

/** The most entries one sh asks about, so the last ones left are still shared between workers. */
const SHELL_PROBES = 16;

/**
 * `effectiveDestination` for each of `entries`, twelve `ssh -G` at a time; an entry ssh can't place
 * is left out. Each entry has all of `budget`: one that hangs takes no time from the rest.
 */
export async function effectiveDestinations(
  places: Places,
  entries: ReadonlySet<string>,
  remoteCommand: string,
  timeoutMs: number,
  budget: number,
) {
  const found = new Map<string, EffectiveDestination>();
  const usable = [...entries].filter((entry) => !hostProblem(entry));
  if (budget <= 0) return found;
  const workers = Math.min(12, usable.length);
  // Windows has no sh, and for a few entries starting one saves nothing.
  const size =
    process.platform === "win32"
      ? 1
      : Math.min(SHELL_PROBES, Math.max(1, Math.floor(usable.length / 12)));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (usable.length) {
        let batch = usable.splice(0, size);
        while (batch.length > 1) {
          const answers = await probeInShell(places, batch, remoteCommand, timeoutMs, budget);
          for (const [index, answer] of answers.entries()) {
            const entry = batch[index];
            const target = answer && parseDestination(answer);
            if (entry && target) found.set(entry, target);
          }
          // The sh was stopped at the entry after its last answer. That one only had all of
          // `budget` when it came first, so otherwise it is asked again.
          batch = batch.slice(answers.length || 1);
        }
        const [entry] = batch;
        if (!entry) continue;
        const target = await effectiveDestination(places, entry, remoteCommand, timeoutMs, budget);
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
