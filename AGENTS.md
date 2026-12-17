# fleethosts

fleethosts reaches machines: it checks fleet entries (hosts, `user@host`, `ssh://` URLs and Tailscale `tag:` entries), asks Tailscale for its peers, resolves entries to ssh targets (`resolveHosts`), runs a command on each (`runOnHosts`), and keeps the fleet a program last saw in `<state>/hosts.json` (`recordHosts`, `recordedHosts`). It also holds the process and naming layer other packages build on: `exec` and `places`. `docs/` is the docs site (fleethosts.wordswithagents.com), a separate Nuxt app on ViteHub Docs.

## Entries

- `fleethosts` (`src/index.ts`): the hosts API in `src/hosts/`.
- `fleethosts/exec` (`src/exec.ts`): `exec`, `withExecSignal`, `stopAll`, `git`, and `program`/`notInstalled` from `src/program.ts`.
- `fleethosts/places` (`src/places.ts`): `Places`, `standardPlaces`, `placePaths`, `envName`, `installedStateDir`.
- `fleethosts/hash` (`src/hash.ts`): `sha256`, with `node:crypto` loaded on first use.

`src/json.ts` is private: no entry exports it.

## Rules

- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration, redirect or deprecation period, and no comment, test or doc about what it used to be. Code that reads the user's installed framework version or another tool's current format is not compatibility code.
- Zero runtime dependencies. It runs `ssh`, `tailscale`, `sh` and `node` from the machine, and `test/package.test.ts` fails on any `dependencies` field.
- It names no program built on it. Every name it writes or reads under a program's name (`hosts.json`, `<PROGRAM>_SSH`, `<PROGRAM>_TAILSCALE`, temp folders) comes from the caller's `Places`. `test/package.test.ts` packs the package and fails when a packed file names one.
- A change to an exported name or signature is a breaking change: put `!` in the commit title and delete the old name.
- No test reaches a real host: `test/hosts-run.test.ts` stands a fake ssh in for it, and `test/tailscale.test.ts` fake Tailscale CLIs.
- `docs/` is a separate Nuxt app with its own style. The root lint and format skip it; its build and Vite Doctor check it.

## Easy to break

- The public API is the four entries in `vite.config.ts` (`pack.entry`). A new subpath needs an entry there and an `exports` entry in `package.json`; `test/package.test.ts` packs the package and loads every export from the build.
- `runOnHosts` reads its own `answered` and `exit` lines from ssh's stderr, behind a random word. A change to the remote script in `src/hosts/run.ts` must keep those lines and `stoppable`'s process group, or a host reads as unreachable or a stubborn command outlives the deadline. `test/hosts-run.test.ts` pins both.
- The remote script goes as base64 through `shCommand`, because fish and tcsh mangle quotes and newlines. Don't send it as plain text.
- The docs pages (`docs/content`) quote signatures, defaults and error messages from `src/`. A change to one changes those pages.
- `docs/STRUCTURE.md` lists every docs page with its kind, its word budget and what it holds. Read it before you add or move a page, and keep a fact on the one page that holds it.

## Quick checks

| Change                        | Command                                            |
| ----------------------------- | -------------------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts`              |
| Lint and format changed files | `vp check --fix <files>`                           |
| Lint, format and types        | `pnpm check`                                       |
| Package contents and exports  | `pnpm build && pnpm test run test/package.test.ts` |
| Everything before a PR        | `pnpm ready`                                       |
| Docs site                     | `pnpm --filter fleethosts-docs build`              |
| Vite Doctor, strict           | `pnpm check:doctor`                                |

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
