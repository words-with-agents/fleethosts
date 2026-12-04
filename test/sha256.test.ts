import { describe, expect, it } from "vite-plus/test";
import { sha256 } from "../src/hash.ts";

describe("sha256", () => {
  it("hashes text and bytes to the same lowercase hex", () => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(sha256("abc")).toBe(abc);
    expect(sha256(new TextEncoder().encode("abc"))).toBe(abc);
  });
});
