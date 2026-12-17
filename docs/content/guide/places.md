---
title: Give your program its folders
description: Give your program standard config and state folders with Places, isolate tests in a temp folder, and override ssh or tailscale.
navigation.order: 4
icon: i-lucide-folder-tree
---

A `Places` holds your program's name, `state` folder and `config` folder. Every function that reads or writes files takes `Places` first, so fleethosts never writes under its own name.

## Resolve standard folders

`standardPlaces(program)` (also exported from `fleethosts`) returns a frozen `Places` from XDG variables and platform defaults.

```ts [places.ts]
import { standardPlaces } from "fleethosts/places";

const places = standardPlaces("mytool");
console.log(JSON.stringify(places, null, 2));
```

```json [Output]
{
  "program": "mytool",
  "state": "/home/me/.local/state/mytool",
  "config": "/home/me/.config/mytool"
}
```

## Isolate tests in a temporary folder

`Places` is a plain object, so tests can point `state` and `config` at a temp folder.

```ts [test-places.ts]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Places } from "fleethosts/places";

const root = mkdtempSync(join(tmpdir(), "mytool-test-"));
const places: Places = {
  program: "mytool",
  state: join(root, "state"),
  config: join(root, "config"),
};
```

## Point at an installed copy

When a program installs as `<state>/app/cli.mjs`, pass `installedStateDir()` as the second argument.

```ts [installed.ts]
import { installedStateDir, standardPlaces } from "fleethosts/places";

const places = standardPlaces("mytool", installedStateDir());
```

## Override ssh or tailscale

Set `<PROGRAM>_SSH` or `<PROGRAM>_TAILSCALE` to run another binary. A `.js` or `.mjs` path runs with Node. Non-alphanumeric characters become `_`, so `desk+tools` reads `DESK_TOOLS_SSH`.

```sh
MYTOOL_SSH=./test/fake-ssh.mjs node fleet.mjs
```

## Next

- [`fleethosts/places` and `fleethosts/hash`](/reference/places), folder order, environment variables and `placePaths`.
- [Brief a coding agent and test without a host](/guide/agents), running `runOnHosts` with a fake `ssh`.
