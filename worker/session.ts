import { generateSecureToken, sha256Hex } from "./crypto";

export const SESSION_COOKIE_NAME = "sujimia_session";
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days

export interface SessionUser {
  id: string;
  displayName: string;
  username: string | null;
  email: string | null;
  emailVerified: boolean;
  zeroRoutesSince: string | null;
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function buildSessionCookie(requestUrl: string, token: string): string {
  const isHttps = new URL(requestUrl).protocol === "https:";
  const secure = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}${secure}`;
}

export function buildClearSessionCookie(requestUrl: string): string {
  const isHttps = new URL(requestUrl).protocol === "https:";
  const secure = isHttps ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export async function createSession(
  db: D1Database,
  userId: string,
  nowIso = new Date().toISOString(),
): Promise<{ token: string; expiresAt: string }> {
  const token = generateSecureToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.parse(nowIso) + SESSION_MAX_AGE_SEC * 1000).toISOString();
  const id = crypto.randomUUID();

  await db
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(id, userId, tokenHash, expiresAt, nowIso)
    .run();

  await db
    .prepare(`UPDATE users SET last_active_at = ? WHERE id = ?`)
    .bind(nowIso, userId)
    .run();

  return { token, expiresAt };
}

export async function getSessionUser(
  db: D1Database,
  request: Request,
  nowIso = new Date().toISOString(),
): Promise<SessionUser | null> {
  const token = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);

  const row = await db
    .prepare(
      `SELECT u.id, u.display_name, u.username, u.email, u.email_verified, u.zero_routes_since, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<{
      id: string;
      display_name: string;
      username: string | null;
      email: string | null;
      email_verified: number;
      zero_routes_since: string | null;
      expires_at: string;
    }>();

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.parse(nowIso)) {
    await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
    return null;
  }

  return {
    id: row.id,
    displayName: row.display_name,
    username: row.username,
    email: row.email,
    emailVerified: row.email_verified === 1,
    zeroRoutesSince: row.zero_routes_since,
  };
}

export async function revokeSession(db: D1Database, request: Request): Promise<void> {
  const token = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
}
