import { describe, expect, it } from "vite-plus/test";
import { fleetEntryProblem, hostProblem, isTag, tagProblem } from "../src/index.ts";

describe("hostProblem", () => {
  it.each([
    "vps",
    "_alias",
    "box.tailnet.ts.net",
    "deploy@prod-01.example.com",
    "100.64.0.5",
    "127.0.0.1",
    "::",
    "::1",
    "::ffff:192.0.2.128",
    "fd7a:115c:a1e0::1",
    "fe80::1%eth0",
    "root@::1",
    "root@fd7a:115c:a1e0::1",
    "root@fe80::1%eth0.1",
    "ssh://box",
    "ssh://deploy@box.example.com:2222",
    "ssh://[::1]:22",
    "ssh://admin@[fe80::1%eth0]:2200",
  ])("accepts valid ssh target %s", (target) => {
    expect(hostProblem(target)).toBeUndefined();
  });

  it("rejects targets starting with '-' as ssh options", () => {
    expect(hostProblem("-oProxyCommand=id")).toMatch(/starts with "-"/);
    expect(hostProblem("--")).toMatch(/starts with "-"/);
  });

  it("tells callers to use ssh:// when a bare host carries a port", () => {
    expect(hostProblem("box.example.com:2222")).toBe(
      '"box.example.com:2222" has a port; write it as ssh://box.example.com:2222',
    );
    expect(hostProblem("deploy@box:22")).toBe(
      '"deploy@box:22" has a port; write it as ssh://deploy@box:22',
    );
  });

  it.each([
    "",
    "@host",
    "user@",
    "host name",
    "box;whoami",
    "user@host/path",
    "g::1",
    "1234::xyz",
    "fe80::1%",
    "fe80::1%eth0/bad",
    "ssh://",
    "ssh://::1:22",
    "ssh://box:22/path",
    "ssh://box:123456",
    "ssh://-oProxyCommand=id",
  ])("rejects invalid host %j", (target) => {
    expect(hostProblem(target)).toMatch(/is not a host name/);
  });

  it("rejects long colon-heavy invalid hosts in linear time", () => {
    const inputs = [`${":".repeat(20_000)}!`, `user@${"a:".repeat(10_000)}!`];
    const start = performance.now();
    for (const input of inputs) {
      expect(hostProblem(input)).toMatch(/is not a host name/);
    }
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("tagProblem and fleetEntryProblem", () => {
  it("recognizes valid Tailscale tags and rejects malformed ones", () => {
    expect(isTag("tag:servers")).toBe(true);
    expect(isTag("servers")).toBe(false);

    expect(tagProblem("tag:servers")).toBeUndefined();
    expect(tagProblem("tag:prod-web-1")).toBeUndefined();

    for (const bad of ["tag:", "tag:123", "tag:-web", "tag:prod_web", "tag:a b"]) {
      expect(tagProblem(bad)).toMatch(/not a Tailscale tag/);
    }
  });

  it("routes tag entries to tagProblem and host entries to hostProblem", () => {
    expect(fleetEntryProblem("tag:servers")).toBeUndefined();
    expect(fleetEntryProblem("tag:123")).toMatch(/not a Tailscale tag/);
    expect(fleetEntryProblem("-oProxyCommand=id")).toMatch(/starts with "-"/);
    expect(fleetEntryProblem("box:2222")).toMatch(/write it as ssh:\/\/box:2222/);
    expect(fleetEntryProblem("deploy@box")).toBeUndefined();
  });
});
