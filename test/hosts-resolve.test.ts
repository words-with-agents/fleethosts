import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as execModule from "../src/exec.ts";
import * as ssh from "../src/hosts/ssh.ts";
import * as tailscale from "../src/hosts/tailscale.ts";
import { notInFleet, resolveHosts } from "../src/index.ts";
import { places, scratch } from "./places.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const taggedPeers = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `p${i}`,
    host: `box-${i}`,
    dns: `box-${i}.tailnet.ts.net`,
    online: true,
    tags: ["tag:build"],
    ips: [`100.64.${i >> 8}.${i & 255}`],
  }));

const placeEveryHost = () =>
  vi
    .spyOn(ssh, "effectiveDestinations")
    .mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: undefined },
          ]),
        ),
    );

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

it("keeps SSH aliases together without looking up cached names when no peers remain", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({ magicDNS: false, peers: [] });
  const endpoint = { name: "box", user: "worker", port: "22", family: undefined };
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
    async (_, entries) => new Map([...entries].map((name) => [name, endpoint])),
  );
  const addresses = vi.fn(async () => ["100.64.0.1"]);
  const destinations = ["box", "alias"];
  const { targets } = await resolveHosts(places(), destinations, {
    remoteCommand: "true",
    cached: { "tag-peer:id:old": { destinations, endpoint: '["box","worker","22"]' } },
    addresses,
  });
  expect(targets).toEqual([{ host: "box" }]);
  expect(addresses).not.toHaveBeenCalled();
});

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

function withPlatform<T>(platform: NodeJS.Platform, work: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  return work().finally(() => {
    if (original) Object.defineProperty(process, "platform", original);
  });
}

it("resolves IPv4 and IPv6 addresses via getent ahosts on Linux and deduplicates socktype rows", async () => {
  await withPlatform("linux", async () => {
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
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            {
              name,
              user: "worker",
              port: "22",
              family: name === "two.tailnet.ts.net" ? "inet6" : undefined,
            },
          ]),
        ),
    );
    const execSpy = vi.spyOn(execModule, "exec").mockImplementation(async (command, args) => {
      expect(command).toBe("getent");
      const host = args.at(-1);
      if (host === "one.tailnet.ts.net") {
        return {
          code: 0,
          stdout: [
            "100.64.0.1      STREAM one.tailnet.ts.net",
            "100.64.0.1      DGRAM  ",
            "100.64.0.1      RAW    ",
            "fd7a::1         STREAM ",
            "fd7a::1         DGRAM  ",
            "fd7a::1         RAW    ",
            "",
          ].join("\n"),
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      }
      if (host === "two.tailnet.ts.net") {
        return {
          code: 0,
          stdout: [
            "fd7a::2         STREAM two.tailnet.ts.net\r",
            "fd7a::2         DGRAM  \r",
            "100.64.0.2      STREAM \r",
            "100.64.0.2      RAW    \r",
          ].join("\n"),
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      }
      return { code: 2, stdout: "", stderr: "", timedOut: false, truncated: false };
    });

    const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });

    expect(targets.map(({ host }) => host)).toEqual(["one.tailnet.ts.net", "two.tailnet.ts.net"]);
    expect(execSpy).toHaveBeenCalledWith(
      "getent",
      ["--no-addrconfig", "ahosts", "--", "one.tailnet.ts.net"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(execSpy).toHaveBeenCalledWith(
      "getent",
      ["--no-addrconfig", "ahosts", "--", "two.tailnet.ts.net"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(execSpy.mock.calls.every(([cmd]) => cmd === "getent")).toBe(true);
  });
});

it("treats getent exit code 2 as unresolved without falling back to Node", async () => {
  await withPlatform("linux", async () => {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: true,
      peers: [
        {
          id: "p1",
          host: "one",
          dns: "one.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.1"],
        },
        {
          id: "p2",
          host: "two",
          dns: "missing.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.2"],
        },
      ],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: undefined },
          ]),
        ),
    );
    const execSpy = vi.spyOn(execModule, "exec").mockImplementation(async (command, args) => {
      if (command === "getent" && args.at(-1) === "one.tailnet.ts.net") {
        return {
          code: 0,
          stdout: "100.64.0.1      STREAM one.tailnet.ts.net\n",
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      }
      return { code: 2, stdout: "", stderr: "", timedOut: false, truncated: false };
    });

    const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });

    expect(targets.map(({ host }) => host)).toEqual(["one.tailnet.ts.net", "100.64.0.2"]);
    expect(execSpy.mock.calls.some(([cmd]) => cmd === process.execPath)).toBe(false);
  });
});

it.each([null, 1, 64])(
  "falls back to Node on getent spawn or option failure (code %s)",
  async (code) => {
    await withPlatform("linux", async () => {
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
        ],
      });
      vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
        async (_, entries) =>
          new Map(
            [...entries].map((name) => [
              name,
              { name, user: "worker", port: "22", family: undefined },
            ]),
          ),
      );
      const execSpy = vi.spyOn(execModule, "exec").mockImplementation(async (command) => {
        if (command === "getent") {
          return {
            code,
            stdout: "",
            stderr: code === null ? "spawn getent ENOENT" : "unrecognized option",
            timedOut: false,
            truncated: false,
            ...(code === null ? { spawnError: "ENOENT" } : {}),
          };
        }
        return {
          code: 0,
          stdout: `${JSON.stringify(["one.tailnet.ts.net", ["100.64.0.1", "fd7a::1"]])}\n`,
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      });

      const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });

      expect(targets.map(({ host }) => host)).toEqual(["one.tailnet.ts.net"]);
      expect(execSpy.mock.calls.map(([cmd]) => cmd)).toEqual(["getent", process.execPath]);
    });
  },
);

it("separates hostnames from getent options with -- so leading dashes are never flags", async () => {
  await withPlatform("linux", async () => {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: true,
      peers: [
        {
          id: "p1",
          host: "one",
          dns: "one.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.1"],
        },
      ],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((entry) => [
            entry,
            {
              name: entry === "one.tailnet.ts.net" ? "--help" : entry,
              user: "worker",
              port: "22",
              family: undefined,
            },
          ]),
        ),
    );
    const execSpy = vi.spyOn(execModule, "exec").mockImplementation(async () => ({
      code: 2,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
    }));

    const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });

    expect(targets.map(({ host }) => host)).toEqual(["100.64.0.1"]);
    expect(execSpy).toHaveBeenCalledWith(
      "getent",
      ["--no-addrconfig", "ahosts", "--", "--help"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });
});

it("uses the Node lookup helper directly on non-Linux platforms", async () => {
  await withPlatform("darwin", async () => {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: true,
      peers: [
        {
          id: "p1",
          host: "one",
          dns: "one.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.1"],
        },
      ],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: undefined },
          ]),
        ),
    );
    const execSpy = vi.spyOn(execModule, "exec").mockResolvedValue({
      code: 0,
      stdout: `${JSON.stringify(["one.tailnet.ts.net", ["100.64.0.1"]])}\n`,
      stderr: "",
      timedOut: false,
      truncated: false,
    });

    const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });

    expect(targets.map(({ host }) => host)).toEqual(["one.tailnet.ts.net"]);
    expect(execSpy.mock.calls.map(([cmd]) => cmd)).toEqual([process.execPath]);
  });
});

it("batches variant ssh -G probes in notInFleet while preserving order and semantics", async () => {
  const entries = Array.from({ length: 10 }, (_, i) => `host-${i}`);
  const wanted = [
    ...Array.from({ length: 10 }, (_, i) => `HOST-${i}`),
    "host-0",
    "solo",
    "solo",
    "NewBox",
    "newbox",
    "tag:ops",
    "tag:OPS",
  ];
  const probeCalls: string[][] = [];
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, toProbe) => {
    probeCalls.push([...toProbe]);
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of toProbe) {
      // Even host-i variants resolve to the same endpoint; odd host-i variants differ; host-9 fails ssh -G.
      if (entry === "HOST-9") continue;
      const match = /^host-(\d+)$/i.exec(entry);
      if (match) {
        const index = Number(match[1]);
        const same = index % 2 === 0;
        out.set(entry, {
          name: same ? `canonical-${index}.ts.net` : `${entry}.ts.net`,
          user: "worker",
          port: "22",
          family: undefined,
        });
        continue;
      }
      if (/^newbox$/i.test(entry)) {
        out.set(entry, { name: "newbox.ts.net", user: "worker", port: "22", family: undefined });
      }
    }
    return out;
  });

  const missing = await notInFleet(places(), entries, wanted, { remoteCommand: "true" });

  expect(probeCalls).toHaveLength(1);
  expect(new Set(probeCalls[0])).toEqual(
    new Set([...entries, ...Array.from({ length: 10 }, (_, i) => `HOST-${i}`), "NewBox", "newbox"]),
  );
  expect(missing).toEqual([
    "HOST-1",
    "HOST-3",
    "HOST-5",
    "HOST-7",
    "HOST-9",
    "solo",
    "NewBox",
    "tag:ops",
  ]);
});

it("deduplicates later wanted variants against newly added missing entries in notInFleet", async () => {
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, toProbe) => {
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of toProbe) {
      out.set(entry, {
        name: entry === "Box" ? "a.ts.net" : "b.ts.net",
        user: "worker",
        port: "22",
        family: undefined,
      });
    }
    return out;
  });

  const missing = await notInFleet(places(), ["Box"], ["box", "BOX"], { remoteCommand: "true" });

  expect(missing).toEqual(["box"]);
});

it("gives queued variant probes their own timeout", async () => {
  const entries = Array.from({ length: 7 }, (_, i) => `host-${i}`);
  vi.useFakeTimers();
  try {
    const probes = vi.spyOn(execModule, "exec").mockImplementation(async (_, __, options) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        code: 0,
        stdout: "hostname one.ts.net\nuser worker\nport 22\n",
        stderr: "",
        timedOut: (options?.timeoutMs ?? 0) < 500,
        truncated: false,
      };
    });
    const missing = notInFleet(
      places(),
      entries,
      entries.map((entry) => entry.toUpperCase()),
      { remoteCommand: "true" },
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(probes).toHaveBeenCalledTimes(14);
    await vi.advanceTimersByTimeAsync(500);
    expect(await missing).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves peer order, deduplicates repeated peer tags, and warns on missing tags", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: true,
    peers: [
      {
        id: "p1",
        host: "alpha",
        dns: "alpha.tailnet.ts.net",
        online: true,
        tags: ["tag:Web", "tag:web", "tag:ops", "tag:WEB"],
        ips: ["100.64.0.1"],
      },
      {
        id: "p2",
        host: "beta",
        dns: "beta.tailnet.ts.net",
        online: false,
        tags: ["tag:ops", "tag:db"],
        ips: ["100.64.0.2"],
      },
      {
        id: "p3",
        host: "gamma",
        dns: "gamma.tailnet.ts.net",
        online: true,
        tags: ["tag:WEB", "tag:other"],
        ips: ["100.64.0.3"],
      },
    ],
  });
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
    async (_, entries) =>
      new Map(
        [...entries].map((name) => [name, { name, user: "worker", port: "22", family: undefined }]),
      ),
  );

  const { targets, warnings, enrollment } = await resolveHosts(
    places(),
    ["tag:web", "tag:missing", "tag:OPS", "tag:WEB"],
    {
      remoteCommand: "true",
      addresses: async (name) => {
        if (name === "alpha.tailnet.ts.net") return ["100.64.0.1"];
        if (name === "gamma.tailnet.ts.net") return ["100.64.0.3"];
        return [];
      },
    },
  );

  expect(targets.map(({ host, via, offline }) => ({ host, via, offline }))).toEqual([
    { host: "alpha.tailnet.ts.net", via: "tag:web", offline: undefined },
    { host: "gamma.tailnet.ts.net", via: "tag:web", offline: undefined },
    { host: "beta.tailnet.ts.net", via: "tag:OPS", offline: true },
  ]);
  expect(warnings).toEqual(["tag:missing matches no machine on your tailnet besides this one"]);
  expect(enrollment.get("tag:web")?.map(({ host }) => host)).toEqual([
    "alpha.tailnet.ts.net",
    "gamma.tailnet.ts.net",
  ]);
  expect(enrollment.get("tag:OPS")?.map(({ host }) => host)).toEqual([
    "alpha.tailnet.ts.net",
    "beta.tailnet.ts.net",
  ]);
  expect(enrollment.get("tag:WEB")?.map(({ host }) => host)).toEqual([
    "alpha.tailnet.ts.net",
    "gamma.tailnet.ts.net",
  ]);
  expect(enrollment.has("tag:missing")).toBe(false);
});

it("indexes multiple variant spellings per host in notInFleet while preserving missing order", async () => {
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, toProbe) => {
    const routes: Record<string, string | undefined> = {
      box: "ep-a.ts.net",
      Box: "ep-b.ts.net",
      BOx: "ep-b.ts.net",
      bOx: "ep-c.ts.net",
      BOX: "ep-c.ts.net",
      boX: undefined,
      bOX: "ep-a.ts.net",
      solo: "ep-solo.ts.net",
      Solo: "ep-solo-2.ts.net",
      SOLO: "ep-solo-2.ts.net",
    };
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of toProbe) {
      const host = routes[entry];
      if (host) out.set(entry, { name: host, user: "worker", port: "22", family: undefined });
    }
    return out;
  });

  const missing = await notInFleet(
    places(),
    ["box", "Box"],
    ["BOx", "bOx", "BOX", "boX", "bOX", "solo", "Solo", "SOLO"],
    { remoteCommand: "true" },
  );

  expect(missing).toEqual(["bOx", "boX", "solo", "Solo"]);
});

it("uses getent for up to 8 unique Linux hostnames and switches to batched Node lookup above 8", async () => {
  await withPlatform("linux", async () => {
    const makePeers = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `p${i + 1}`,
        host: `box-${i + 1}`,
        dns: `box-${i + 1}.tailnet.ts.net`,
        online: true,
        tags: ["tag:build"],
        ips: [`100.64.0.${i + 1}`],
      }));

    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: undefined },
          ]),
        ),
    );

    // Exactly 8 unique hostnames on Linux still uses getent.
    vi.spyOn(tailscale, "tailnet").mockResolvedValueOnce({
      magicDNS: true,
      peers: makePeers(8),
    });
    const execSpy = vi.spyOn(execModule, "exec").mockImplementation(async (command, args) => {
      if (command === "getent") {
        const host = args.at(-1) ?? "";
        const num = Number(/^box-(\d+)\./.exec(host)?.[1] ?? 0);
        return {
          code: 0,
          stdout: `100.64.0.${num}      STREAM ${host}\n`,
          stderr: "",
          timedOut: false,
          truncated: false,
        };
      }
      return { code: 1, stdout: "", stderr: "", timedOut: false, truncated: false };
    });

    const eight = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });
    expect(eight.targets.map(({ host }) => host)).toEqual(
      Array.from({ length: 8 }, (_, i) => `box-${i + 1}.tailnet.ts.net`),
    );
    expect(execSpy).toHaveBeenCalledTimes(8);
    expect(execSpy.mock.calls.every(([cmd]) => cmd === "getent")).toBe(true);

    // 9 unique hostnames switches to a single Node lookup helper with UV_THREADPOOL_SIZE=9.
    execSpy.mockReset();
    vi.spyOn(tailscale, "tailnet").mockResolvedValueOnce({
      magicDNS: true,
      peers: makePeers(9),
    });
    execSpy.mockImplementation(async (command, _args, options) => {
      expect(command).toBe(process.execPath);
      const { names } = JSON.parse(options?.input ?? "{}") as { names: string[] };
      const lines = names.map((name) => {
        const num = Number(/^box-(\d+)\./.exec(name)?.[1] ?? 0);
        return JSON.stringify([name, [`100.64.0.${num}`]]);
      });
      return {
        code: 0,
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
        timedOut: false,
        truncated: false,
      };
    });

    const nine = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });
    expect(nine.targets.map(({ host }) => host)).toEqual(
      Array.from({ length: 9 }, (_, i) => `box-${i + 1}.tailnet.ts.net`),
    );
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy.mock.calls[0]?.[2]?.env?.UV_THREADPOOL_SIZE).toBe("9");

    // 20 unique hostnames caps UV_THREADPOOL_SIZE at 16.
    execSpy.mockClear();
    vi.spyOn(tailscale, "tailnet").mockResolvedValueOnce({
      magicDNS: true,
      peers: makePeers(20),
    });
    const twenty = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });
    expect(twenty.targets).toHaveLength(20);
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy.mock.calls[0]?.[2]?.env?.UV_THREADPOOL_SIZE).toBe("16");
  });

  // Fewer than 4 hostnames on non-Linux floors UV_THREADPOOL_SIZE at 4.
  await withPlatform("darwin", async () => {
    vi.spyOn(tailscale, "tailnet").mockResolvedValueOnce({
      magicDNS: true,
      peers: [
        {
          id: "p1",
          host: "one",
          dns: "one.tailnet.ts.net",
          online: true,
          tags: ["tag:build"],
          ips: ["100.64.0.1"],
        },
      ],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockResolvedValueOnce(
      new Map([
        [
          "one.tailnet.ts.net",
          { name: "one.tailnet.ts.net", user: "worker", port: "22", family: undefined },
        ],
      ]),
    );
    const execSpy = vi
      .spyOn(execModule, "exec")
      .mockClear()
      .mockResolvedValueOnce({
        code: 0,
        stdout: `${JSON.stringify(["one.tailnet.ts.net", ["100.64.0.1"]])}\n`,
        stderr: "",
        timedOut: false,
        truncated: false,
      });

    await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy.mock.calls[0]?.[2]?.env?.UV_THREADPOOL_SIZE).toBe("4");
  });
});

it("computes peerDestinations lazily for tag-only fleets without touching untagged peers", async () => {
  const untagged = Array.from({ length: 50 }, (_, i) => ({
    id: `u${i}`,
    host: `untagged-${i}`,
    dns: `untagged-${i}.tailnet.ts.net`,
    online: true,
    tags: ["tag:other"],
    ips: [`100.64.1.${i + 1}`, `fd7a::1:${i + 1}`],
  }));
  const tagged = [
    {
      id: "t1",
      host: "web-1",
      dns: "web-1.tailnet.ts.net",
      online: true,
      tags: ["tag:web"],
      ips: ["100.64.0.10"],
    },
    {
      id: "t2",
      host: "web-2",
      dns: "web-2.tailnet.ts.net",
      online: false,
      tags: ["tag:web"],
      ips: ["100.64.0.11"],
    },
  ];
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: true,
    peers: [...untagged, ...tagged],
  });
  const destSpy = vi.spyOn(tailscale, "peerDestinations");
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
    async (_, entries) =>
      new Map(
        [...entries].map((name) => [name, { name, user: "worker", port: "22", family: undefined }]),
      ),
  );

  const { targets } = await resolveHosts(places(), ["tag:web"], {
    remoteCommand: "true",
    addresses: async (name) => (name === "web-1.tailnet.ts.net" ? ["100.64.0.10"] : []),
  });

  expect(destSpy).toHaveBeenCalledTimes(2);
  expect(targets.map(({ host, offline }) => ({ host, offline }))).toEqual([
    { host: "web-1.tailnet.ts.net", offline: undefined },
    { host: "web-2.tailnet.ts.net", offline: true },
  ]);
});

it("handles unique, duplicate-IP Set upgrade, and ambiguous multi-peer matches in mixed fleets", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: false,
    peers: [
      {
        id: "p1",
        host: "one",
        dns: "",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.1", "100.64.0.99", "fd7a::1", "fd7a:0::1"],
      },
      {
        id: "p2",
        host: "two",
        dns: "",
        online: true,
        tags: ["tag:build"],
        ips: ["100.64.0.2", "100.64.0.99", "100.64.0.100"],
      },
      {
        id: "p3",
        host: "three",
        dns: "",
        online: true,
        tags: [],
        ips: ["100.64.0.99", "100.64.0.100"],
      },
    ],
  });
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
    async (_, entries) =>
      new Map(
        [...entries].map((name) => [name, { name, user: "worker", port: "22", family: undefined }]),
      ),
  );

  const coveredByTags = new Set<string>();
  const { targets } = await resolveHosts(
    places(),
    [
      "alias-unique-v6",
      "alias-disambiguated",
      "alias-shared-two",
      "alias-shared-three",
      "tag:build",
    ],
    {
      remoteCommand: "true",
      coveredByTags,
      cached: {
        "tag-peer:id:p1": {
          destinations: ["alias-unique-v6"],
          endpoint: '["100.64.0.1","worker","22"]',
        },
      },
      addresses: async (name) => {
        if (name === "alias-unique-v6") return ["fd7a:0:0::1"];
        if (name === "alias-disambiguated") return ["100.64.0.99", "100.64.0.2"];
        if (name === "alias-shared-two") return ["100.64.0.99", "100.64.0.100"];
        if (name === "alias-shared-three") return ["100.64.0.99"];
        return [];
      },
    },
  );

  // `alias-unique-v6` matches p1 via same-peer IPv6 normalization; `alias-disambiguated` matches p2
  // via Set intersection; both shared aliases are rejected as ambiguous and stay explicit.
  expect(coveredByTags).toEqual(new Set(["alias-unique-v6", "alias-disambiguated"]));
  expect(targets.map(({ host }) => host)).toEqual([
    "alias-unique-v6",
    "alias-disambiguated",
    "alias-shared-two",
    "alias-shared-three",
  ]);
  expect(targets[0]?.refreshPeer).toEqual({
    key: "tag-peer:id:p1",
    endpoint: '["alias-unique-v6","worker","22"]',
  });
});

it("reuses the tag check's ssh -G probes in notInFleet and asks about no peer the wanted hosts miss", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: false,
    peers: Array.from({ length: 4 }, (_, i) => ({
      id: `p${i}`,
      host: `srv-${i}`,
      dns: `srv-${i}.tailnet.ts.net`,
      online: true,
      tags: ["tag:servers"],
      ips: [`100.64.0.${10 + i}`],
    })),
  });

  const entries = ["tag:servers", ...Array.from({ length: 12 }, (_, i) => `box-${i}`)];
  const wanted = Array.from({ length: 12 }, (_, i) => `BOX-${i}`);

  const sshTargets: string[] = [];
  vi.spyOn(execModule, "exec").mockImplementation(async (_command, args) => {
    const dashDash = args.indexOf("--");
    const host = dashDash >= 0 ? (args[dashDash + 1] ?? "") : "";
    sshTargets.push(host);
    const match = /^(box|BOX)-(\d+)$/.exec(host);
    let resolved = host;
    if (match) {
      const idx = Number(match[2]);
      const same = idx % 2 === 0;
      resolved = match[1] === "box" || same ? `100.64.1.${idx + 1}` : `100.64.2.${idx + 1}`;
    }
    return {
      code: 0,
      stdout: `hostname ${resolved}\nuser worker\nport 22\n`,
      stderr: "",
      timedOut: false,
      truncated: false,
    };
  });
  const waves: string[][] = [];
  const realEffectiveDestinations = ssh.effectiveDestinations;
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation((p, toProbe, ...rest) => {
    waves.push([...toProbe]);
    return realEffectiveDestinations(p, toProbe, ...rest);
  });

  const missing = await notInFleet(places(), entries, wanted, { remoteCommand: "true" });

  expect(missing).toStrictEqual(["BOX-1", "BOX-3", "BOX-5", "BOX-7", "BOX-9", "BOX-11"]);
  // The 12 bare wanted hosts, then only the 12 existing fleet entries.
  expect(sshTargets).toHaveLength(24);
  expect(waves).toHaveLength(2);
  expect(waves[0]).toStrictEqual(wanted);
  expect(new Set(waves[1])).toStrictEqual(
    new Set(Array.from({ length: 12 }, (_, i) => `box-${i}`)),
  );
});

it("skips a second effectiveDestinations call when resolveHosts already probed every variant", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({
    magicDNS: false,
    peers: [
      {
        id: "p0",
        host: "srv-0",
        dns: "",
        online: true,
        tags: ["tag:servers"],
        ips: ["100.64.0.10"],
      },
    ],
  });

  const routes: Record<string, string> = {
    "100.64.0.10": "100.64.0.10",
    Box: "100.64.1.1",
    box: "100.64.1.1",
    BOX: "100.64.1.2",
    "fd7a::1%eth0": "fd7a::1",
    "fd7a::1%ETH0": "fd7a::1",
  };
  const probeSpy = vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, toProbe) => {
    const out = new Map<string, ssh.EffectiveDestination>();
    for (const entry of toProbe) {
      const name = routes[entry];
      if (name) out.set(entry, { name, user: "worker", port: "22", family: undefined });
    }
    return out;
  });

  const missing = await notInFleet(
    places(),
    ["tag:servers"],
    ["Box", "box", "box", "BOX", "fd7a::1%eth0", "fd7a::1%ETH0"],
    { remoteCommand: "true" },
  );

  expect(probeSpy).toHaveBeenCalledTimes(1);
  expect(missing).toStrictEqual(["Box", "BOX", "fd7a::1%eth0"]);
});

it("retries resolveHosts probes that timed out under notInFleet's per-probe budget", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: false,
      peers: [
        {
          id: "p0",
          host: "srv-0",
          dns: "",
          online: true,
          tags: ["tag:servers"],
          ips: ["100.64.0.10"],
        },
      ],
    });

    const probedByHost = new Map<string, number>();
    vi.spyOn(execModule, "exec").mockImplementation(async (_command, args, options) => {
      const dashDash = args.indexOf("--");
      const host = dashDash >= 0 ? (args[dashDash + 1] ?? "") : "";
      probedByHost.set(host, (probedByHost.get(host) ?? 0) + 1);
      // BOX-1 takes 600ms: exceeds the tag check's 500ms for one probe (timeoutMs=1000),
      // then succeeds under notInFleet's 750ms per-probe retry budget.
      const delay = host === "BOX-1" ? 600 : 50;
      const budget = options?.timeoutMs ?? 0;
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, budget)));
      if (budget < delay) {
        return { code: null, stdout: "", stderr: "", timedOut: true, truncated: false };
      }
      const resolved =
        host === "100.64.0.10"
          ? host
          : host.toLowerCase() === "box-0"
            ? "100.64.1.1"
            : "100.64.1.2";
      return {
        code: 0,
        stdout: `hostname ${resolved}\nuser worker\nport 22\n`,
        stderr: "",
        timedOut: false,
        truncated: false,
      };
    });

    const promise = notInFleet(places(), ["tag:servers", "box-0", "box-1"], ["BOX-0", "BOX-1"], {
      remoteCommand: "true",
      timeoutMs: 1000,
    });
    await vi.runAllTimersAsync();
    const missing = await promise;

    expect(missing).toStrictEqual([]);
    expect(probedByHost.get("BOX-0")).toBe(1);
    expect(probedByHost.get("BOX-1")).toBe(2);
    expect(probedByHost.get("box-0")).toBe(1);
    expect(probedByHost.get("box-1")).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("verifies every peer of a large tag, and gives up only on the one whose ssh -G hangs", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({ magicDNS: false, peers: taggedPeers(300) });
    vi.spyOn(execModule, "exec").mockImplementation(async (_, args, options) => {
      const host = args.at(-2) ?? "";
      const timedOut = host === "100.64.0.7";
      await new Promise((resolve) => setTimeout(resolve, timedOut ? options?.timeoutMs : 100));
      return {
        code: timedOut ? null : 0,
        stdout: `hostname ${host}\nuser worker\nport 22\n`,
        stderr: "",
        timedOut,
        truncated: false,
      };
    });
    // One ssh per host, as on Windows: 300 of them take 2.5 s.
    const result = withPlatform("win32", () =>
      resolveHosts(places(), ["tag:build"], { remoteCommand: "true" }),
    );
    await vi.runAllTimersAsync();
    const { targets } = await result;
    expect(targets).toHaveLength(300);
    expect(targets.filter(({ error }) => error).map(({ host }) => host)).toEqual(["100.64.0.7"]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps looking names up while answers arrive, and stops 750 ms after the last one", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({ magicDNS: true, peers: taggedPeers(6) });
    placeEveryHost();
    const start = performance.now();
    const result = resolveHosts(places(), ["tag:build"], {
      remoteCommand: "true",
      addresses: (name) => {
        const i = Number(/\d+/.exec(name)?.[0]);
        return new Promise((resolve) => {
          if (i < 5) setTimeout(() => resolve([`100.64.0.${i}`]), 500 * (i + 1));
        });
      },
    });
    await vi.runAllTimersAsync();
    const { targets } = await result;
    expect(targets.map(({ host }) => host)).toEqual([
      ...Array.from({ length: 5 }, (_, i) => `box-${i}.tailnet.ts.net`),
      "100.64.0.5",
    ]);
    expect(performance.now() - start).toBe(2500 + 750);
  } finally {
    vi.useRealTimers();
  }
});

it("lets the Node lookup helper finish a long list and stops it when answers stop", async () => {
  // The helper loads this first: each answer comes 100 ms after the one before, the last one never.
  const preload = join(scratch(), "slow-dns.cjs");
  writeFileSync(
    preload,
    `require("node:dns").lookup = (name, _, done) => {
      const i = Number(/\\d+/.exec(name)[0]);
      setTimeout(() => i < 11 && done(null, [{ address: "100.64.0." + i }]), i < 11 ? 100 * i : 1e8);
    };`,
  );
  vi.stubEnv("NODE_OPTIONS", `--require ${JSON.stringify(preload)}`);
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({ magicDNS: true, peers: taggedPeers(12) });
  placeEveryHost();
  const { targets } = await resolveHosts(places(), ["tag:build"], { remoteCommand: "true" });
  expect(targets.map(({ host }) => host)).toEqual([
    ...Array.from({ length: 11 }, (_, i) => `box-${i}.tailnet.ts.net`),
    "100.64.0.11",
  ]);
});

it("asks in notInFleet only about the tagged peers the wanted hosts reach", async () => {
  vi.spyOn(tailscale, "tailnet").mockResolvedValue({ magicDNS: false, peers: taggedPeers(500) });
  const routes: Record<string, string> = { covered: "100.64.0.9", other: "198.51.100.1" };
  const waves: string[][] = [];
  vi.spyOn(ssh, "effectiveDestinations").mockImplementation(async (_, entries) => {
    waves.push([...entries]);
    return new Map(
      [...entries].map((entry) => [
        entry,
        // The peer's own address logs in as another user than the alias of peer 10.
        {
          name: routes[entry] ?? (entry === "root-alias" ? "100.64.0.10" : entry),
          user: entry === "root-alias" ? "root" : "worker",
          port: "22",
          family: undefined,
        },
      ]),
    );
  });
  const missing = await notInFleet(places(), ["tag:build"], ["covered", "other", "root-alias"], {
    remoteCommand: "true",
  });
  expect(missing).toEqual(["other", "root-alias"]);
  expect(waves).toEqual([
    ["covered", "other", "root-alias"],
    ["100.64.0.9", "100.64.0.10"],
  ]);
});
