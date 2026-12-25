import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/cloudflare/**/*.cf.ts"],
    testTimeout: 45_000,
    hookTimeout: 45_000,
  },
});
