import { exec } from "../exec.ts";

const LOOKUP_ADDRESSES = `
  const { lookup } = require('node:dns');
  const { readFileSync } = require('node:fs');
  const names = JSON.parse(readFileSync(0, 'utf8'));
  for (const name of names) lookup(name, { all: true }, (error, answers) => {
    if (!error) console.log(JSON.stringify([name, answers.map(({ address }) => address)]));
  });
`;

const GETENT_MAX_NAMES = 8;

function parseGetentAhosts(stdout: string): string[] {
  const ips: string[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const end = trimmed.search(/\s/);
    const ip = end === -1 ? trimmed : trimmed.slice(0, end);
    if (!seen.has(ip)) {
      seen.add(ip);
      ips.push(ip);
    }
  }
  return ips;
}

async function verifyAddressesWithNode(
  names: string[],
  budget: number,
  found: Map<string, string[]>,
) {
  if (budget <= 0 || !names.length) return;
  const run = await exec(process.execPath, ["-e", LOOKUP_ADDRESSES], {
    input: JSON.stringify(names),
    timeoutMs: budget,
    env: {
      ...process.env,
      UV_THREADPOOL_SIZE: String(Math.min(16, Math.max(4, names.length))),
    },
  });
  for (const line of run.stdout.split("\n")) {
    if (!line) continue;
    try {
      // doctor-disable-next-line typescript/boundaries/no-unvalidated-deserialization -- the line is the helper's own output, and a bad one is dropped by the catch below
      // SAFETY: the helper prints one [name, ips] pair per line.
      const [name, ips] = JSON.parse(line) as [string, string[]];
      found.set(name, ips);
    } catch {
      // A line the lookup script did not print whole: that name stays unresolved.
    }
  }
}

async function verifyAddressesWithGetent(
  names: string[],
  budget: number,
  found: Map<string, string[]>,
) {
  const deadline = performance.now() + budget;
  const pending = names.values();
  let unavailable = false;
  const results = await Promise.all(
    Array.from({ length: Math.min(GETENT_MAX_NAMES, names.length) }, async () => {
      for (const name of pending) {
        if (unavailable) return true;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        // Match dns.lookup even when the machine lacks an interface for one family.
        const run = await exec("getent", ["--no-addrconfig", "ahosts", "--", name], {
          timeoutMs: remaining,
        });
        // Older glibc rejects --no-addrconfig with EX_USAGE.
        if (run.spawnError || run.code === 64 || run.code === 1) {
          unavailable = true;
          return true;
        }
        if (run.code !== 0 || run.timedOut || run.truncated) continue;
        const ips = parseGetentAhosts(run.stdout);
        if (ips.length) found.set(name, ips);
      }
      return false;
    }),
  );
  if (results.some(Boolean)) {
    const unresolved = names.filter((name) => !found.has(name));
    await verifyAddressesWithNode(unresolved, deadline - performance.now(), found);
  }
}

/**
 * The addresses each name resolves to within `budget`, through `addresses` or the OS resolver
 * (including split DNS), run in a process we can stop on timeout. A name that fails is left out.
 */
export async function verifyAddresses(
  names: string[],
  budget: number,
  addresses?: (name: string) => Promise<string[]>,
) {
  const found = new Map<string, string[]>();
  if (budget <= 0 || !names.length) return found;
  if (!addresses) {
    const unique = [...new Set(names)];
    // Each getent call forks a subprocess; above 8 names one Node helper is faster than spawning per host.
    if (process.platform === "linux" && unique.length <= GETENT_MAX_NAMES)
      await verifyAddressesWithGetent(unique, budget, found);
    else await verifyAddressesWithNode(unique, budget, found);
    return found;
  }
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budget);
      }),
      Promise.all(
        names.map(async (name) => {
          try {
            const ips = await addresses(name);
            if (active) found.set(name, ips);
          } catch {
            // The caller's lookup failed for this name: it stays unresolved, as the doc says.
          }
        }),
      ),
    ]);
  } finally {
    active = false;
    clearTimeout(timer);
  }
  return found;
}
