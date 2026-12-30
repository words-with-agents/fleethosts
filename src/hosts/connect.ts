import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      if (record !== "-") require("node:fs").writeFileSync(Buffer.from(record, "base64"), host);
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
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "ssh-"));
  } catch {
    // No private log available. Let SSH report its own result without retrying.
    return run(["-o", transport()]);
  }
  let first: ExecResult | undefined;
  try {
    for (;;) {
      const log = join(dir, String(ips.size));
      const winner = log + ".ip";
      const result = await run([
        "-E",
        log,
        "-o",
        transport(Buffer.from(winner).toString("base64")),
      ]);
      const text = existsSync(log) ? readFileSync(log, "utf8") : "";
      if (!existsSync(winner)) {
        // With no TCP connection the proxy reports its error before SSH does.
        result.stderr += text;
        return result.code === 255 && !result.timedOut && first ? first : result;
      }
      result.stderr = text + result.stderr;
      if (result.code !== 255 || result.timedOut || result.stdout || !changedKey.test(text))
        return result;
      first ??= result;
      if (ips.size === 1 || !ips.delete(readFileSync(winner, "utf8"))) return first;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    setTimeout(() => process.exit(1), 150).unref();
    require("node:dns").lookup(process.argv[1], { all: true }, (error, answers) => {
      if (error) process.exit(1);
      for (const { address } of answers) console.log(address);
    });
  `,
      "--",
      name,
    ],
    // Bound startup separately so a busy machine still gets 150 ms for the lookup.
    {
      timeoutMs: Math.max(1, Math.min(500, deadline - performance.now())),
      env: { ...process.env, UV_THREADPOOL_SIZE: "1" },
    },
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
