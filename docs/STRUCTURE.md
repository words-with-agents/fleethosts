# Structure of the docs

Each page under `docs/content/` has one job and a budget. Keep a page to both when you edit it, and add a row here before you add a page.

## The reader

A developer, or the coding agent working for one, who is writing a Node CLI or script that runs a command on several machines. In the first hour they check that fleethosts fits (ES modules, Node 22.20, `ssh` that logs in without a prompt), make one call on a host they already reach, and read the result of each machine, so they can tell a dead machine from a failed command. In the first week they add Tailscale tags, timeouts and cancels, store the fleet between runs, test without a real host, and look up an option, a result field or the exact text of an error.

## Pages

Budget is the page's prose words, outside code blocks and tables. A quick start or a guide shows its first code within 160 words. A fact is stated on one page, and the other pages link to it. Output on a page is output of a real run.

Site total: at most 3,300 words of prose and tables. Code blocks and output are outside it. A new row or sentence takes the place of one that leaves.

The sidebar has three sections: Guide (`guide/`), Concepts (`concepts/`) and Reference (`reference/`). The header's "Guide" link opens the quick start.

| Page | Kind | Title | Budget | Holds |
| --- | --- | --- | --- | --- |
| `index.md` | home | Run a command on every machine you reach | 130 | The hero with its four slots (agent prompt, install, one example with two named hosts, its output); three cards to the hosts, exec and places guides under a heading without a count; the unreachable-machine contract in one line; two bullets of "use something else when". Tags are named in the lead sentence and shown nowhere on this page. |
| `guide/installation.md` | quick start | Quick start | 200 | The agent prompt, then requirements as numbers (Node 22.20, ES modules only, `ssh` on `PATH` with a key it can use without a prompt, `sh` and `base64` on each host, the Tailscale CLI for tags only), then three steps: install, write `fleet.mjs` for one named host, run it and compare the results. One sentence says an entry that reaches this machine is left out. |
| `guide/hosts.md` | guide | Run a command on your machines | 300 | The task end to end: the forms of a fleet entry in one table, check entries, resolve and run in one call, read the results, record the fleet and read it back, with `hosts.json` as a file. |
| `guide/exec.md` | guide | Run a command on this machine | 240 | `exec` with a real result, a timeout, a cancel by signal, one signal for a whole job, `git` without prompts, and a program named by an environment variable. |
| `guide/places.md` | guide | Give your program its folders | 165 | What a `Places` is, `standardPlaces` with its real values, a `Places` in a temporary folder, an installed copy, and naming another `ssh` or `tailscale`. |
| `guide/agents.md` | guide | Brief a coding agent and test without a host | 100 | The block for `AGENTS.md`, a fake ssh with the arguments it receives, a test with its result, and the Markdown copies in one sentence. |
| `concepts/targets.md` | concept | Targets | 325 | How entries become one run per machine: named hosts as written, tags expanded without this machine, which entry wins, the route check and why it needs the remote command, how a target that is this machine is left out, the two limits that explain a slow resolve. One flowchart. |
| `concepts/stopping.md` | concept | Timeouts and cancels | 230 | What a timeout, a cancel, Ctrl-C and `stopAll` stop: one table by case, for `exec`, for `runOnHosts` here and over ssh, with the cases where a child survives, and when a run returns while a daemon holds its output. |
| `reference/api.md` | reference | `fleethosts` | 280 | Every export of the main entry: signature, one line, link to its guide. Tables for the `resolveHosts` result, `ResolveOptions`, `FleetTarget`, `here`, the fields of `RunResult`, and every `RunResult` outcome with its literal `error`. Its first lines list the four entries of the package and link the other two reference pages. |
| `reference/exec.md` | reference | `fleethosts/exec` | 165 | Every export of the entry, with tables for `ExecOptions`, `ExecResult` and the options of `git`. |
| `reference/places.md` | reference | `fleethosts/places` and `fleethosts/hash` | 90 | The five places exports and `sha256`, with tables for the `Places` fields, the folder order, the environment variables and the paths of `placePaths`. |
| `reference/troubleshooting.md` | reference | Troubleshooting | 260 | Six entries, each under the literal message or the symptom as the reader sees it, then cause and fix. A message that states its own fix has no entry. |

## What the docs leave out

| Kind of fact | Why |
| --- | --- |
| How a result travels over ssh | The reader gets `exitCode`, `stderr` and `error` already cleaned. |
| The inside of opaque values and cache keys | A program stores `endpoint`, `route` and `cacheKey` and compares them. |
| Packaging and why an entry exists | It changes no call the reader writes. |
| Proof that lives in the test suite | It tells a contributor, and is in `AGENTS.md`. |
| The mechanics of a kill the reader cannot change | The concept page says what is stopped in each case. |
| Budgets and caps inside resolution that no option changes | Nothing to tune. The two limits a reader meets are on the Targets page. |
| Edge inputs the validator already answers | `fleetEntryProblem` returns the sentence, and it states its fix. |
| Field-by-field mapping from Tailscale's JSON | The field names say it. |
| Flags `git` and `ssh` get that change nothing the reader sees | The behaviours are stated; the argument lists are in the source. |
| Messages that state their own cause, outside `RunResult.error` | The message is the documentation. |
| Output of a run nobody made, such as a run with a `tag:` entry | A tag is shown as code without output until someone captures a run. |
