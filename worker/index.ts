import pkg from "../package.json";
import { runLifecycleMaintenance } from "./cron";
import { errorResponse, jsonResponse, type RuntimeEnv } from "./env";
import { handleAuthApi } from "./routes/auth";
import { handleRoutesApi } from "./routes/routes";

export default {
  async fetch(request: Request, env: RuntimeEnv, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/health") {
        return jsonResponse({ ok: true, service: "sujimia", version: pkg.version });
      }
      if (url.pathname.startsWith("/api/auth/")) {
        return await handleAuthApi(request, env, url);
      }
      if (url.pathname === "/api/routes" || url.pathname.startsWith("/api/routes/")) {
        return await handleRoutesApi(request, env.DB, url);
      }
      if (url.pathname.startsWith("/api/")) {
        return errorResponse("APIエンドポイントが見つかりません。", 404, "NOT_FOUND");
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "worker_unhandled_error",
          method: request.method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return errorResponse("サーバー内部エラーが発生しました。", 500, "INTERNAL_ERROR");
    }
  },

  async scheduled(
    controller: ScheduledController,
    env: RuntimeEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const nowIso = new Date(controller.scheduledTime || Date.now()).toISOString();
    ctx.waitUntil(
      runLifecycleMaintenance(env.DB, env, nowIso)
        .then((result) => {
          console.log(
            JSON.stringify({
              event: "lifecycle_cron_completed",
              cron: controller.cron,
              nowIso,
              ...result,
            }),
          );
        })
        .catch((err) => {
          console.error(
            JSON.stringify({
              event: "lifecycle_cron_failed",
              cron: controller.cron,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
    );
  },
} satisfies ExportedHandler<RuntimeEnv>;
