# fleethosts

fleethosts reaches machines: it checks fleet entries (hosts, `user@host`, `ssh://` URLs and Tailscale `tag:` entries), asks Tailscale for its peers, resolves entries to ssh targets (`resolveHosts`), runs a command on each (`runOnHosts`), and keeps the fleet a program last saw in `<state>/hosts.json` (`recordHosts`, `recordedHosts`). It also holds the process and naming layer other packages build on: `exec` and `places`.

## Entries

- `fleethosts` (`src/index.ts`): the hosts API in `src/hosts/`.
- `fleethosts/exec` (`src/exec.ts`): `exec`, `withExecSignal`, `stopAll`, `git`, and `program`/`notInstalled` from `src/program.ts`.
- `fleethosts/places` (`src/places.ts`): `Places`, `standardPlaces`, `placePaths`, `envName`, `installedStateDir`.

`src/json.ts` is private: no entry exports it. A new subpath export needs `exports` in `package.json` and `entry` in `tsdown.config.ts`; `test/package.test.ts` loads every export from the build.

## Rules

- Zero runtime dependencies. It runs `ssh`, `tailscale`, `sh` and `node` from the machine, and `test/package.test.ts` fails on any `dependencies` field.
- It names no program built on it. Every name it writes or reads under a program's name (`hosts.json`, `<PROGRAM>_SSH`, `<PROGRAM>_TAILSCALE`, temp folders) comes from the caller's `Places`. `test/package.test.ts` packs the package and fails when a packed file names one.
- Callers moved here from another package by changing only import paths, so keep exported names and signatures stable; a change to one is a breaking change.
- No test reaches a real host: `test/hosts-run.test.ts` stands a fake ssh in for it, and `test/tailscale.test.ts` fake Tailscale CLIs.

## Quick checks

| Change                        | Command                                            |
| ----------------------------- | -------------------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts`              |
| Lint and format changed files | `vp check --fix <files>`                           |
| Lint, format and types        | `pnpm check`                                       |
| Package contents and exports  | `pnpm build && pnpm test run test/package.test.ts` |
| Everything before a PR        | `pnpm ready`                                       |

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
