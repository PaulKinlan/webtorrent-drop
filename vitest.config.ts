import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The real module only exists inside workerd; tests run in Node with a tiny stub.
      "cloudflare:workers": fileURLToPath(
        new URL("./test/helpers/cloudflare-workers-stub.ts", import.meta.url).href,
      ),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
