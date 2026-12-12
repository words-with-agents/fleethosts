export { type Places, standardPlaces } from "./places.ts";
export { fleetEntryProblem, hostProblem, isTag, tagProblem } from "./hosts/names.ts";
export { recordedHosts, recordHosts } from "./hosts/record.ts";
export {
  type CachedPeer,
  type FleetTarget,
  notInFleet,
  resolveHosts,
  type ResolveOptions,
  stableCacheKey,
} from "./hosts/resolve.ts";
export { runOnHosts, type RunResult } from "./hosts/run.ts";
export { shCommand, sshRoute, sshRun, type SshOnce } from "./hosts/ssh.ts";
export {
  fleetSuggestions,
  type Tailnet,
  tailnet,
  type TailscalePeer,
  tailscaleFallbacks,
  tailscaleStatus,
} from "./hosts/tailscale.ts";
