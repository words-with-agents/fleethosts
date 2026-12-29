import { mkdtempSync, rmSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exec, execSignal, type ExecResult } from "../exec.ts";
import { verifyAddresses } from "./addresses.ts";
import { tailnetHost } from "./names.ts";

export function directDestination(run: ExecResult) {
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

// Only the byte stream goes to the chosen IP. OpenSSH still checks the original name,
// port, host certificates and HostKeyAlias. The address must be a plain numeric IP.
function transport(address: string) {
  const script = [
    'const s = require("node:net").connect(+process.argv[2], process.argv[1]);',
    'const timer = setTimeout(() => { console.error("not reachable: TCP connection timed out"); process.exit(1) }, 3500);',
    's.once("connect", () => clearTimeout(timer));',
    's.on("error", e => { console.error(e.message); process.exit(1) });',
    'process.stdin.on("end", () => s.destroy()).pipe(s).pipe(process.stdout);',
    's.on("close", () => process.stdin.destroy());',
  ].join(" ");
  return ["-o", `ProxyCommand=${process.execPath} -e '${script}' ${address} %p`];
}

const ADDRESS_DELAY_MS = 150;

type RunCommand = (options: string[]) => Promise<ExecResult>;

/** Start ssh without a remote session. Only an authenticated master opens its control socket. */
async function raceAddresses(
  args: string[],
  addresses: string[],
  deadline: number,
  run: RunCommand,
) {
  // OpenSSH also appends a random suffix before linking the socket into place.
  if (Buffer.byteLength(tmpdir()) > 74 || tmpdir().includes("%")) return;
  const dir = mkdtempSync(join(tmpdir(), "ssh-"));
  const slots = Math.max(1, Math.ceil((deadline - performance.now()) / ADDRESS_DELAY_MS));
  const candidates = addresses.slice(0, slots);
  const stops = candidates.map(() => new AbortController());
  const sockets = candidates.map((_, i) => join(dir, String(i)));
  const connected = Promise.withResolvers<number>();
  const timer = setInterval(() => {
    const index = sockets.findIndex((path) =>
      statSync(path, { throwIfNoEntry: false })?.isSocket(),
    );
    if (index >= 0) connected.resolve(index);
  }, 20);
  const attempts = candidates.map(async (address, index) => {
    const signal = execSignal(stops[index]!.signal);
    if (index) await delay(index * ADDRESS_DELAY_MS, undefined, { signal });
    return exec(
      "ssh",
      [
        "-N",
        "-M",
        "-S",
        sockets[index]!,
        "-o",
        "ControlPersist=no",
        "-o",
        "ClearAllForwardings=yes",
        ...transport(address),
        ...args.slice(0, -1),
      ],
      { signal, timeoutMs: Math.max(1, deadline - performance.now()) },
    );
  });
  try {
    const winner = await Promise.race([connected.promise, Promise.all(attempts)]).finally(() =>
      clearInterval(timer),
    );
    if (typeof winner !== "number") return winner[0];
    stops.forEach((stop, i) => {
      if (i !== winner) stop.abort();
    });
    // If the master went away, don't let the client start a second connection.
    return await run(["-S", sockets[winner]!, "-o", "ProxyCommand=false"]);
  } finally {
    for (const stop of stops) stop.abort();
    await Promise.allSettled(attempts);
    rmSync(dir, { recursive: true, force: true });
  }
}

// Match command and Match sessiontype can change the account, identity or destination.
// -N itself changes only these two settings.
const sessionConfig = (text: string) => text.replace(/^(requesttty|sessiontype) .*$/gm, "");

export async function directSsh(args: string[], deadline: number, run: RunCommand) {
  const config = (argv: string[]) =>
    exec("ssh", ["-G", ...argv], {
      timeoutMs: Math.max(1, Math.min(1500, deadline - performance.now())),
    });
  const result = await config(args);
  if (result.code === null) return result;
  const target = directDestination(result);
  if (!target || !/^[a-zA-Z0-9_./+-]+$/.test(process.execPath)) return;
  const text = result.stdout;
  // A byte proxy can't preserve IP-based checks, local binds or another proxy.
  if (
    !/^checkhostip no$/m.test(text) ||
    !/^controlmaster false$/m.test(text) ||
    /^(?:bindaddress|bindinterface|controlpath|localcommand|localforward|remoteforward|dynamicforward|knownhostscommand) /im.test(
      text,
    ) ||
    /^(?:proxyusefdpass|verifyhostkeydns|hostbasedauthentication|nohostauthenticationforlocalhost|canonicalizehostname|forkafterauthentication) (?!no$|false$)/m.test(
      text,
    )
  )
    return;
  const { name, family } = target;
  const ips = isIP(name)
    ? [name]
    : (await verifyAddresses([name], Math.min(1500, deadline - performance.now()))).get(name);
  if (!ips?.length)
    return {
      code: 255,
      timedOut: false,
      truncated: false,
      stdout: "",
      stderr: "not reachable: could not resolve " + name,
    };
  const addresses = ips.filter((ip) => !family || isIP(ip) === (family === "inet" ? 4 : 6));
  if (!addresses.length || addresses.some((ip) => !isIP(ip) || ip.includes("%"))) return;
  if (addresses.length === 1) return run(transport(addresses[0]!));
  if (!/^stricthostkeychecking (?:true|yes|ask)$/m.test(text)) return;
  const bare = await config(["-N", ...args.slice(0, -1)]);
  if (bare.code === null) return bare;
  if (bare.code !== 0 || bare.truncated || sessionConfig(bare.stdout) !== sessionConfig(text))
    return;
  return raceAddresses(args, addresses, deadline, run);
}
