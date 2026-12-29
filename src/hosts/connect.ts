import { lookup } from "node:dns/promises";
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
  const timers = hosts.map((host, i) => setTimeout(() => {
    const socket = require("node:net").connect(+port, host);
    sockets.add(socket);
    socket.once("error", error => {
      if (socket === winner || (!winner && !--remaining)) { console.error(error.message); process.exit(1); }
    });
    socket.once("connect", () => {
      if (winner) return;
      winner = socket;
      timers.forEach(clearTimeout);
      for (const other of sockets) if (other !== socket) other.destroy();
      process.stdin.on("end", () => socket.destroy()).pipe(socket).pipe(process.stdout);
      socket.on("close", () => process.stdin.destroy());
    });
  }, i === 0 ? 0 : 500 + (i - 1) * 150));
`.replace(/\s+/g, " ");

export async function addressProxy(name: string, args: string[], deadline: number) {
  if (isIP(name) || !/^[a-zA-Z0-9_./+-]+$/.test(process.execPath)) return;
  // This is only an opportunity to race. Leave a slow or failed lookup to ssh.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answers = await Promise.race([
    lookup(name, { all: true }).catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.min(150, deadline - performance.now()));
    }),
  ]).finally(() => clearTimeout(timer));
  if (!answers || answers.length < 2) return;

  // Match the exact command. Never replace a configured route or an IP-based check.
  const { code, stdout, truncated } = await exec("ssh", ["-G", ...args], {
    timeoutMs: Math.max(1, deadline - performance.now()),
  });
  if (
    code !== 0 ||
    truncated ||
    /^hostname (\S+)$/m.exec(stdout)?.[1] !== name ||
    !/^checkhostip no$/m.test(stdout) ||
    !/^controlmaster false$/m.test(stdout) ||
    /^proxy(?:command|jump) (?!none$)/im.test(stdout) ||
    /^(?:bindaddress|bindinterface|controlpath|knownhostscommand) /im.test(stdout) ||
    /^(?:proxyusefdpass|verifyhostkeydns|hostbasedauthentication|nohostauthenticationforlocalhost|canonicalizehostname) (?!no$|false$)/m.test(
      stdout,
    )
  )
    return;
  const family = /^addressfamily (inet6?)$/m.exec(stdout)?.[1];
  const ips = new Set<string>();
  for (const { address, family: version } of answers) {
    if (family && version !== (family === "inet" ? 4 : 6)) continue;
    if (!isIP(address) || address.includes("%")) return;
    ips.add(address);
  }
  if (ips.size > 1)
    return `ProxyCommand=${process.execPath} -e '${proxy}' %p ${[...ips].join(" ")}`;
}
