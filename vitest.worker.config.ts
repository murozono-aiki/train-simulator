import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrationsPath = path.join(process.cwd(), "migrations");
      const migrations = await readD1Migrations(migrationsPath);

      return {
        config: true,
        miniflare: {
          compatibilityDate: "2026-12-30",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            TEST_MIGRATIONS: migrations,
            MAIL_MODE: "dev-log",
            MAIL_FROM: "noreply@sujimia.example",
            MAIL_PROVIDER_URL: "",
            APP_ORIGIN: "http://localhost:8787",
          },
        },
      };
    }),
  ],
  test: {
    include: ["tests/integration/**/*.test.ts"],
    setupFiles: ["./tests/integration/apply-migrations.ts"],
    testTimeout: 15000,
  },
});
