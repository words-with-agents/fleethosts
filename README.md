<h1><img src=".github/assets/logo.svg" alt="" height="28"> fleethosts</h1>

<!-- automd:comark-badges packages=fleethosts -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=fleethosts&label=fleethosts&icon=npm)](https://www.npmjs.com/package/fleethosts)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=fleethosts&period=month&icon=npm)](https://www.npmjs.com/package/fleethosts)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Ffleethosts&workflow=ci.yml&icon=github)](https://github.com/words-with-agents/fleethosts/actions/workflows/ci.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=fleethosts.wordswithagents.com)](https://fleethosts.wordswithagents.com)

Reach machines over ssh and Tailscale: turn host names and Tailscale tags into targets, run a command on each, and record the fleet a program last saw. No runtime dependencies; it runs `ssh` and `tailscale` from the machine.

[Docs](https://fleethosts.wordswithagents.com) · [Installation](https://fleethosts.wordswithagents.com/guide/installation) · [Hosts](https://fleethosts.wordswithagents.com/guide/hosts) · [Exec](https://fleethosts.wordswithagents.com/guide/exec) · [Places](https://fleethosts.wordswithagents.com/guide/places) · [API](https://fleethosts.wordswithagents.com/reference/api) · [For agents](https://fleethosts.wordswithagents.com/guide/agents)

## Install

```sh
npm install fleethosts
```

Node.js 22.20 or later.

## `Places`

Every function that reads or writes a program's own files takes a `Places`: the program's name and its folders. `program` also names the environment variables the package reads, such as `MYTOOL_SSH` for another ssh command and `MYTOOL_TAILSCALE` for another Tailscale CLI.

```ts
import { envName, placePaths, standardPlaces } from "fleethosts/places";

// { program: "mytool", state: "~/.local/state/mytool", config: "~/.config/mytool" }
const places = standardPlaces("mytool");
placePaths(places).hosts(); // ~/.local/state/mytool/hosts.json
envName(places, "SSH"); // "MYTOOL_SSH"
```

## `fleethosts`

Check fleet entries, resolve them to targets, and run a command on each over ssh. A `tag:<name>` entry stands for every Tailscale machine with that tag.

```ts
import {
  fleetEntryProblem,
  recordedHosts,
  recordHosts,
  resolveHosts,
  runOnHosts,
} from "fleethosts";

const entries = ["vps", "me@100.64.0.7", "tag:servers"];
const problems = entries.map(fleetEntryProblem).filter(Boolean);
recordHosts(places, entries);

const runs = await runOnHosts(
  places,
  async (remoteCommand) =>
    (await resolveHosts(places, recordedHosts(places) ?? [], { remoteCommand })).targets,
  ["uname", "-a"],
);
for (const run of runs) console.log(run.host, run.exitCode, run.stdout);
```

## `fleethosts/exec`

Run a command to completion without throwing on a non-zero exit, keeping the end of its output. A timeout or an aborted signal stops the command and what it started.

```ts
import { exec, stopAll, withExecSignal } from "fleethosts/exec";

const run = await exec("git", ["status", "--short"], { timeoutMs: 10_000 });
console.log(run.code, run.stdout, run.timedOut);

// Every exec inside the callback stops when the signal aborts.
const controller = new AbortController();
await withExecSignal(controller.signal, async (settled) => {
  await exec("sleep", ["5"]).catch(() => {});
  await settled();
});
process.on("exit", stopAll);
```

## License

MIT
