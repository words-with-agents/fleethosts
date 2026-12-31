---
title: Run a command on your machines
description: Check fleet entries, resolve hosts and Tailscale tags, run one command on every machine, and record the fleet between runs.
navigation.order: 2
icon: i-lucide-server
---

Validate fleet entries, run one command across every target at once, and save the fleet for later runs.

## Before you start

Complete the [Quick start](/guide/installation) so you have a [`Places`](/guide/places) and working `ssh` access.

## Fleet entries

| Form | Example |
| --- | --- |
| Host name or `ssh_config` alias | `build-box` |
| User and host | `me@build.example.com` |
| IPv4 or IPv6 address (no brackets) | `100.64.0.7`, `fd7a:115c::7` |
| `ssh://[user@]host[:port]` (brackets for IPv6) | `ssh://deploy@build.example.com:2222`, `ssh://[fd7a::7]:22` |
| Tailscale tag (`tag:` + letter, then letters, digits or dashes) | `tag:servers` |

## Check entries

Call `fleetEntryProblem(entry)` on every entry before running. It returns a fix sentence or `undefined`. Any passing entry has no shell-splitting character and cannot be read by `ssh` as an option.

```ts [check.ts]
import { fleetEntryProblem } from "fleethosts";

const entries = ["build-box", "me@100.64.0.7", "tag:servers"];
const problems = entries.map(fleetEntryProblem).filter(Boolean);
```

Use `hostProblem` or `tagProblem` to check one kind, and `isTag` to tell them apart.

## Run a command

`runOnHosts` takes targets, or a function that returns them. It builds the remote command and calls your function with it, because `resolveHosts` needs that exact command. Targets run in parallel, returning a `RunResult` each in order. With `here: true`, this machine comes first and a target reaching it gives no result. Each argument in `argv` is single-quoted over `ssh` and sent to `sh -c` as base64, so `fish` and `tcsh` login shells run it unchanged. Stdin is empty. On this machine it runs directly from your home folder.

```ts [run.ts]
import { resolveHosts, runOnHosts, standardPlaces } from "fleethosts";

const places = standardPlaces("mytool");
const runs = await runOnHosts(
  places,
  async (remoteCommand) =>
    (await resolveHosts(places, ["build-box", "old-box"], { remoteCommand })).targets,
  ["uptime", "-p"],
  30_000,
  { here: false },
);
console.log(JSON.stringify(runs, null, 2));
```

```json [Output]
[
  {
    "host": "build-box",
    "reachable": true,
    "exitCode": 0,
    "stdout": "up 1 week, 5 days, 3 hours, 39 minutes\n",
    "stderr": ""
  },
  {
    "host": "old-box",
    "reachable": false,
    "stdout": "",
    "stderr": "",
    "error": "ssh: connect to host 127.0.0.1 port 22623: Connection refused"
  }
]
```

Read `exitCode` only when it is present. Otherwise `error` says why; see every outcome and the `here` option in [`fleethosts`](/reference/api#runonhosts).

## Record the fleet

`recordHosts(places, entries)` creates `places.state` if missing and atomically replaces `<state>/hosts.json`, unless it already holds those entries. `recordedHosts(places)` reads the entries back so a second program with the same `state` and `config` folders can reuse them.

```ts [record.ts]
import { recordedHosts, recordHosts, standardPlaces } from "fleethosts";

const places = standardPlaces("mytool");
recordHosts(places, ["vps", "tag:servers"]);
const entries = recordedHosts(places) ?? [];
```

The file holds version `1`, the SHA-256 of the resolved `places.config` path, and the entries:

```json [hosts.json]
{
  "version": 1,
  "profile": "3d23b9e639569929d9b0cdf13e2f03bcbd05601b8218b0b36895e8c71969d48b",
  "hosts": [
    "vps",
    "tag:servers"
  ]
}
```

`recordedHosts` returns `undefined` when the file is missing, malformed, or written for another `places.config`. An empty recorded fleet returns `[]`.

## Next

- [Targets](/concepts/targets), how named hosts, tags and route checks produce targets.
- [Timeouts and cancels](/concepts/stopping), what stops at `timeoutMs` here and over `ssh`.
- [`fleethosts`](/reference/api), every option, `here` mode and `RunResult` outcome.
