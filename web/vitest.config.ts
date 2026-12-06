import { defineConfig } from "vitest/config";

// Plain unit tests for framework-independent code in lib/. No DOM needed,
// the API client only uses fetch, which each test stubs.
export default defineConfig({
  test: {
    environment: "node",
    include: ["lib/**/*.test.ts"],
  },
});
