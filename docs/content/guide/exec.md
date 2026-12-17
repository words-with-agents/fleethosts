---
title: Run a command on this machine
description: Run local commands without throwing on non-zero exits, add timeouts and AbortSignal cancellation, run git without prompts, and resolve binaries.
navigation.order: 3
icon: i-lucide-terminal
---

`fleethosts/exec` runs local commands to completion. The hosts API builds on it, and you can use it alone.

## Run a command

`exec(command, args, options)` passes `args` with no shell unless `shell: true`. Non-zero exits and spawn failures never throw; check `code` and `spawnError`.

```ts [run.ts]
import { exec } from "fleethosts/exec";

const run = await exec("node", ["-v"]);
console.log(JSON.stringify(run, null, 2));
```

```json [Output]
{
  "code": 0,
  "stdout": "v24.21.0\n",
  "stderr": "",
  "timedOut": false,
  "truncated": false
}
```

## Set a timeout

Pass `timeoutMs` to bound runtime. `exec` resolves with `timedOut: true` once the command exits, even if a child holds output open.

```ts [timeout.ts]
import { exec } from "fleethosts/exec";

const run = await exec("sleep", ["30"], { timeoutMs: 500 });
console.log(JSON.stringify(run, null, 2));
```

```json [Output]
{
  "code": null,
  "stdout": "",
  "stderr": "",
  "timedOut": true,
  "truncated": false
}
```

## Cancel with a signal

Pass an `AbortSignal` in `signal`. On abort, `exec` kills the command and its children and rejects with `signal.reason`. An aborted signal rejects before spawning.

```ts [cancel.ts]
import { exec } from "fleethosts/exec";

const controller = new AbortController();
setTimeout(() => controller.abort(new Error("cancelled")), 5_000);

await exec("sh", ["-c", "make all"], { signal: controller.signal }).catch((error) => {
  console.error(error.message);
});
```

## Share one signal across a job

`withExecSignal(signal, work)` applies `signal` to every `exec` inside `work`. A call with its own `signal` stops when either aborts. Await `settled()` before removing files that unawaited commands use. Call `execSignal()` to read the job signal.

```ts [job.ts]
import { exec, withExecSignal } from "fleethosts/exec";

const controller = new AbortController();
await withExecSignal(controller.signal, async (settled) => {
  await Promise.allSettled([exec("sleep", ["5"]), exec("sleep", ["10"])]);
  await settled();
});
```

## Run git without prompts

`git(args, options)` sets `GIT_TERMINAL_PROMPT=0`, empties `GIT_ASKPASS` and `SSH_ASKPASS`, sets `LC_ALL=C` and removes `GIT_CONFIG`. HTTP(S) transfers under 1 KB/s for 60 s stop; other transports end at the timeout. Output is uncapped; timeout defaults to 120 s. Failures (non-zero exit, timeout or missing `git`) throw `GitError` unless `allowFail: true`.

```ts [git.ts]
import { git, gitOut } from "fleethosts/exec";

const branch = await gitOut(["rev-parse", "--abbrev-ref", "HEAD"], "/srv/app");
const { code } = await git(["diff", "--quiet"], { cwd: "/srv/app", allowFail: true });
```

## Override a binary

`program(variable, fallback)` resolves an optional override; `.js` or `.mjs` files run with Node. `notInstalled` formats the missing-binary error.

```ts [program.ts]
import { exec, notInstalled, program } from "fleethosts/exec";

const { command, prefix } = program("MYTOOL_RSYNC", "rsync");
const run = await exec(command, [...prefix, "-a", "src/", "backup/"]);
if (run.spawnError === "ENOENT") throw new Error(notInstalled(command, "rsync", "MYTOOL_RSYNC"));
```

## Next

- [Timeouts and cancels](/concepts/stopping), which processes stop in each case.
- [`fleethosts/exec`](/reference/exec), every option and field for `exec` and `git`.
