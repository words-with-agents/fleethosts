---
title: Introduction to fleethosts
description: fleethosts reaches machines over ssh and Tailscale from Node, with no runtime dependencies.
navigation.order: 1
navigation.title: Introduction
icon: i-lucide-book-open
---

fleethosts runs one command on many machines from a Node program. You list the machines as fleet entries, and fleethosts turns them into ssh targets, runs the command on each at once, and returns what every machine gave back.

```ts
const entries = ["vps", "me@100.64.0.7", "ssh://deploy@build.example.com:2222", "tag:servers"];
```

A fleet entry is a host, `user@host`, an IP address, an ssh_config alias, an `ssh://` URL, or a Tailscale `tag:`. A tag stands for every machine on your tailnet with that tag.

fleethosts has no runtime dependencies. It runs `ssh`, `tailscale`, `sh` and `node` from the machine, so your `~/.ssh/config` applies as it does in a shell.

## Three entries

| Import | What it holds |
| --- | --- |
| `fleethosts` | [Hosts](/guide/hosts): check entries, expand tags, run on each machine, record the fleet |
| `fleethosts/exec` | [Exec](/guide/exec): run a command to the end, with timeouts and cancels that stop what it started |
| `fleethosts/places` | [Places](/guide/places): your program's folders and the names it writes under |

Every function that reads or writes your program's files takes a `Places`. fleethosts names no program of its own: the files it writes and the environment variables it reads all take your program's name.

Start with [Installation](/guide/installation), or read the [API reference](/reference/api).
