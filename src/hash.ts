// The hash programs built on fleethosts share, in its own entry so a caller that never hashes loads
// neither this nor the hosts code.

/** node:crypto, loaded on first use: a program's session hook can import this entry and never hash. */
const crypto = () => process.getBuiltinModule("node:crypto");

/** The SHA-256 of `data`, as lowercase hex. */
export const sha256 = (data: string | Uint8Array): string =>
  crypto().createHash("sha256").update(data).digest("hex");
