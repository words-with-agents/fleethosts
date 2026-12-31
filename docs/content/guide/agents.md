---
title: Brief a coding agent and test without a host
description: Brief coding agents on your fleet layout, test runOnHosts without a real host using a fake ssh script, and fetch Markdown docs.
navigation.order: 5
icon: i-lucide-bot
---

Add this block to `AGENTS.md` so agents know the fleet path, failure shape, and offline test setup.

```md [AGENTS.md]
## Machines

- The fleet is in `~/.local/state/mytool/hosts.json` (`recordHosts`, `recordedHosts` from fleethosts).
- `runOnHosts` returns one result per machine. Read `exitCode` only when it is there: a machine that
  didn't answer has `reachable: false` and an `error`, not a failed exit code.
- Tests never reach a real host. `MYTOOL_SSH` and `MYTOOL_TAILSCALE` name fake CLIs; a `.mjs` file
  runs with Node.
```

## Test without a host

Point `MYTOOL_SSH` at a fake script; fleethosts passes `-o Compression=yes -o BatchMode=yes -o ConnectTimeout=<n> -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -- <host> <cmd>`.

```js [test/fake-ssh.mjs]
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
while (args[0] === "-o") args.splice(0, 2);
if (args[0] === "--") args.shift();
const [, command] = args;
process.exit(spawnSync("sh", ["-c", command], { stdio: "inherit" }).status ?? 1);
```

Run with a temp `Places`:

```ts [test/fleet.test.ts]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnHosts } from "fleethosts";

const root = mkdtempSync(join(tmpdir(), "mytool-test-"));
const places = { program: "mytool", state: join(root, "state"), config: join(root, "config") };
process.env.MYTOOL_SSH = new URL("./fake-ssh.mjs", import.meta.url).pathname;

const runs = await runOnHosts(places, [{ host: "build-box" }], ["echo", "hi"], 5_000, { here: false });
console.log(JSON.stringify(runs, null, 2));
```

```json [Output]
[
  {
    "host": "build-box",
    "reachable": true,
    "exitCode": 0,
    "stdout": "hi\n",
    "stderr": ""
  }
]
```

Markdown copies sit at `/raw/<page>.md`; the index is `/llms.txt`.

## Next

- [Give your program its folders](/guide/places), temp `Places`.
- [`fleethosts`](/reference/api), `RunResult` outcomes.
