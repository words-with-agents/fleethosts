---
title: Installation
description: Install fleethosts, give it your program's places, and run a first command on your machines.
navigation.order: 2
icon: i-lucide-download
---

```sh pm
pnpm add fleethosts
```

Requires Node 22.20 or later, and `ssh` on `PATH`. Tags also need the Tailscale CLI.

## First run

::steps
### Name your program

```ts
import { standardPlaces } from "fleethosts";

const places = standardPlaces("mytool");
```

### Check the entries

```ts
import { fleetEntryProblem } from "fleethosts";

const entries = ["vps", "tag:servers"];
const problems = entries.map(fleetEntryProblem).filter(Boolean);
```

### Run a command

```ts
import { resolveHosts, runOnHosts } from "fleethosts";

const runs = await runOnHosts(places, async (remoteCommand) =>
  (await resolveHosts(places, entries, { remoteCommand })).targets,
  ["uname", "-a"],
);
```

ssh runs in batch mode, so a host that asks for a password is unreachable. Load your key into an agent first.
::
