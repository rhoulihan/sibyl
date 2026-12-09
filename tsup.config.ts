import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/bin/server.ts", "src/bin/hook.ts"],
  outDir: "dist",
  // Start from an empty dist/, so it holds exactly the two bundles the plugin runs.
  clean: true,
  format: "esm",
  platform: "node",
  target: "node22",
  bundle: true,
  splitting: false,
  noExternal: [/.*/],
  external: ["node:sqlite"],
  // tsup strips `node:` by default, but `node:sqlite` only resolves with the prefix.
  removeNodeProtocol: false,
  banner: { js: "#!/usr/bin/env node" },
});
