import { isIP } from "node:net";
import { exec } from "../exec.ts";

// OpenSSH still authenticates the original host and sends the command once. The proxy
// chooses only a TCP stream. Give the preferred address half a second before a faster
// machine at an old address can win. A key failure ends the session without a retry.
const proxy = `
  const [port, ...hosts] = process.argv.slice(1);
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
      clearTimeout(timer);
      for (const other of sockets) if (other !== socket) other.destroy();
      process.stdin.on("end", () => socket.destroy()).pipe(socket).pipe(process.stdout);
      socket.on("close", () => process.stdin.destroy());
    });
  }
  start(500);
`.replace(/\s+/g, " ");

export async function addressProxy(name: string, args: string[], deadline: number) {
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
    { timeoutMs: Math.max(1, Math.min(150, deadline - performance.now())) },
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
  if (ips.size > 1)
    return `ProxyCommand=${process.execPath} -e '${proxy}' %p ${[...ips].join(" ")}`;
}
