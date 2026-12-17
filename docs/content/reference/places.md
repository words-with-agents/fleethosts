---
title: fleethosts/places and fleethosts/hash
description: "API reference for fleethosts/places and fleethosts/hash: Places, standardPlaces, folder order, environment variables, placePaths and sha256."
navigation.order: 3
icon: i-lucide-folder-tree
---

Program folders, environment variables, standard paths, and SHA-256. See [Give your program its folders](/guide/places).

## `Places`

```ts
interface Places { readonly program: string; readonly state: string; readonly config: string }
```

| Field | Description |
| --- | --- |
| `program` | Name for env vars and `<tmpdir>/<program>-run-XXXXXX` |
| `state` | Per-machine state: caches, locks, logs, `hosts.json` |
| `config` | Per-user config (`config.json`) |

## `standardPlaces`

```ts
function standardPlaces(program: string, installedState?: string): Places
```

Returns frozen `Places`. Empty or relative `XDG_*` values are ignored.

| Folder | Order |
| --- | --- |
| `config` | `$XDG_CONFIG_HOME/<program>`, `%APPDATA%\<program>` (Windows), `~/.config/<program>` |
| `state` | `$XDG_STATE_HOME/<program>`, `%LOCALAPPDATA%\<program>` (Windows; if `installedState` differs, `%LOCALAPPDATA%\<program>` wins only when it has `state.json`, fixed per process), `installedState` as given (no `<program>` added), `~/.local/state/<program>` |

## `installedStateDir`

```ts
function installedStateDir(): string | undefined
```

Returns `<folder>` when `process.argv[1]` is `<folder>/app/cli.mjs`.

## `envName`

```ts
function envName(places: Places, name: string): string
```

Uppercases `places.program` (non-`A-Z0-9` -> `_`) and appends `name` verbatim (`envName(places, "ssh")` -> `MYTOOL_ssh`).

## Environment variables

| Variable | Reader | Purpose |
| --- | --- | --- |
| `<PROGRAM>_SSH` | `sshRun`, `sshRoute` | Override `ssh` (`.js`/`.mjs` runs with Node) |
| `<PROGRAM>_TAILSCALE` | `tailscaleStatus` | Override `tailscale`; disables fallbacks |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | `standardPlaces` | Absolute config and state roots |
| `APPDATA`, `LOCALAPPDATA` | `standardPlaces` | Windows config and state roots |
| `ProgramFiles` | `tailscaleFallbacks` | Windows Tailscale root (`C:\Program Files`) |

## `placePaths`

```ts
function placePaths(source: Places | (() => Places)): {
  config(): string; state(): string; hosts(): string; fleet(): string; lock(): string;
  lastRun(): string; mergeRecovery(): string; initPending(): string; sessions(): string;
  store(source: string): string; cache(): string; backup(): string; app(): string; bin(): string;
  logs(): string; hookAttempt(): string; hookRan(agent: string): string; hookEnv(): string;
}
```

Accepts `Places` or a getter called each time. fleethosts writes only `hosts()`; the rest are conventions for callers.

| Method | Path |
| --- | --- |
| `config()` | `<config>/config.json` |
| `state()` | `<state>/state.json` |
| `hosts()` | `<state>/hosts.json` |
| `fleet()` | `<state>/fleet.json` |
| `lock()` | `<state>/sync.lock` |
| `lastRun()` | `<state>/last-run.json` |
| `mergeRecovery()` | `<state>/merge-recovery` |
| `initPending()` | `<state>/init-pending` |
| `sessions()` | `<state>/sessions` |
| `store(source)` | `<state>/store/<source>` |
| `cache()` | `<state>/cache` |
| `backup()` | `<state>/backup` |
| `app()` | `<state>/app` |
| `bin()` | `<state>/bin` |
| `logs()` | `<state>/logs` |
| `hookAttempt()` | `<state>/hook-attempt` |
| `hookRan(agent)` | `<state>/hook-ran-<agent>` |
| `hookEnv()` | `<state>/hook-env.json` |

## `sha256`

From `fleethosts/hash`: lowercase hex SHA-256.

```ts
function sha256(data: string | Uint8Array): string
```
