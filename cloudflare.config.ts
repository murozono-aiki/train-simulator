import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  worker: {
    name: "sujimia",
    entrypoint,
    compatibilityDate: "2026-12-30",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
    triggers: [triggers.scheduled({ schedule: "0 3 * * *" })],
    env: {
      DB: bindings.d1({
        name: isPreview ? "sujimia-db-preview" : "sujimia-db",
      }),
      APP_ORIGIN: bindings.text(
        isPreview ? "https://preview.sujimia.example" : "https://sujimia.example",
      ),
      MAIL_MODE: bindings.text("dev-log"),
      MAIL_FROM: bindings.text("noreply@sujimia.example"),
      MAIL_PROVIDER_URL: bindings.text(""),
    },
  },
}));
