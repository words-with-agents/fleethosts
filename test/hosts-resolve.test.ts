import { afterEach, expect, it, vi } from "vite-plus/test";
import * as ssh from "../src/hosts/ssh.ts";
import * as tailscale from "../src/hosts/tailscale.ts";
import { resolveHosts } from "../src/index.ts";
import { places } from "./places.ts";

afterEach(() => vi.restoreAllMocks());

it.each([
  { answers: ["100.64.0.1", "fd7a::1"], covered: true },
  { answers: ["fd7a::1"], covered: true },
  { answers: ["100.64.0.1"], covered: false },
  { answers: ["fd7a::1", "fd7a::2"], covered: false },
  { answers: ["100.64.0.1", "fd7a::1"], family: "inet", covered: false },
  { answers: ["100.64.0.1", "fd7a::1"], family: "inet6", covered: true },
  { answers: [], covered: false },
])(
  "shares the tag's target only when every $family address in $answers identifies one peer",
  async ({ answers, family, covered }) => {
    const peer = {
      host: "one",
      dns: "",
      online: true,
      tags: ["tag:build"],
      ips: ["100.64.0.1", "fd7a::1", "fd7a:0::1"],
    };
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: false,
      peers: [peer, { ...peer, host: "two", tags: [], ips: ["100.64.0.1", "fd7a::2"] }],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: name === "alias" ? family : undefined },
          ]),
        ),
    );
    const { targets } = await resolveHosts(places(), ["alias", "tag:build"], {
      remoteCommand: "true",
      addresses: async () => answers,
    });
    expect(targets.map(({ host }) => host)).toEqual(covered ? ["alias"] : ["alias", "100.64.0.1"]);
  },
);

it("probes only primary MagicDNS names in wave 1 and overlaps DNS lookups with ssh -G", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: true,
    peers: [
      {
        id: "p1",
        host: "one",
        dns: "one.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.1", "fd7a::1"],
      },
      {
        id: "p2",
        host: "two",
        dns: "two.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.2", "fd7a::2"],
      },
      {
        id: "p3",
        host: "three",
        dns: "three.tailnet.ts.net",
        online: false,
        tags: ["tag:build"],
        ips: ["100.64.0.3", "fd7a::3"],
      },
    ],
  });

  const probedWaves: string[][] = [];
  let releaseSsh!: () => void;
  const sshGate = new Promise<void>((resolve) => {
    releaseSsh = resolve;
  });
  let dnsStartedWhileSshPending = false;
  let sshFinished = false;

  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
    probedWaves.push([...entries]);
    await sshGate;
    sshFinished = true;
    return new Map(
      [...entries].map((name) => [name, { name, user: "worker", port: "22", family: undefined }]),
    );
  });

  const resolvedNames: string[] = [];
  const res = await resolveHosts(places(), ["tag:build"], {
    remoteCommand: "true",
    retryRoutes: true,
    addresses: async (name) => {
      resolvedNames.push(name);
      if (!sshFinished) dnsStartedWhileSshPending = true;
      releaseSsh();
      if (name === "one.tailnet.ts.net") return ["100.64.0.1", "fd7a::1"];
      if (name === "two.tailnet.ts.net") return ["100.64.0.2", "fd7a::2"];
      return [];
    },
  });

  expect(dnsStartedWhileSshPending).toBe(true);
  expect(probedWaves).toEqual([["one.tailnet.ts.net", "two.tailnet.ts.net"]]);
  expect(resolvedNames.sort()).toEqual(["one.tailnet.ts.net", "two.tailnet.ts.net"]);
  expect(res.warnings).toEqual([]);
  expect(res.targets).toEqual([
    {
      host: "one.tailnet.ts.net",
      cacheKey: "tag-peer:id:p1",
      endpoint: '["one.tailnet.ts.net","worker","22"]',
      initRetryRoute: { key: '["[\\"one.tailnet.ts.net\\",\\"worker\\",\\"22\\"]",null]' },
      via: "tag:build",
    },
    {
      host: "two.tailnet.ts.net",
      cacheKey: "tag-peer:id:p2",
      endpoint: '["two.tailnet.ts.net","worker","22"]',
      initRetryRoute: { key: '["[\\"two.tailnet.ts.net\\",\\"worker\\",\\"22\\"]",null]' },
      via: "tag:build",
    },
    {
      host: "three.tailnet.ts.net",
      cacheKey: "tag-peer:id:p3",
      offline: true,
      via: "tag:build",
    },
  ]);
});

it("falls back to IPv4 or IPv6 only for peers whose primary DNS fails ssh -G or DNS verification", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: true,
    peers: [
      {
        id: "ok",
        host: "ok",
        dns: "ok.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.1", "fd7a::1"],
      },
      {
        id: "no-ssh",
        host: "no-ssh",
        dns: "nossh.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.2", "fd7a::2"],
      },
      {
        id: "bad-dns",
        host: "bad-dns",
        dns: "baddns.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.3", "fd7a::3"],
      },
    ],
  });

  const probedWaves: string[][] = [];
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
    probedWaves.push([...entries]);
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of entries) {
      // Primary DNS for `no-ssh` and IPv4 for `bad-dns` fail ssh -G (e.g. ProxyJump).
      if (entry === "nossh.tailnet.ts.net" || entry === "100.64.0.3") continue;
      out.set(entry, { name: entry, user: "worker", port: "22", family: undefined });
    }
    return out;
  });

  const { targets } = await resolveHosts(places(), ["tag:build"], {
    remoteCommand: "true",
    addresses: async (name) => {
      if (name === "ok.tailnet.ts.net") return ["100.64.0.1"];
      if (name === "baddns.tailnet.ts.net") return ["198.51.100.9"];
      return [];
    },
  });

  expect(probedWaves).toEqual([
    ["ok.tailnet.ts.net", "nossh.tailnet.ts.net", "baddns.tailnet.ts.net"],
    ["100.64.0.2", "fd7a::2", "100.64.0.3", "fd7a::3"],
  ]);
  expect(targets.map(({ host }) => host)).toEqual(["ok.tailnet.ts.net", "100.64.0.2", "fd7a::3"]);
});

it("resolves explicit aliases and ssh-rewritten hostnames while preserving tag coverage and refresh", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: true,
    peers: [
      {
        id: "p1",
        host: "one",
        dns: "one.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.1", "fd7a::1"],
      },
      {
        id: "p2",
        host: "two",
        dns: "two.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.2", "fd7a::2"],
      },
    ],
  });

  const probedWaves: string[][] = [];
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
    probedWaves.push([...entries]);
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of entries) {
      if (entry === "my-alias") {
        out.set(entry, {
          name: "alias-target.tailnet.ts.net",
          user: "worker",
          port: "22",
          family: undefined,
        });
      } else if (entry === "two.tailnet.ts.net") {
        out.set(entry, {
          name: "two-rewritten.tailnet.ts.net",
          user: "worker",
          port: "22",
          family: undefined,
        });
      } else {
        out.set(entry, { name: entry, user: "worker", port: "22", family: undefined });
      }
    }
    return out;
  });

  const coveredByTags = new Set<string>();
  const { targets } = await resolveHosts(places(), ["my-alias", "tag:build"], {
    remoteCommand: "true",
    retryRoutes: true,
    coveredByTags,
    addresses: async (name) => {
      if (name === "one.tailnet.ts.net" || name === "alias-target.tailnet.ts.net")
        return ["100.64.0.1"];
      if (name === "two-rewritten.tailnet.ts.net") return ["100.64.0.2"];
      return [];
    },
  });

  // Neither peer fell back to IPs because `two-rewritten.tailnet.ts.net` was verified before wave 2.
  expect(probedWaves).toEqual([["my-alias", "one.tailnet.ts.net", "two.tailnet.ts.net"]]);
  expect(coveredByTags).toEqual(new Set(["my-alias"]));
  expect(targets.map(({ host }) => host)).toEqual(["my-alias", "two.tailnet.ts.net"]);
  expect(targets[0]).toMatchObject({
    host: "my-alias",
    initRetryRoute: { key: '["[\\"alias-target.tailnet.ts.net\\",\\"worker\\",\\"22\\"]",null]' },
  });
});

it("probes only the first IP when MagicDNS is off, and falls back to the second IP if ssh -G rejects it", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: false,
    peers: [
      {
        id: "p1",
        host: "one",
        dns: "one.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.1", "fd7a::1"],
      },
      {
        id: "p2",
        host: "two",
        dns: "two.tailnet.ts.net",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.2", "fd7a::2"],
      },
    ],
  });

  const probedWaves: string[][] = [];
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
    probedWaves.push([...entries]);
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of entries) {
      if (entry === "100.64.0.2") continue;
      out.set(entry, { name: entry, user: "worker", port: "22", family: undefined });
    }
    return out;
  });

  const { targets } = await resolveHosts(places(), ["tag:build"], {
    remoteCommand: "true",
    addresses: async () => [],
  });

  expect(probedWaves).toEqual([["100.64.0.1", "100.64.0.2"], ["fd7a::2"]]);
  expect(targets.map(({ host }) => host)).toEqual(["100.64.0.1", "fd7a::2"]);
});

it("shares the route deadline across stalled MagicDNS, fallback ssh and rewritten DNS", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: true,
      peers: [
        {
          host: "one",
          dns: "one.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.1"],
        },
      ],
    });
    const probes = vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
      const fallback = entries.has("100.64.0.1");
      if (fallback) await new Promise((resolve) => setTimeout(resolve, 400));
      const name = fallback ? "other.tailnet.ts.net" : "one.tailnet.ts.net";
      return new Map([
        [fallback ? "100.64.0.1" : name, { name, user: "worker", port: "22", family: undefined }],
      ]);
    });
    const addresses = vi.fn(async () => new Promise<string[]>(() => {}));
    const start = performance.now();
    const result = resolveHosts(places(), ["tag:build"], { remoteCommand: "true", addresses });
    await vi.runAllTimersAsync();
    await result;
    expect(probes).toHaveBeenCalledTimes(2);
    expect(addresses).toHaveBeenCalledTimes(2);
    expect(performance.now() - start).toBe(1500);
  } finally {
    vi.useRealTimers();
  }
});
