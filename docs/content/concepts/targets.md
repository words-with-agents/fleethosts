---
title: Targets
description: See how fleethosts turns named hosts and Tailscale tags into verified SSH targets, deduplicates machines, and skips this host.
navigation.order: 1
icon: i-lucide-network
---

A target is one SSH destination for `runOnHosts`. `resolveHosts` turns entries into targets: named hosts as written, and each tag as its machines with verified routes.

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

Named hosts stay as written. A `tag:` expands to every tailnet machine with that tag except this machine. Tags ignore case.

An online peer gets its MagicDNS name when MagicDNS is on and its route passes, or a verified Tailscale IP. Offline peers get `offline: true` without route checks. When Tailscale fails, each tag becomes one target with `host` and `via` set to the tag, and `error` to Tailscale's message.

## Which entry wins

Duplicate names get one target. `ssh -G` checks case or trailing-dot variants and `cached` hosts. When a tag matches, it checks all names. Names with matching written and effective users and ports merge by endpoint, or by verified peer when a tag matches. A named host beats a tag when `ssh -G` and DNS confirm it reaches that peer alone. Between tags, the first wins.

## The route check

`resolveHosts` runs `ssh -G` with `remoteCommand` and resolves the hostname via `addresses` or the OS resolver (split DNS included). `ssh_config` `Match` rules inspect the command, so `remoteCommand` is required.

Routes pass only when every resolved IP belongs to that peer. `ProxyCommand`, `ProxyJump` or a `Host` block pointing elsewhere fails with `could not verify an SSH route to the Tailscale peer`.

## This machine and limits

Unless `here` is `false`, `runOnHosts` creates `<tmpdir>/<program>-run-XXXXXX` and removes it after. Each host checks `[ -O <folder> ]` and `uname -n` against `hostname()`; matches are left out.

- **Tailscale:** asked once: up to 10 s for tags, or `min(1500, timeoutMs)` ms when only `cached` hosts need it.
- **Route check:** `min(1500, timeoutMs)` ms total. Primary `ssh -G` probes and MagicDNS lookups run in parallel for up to half the budget. Fallback probes get up to half the budget. All probes and DNS lookups share the same deadline.

## Related

- [Run a command on your machines](/guide/hosts)
- [`resolveHosts`](/reference/api#resolvehosts)
- [Troubleshooting](/reference/troubleshooting)
