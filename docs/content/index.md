---
title: fleethosts
description: Run one command across SSH and Tailscale machines from Node, get one result per host, and tell unreachable machines from failed commands.
layout: home
seo.title: fleethosts · Run a command on every machine you reach
---

::fleethosts-hero
# Run a command on every machine you reach

Name hosts and Tailscale tags. fleethosts turns them into ssh targets, runs one command on all of them at once, and tells you what each machine gave back.

#agents
```text
Set up fleethosts to run a command across our machines using https://fleethosts.wordswithagents.com/guide/hosts
```

#humans
```sh pm
pnpm add fleethosts
```

#code
```ts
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
for (const run of runs) console.log(run.host, run.exitCode ?? run.error);
```

#output
```text
build-box 0
old-box ssh: connect to host 127.0.0.1 port 22623: Connection refused
```
::

## Guides

No runtime dependencies: fleethosts runs `ssh` and `tailscale` from the machine.

::card-group
:::card{title="Hosts" icon="i-lucide-server" to="/guide/hosts"}
Check entries, resolve targets, run on each machine, record the fleet.
:::

:::card{title="Exec" icon="i-lucide-terminal" to="/guide/exec"}
Run a command to the end, with timeouts and cancels.
:::

:::card{title="Places" icon="i-lucide-folder-tree" to="/guide/places"}
Your program's folders and the names it writes under.
:::
::

An unreachable machine gets `reachable: false`, an `error` and no `exitCode`, so it never reads as a failed command.

## Use something else when

- A host asks for a password or any prompt.
- You need file transfers, a persistent session or a terminal.
