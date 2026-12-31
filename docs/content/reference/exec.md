---
title: fleethosts/exec
description: "API reference for fleethosts/exec: exec, ExecOptions, ExecResult, job signals, stopAll, git, GitError, program and terminal helpers."
navigation.order: 2
icon: i-lucide-terminal
---

Local runner, signal scoping, non-interactive `git`, and binary overrides. `ExecOptions` and `ExecResult` come from this entry only. See [Run a command on this machine](/guide/exec) and [Timeouts and cancels](/concepts/stopping).

## `exec`

```ts
function exec(command: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>
```

Never throws on non-zero exit or spawn failure. Rejects with `signal.reason` when `options.signal` or the job signal aborts.

### `ExecOptions`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cwd` | `string` | current dir | Working folder |
| `env` | `NodeJS.ProcessEnv` | `process.env` | Whole environment (replaces) |
| `input` | `string` | `""` | Written to stdin, then closed |
| `holdStdin` | `boolean` | `false` | Keeps stdin open until exit |
| `timeoutMs` | `number` | none (`0`) | Kills after this many ms |
| `shell` | `boolean` | `false` | Runs through the shell |
| `signal` | `AbortSignal` | none | Aborts and kills the tree |
| `keepTerminal` | `boolean` | `false` | Keeps caller's group to prompt |
| `maxOutput` | `number` | `1048576` | Characters kept per stream (tail) |
| `stderrHead` | `number` | `0` | Head chars kept on stderr before `[...]` |

### `ExecResult`

| Field | Type | Description |
| --- | --- | --- |
| `code` | `number \| null` | Exit code, or `null` on signal or spawn error |
| `stdout` | `string` | Tail of stdout (UTF-8) |
| `stderr` | `string` | Tail of stderr (or spawn error if empty) |
| `timedOut` | `boolean` | `true` when stopped by `timeoutMs` |
| `truncated` | `boolean` | `true` past `maxOutput` |
| `spawnError` | `string \| undefined` | Spawn error code such as `ENOENT` |

## `withExecSignal`

```ts
function withExecSignal<T>(signal: AbortSignal, work: (settled: () => Promise<void>) => T): T
```

Scopes `signal` to every `exec` in `work` and returns its result. `settled()` awaits all started commands.

## `execSignal`

```ts
function execSignal(signal?: AbortSignal): AbortSignal | undefined
```

Returns `signal` combined with the active job signal, either one, or `undefined`.

## `stopAll`

```ts
function stopAll(): void
```

Stops all tracked `exec` commands; see [Timeouts and cancels](/concepts/stopping).

## `git` and `gitOut`

```ts
function git(args: readonly string[], options?: {
  cwd?: string; timeoutMs?: number; allowFail?: boolean; input?: string;
  indexFile?: string; noFetch?: boolean; signal?: AbortSignal; keepTerminal?: boolean;
}): Promise<ExecResult>
function gitOut(args: readonly string[], cwd?: string): Promise<string>
```

`git` inherits `process.env` (no `env` option) with prompts disabled and uncapped output. `gitOut` returns trimmed stdout and throws `GitError` on failure; it has no `allowFail`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cwd` | `string` | current dir | Working folder |
| `timeoutMs` | `number` | `120_000` | Timeout in ms |
| `allowFail` | `boolean` | `false` | No `GitError` on non-zero exit, timeout or missing `git` (still rejects on `signal` or job abort) |
| `input` | `string` | `""` | Stdin text |
| `indexFile` | `string` | none | Sets `GIT_INDEX_FILE` |
| `noFetch` | `boolean` | `false` | Blocks remote and lazy fetches |
| `signal` | `AbortSignal` | none | Cancels command |
| `keepTerminal` | `boolean` | `false` | Active only without own `signal`, in `withExecSignal`, with a controlling terminal |

## `GitError`

```ts
class GitError extends Error {
  readonly args: readonly string[];
  readonly result: ExecResult;
}
```

Message reports missing `git`, timeout, or command output. `message`, `args` and `result` hold URLs without their user and password: `https://user:token@host/repo.git` reads `https://host/repo.git`.

## `program` and `notInstalled`

```ts
function program(variable: string, fallback: string): { command: string; prefix: string[] }
function notInstalled(command: string, fallback: string, variable: string): string
```

`program` returns `fallback` or `variable`'s value (`.js`/`.mjs` runs with Node via `prefix`). `notInstalled` formats the missing-binary error.

## `hasControllingTerminal`

```ts
function hasControllingTerminal(): boolean
```

True when `/dev/tty` opens for reading; always `false` on Windows.
