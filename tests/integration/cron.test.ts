import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { addDaysIso } from "../../src/core/lifecycle";
import { runLifecycleMaintenance } from "../../worker/cron";

describe("Cron ライフサイクル削除バッチ（1年期限・90日0件削除・冪等性）", () => {
  const base = "2026-01-01T00:00:00.000Z";

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM saved_routes"),
      env.DB.prepare("DELETE FROM sessions"),
      env.DB.prepare("DELETE FROM magic_links"),
      env.DB.prepare("DELETE FROM auth_credentials"),
      env.DB.prepare("DELETE FROM users"),
    ]);
  });

  it("期限切れ路線削除・猶予通知・0件89日保持/90日完全削除が正確に動作する", async () => {
    // ユーザーA: 期限切れ路線1件 + 猶予通知対象1件（メール認証済み）
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, display_name, email, email_verified, created_at, last_active_at, zero_routes_since)
         VALUES ('u-a', 'UserA', 'a@example.com', 1, ?, ?, NULL)`,
      ).bind(base, base),
      env.DB.prepare(
        `INSERT INTO saved_routes (id, user_id, name, summary_json, payload_json, created_at, updated_at, last_used_at, expires_at, expiry_notified_at)
         VALUES ('r-expired', 'u-a', '期限切れ', '{}', '{}', ?, ?, ?, ?, NULL)`,
      ).bind(base, base, base, addDaysIso(base, 365)),
      env.DB.prepare(
        `INSERT INTO saved_routes (id, user_id, name, summary_json, payload_json, created_at, updated_at, last_used_at, expires_at, expiry_notified_at)
         VALUES ('r-grace', 'u-a', 'もうすぐ期限', '{}', '{}', ?, ?, ?, ?, NULL)`,
      ).bind(base, base, base, addDaysIso(base, 375)),
      // ユーザーB: 0件継続89日（保持）
      env.DB.prepare(
        `INSERT INTO users (id, display_name, created_at, last_active_at, zero_routes_since)
         VALUES ('u-b', 'UserB', ?, ?, ?)`,
      ).bind(base, base, addDaysIso(base, 276)),
      // ユーザーC: 0件継続90日（完全削除）
      env.DB.prepare(
        `INSERT INTO users (id, display_name, created_at, last_active_at, zero_routes_since)
         VALUES ('u-c', 'UserC', ?, ?, ?)`,
      ).bind(base, base, addDaysIso(base, 275)),
      env.DB.prepare(
        `INSERT INTO auth_credentials (id, user_id, type, label, created_at)
         VALUES ('c-c', 'u-c', 'password', 'pw', ?)`,
      ).bind(base),
    ]);

    const now = addDaysIso(base, 365);
    const res1 = await runLifecycleMaintenance(env.DB, env, now);
    expect(res1.deletedRoutes).toBe(1);
    expect(res1.notifiedRoutes).toBe(1);
    expect(res1.deletedUsers).toBe(1);

    const remainingRoutes = await env.DB.prepare(`SELECT id FROM saved_routes`).all<{ id: string }>();
    expect(remainingRoutes.results.map((r) => r.id)).toEqual(["r-grace"]);

    const remainingUsers = await env.DB.prepare(`SELECT id FROM users ORDER BY id`).all<{ id: string }>();
    expect(remainingUsers.results.map((u) => u.id)).toEqual(["u-a", "u-b"]);

    const deletedCred = await env.DB.prepare(`SELECT id FROM auth_credentials WHERE user_id = 'u-c'`).first();
    expect(deletedCred).toBeNull();

    // 冪等性チェック（2回目実行は何も重複削除・再通知しない）
    const res2 = await runLifecycleMaintenance(env.DB, env, now);
    expect(res2.deletedRoutes).toBe(0);
    expect(res2.notifiedRoutes).toBe(0);
    expect(res2.deletedUsers).toBe(0);
  });
});
