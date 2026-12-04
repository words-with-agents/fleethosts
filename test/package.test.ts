// Needs `pnpm build` first: it checks the package as npm would publish it. fleethosts is a primitive
// other programs build on, so it names none of them and pulls in no package at run time.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const root = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const specifiers = Object.keys(pkg.exports as Record<string, unknown>)
  .filter((key) => key !== "./package.json")
  .map((key) => `${pkg.name as string}${key.slice(1)}`);

/** Programs built on fleethosts, and the earlier name of one of them. */
const PROGRAM_NAMES = /fleetrc|loadsheet|skillfleet/i;
/** The docs site's host, which the README links to; it names the domain, not a program. */
const DOCS_HOST = "fleethosts.loadsheet.dev";

describe("the packed package", () => {
  let unpacked: string;

  beforeAll(() => {
    unpacked = mkdtempSync(join(tmpdir(), "fleethosts-pack-"));
    // The tarball is found on disk: some npm versions print notices before --json output.
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", unpacked], {
      cwd: root,
      stdio: "ignore",
    });
    const [tarball] = readdirSync(unpacked).filter((name) => name.endsWith(".tgz"));
    execFileSync("tar", ["-xzf", join(unpacked, tarball!), "-C", unpacked]);
  });
  afterAll(() => rmSync(unpacked, { recursive: true, force: true }));

  it("holds the build", () => {
    const files = readdirSync(join(unpacked, "package"), { recursive: true }).map(String);
    expect(files).toEqual(expect.arrayContaining(["dist/index.mjs", "dist/index.d.mts"]));
  });

  it("names no program built on it", () => {
    const named = readdirSync(join(unpacked, "package"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .flatMap((entry) => {
        const file = join(entry.parentPath, entry.name);
        return readFileSync(file, "utf8")
          .split("\n")
          .flatMap((line, at) =>
            PROGRAM_NAMES.test(line.replaceAll(DOCS_HOST, ""))
              ? [`${relative(unpacked, file)}:${at + 1}: ${line.trim().slice(0, 160)}`]
              : [],
          );
      });
    expect(named).toEqual([]);
  });
});

it("has no runtime dependencies", () => {
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
    expect(pkg[field], field).toBeUndefined();
});

it("loads every export by self-reference", () => {
  // Node does the loading: Vite may not resolve a package's reference to itself.
  const code = `for (const s of ${JSON.stringify(specifiers)}) await import(s);`;
  execFileSync("node", ["--input-type=module", "-e", code], { cwd: root, stdio: "pipe" });
});

it("resolves the types of every export", () => {
  // The probe sits inside the package so `fleethosts/<sub>` resolves through its own exports.
  const dir = mkdtempSync(join(root, ".dist-test-"));
  try {
    const probe = specifiers.map(
      (s, i) => `import type * as M${i} from "${s}";\nexport type T${i} = typeof M${i};`,
    );
    writeFileSync(join(dir, "probe.ts"), probe.join("\n") + "\n");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "esnext",
          types: ["node"],
          typeRoots: [join(root, "node_modules/@types")],
        },
        files: ["probe.ts"],
      }),
    );
    execFileSync(join(root, "node_modules/.bin/tsrs"), ["--noEmit", "-p", dir], { stdio: "pipe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
