import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  accountId: "e4638c6078dca161e615197c77428c8a",
  worker: {
    name: "sujimia",
    entrypoint,
    compatibilityDate: "2026-12-30",
    compatibilityFlags: ["nodejs_compat"],
    domains: isPreview ? undefined : ["sujimia.riyoddoo.com"],
    previewUrls: true,
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
    triggers: isPreview ? [] : [triggers.scheduled({ schedule: "0 3 * * *" })],
    env: {
      DB: bindings.d1({
        id: isPreview
          ? "2b5caf51-c1be-47c8-97f0-8976e457372a"
          : "41c9afda-b432-4256-8cf8-b22b77037f6a",
        name: isPreview ? "sujimia-db-preview" : "sujimia-db",
      }),
      APP_ORIGIN: bindings.text("https://sujimia.riyoddoo.com"),
      MAIL_MODE: bindings.text("dev-log"),
      MAIL_FROM: bindings.text("noreply@riyoddoo.com"),
      MAIL_PROVIDER_URL: bindings.text(""),
    },
  },
}));
