import {
  isRouteExpired,
  shouldDeleteInactiveUser,
  shouldNotifyRouteExpiry,
} from "../src/core/lifecycle";
import type { RuntimeEnv } from "./env";
import { sendEmail } from "./mail";

export interface LifecycleMaintenanceResult {
  notifiedRoutes: number;
  deletedRoutes: number;
  markedZeroRouteUsers: number;
  deletedUsers: number;
  purgedTokens: number;
}

/**
 * 保存期限切れ路線削除（最終使用から1年）・14日前猶予通知・
 * 保存路線0件90日継続ユーザーの完全削除・失効トークン清掃を冪等に実行する。
 */
export async function runLifecycleMaintenance(
  db: D1Database,
  env: RuntimeEnv,
  nowIso = new Date().toISOString(),
): Promise<LifecycleMaintenanceResult> {
  let notifiedRoutes = 0;
  let deletedRoutes = 0;
  let markedZeroRouteUsers = 0;
  let deletedUsers = 0;
  let purgedTokens = 0;

  // 1) 期限切れ保存路線削除 & 14日前猶予通知
  const routeRows = await db
    .prepare(
      `SELECT r.id, r.user_id, r.name, r.expires_at, r.expiry_notified_at, u.email, u.email_verified
       FROM saved_routes r
       JOIN users u ON u.id = r.user_id`,
    )
    .all<{
      id: string;
      user_id: string;
      name: string;
      expires_at: string;
      expiry_notified_at: string | null;
      email: string | null;
      email_verified: number;
    }>();

  for (const row of routeRows.results) {
    if (isRouteExpired(row.expires_at, nowIso)) {
      const del = await db.prepare(`DELETE FROM saved_routes WHERE id = ?`).bind(row.id).run();
      if ((del.meta?.changes ?? 0) > 0) deletedRoutes++;
      continue;
    }

    if (
      row.email &&
      row.email_verified === 1 &&
      shouldNotifyRouteExpiry(row.expires_at, row.expiry_notified_at, nowIso)
    ) {
      await sendEmail(env, {
        to: row.email,
        subject: `【スジミア】保存路線「${row.name}」の有効期限が近づいています`,
        text: `保存路線「${row.name}」は ${row.expires_at.slice(0, 10)} に有効期限（最終使用から1年）を迎えます。保持を継続するにはログインして対象路線を開いてください。`,
      });
      await db
        .prepare(`UPDATE saved_routes SET expiry_notified_at = ? WHERE id = ?`)
        .bind(nowIso, row.id)
        .run();
      notifiedRoutes++;
    }
  }

  // 2) 全ユーザーの保存件数確認 & 0件開始日時記録 / 90日経過ユーザー完全削除
  const users = await db
    .prepare(
      `SELECT u.id, u.zero_routes_since, COUNT(r.id) AS route_count
       FROM users u
       LEFT JOIN saved_routes r ON r.user_id = u.id
       GROUP BY u.id`,
    )
    .all<{
      id: string;
      zero_routes_since: string | null;
      route_count: number;
    }>();

  for (const u of users.results) {
    const count = Number(u.route_count);
    if (count > 0) {
      if (u.zero_routes_since !== null) {
        await db
          .prepare(`UPDATE users SET zero_routes_since = NULL WHERE id = ?`)
          .bind(u.id)
          .run();
      }
      continue;
    }

    if (u.zero_routes_since === null) {
      await db
        .prepare(`UPDATE users SET zero_routes_since = ? WHERE id = ?`)
        .bind(nowIso, u.id)
        .run();
      markedZeroRouteUsers++;
      continue;
    }

    if (shouldDeleteInactiveUser(count, u.zero_routes_since, nowIso)) {
      // D1 外部キー無効環境にも備えて子レコードを明示削除してからユーザーを削除（完全削除・冪等）
      await db.batch([
        db.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(u.id),
        db.prepare(`DELETE FROM magic_links WHERE user_id = ?`).bind(u.id),
        db.prepare(`DELETE FROM webauthn_challenges WHERE user_id = ?`).bind(u.id),
        db.prepare(`DELETE FROM auth_credentials WHERE user_id = ?`).bind(u.id),
        db.prepare(`DELETE FROM saved_routes WHERE user_id = ?`).bind(u.id),
        db.prepare(`DELETE FROM users WHERE id = ?`).bind(u.id),
      ]);
      deletedUsers++;
    }
  }

  // 3) 期限切れ一時トークン・セッション清掃
  const [sDel, mDel, cDel] = await db.batch([
    db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).bind(nowIso),
    db.prepare(`DELETE FROM magic_links WHERE expires_at <= ?`).bind(nowIso),
    db.prepare(`DELETE FROM webauthn_challenges WHERE expires_at <= ?`).bind(nowIso),
  ]);
  purgedTokens =
    (sDel.meta?.changes ?? 0) + (mDel.meta?.changes ?? 0) + (cDel.meta?.changes ?? 0);

  return {
    notifiedRoutes,
    deletedRoutes,
    markedZeroRouteUsers,
    deletedUsers,
    purgedTokens,
  };
}
