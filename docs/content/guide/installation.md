---
title: Quick start
description: Install fleethosts and run your first command on this machine and one remote SSH host in three steps.
navigation.order: 1
icon: i-lucide-download
---

Run one command on this machine and one remote host in three steps.

::callout{title="Ask your coding agent to set it up"}
```text
Set up fleethosts to run a command across our machines using https://fleethosts.wordswithagents.com/guide/hosts
```
::

## Before you start

- Node 22.20 or later (`>=22.20.0`), ES modules only (no CommonJS build).
- `ssh` on `PATH` with a key it can use without a prompt. fleethosts runs `ssh` with `BatchMode=yes`, so a host that prompts comes back unreachable, and `~/.ssh/config` applies as in a shell.
- `sh` and `base64` on each remote host.
- The Tailscale CLI, only when your entries include a `tag:`.

::steps
### Install

```sh pm
pnpm add fleethosts
```

### Write `fleet.mjs`

Replace `build-box` with a host your `ssh` reaches. `standardPlaces("mytool")` returns a [`Places`](/guide/places) with your program's name, `state` and `config` folders.

```js [fleet.mjs]
import { resolveHosts, runOnHosts, standardPlaces } from "fleethosts";

const places = standardPlaces("mytool");
const runs = await runOnHosts(
  places,
  async (remoteCommand) =>
    (await resolveHosts(places, ["build-box"], { remoteCommand })).targets,
  ["uname", "-n"],
);
console.log(runs);
```

### Run it

```sh
node fleet.mjs
```

You see this machine first, then the remote host:

```text
[
  {
    host: 'laptop',
    reachable: true,
    exitCode: 0,
    stdout: 'laptop\n',
    stderr: ''
  },
  {
    host: 'build-box',
    reachable: true,
    exitCode: 0,
    stdout: 'build-box\n',
    stderr: ''
  }
]
```

By default `runOnHosts` runs here too, and an entry that reaches this machine is left out of the results.
::

## Next

- [Run a command on your machines](/guide/hosts), check entries, read results and record the fleet.
- [Targets](/concepts/targets), how named hosts and Tailscale tags become targets.
- [`fleethosts`](/reference/api), every export, option and `RunResult` outcome.
