// Which hosts a fleet's entries stand for: named hosts as they are, `tag:` entries as Tailscale's
// machines with the tag, each machine once.
import { isIP } from "node:net";
import { exec } from "../exec.ts";
import type { Places } from "../places.ts";
import { hostKey, hostProblem, isTag, sshHostKey, sshTarget } from "./names.ts";
import {
  type EffectiveDestination,
  effectiveDestinations,
  endpointKey,
  retryRouteKey,
} from "./ssh.ts";
import { peerDestinations, type Tailnet, tailnet, type TailscalePeer } from "./tailscale.ts";

/** A host to run on: named in the fleet, or a machine a `tag:` entry expanded to. */
export interface FleetTarget {
  host: string;
  cacheKey?: string;
  endpoint?: string;
  initRetryRoute?: { key?: string };
  refreshPeer?: { key: string; endpoint: string; taggedHost?: string };
  /** The tag the host came from. */
  via?: string;
  /** Tailscale says the machine is offline, so ssh is not tried. */
  offline?: boolean;
  /** Set on a `tag:` entry that could not be expanded: why. */
  error?: string;
}

// The helper times itself, from its last answer: a deadline for all the names would drop the last
// ones of a long list. It ends on SIGKILL because a plain exit waits for the lookups still running.
const LOOKUP_ADDRESSES = `
  const { lookup } = require('node:dns');
  const { readFileSync } = require('node:fs');
  const { silence, names } = JSON.parse(readFileSync(0, 'utf8'));
  const timer = setTimeout(() => process.kill(process.pid, 'SIGKILL'), silence).unref();
  for (const name of names) lookup(name, { all: true }, (error, answers) => {
    timer.refresh();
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
    input: JSON.stringify({ silence: budget, names }),
    // Read whole: a cut answer would lose names.
    maxOutput: Number.POSITIVE_INFINITY,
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
 * The addresses each name resolves to, through `addresses` or the OS resolver (including split
 * DNS), run in a process we can stop. It gives up once no name has been answered for `budget`, so
 * a long list has the time it needs and a dead resolver doesn't. A name that fails is left out.
 */
async function verifyAddresses(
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
          if (active) timer?.refresh();
        }),
      ),
    ]);
  } finally {
    active = false;
    clearTimeout(timer);
  }
  return found;
}

const PEER_ID = "tag-peer:id:";
const stablePeerKey = (peer: TailscalePeer) => (peer.id ? `${PEER_ID}${peer.id}` : undefined);
/** Whether a target's `cacheKey` names a Tailscale peer by its id, which stays when its addresses change. */
export const stableCacheKey = (key: string) => key.startsWith(PEER_ID);

/** How long checking where entries go may take, out of a run's `timeoutMs`. */
const probeBudget = (timeoutMs: number) => Math.min(1500, timeoutMs);

type PeerCandidate = { peer: TailscalePeer; index: number } & ReturnType<typeof peerDestinations>;

/**
 * Where to reach a tagged peer: offline when Tailscale says so, else the first of its MagicDNS name
 * and addresses that ssh's config verifiably sends to it, else an error. Undefined when it has no
 * name or address ssh takes.
 */
function tagDestination(
  { peer, dns, ips }: PeerCandidate,
  effective: ReadonlyMap<string, EffectiveDestination>,
  reaches: (target: EffectiveDestination) => boolean,
  retryRoutes: boolean,
): FleetTarget | undefined {
  const preferred = dns ?? ips[0];
  if (!preferred) return undefined;
  const cacheKey = stablePeerKey(peer) ?? `tag-peer:address:${hostKey(ips[0] ?? preferred)}`;
  if (!peer.online) return { host: preferred, cacheKey, offline: true };
  for (const host of dns ? [dns, ...ips] : ips) {
    const target = effective.get(host);
    if (!target || !reaches(target)) continue;
    return {
      host,
      cacheKey,
      endpoint: stableCacheKey(cacheKey) ? endpointKey(target) : undefined,
      ...(retryRoutes && { initRetryRoute: { key: retryRouteKey(target) } }),
    };
  }
  return {
    host: preferred,
    cacheKey,
    error: "could not verify an SSH route to the Tailscale peer",
  };
}

/** What a run learned of a peer, kept under its `cacheKey`: the destinations that reached it, and its endpoint. */
export interface CachedPeer {
  destinations?: readonly string[];
  endpoint?: string;
}

export interface ResolveOptions {
  /**
   * The command the run hands ssh for each host. ssh's config can send a host elsewhere for one
   * command, so destinations are checked with the one that will run.
   */
  remoteCommand: string;
  /** What earlier runs kept, by `cacheKey`; a named host listed as a peer's destination is checked against Tailscale. */
  cached?: Readonly<Record<string, CachedPeer>>;
  /** How a name resolves to addresses; the OS resolver by default. */
  addresses?: (name: string) => Promise<string[]>;
  timeoutMs?: number;
  /** Give each target that is a Tailscale peer an `initRetryRoute`, so a retry can check its route is unchanged. */
  retryRoutes?: boolean;
  /** Nothing will run: no `refreshPeer` is set. */
  dryRun?: boolean;
  /** Gets each named host a tag's machine already covers, with the same user and port. */
  coveredByTags?: Set<string>;
}

type PeerOf = { peer: TailscalePeer; index: number; target: EffectiveDestination };

/** What one `resolveHosts` call works out about its entries from ssh's config and Tailscale. */
interface Resolution {
  explicit: string[];
  tagNames: Set<string>;
  /** Each machine, by `hostKey`, with the spellings of it among the explicit entries. */
  variants: Map<string, Set<string>>;
  /** The explicit entries an earlier run kept as a peer's destination. */
  cachedDestinations: Set<string>;
  probes: string[];
  /** The Tailscale peer each explicit entry reaches. */
  peerOf: Map<string, PeerOf>;
  destination: Map<TailscalePeer, FleetTarget>;
  refresh: Map<string, NonNullable<FleetTarget["refreshPeer"]>>;
  /** The endpoint each explicit entry reaches after ssh's config. */
  aliases: Map<string, string>;
}

type ResolveRun = Required<
  Pick<ResolveOptions, "remoteCommand" | "timeoutMs" | "retryRoutes" | "dryRun">
> &
  Pick<ResolveOptions, "addresses" | "coveredByTags"> & {
    probed?: Map<string, EffectiveDestination>;
  };

function startResolution(
  entries: readonly string[],
  cached: NonNullable<ResolveOptions["cached"]>,
): Resolution {
  const explicit = [...new Set(entries.filter((entry) => !isTag(entry)))];
  const variants = new Map<string, Set<string>>();
  for (const entry of explicit) {
    const { machine } = sshTarget(entry);
    const folded = hostKey(machine);
    const names = variants.get(folded) ?? new Set<string>();
    names.add(sshHostKey(machine));
    variants.set(folded, names);
  }
  const cachedDestinations = new Set(
    explicit.length
      ? Object.entries(cached).flatMap(([key, record]) =>
          stableCacheKey(key) && record.endpoint ? (record.destinations ?? []) : [],
        )
      : [],
  );
  return {
    explicit,
    tagNames: new Set(entries.filter(isTag).map((entry) => entry.toLowerCase())),
    variants,
    cachedDestinations,
    probes: explicit.filter((entry) => cachedDestinations.has(entry)),
    peerOf: new Map(),
    destination: new Map(),
    refresh: new Map(),
    aliases: new Map(),
  };
}

function destinationKeys(
  { name, family }: EffectiveDestination,
  found: ReadonlyMap<string, string[]>,
) {
  return (isIP(name) ? [name] : (found.get(name) ?? []))
    .filter((ip) => !family || isIP(ip) === (family === "inet" ? 4 : 6))
    .map(hostKey);
}

/** An address can occur on several peers, or twice on one peer in different IPv6 spellings. */
function peersByAddress(peers: readonly TailscalePeer[]): Map<string, number | Set<number>> {
  const index = new Map<string, number | Set<number>>();
  for (let i = 0; i < peers.length; i++) {
    const peer = peers[i];
    if (!peer) continue;
    for (const ip of peer.ips) {
      if (isIP(ip) === 0 || hostProblem(ip)) continue;
      const key = hostKey(ip);
      const existing = index.get(key);
      if (existing === undefined) {
        index.set(key, i);
      } else if (typeof existing === "number") {
        if (existing !== i) index.set(key, new Set([existing, i]));
      } else {
        existing.add(i);
      }
    }
  }
  return index;
}

const ownerHas = (entry: number | Set<number> | undefined, peerIndex: number): boolean =>
  typeof entry === "number" ? entry === peerIndex : (entry?.has(peerIndex) ?? false);

function matchUniquePeer(
  index: ReadonlyMap<string, number | Set<number>>,
  first: string,
  rest: readonly string[],
): number | undefined {
  const owners = index.get(first);
  if (owners === undefined) return undefined;
  if (typeof owners === "number") {
    for (const key of rest) if (!ownerHas(index.get(key), owners)) return undefined;
    return owners;
  }
  let matched: number | undefined;
  for (const peerIndex of owners) {
    let all = true;
    for (const key of rest) {
      if (!ownerHas(index.get(key), peerIndex)) {
        all = false;
        break;
      }
    }
    if (!all) continue;
    if (matched !== undefined) return undefined;
    matched = peerIndex;
  }
  return matched;
}

/** What ssh and the resolver have said about where hosts go. */
interface Routes {
  effective: Map<string, EffectiveDestination>;
  found: Map<string, string[]>;
  queried: Set<string>;
  /** Whether Tailscale lists any peer: with none, no host's addresses are needed. */
  anyPeer: boolean;
}

type TaggedPeer = {
  candidate: PeerCandidate;
  /** Whether every address of `target` is the peer's. */
  reaches: (target: EffectiveDestination) => boolean;
};

/** Asks ssh and the resolver where `named` and the online `tagged` peers' destinations go. */
async function findRoutes(
  places: Places,
  run: ResolveRun,
  { effective, found, queried, anyPeer }: Routes,
  named: Iterable<string>,
  tagged: readonly TaggedPeer[],
) {
  const budget = probeBudget(run.timeoutMs);
  const probeTimeout = budget / 2;
  let deadline = performance.now() + budget;
  const remaining = () => deadline - performance.now();
  // One stalled answer takes at most `limit`. A step that takes longer has a long list to get
  // through, so the steps after it keep the time they would have after a short one.
  const step = async <T>(limit: number, work: (limit: number) => Promise<T>) => {
    const due = performance.now() + limit;
    const result = await work(limit);
    deadline += Math.max(0, performance.now() - due);
    return result;
  };
  const probe = async (entries: ReadonlySet<string>, limit: number) => {
    const more = await effectiveDestinations(
      places,
      entries,
      run.remoteCommand,
      run.timeoutMs,
      limit,
    );
    for (const [entry, target] of more) effective.set(entry, target);
    return more;
  };
  const lookUp = async (names: Iterable<string>, limit: number) => {
    const missing = [...names].filter((name) => !isIP(name) && !queried.has(name));
    for (const name of missing) queried.add(name);
    const more = await verifyAddresses(missing, limit, run.addresses);
    for (const [name, ips] of more) found.set(name, ips);
  };
  const namesOf = (targets: ReadonlyMap<string, EffectiveDestination>) =>
    new Set([...targets.values()].map(({ name }) => name));

  // Probe each online tagged peer's first destination alongside OS DNS for its MagicDNS name;
  // fallback addresses only run for peers whose first destination fails ssh or DNS verification.
  const primaryEntries = new Set(named);
  const magicNames = new Set<string>();
  let canFallback = false;
  for (const { candidate } of tagged) {
    const { peer, dns, ips } = candidate;
    if (!peer.online) continue;
    const primary = dns ?? ips[0];
    if (primary) primaryEntries.add(primary);
    if (dns) magicNames.add(dns);
    if (ips.length > (dns ? 0 : 1)) canFallback = true;
  }
  if (!primaryEntries.size) return;
  await step(probeTimeout, (limit) =>
    Promise.all([probe(primaryEntries, limit), lookUp(magicNames, limit)]),
  );
  // Leave time for IP probes even when an ssh rewrite points at a stalled resolver.
  if (anyPeer)
    await step(remaining() / (canFallback ? 2 : 1), (limit) => lookUp(namesOf(effective), limit));
  const fallbackEntries = new Set<string>();
  for (const { candidate, reaches } of tagged) {
    if (!candidate.peer.online) continue;
    const [primary, ...rest] = candidate.dns ? [candidate.dns, ...candidate.ips] : candidate.ips;
    if (!primary || !rest.length) continue;
    const target = effective.get(primary);
    if (target && reaches(target)) continue;
    for (const host of rest) if (!primaryEntries.has(host)) fallbackEntries.add(host);
  }
  if (!fallbackEntries.size || remaining() <= 0) return;
  const more = await step(Math.min(probeTimeout, remaining()), (limit) =>
    probe(fallbackEntries, limit),
  );
  await lookUp(namesOf(more), remaining());
}

/**
 * Asks ssh where the entries go and which peer each reaches, and fills in `peerOf`, `aliases`,
 * `refresh`, `destination`, and `coveredByTags`.
 */
async function matchPeers(
  places: Places,
  run: ResolveRun,
  state: Resolution,
  { peers: listed, magicDNS }: Tailnet,
) {
  const { explicit, tagNames, probes, variants, cachedDestinations, peerOf, aliases, refresh } =
    state;
  const routes: Routes = {
    effective: new Map(),
    found: new Map(),
    queried: new Set(),
    anyPeer: listed.length > 0,
  };
  const { effective, found } = routes;
  let byAddress: Map<string, number | Set<number>> | undefined;
  const peerIndexOf = (entry: string) => {
    const target = effective.get(entry);
    const [first, ...rest] = target ? destinationKeys(target, found) : [];
    if (!first) return undefined;
    return matchUniquePeer((byAddress ??= peersByAddress(listed)), first, rest);
  };
  let tagged: TaggedPeer[] = [];
  if (tagNames.size) {
    for (let index = 0; index < listed.length; index++) {
      const peer = listed[index];
      if (!peer?.tags.some((tag) => tagNames.has(tag.toLowerCase()))) continue;
      const candidate = { peer, index, ...peerDestinations(peer, magicDNS) };
      const keys = new Set(candidate.ips.map(hostKey));
      tagged.push({
        candidate,
        reaches: (target) => {
          const resolved = destinationKeys(target, found);
          return resolved.length > 0 && resolved.every((key) => keys.has(key));
        },
      });
    }
  }
  const named = [
    ...(tagged.length ? explicit : probes),
    ...explicit.filter((entry) => (variants.get(hostKey(sshTarget(entry).machine))?.size ?? 0) > 1),
  ];
  if (run.probed && tagged.length) {
    // Only which entries the tags cover is asked, and a peer no entry reaches covers none.
    await findRoutes(places, run, routes, named, []);
    const reached = new Set(explicit.map(peerIndexOf));
    tagged = tagged.filter(({ candidate }) => reached.has(candidate.index));
    await findRoutes(places, run, routes, [], tagged);
  } else await findRoutes(places, run, routes, named, tagged);
  if (run.probed) {
    for (const [entry, target] of effective) run.probed.set(entry, target);
  }
  for (const entry of explicit) {
    const target = effective.get(entry);
    if (!target) continue;
    const endpoint = endpointKey(target);
    if (endpoint) aliases.set(entry, endpoint);
    const peerIndex = peerIndexOf(entry);
    if (peerIndex === undefined) continue;
    const peer = listed[peerIndex];
    if (!peer) continue;
    if (tagged.length) peerOf.set(entry, { peer, index: peerIndex, target });
    const key = stablePeerKey(peer);
    if (cachedDestinations.has(entry) && key && endpoint) refresh.set(entry, { key, endpoint });
  }
  for (const { candidate, reaches } of tagged) {
    const selected = tagDestination(candidate, effective, reaches, run.retryRoutes);
    if (selected) state.destination.set(candidate.peer, selected);
  }
  if (!run.dryRun || run.coveredByTags) noteTagCover(run, state, effective);
}

/** Marks the explicit entries a tag's machine already covers, and the ones whose cache entry can be refreshed. */
function noteTagCover(
  { dryRun, coveredByTags }: ResolveRun,
  { explicit, peerOf, destination, aliases, refresh }: Resolution,
  effective: ReadonlyMap<string, EffectiveDestination>,
) {
  for (const entry of explicit) {
    const candidate = peerOf.get(entry);
    const selected = candidate && destination.get(candidate.peer);
    const target = effective.get(entry);
    if (!selected?.cacheKey || selected.error || selected.offline || !target) continue;
    const taggedTarget = effective.get(selected.host);
    const { user, port } = sshTarget(entry);
    if (
      !user &&
      !port &&
      taggedTarget &&
      endpointKey(taggedTarget) &&
      target.user === taggedTarget.user &&
      target.port === taggedTarget.port
    )
      coveredByTags?.add(entry);
    const canRefresh = !dryRun && stableCacheKey(selected.cacheKey);
    if (canRefresh && selected.endpoint && aliases.get(entry) === selected.endpoint)
      refresh.set(entry, {
        key: selected.cacheKey,
        endpoint: selected.endpoint,
        taggedHost: selected.host,
      });
  }
}

/** One target for each explicit entry, shared by the entries that are one machine for the same user and port. */
function nameTargets(
  { retryRoutes }: ResolveRun,
  { explicit, peerOf, aliases, refresh, destination }: Resolution,
) {
  const explicitPeers = new Map<TailscalePeer, string>();
  for (const [entry, { peer }] of peerOf) {
    if (!explicitPeers.has(peer)) explicitPeers.set(peer, entry);
  }
  const seen = new Map<string, FleetTarget>();
  const namedTargets = new Map<string, FleetTarget>();
  for (const entry of explicit) {
    const target = sshTarget(entry);
    const peer = peerOf.get(entry);
    const endpoint = aliases.get(entry);
    const machine = peer
      ? `peer:${peer.index}`
      : endpoint
        ? `endpoint:${endpoint}`
        : `host:${sshHostKey(target.machine)}`;
    const key = [machine, target.user, target.port, peer?.target.user, peer?.target.port].join(
      "\0",
    );
    let dispatch = seen.get(key);
    if (!dispatch) {
      const refreshPeer = refresh.get(entry);
      const initRetryRoute =
        retryRoutes && peer && explicitPeers.get(peer.peer) === entry && destination.has(peer.peer)
          ? { key: retryRouteKey(peer.target) }
          : undefined;
      dispatch = {
        host: entry,
        ...(refreshPeer && { refreshPeer }),
        ...(initRetryRoute && { initRetryRoute }),
      };
      seen.set(key, dispatch);
    }
    namedTargets.set(entry, dispatch);
  }
  return { namedTargets, explicitPeers };
}

/** Peers grouped by lowercased requested tag, preserving tailnet order without repeating a peer. */
function peersByTag(
  peers: readonly TailscalePeer[],
  wanted: ReadonlySet<string>,
): Map<string, TailscalePeer[]> {
  const index = new Map<string, TailscalePeer[]>();
  for (const peer of peers) {
    for (const raw of peer.tags) {
      const tag = raw.toLowerCase();
      if (!wanted.has(tag)) continue;
      const list = index.get(tag);
      if (!list) index.set(tag, [peer]);
      else if (list[list.length - 1] !== peer) list.push(peer);
    }
  }
  return index;
}

async function resolveEntries(
  places: Places,
  entries: readonly string[],
  {
    remoteCommand,
    cached = {},
    addresses,
    timeoutMs = 30_000,
    retryRoutes = false,
    dryRun = false,
    coveredByTags,
    probed,
  }: ResolveOptions & { probed?: Map<string, EffectiveDestination> },
): Promise<{
  targets: FleetTarget[];
  warnings: string[];
  enrollment: Map<string, FleetTarget[] | null>;
  /** This machine as Tailscale lists it, when Tailscale was asked. */
  self?: Tailnet["self"];
}> {
  const run: ResolveRun = {
    remoteCommand,
    timeoutMs,
    retryRoutes,
    dryRun,
    addresses,
    coveredByTags,
    probed,
  };
  const state = startResolution(entries, cached);
  const answer: Tailnet | { error: string } = state.tagNames.size
    ? await tailnet(places)
    : state.probes.length
      ? await tailnet(places, probeBudget(timeoutMs))
      : { peers: [], magicDNS: true };
  if ("peers" in answer) await matchPeers(places, run, state, answer);
  const { namedTargets, explicitPeers } = nameTargets(run, state);
  const byTag =
    "peers" in answer && state.tagNames.size ? peersByTag(answer.peers, state.tagNames) : undefined;
  const warnings: string[] = [];
  const taggedTargets = new Map<TailscalePeer, FleetTarget>();
  const enrollment = new Map<string, FleetTarget[] | null>();
  const targets = new Set<FleetTarget>();
  for (const entry of entries) {
    const named = namedTargets.get(entry);
    if (named) {
      targets.add(named);
      enrollment.set(entry, [named]);
      continue;
    }
    if ("error" in answer) {
      targets.add({ host: entry, via: entry, error: answer.error });
      continue;
    }
    const matches = byTag?.get(entry.toLowerCase()) ?? [];
    if (matches.length === 0)
      warnings.push(`${entry} matches no machine on your tailnet besides this one`);
    const requiredTargets: FleetTarget[] = [];
    for (const peer of matches) {
      const selected = state.destination.get(peer);
      if (!selected) {
        warnings.push(
          `${entry}: skipped a machine Tailscale calls ${JSON.stringify(peer.dns || peer.host)}, which has no name or address ssh takes`,
        );
        continue;
      }
      const explicitPeer = explicitPeers.get(peer);
      let dispatch = explicitPeer ? namedTargets.get(explicitPeer) : taggedTargets.get(peer);
      if (!dispatch) {
        dispatch = { ...selected, via: entry };
        taggedTargets.set(peer, dispatch);
        targets.add(dispatch);
      }
      requiredTargets.push(dispatch);
    }
    if (matches.length > 0)
      enrollment.set(entry, requiredTargets.length === matches.length ? requiredTargets : null);
  }
  return {
    targets: [...targets],
    warnings,
    enrollment,
    ...("peers" in answer && answer.self && { self: answer.self }),
  };
}

/**
 * The hosts to run on: the explicit ones as they are, and each `tag:` entry as every tailnet
 * machine with that tag, preferring MagicDNS and falling back to a Tailscale IP. Online tag
 * destinations must resolve to the peer after OpenSSH configuration is applied. Tailscale is
 * asked once for tags or to verify a cached tagged destination. Explicit SSH names retain their
 * spelling unless verified to reach the same peer with the same user and port. Numeric IPv6
 * spellings are normalized separately. An explicit host wins over a tag's match for its machine,
 * whatever its user or port, and the first tag wins over later ones. An empty tag or a peer with
 * no usable name or address gets a warning; failures to expand or verify get an `error`.
 */
export function resolveHosts(
  places: Places,
  entries: readonly string[],
  options: ResolveOptions,
): Promise<{
  targets: FleetTarget[];
  warnings: string[];
  enrollment: Map<string, FleetTarget[] | null>;
  /** This machine as Tailscale lists it, when Tailscale was asked. */
  self?: Tailnet["self"];
}> {
  return resolveEntries(places, entries, options);
}

/**
 * The entries of `wanted` that `entries`, a manifest's fleet, does not cover yet: a host not named
 * there and, unless it names a user or a port, not on the tailnet under one of its tags; and a tag
 * not there. Tailscale is asked only when it could matter; when it can't say, a tag covers nothing.
 */
export async function notInFleet(
  places: Places,
  entries: readonly string[],
  wanted: readonly string[],
  {
    remoteCommand,
    cached,
    timeoutMs = 30_000,
  }: Pick<ResolveOptions, "remoteCommand" | "cached" | "timeoutMs">,
): Promise<string[]> {
  // `exact` keeps the spelling ssh sees; `variant` folds it, so spellings of one machine meet.
  const target = (entry: string) => {
    const { machine, user, port } = sshTarget(entry);
    return {
      exact: [sshHostKey(machine), user, port].join("\0"),
      variant: [hostKey(machine), user, port].join("\0"),
      bare: !user && !port,
    };
  };
  const named = new Set<string>();
  /** The named hosts by `variant`, in fleet order: the spellings that may be one machine. */
  const variants = new Map<string, string[]>();
  for (const entry of entries) {
    if (isTag(entry)) continue;
    const { exact, variant } = target(entry);
    named.add(exact);
    const group = variants.get(variant);
    if (group) group.push(entry);
    else variants.set(variant, [entry]);
  }
  const selectors = entries.filter(isTag);
  const tags = new Set(selectors.map((tag) => tag.toLowerCase()));
  const candidates = wanted.filter((entry) => !isTag(entry) && !named.has(target(entry).exact));
  const bare = candidates.filter((entry) => target(entry).bare);
  const tagged = new Set<string>();
  const probed = new Map<string, EffectiveDestination>();
  if (selectors.length && bare.length)
    await resolveEntries(places, [...selectors, ...bare], {
      remoteCommand,
      cached,
      timeoutMs,
      dryRun: true,
      coveredByTags: tagged,
      probed,
    });
  const wantedByVariant = new Map<string, { exact: Set<string>; entries: string[] }>();
  for (const entry of candidates) {
    if (tagged.has(entry)) continue;
    const { exact, variant } = target(entry);
    const group = wantedByVariant.get(variant);
    if (group) {
      group.exact.add(exact);
      group.entries.push(entry);
    } else {
      wantedByVariant.set(variant, { exact: new Set([exact]), entries: [entry] });
    }
  }
  const toProbe = new Set<string>();
  for (const [variant, group] of wantedByVariant) {
    const existing = variants.get(variant) ?? [];
    if (!existing.length && group.exact.size <= 1) continue;
    for (const entry of existing) toProbe.add(entry);
    for (const entry of group.entries) toProbe.add(entry);
  }
  const effective = new Map<string, EffectiveDestination>();
  const remainingProbe = new Set<string>();
  for (const entry of toProbe) {
    const known = probed.get(entry);
    if (known) effective.set(entry, known);
    else remainingProbe.add(entry);
  }
  if (remainingProbe.size) {
    const more = await effectiveDestinations(
      places,
      remainingProbe,
      remoteCommand,
      timeoutMs,
      Math.min(750, timeoutMs),
    );
    for (const [entry, resolved] of more) effective.set(entry, resolved);
  }
  const endpoint = (entry: string) => {
    const resolved = effective.get(entry);
    return resolved ? endpointKey(resolved) : undefined;
  };
  const variantEndpoints = new Map<string, Set<string>>();
  const recordEndpoint = (variant: string, key: string) => {
    let seen = variantEndpoints.get(variant);
    if (!seen) {
      seen = new Set<string>();
      variantEndpoints.set(variant, seen);
    }
    seen.add(key);
  };
  if (effective.size) {
    for (const variant of wantedByVariant.keys()) {
      for (const existing of variants.get(variant) ?? []) {
        const key = endpoint(existing);
        if (key !== undefined) recordEndpoint(variant, key);
      }
    }
  }
  const missing: string[] = [];
  for (const entry of wanted) {
    if (isTag(entry)) {
      const tag = entry.toLowerCase();
      if (!tags.has(tag)) missing.push(entry);
      tags.add(tag);
      continue;
    }
    const { exact, variant } = target(entry);
    if (named.has(exact) || tagged.has(entry)) continue;
    const actual = effective.size ? endpoint(entry) : undefined;
    if (actual !== undefined && variantEndpoints.get(variant)?.has(actual)) continue;
    missing.push(entry);
    named.add(exact);
    if (actual !== undefined) recordEndpoint(variant, actual);
  }
  return missing;
}
