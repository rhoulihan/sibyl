import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Dates shown to the user are local; pin the zone so expected dates hold on any machine.
    env: { TZ: "UTC" },
    // Hook tests spawn dist/hook.js: build it from the current source before every run.
    globalSetup: ["tests/global-setup.ts"],
    // node:sqlite prints an ExperimentalWarning on first use; keep test output clean.
    execArgv: ["--disable-warning=ExperimentalWarning"],
  },
});
