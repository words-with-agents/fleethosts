---
title: Troubleshooting
description: Diagnose and fix the six fleethosts errors and missing-host symptoms whose messages do not state their own solution.
navigation.order: 4
icon: i-lucide-wrench
---

Causes and fixes for failures whose messages do not state the fix.

## `could not verify an SSH route to the Tailscale peer`

A `Host` block routes the peer through `ProxyCommand`, `ProxyJump` or another machine, or the 1,500 ms route budget expired.

Add the host as a named entry. The tag's error row disappears only when `ssh -G` shows the named entry reaches that peer directly. Through `ProxyJump`, the machine appears twice: once run and once with this error.

## `Permission denied (publickey)` or `Host key verification failed.`

fleethosts runs `ssh` with `BatchMode=yes`, so `ssh` never prompts and exits at once.

Load your key into an SSH agent, accept the host key once, and check:

```sh
ssh -o BatchMode=yes build-box true
```

## `no answer within <n> s`

The host did not answer before `timeoutMs`. SSH allows up to 10 s to connect, then ends a link that stays silent for 15 to 20 s, whatever `ServerAliveInterval` your `~/.ssh/config` sets. When a direct UNIX host name resolves quickly to several addresses, fleethosts gives the first address a 500 ms head start, then tries the others 150 ms apart. If all pending connections fail, it tries the next address immediately. SSH checks the host key on the first TCP connection. If OpenSSH reports a changed key before login, fleethosts tries the remaining addresses. If another address works, the command runs without a warning. If none works, you see the first warning after SSH finishes trying the other addresses.

You can try `ssh build-box true` by hand, but plain `ssh` stops at the old address if its key has changed. If the machine needs longer to answer, pass a larger `timeoutMs`.

## `<program>: could not decode the remote script with base64`

fleethosts sends the remote script in base64, and the host lacks a working `base64`.

Install `base64` on the host so `printf aGk= | base64 -d` succeeds.

## `recordedHosts` returns `undefined`

Another program wrote `hosts.json` with a different `places.config` or `places.state`, or the file is missing or malformed.

Pass the same `state` and `config` paths in both programs.

## A machine is missing from the results

The target reached this machine while `here` was not `false`, or a tag skipped a peer with no usable address.

Pass `{ here: false }` to run over `ssh` here, and check the `warnings` that `resolveHosts` returns.
