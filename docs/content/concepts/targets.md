---
title: Targets
description: See how fleethosts turns named hosts and Tailscale tags into verified SSH targets, deduplicates machines, and skips this host.
navigation.order: 1
icon: i-lucide-network
---

A target is one SSH destination for `runOnHosts`. `resolveHosts` ensures each machine runs once without silent redirects.

```mermaid
flowchart LR
  E["Fleet entries"] --> N["Named hosts"]
  E --> T["Tailscale tags"]
  T --> P["Online peers except this machine"]
  P --> R["Verify route with ssh -G and DNS"]
  N --> D["Deduplicate by endpoint"]
  R --> D
  D --> S["runOnHosts skips this machine"]
```

## Named hosts and tags

Named hosts stay as written. A `tag:` expands to every other tailnet machine with that tag, skipping `Self` and peers sharing its key. Tags ignore case.

Online peers use MagicDNS if on and route-verified, else a verified Tailscale IP. Offline peers get `offline: true` without route checks. When Tailscale fails, each tag becomes one target with `host` and `via` set to the tag and Tailscale's error.

## Which entry wins

Duplicate names get one target. Spellings `ssh -G` sends to the same machine, user and port share the first. A named host beats a tag when `ssh -G` and DNS confirm it reaches that peer alone. Between tags, the first wins. Distinct users or ports stay separate.

## The route check

`resolveHosts` runs `ssh -G` with `remoteCommand` and resolves the hostname via `addresses` or the OS resolver (split DNS included). `ssh_config` `Match` rules inspect the command, so `remoteCommand` is required.

Routes pass only when every resolved IP belongs to that peer. `ProxyCommand`, `ProxyJump` or a `Host` block pointing elsewhere fails with `could not verify an SSH route to the Tailscale peer`.

## This machine and limits

Unless `here` is `false`, `runOnHosts` creates `<tmpdir>/<program>-run-XXXXXX` for the run. Each host checks `[ -O <folder> ]` and `uname -n` against `hostname()`; matches are left out.

- **Tailscale:** once, capped at 10 s for tags or `min(1500, timeoutMs)` ms for `cached` hosts.
- **Route check:** `min(1500, timeoutMs)` ms total; `ssh -G` gets half, DNS gets the rest (at least half).

## Related

- [Run a command on your machines](/guide/hosts)
- [`resolveHosts`](/reference/api#resolvehosts)
- [Troubleshooting](/reference/troubleshooting)
