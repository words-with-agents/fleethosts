import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type ExecResult } from "../exec.ts";

// Only the byte stream goes to an IP. SSH checks the original name and port.
const proxy = `
  const [port, record, ...hosts] = process.argv.slice(1);
  const sockets = new Set();
  let winner;
  let remaining = hosts.length;
  let timer;
  let active = 0;
  function start(delay = 150) {
    clearTimeout(timer);
    const host = hosts.shift();
    active++;
    if (hosts.length) timer = setTimeout(start, delay);
    const socket = require("node:net").connect(+port, host);
    sockets.add(socket);
    socket.once("error", error => {
      active--;
      if (socket === winner || (!winner && !--remaining)) { console.error(error.message); process.exit(1); }
      if (!winner && !active && hosts.length) start();
    });
    socket.once("connect", () => {
      if (winner) return;
      winner = socket;
      if (record !== "-") {
        try { require("node:fs").writeFileSync(Buffer.from(record, "base64"), host, { flag: "r+" }); }
        catch { /* Without a recorded address SSH can still run once. */ }
      }
      clearTimeout(timer);
      for (const other of sockets) if (other !== socket) other.destroy();
      process.stdin.on("end", () => socket.destroy()).pipe(socket).pipe(process.stdout);
      socket.on("close", () => process.stdin.destroy());
    });
  }
  start(500);
`.replace(/\s+/g, " ");

// Only OpenSSH writes the -E log. A remote command can print the same error and exit 255.
const changedKey =
  /(?:^|\n)Host key for .+ has changed and you have requested strict checking\.\r?\nHost key verification failed\.\r?\n$/;

type Run = (options: string[]) => Promise<ExecResult>;

async function tryAddresses(ips: Set<string>, run: Run) {
  // The proxy command runs in a shell. Keep temporary paths out of its syntax.
  const transport = (record = "-") =>
    `ProxyCommand=${process.execPath} -e '${proxy}' %p ${record} ${[...ips].join(" ")}`;
  let dir: string | undefined;
  let first: ExecResult | undefined;
  try {
    for (;;) {
      let log: string;
      let winner: string;
      try {
        dir ??= mkdtempSync(join(tmpdir(), "ssh-"));
        log = join(dir, String(ips.size));
        winner = log + ".ip";
        // A full filesystem can still create empty files. Check before starting SSH.
        writeFileSync(log, "\n");
        writeFileSync(winner, "-");
      } catch {
        // Without a private log, run once and let SSH report its own errors.
        const result = await run(["-o", transport()]);
        return withWarning(result, first);
      }
      const result = await run([
        "-E",
        log,
        "-o",
        transport(Buffer.from(winner).toString("base64")),
      ]);
      const text = readFileSync(log, "utf8").slice(1);
      // A login banner goes before the reason SSH failed. On success keep command output last.
      result.stderr =
        result.code === 255 && !result.stdout ? result.stderr + text : text + result.stderr;
      if (result.code !== 255 || result.timedOut || result.stdout || !changedKey.test(text))
        return withWarning(result, first);
      first ??= result;
      if (ips.size === 1 || !ips.delete(readFileSync(winner, "utf8"))) return first;
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

function withWarning(result: ExecResult, first?: ExecResult) {
  if (first && (result.timedOut || (result.code === 255 && !result.stdout)))
    result.stderr = first.stderr + result.stderr;
  return result;
}

export async function directSsh(name: string, args: string[], deadline: number, run: Run) {
  if (isIP(name) || !/^[a-zA-Z0-9_./+-]+$/.test(process.execPath)) return;
  // Match the exact command. Never replace a configured route or an IP-based check.
  const config = await exec("ssh", ["-G", ...args], {
    timeoutMs: Math.max(1, deadline - performance.now()),
  });
  const { code, stdout, truncated } = config;
  if (code === null && !config.spawnError) return config;
  if (
    code !== 0 ||
    truncated ||
    /^hostname (\S+)$/m.exec(stdout)?.[1] !== name ||
    !/^checkhostip no$/m.test(stdout) ||
    !/^controlmaster false$/m.test(stdout) ||
    /^connectionattempts (?!1$)/m.test(stdout) ||
    /^proxy(?:command|jump) (?!none$)/im.test(stdout) ||
    /^(?:bindaddress|bindinterface|controlpath|knownhostscommand) /im.test(stdout) ||
    /^(?:proxyusefdpass|verifyhostkeydns|hostbasedauthentication|nohostauthenticationforlocalhost|canonicalizehostname) (?!no$|false$)/m.test(
      stdout,
    )
  )
    return;
  const family = /^addressfamily (inet6?)$/m.exec(stdout)?.[1];
  // Killing a helper also stops getaddrinfo, which otherwise occupies the caller's thread pool.
  if (performance.now() >= deadline) return;
  const lookup = await exec(
    process.execPath,
    [
      "-e",
      `
    require("node:dns").lookup(process.argv[1], { all: true }, (error, answers) => {
      if (error) process.exit(1);
      for (const { address } of answers) console.log(address);
    });
  `,
      "--",
      name,
    ],
    { timeoutMs: Math.max(1, Math.min(500, deadline - performance.now())) },
  );
  if (lookup.code === null && !lookup.timedOut && !lookup.spawnError) return lookup;
  if (lookup.code !== 0 || lookup.truncated || lookup.timedOut) return;
  const ips = new Set<string>();
  for (const address of lookup.stdout.trim().split("\n")) {
    const version = isIP(address);
    if (family && version !== (family === "inet" ? 4 : 6)) continue;
    if (!version || address.includes("%")) return;
    ips.add(address);
  }
  if (ips.size > 1) return tryAddresses(ips, run);
}
