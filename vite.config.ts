import { defineConfig, type UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
  // ESM with types, one entry per subpath export, and publint on the result. One file per source
  // module, so a bundler that takes one function from an entry loads only the modules it needs.
  pack: {
    entry: {
      index: "src/index.ts",
      exec: "src/exec.ts",
      places: "src/places.ts",
      hash: "src/hash.ts",
      capacity: "src/capacity.ts",
    },
    unbundle: true,
    platform: "node",
    format: ["esm"],
    fixedExtension: true,
    dts: true,
    clean: true,
    publint: true,
  },
  test: {
    include: ["test/**/*.test.ts"],
    // The ssh tests wait on real processes: a fake ssh, its dropped connection, a stubborn command.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
  },
  staged: {
    "*": "vp check --fix",
  },
  // docs/ is a Nuxt app with its own style, checked by its build and Vite Doctor.
  fmt: { ignorePatterns: ["**/dist/**", "docs/**"] },
  lint: {
    ignorePatterns: ["**/dist/**", "docs/**"],
    options: { typeAware: true, typeCheck: false },
    overrides: [
      {
        files: ["src/**"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-condition": "error",
        },
      },
    ],
  },
});

export default config;
