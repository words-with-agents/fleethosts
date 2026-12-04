// ESM with types, one entry per subpath export, and publint on the result. One file per source
// module, so a bundler that takes one function from an entry loads only the modules it needs.
import { defineConfig, type UserConfig } from "tsdown";

const config: UserConfig = defineConfig({
  entry: {
    index: "src/index.ts",
    exec: "src/exec.ts",
    places: "src/places.ts",
  },
  unbundle: true,
  platform: "node",
  format: ["esm"],
  fixedExtension: true,
  dts: true,
  clean: true,
  publint: true,
});

export default config;
