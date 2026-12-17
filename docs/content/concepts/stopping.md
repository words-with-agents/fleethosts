---
title: Timeouts and cancels
description: See which processes stop on a timeout, AbortSignal cancel, Ctrl-C or stopAll across exec, local runs and SSH hosts.
navigation.order: 2
icon: i-lucide-circle-stop
---

Stopping kills descendants only when fleethosts isolated the process group or walks the tree.

| Case | Timeout or `stopAll` | Cancel or Ctrl-C |
| --- | --- | --- |
| `exec` default (macOS/Linux) | Direct child only | No forwarding |
| `exec` + `signal`, job signal or `shell` | Whole group | Whole group |
| `exec` + `keepTerminal: true` | Whole tree | Whole tree |
| `exec` on Windows | Whole tree (`taskkill /t`) | Whole tree (`taskkill /t`) |
| `runOnHosts` here | Whole group | Whole group |
| `runOnHosts` SSH (`setsid` or `perl`) | Whole group (`TERM`, `KILL` 2 s) | Whole group on drop |
| `runOnHosts` SSH (neither) | Direct command only | Direct command only |

## Process groups here

On macOS and Linux, `exec` starts a process group with a `signal`, job signal, `shell: true`, or unhonoured `keepTerminal`. Stopping sends `SIGKILL` to the group. `runOnHosts` also isolates its local command.

Plain `exec` stays in your group so `ssh` and `git` can prompt. Its timeout kills only the direct child; descendants survive.

With `keepTerminal: true`, the command keeps your group and terminal. Stopping walks the process table, sends `SIGSTOP`, then `SIGKILL`. On Linux this needs `/proc` for this PID namespace; otherwise it gets its own group and loses the terminal.

## Ctrl-C and `stopAll`

While a grouped or `keepTerminal` command runs, fleethosts catches `SIGINT`, `SIGTERM` and `SIGHUP`. Groups get the same signal; `keepTerminal` trees are frozen and killed. It then removes its listeners and re-signals itself. Plain `exec` gets no forwarding.

> [!WARNING]
> `stopAll()` uses the same rules: default `exec()` on macOS or Linux kills only the direct child.

```ts
import { stopAll } from "fleethosts/exec";

process.on("exit", stopAll);
```

## Over `ssh`

`runOnHosts` isolates remote commands with `setsid`, or `perl` when absent (on macOS). The script watches stdin; on disconnect or `timeoutMs`, it sends `SIGTERM`, then `SIGKILL` after two seconds. Commands trapping `SIGTERM` still stop. Without `setsid` or `perl`, only the command stops and children survive.

## Related

- [Run a command on this machine](/guide/exec)
- [Run a command on your machines](/guide/hosts#run-a-command)
- [`exec`](/reference/exec#exec)
