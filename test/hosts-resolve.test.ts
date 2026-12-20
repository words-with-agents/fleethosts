import { afterEach, expect, it, vi } from "vite-plus/test";
import * as ssh from "../src/hosts/ssh.ts";
import * as tailscale from "../src/hosts/tailscale.ts";
import { resolveHosts } from "../src/index.ts";
import { places } from "./places.ts";

afterEach(() => vi.restoreAllMocks());

it.each([
  { answers: ["100.64.0.1", "fd7a::1"], covered: true },
  { answers: ["fd7a::1"], covered: true },
  { answers: ["100.64.0.1"], covered: false },
  { answers: ["fd7a::1", "fd7a::2"], covered: false },
  { answers: ["100.64.0.1", "fd7a::1"], family: "inet", covered: false },
  { answers: ["100.64.0.1", "fd7a::1"], family: "inet6", covered: true },
  { answers: [], covered: false },
])(
  "shares the tag's target only when every $family address in $answers identifies one peer",
  async ({ answers, family, covered }) => {
    const peer = {
      host: "one",
      dns: "",
      online: true,
      tags: ["tag:build"],
      ips: ["100.64.0.1", "fd7a::1", "fd7a:0::1"],
    };
    vi.spyOn(tailscale, "tailnet").mockResolvedValue({
      magicDNS: false,
      peers: [peer, { ...peer, host: "two", tags: [], ips: ["100.64.0.1", "fd7a::2"] }],
    });
    vi.spyOn(ssh, "effectiveDestinations").mockImplementation(
      async (_, entries) =>
        new Map(
          [...entries].map((name) => [
            name,
            { name, user: "worker", port: "22", family: name === "alias" ? family : undefined },
          ]),
        ),
    );
    const { targets } = await resolveHosts(places(), ["alias", "tag:build"], {
      remoteCommand: "true",
      addresses: async () => answers,
    });
    expect(targets.map(({ host }) => host)).toEqual(covered ? ["alias"] : ["alias", "100.64.0.1"]);
  },
);
