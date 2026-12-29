---
title: fleethosts
description: "API reference for the fleethosts entry: entry validation, target resolution, runOnHosts, RunResult outcomes, SSH and Tailscale helpers."
navigation.order: 1
icon: i-lucide-braces
---

Four entries: `fleethosts` (also re-exporting `Places` and `standardPlaces`), [`fleethosts/exec`](/reference/exec), [`fleethosts/places`](/reference/places), and [`fleethosts/hash`](/reference/places#sha256). File functions take `Places` first.

## `fleetEntryProblem`, `hostProblem`, `tagProblem`, `isTag`

```ts
function fleetEntryProblem(entry: string): string | undefined
function hostProblem(host: string): string | undefined
function tagProblem(entry: string): string | undefined
function isTag(entry: string): boolean
```

Validate entries; see [Check entries](/guide/hosts#check-entries). For `tag:` entries `fleetEntryProblem` calls `tagProblem`, else `hostProblem`; `isTag` checks the prefix.

## `resolveHosts`

```ts
function resolveHosts(places: Places, entries: readonly string[], options: ResolveOptions): Promise<{
  targets: FleetTarget[];
  warnings: string[];
  enrollment: Map<string, FleetTarget[] | null>;
  self?: Tailnet["self"];
}>
```

Resolve entries to targets; see [Targets](/concepts/targets).

| Field | Type | Description |
| --- | --- | --- |
| `targets` | `FleetTarget[]` | Machines to run on |
| `warnings` | `string[]` | Unmatched tags or peers without usable addresses |
| `enrollment` | `Map<string, FleetTarget[] \| null>` | Targets per entry; `null` if a tag skipped a peer; omitted for unmatched or failed tags |
| `self` | `Tailnet["self"]` | Present when Tailscale answered |

### `ResolveOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `remoteCommand` | `string` | required | Exact command for `ssh -G` |
| `cached` | `Readonly<Record<string, CachedPeer>>` | `{}` | Prior peers by stable `cacheKey` with `endpoint` (`destinations` checked for named hosts) |
| `addresses` | `(name: string) => Promise<string[]>` | OS resolver | Custom DNS lookup |
| `timeoutMs` | `number` | `30_000` | Caps route-check budget |
| `retryRoutes` | `boolean` | `false` | Adds `initRetryRoute` to peer targets |
| `dryRun` | `boolean` | `false` | Skips tag `refreshPeer` (`taggedHost`); cached named hosts reaching one peer still get `refreshPeer` |
| `coveredByTags` | `Set<string>` | none | Filled with bare named hosts covered by a tag (same user and port) |

### `FleetTarget`

```ts
interface FleetTarget {
  host: string;
  via?: string;
  offline?: boolean;
  error?: string;
  cacheKey?: string;
  endpoint?: string;
  initRetryRoute?: { key?: string };
  refreshPeer?: { key: string; endpoint: string; taggedHost?: string };
}
```

| Field | Description |
| --- | --- |
| `host` | SSH destination (or tag on Tailscale failure) |
| `via` | Tag that produced the target |
| `offline` | `true` when peer is offline |
| `error` | Why `runOnHosts` skips `ssh` |
| `cacheKey` | Peer ID across runs |
| `endpoint` | Route ID; set only when `stableCacheKey(cacheKey)` is `true` |
| `initRetryRoute`, `refreshPeer` | Route-caching hooks; fleethosts stores neither |

## `CachedPeer` and `stableCacheKey`

```ts
interface CachedPeer { destinations?: readonly string[]; endpoint?: string }
function stableCacheKey(key: string): boolean
```

`CachedPeer` stores learned destinations and endpoints. `stableCacheKey` is `true` for Tailscale ID keys (`tag-peer:id:`).

## `notInFleet`

```ts
function notInFleet(
  places: Places,
  entries: readonly string[],
  wanted: readonly string[],
  options: Pick<ResolveOptions, "remoteCommand" | "cached" | "timeoutMs">,
): Promise<string[]>
```

Returns deduplicated `wanted` entries uncovered by `entries`, in `wanted` order (`timeoutMs`: `30_000`). Hosts match by name, `ssh -G` endpoint (`min(750, timeoutMs)` ms) for case or trailing-dot variants (same user and port), or tag (bare hosts); tags ignore case.

## `runOnHosts`

```ts
function runOnHosts(
  places: Places,
  targets: readonly FleetTarget[] | ((remoteCommand: string) => Promise<readonly FleetTarget[]>),
  argv: readonly [string, ...string[]],
  timeoutMs?: number,
  options?: { here?: boolean | "leave out" },
): Promise<RunResult[]>
```

Runs `argv` in parallel. `timeoutMs` (default `30_000`) covers connection and command. SSH gets up to 10 s to connect. A throwing resolver rejects. See [Run a command](/guide/hosts#run-a-command) and [Timeouts and cancels](/concepts/stopping).

| `here` | Runs here | Targets matching this machine |
| --- | --- | --- |
| `true` (default) | Yes (first, `hostname()`) | Left out |
| `"leave out"` | No | Left out |
| `false` | No | Run over `ssh` |

### `RunResult`

| Field | Type | Description |
| --- | --- | --- |
| `host` | `string` | Target host or `hostname()` |
| `reachable` | `boolean` | `true` here or if host answered |
| `exitCode` | `number \| undefined` | Present only when exited |
| `stdout` | `string` | Tail up to 64 MiB |
| `stderr` | `string` | Tail up to 64 MiB; over `ssh`, also first 64 KiB before `[...]` |
| `error` | `string \| undefined` | Present when `exitCode` is absent |
| `truncated` | `true \| undefined` | `true` past 64 MiB |

### Outcomes

| Outcome | `reachable` | `exitCode` | `error` |
| --- | --- | --- | --- |
| Command exited | `true` | code | none |
| Missing or unrunnable (here) | `true` | `127` / `126` | none (`<cmd>: command not found` or `<err>` on stderr) |
| Timed out (here) | `true` | none | `timed out after <n> s, so the command was stopped` |
| Timed out (`ssh`) | `true` | none | `timed out after <n> s, so the command was told to stop` |
| Signal ended command (here) | `true` | none | `the command ended on a signal` |
| Connection dropped | `true` | none | `the connection dropped before the command finished` |
| `ssh` timed out | `false` | none | `no answer within <n> s` |
| `ssh` exited early | `false` | none | last 3 stderr lines, or `ssh exited <code>` |
| Offline in Tailscale | `false` | none | `offline in Tailscale` |
| Unverified peer route | `false` | none | `could not verify an SSH route to the Tailscale peer` |
| Tag Tailscale could not expand | `false` | none | Tailscale's message (e.g. ``Tailscale is stopped; run `tailscale up` ``) |
| Bad `host` or missing `ssh` | `false` | none | `hostProblem` or missing-`ssh` message |

## `recordHosts` and `recordedHosts`

```ts
function recordHosts(places: Places, entries: readonly string[]): void
function recordedHosts(places: Places): string[] | undefined
```

Writes and reads `<state>/hosts.json`; see [Record the fleet](/guide/hosts#record-the-fleet).

## `sshRun`, `shCommand`, `sshRoute`

```ts
interface SshOnce { input: string; connectTimeoutMs: number }
function sshRun(places: Places, host: string, remoteCommand: string, timeoutMs: number, options?: { once?: SshOnce }): Promise<{ run: ExecResult } | { error: string }>
function shCommand(places: Places, script: string): string
function sshRoute(places: Places, host: string, remoteCommand: string, timeoutMs: number, budget: number): Promise<{ endpoint?: string; route?: string }>
```

| Function | Description |
| --- | --- |
| `sshRun` | Direct OpenSSH connections on UNIX allow 1.5 s for DNS and 3.5 s for TCP per address. The first authenticated connection runs the command once. Batch mode, compression, writes `"fleet\n"`, holds stdin open, 64 MiB caps, 64 KiB `stderrHead`; `{ run }` ([`ExecResult`](/reference/exec#execresult)) or `{ error }` on bad `host` or missing `ssh`. With `once`: sends `input`, closes stdin, fresh connection, known host keys, no terminal or forwarding, `connectTimeoutMs` for `ConnectTimeout`. |
| `shCommand` | Wraps `script` in base64 for `sh -c`. |
| `sshRoute` | Queries `ssh -G` within `budget` ms for `endpoint` (host, user, port) and `route` (endpoint and address family); `{}` on timeout, error, bad hostname or proxy. |

## `tailnet`, `tailscaleStatus`, `tailscaleFallbacks`, `fleetSuggestions`

```ts
interface TailscalePeer { id?: string; host: string; dns: string; ips: string[]; tags: string[]; online: boolean }
interface Tailnet { peers: TailscalePeer[]; magicDNS: boolean; self?: { dns: string; tags: string[] } }
function tailnet(places: Places, timeoutMs?: number): Promise<Tailnet | { error: string }>
function tailscaleStatus(places: Places, args: readonly string[], timeoutMs: number, fallbacks?: string[]): Promise<{ status: Record<string, unknown> } | { error: string }>
function tailscaleFallbacks(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string[]
function fleetSuggestions(places: Places): Promise<{ named: TailscalePeer[]; taggable: TailscalePeer[] }>
```

| Function | Description |
| --- | --- |
| `tailnet` | Other tailnet peers (`timeoutMs`: `10_000`). `host` is first MagicDNS label, `HostName` (spaces possible), or `""`; `dns` drops trailing dot. |
| `tailscaleStatus` | Runs `tailscale status --json` with `args`; reports missing, logged-out or stopped Tailscale in `error`. Without `<PROGRAM>_TAILSCALE`, tries `fallbacks` (default `tailscaleFallbacks()`) until one starts. |
| `tailscaleFallbacks` | Installer paths: `/opt/homebrew/bin/tailscale`, `/usr/local/bin/tailscale`, `/Applications/Tailscale.app/Contents/MacOS/Tailscale` on macOS, `<ProgramFiles>\Tailscale\tailscale.exe` on Windows, `[]` on Linux. |
| `fleetSuggestions` | SSH-valid (`named`) and tag-reachable (`taggable`) peers; both empty on error. |
