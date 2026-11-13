import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "packs/*/test/**/*.test.ts"],
    environment: "node",
  },
});
