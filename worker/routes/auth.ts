import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { generateSecureToken, hashPassword, sha256Hex, verifyPassword } from "../crypto";
import { errorResponse, jsonResponse, type RuntimeEnv } from "../env";
import { sendEmail } from "../mail";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSession,
  getSessionUser,
  revokeSession,
} from "../session";
import {
  consumePasskeyChallenge,
  createPasskeyAuthenticationChallenge,
  createPasskeyRegistrationChallenge,
  deriveRpContext,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
} from "../webauthn";

const UNIFORM_AUTH_ERROR = "認証情報が正しくありません。";
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;

interface CredentialRow {
  id: string;
  type: "password" | "email_magic" | "passkey";
  label: string;
  created_at: string;
}

async function listUserCredentials(db: D1Database, userId: string) {
  const rows = await db
    .prepare(
      `SELECT id, type, label, created_at FROM auth_credentials WHERE user_id = ? ORDER BY created_at ASC`,
    )
    .bind(userId)
    .all<CredentialRow>();
  return rows.results.map((r) => ({
    id: r.id,
    type: r.type,
    label: r.label,
    createdAt: r.created_at,
  }));
}

function normalizeEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeUsername(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length < 2 || trimmed.length > 40) return null;
  return trimmed;
}

function extractClientDataChallenge(response: { response?: { clientDataJSON?: string } }): string | null {
  try {
    const b64url = response?.response?.clientDataJSON;
    if (!b64url) return null;
    const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(atob(padded)) as { challenge?: string };
    return typeof json.challenge === "string" ? json.challenge : null;
  } catch {
    return null;
  }
}

export async function handleAuthApi(
  request: Request,
  env: RuntimeEnv,
  url: URL,
): Promise<Response> {
  const db = env.DB;
  const path = url.pathname;
  const method = request.method;
  const nowIso = new Date().toISOString();

  // GET /api/auth/me
  if (path === "/api/auth/me" && method === "GET") {
    const user = await getSessionUser(db, request, nowIso);
    if (!user) {
      return jsonResponse({ user: null, credentials: [] });
    }
    const credentials = await listUserCredentials(db, user.id);
    return jsonResponse({ user, credentials });
  }

  // POST /api/auth/logout
  if (path === "/api/auth/logout" && method === "POST") {
    await revokeSession(db, request);
    return jsonResponse(
      { ok: true },
      200,
      { "Set-Cookie": buildClearSessionCookie(request.url) },
    );
  }

  // POST /api/auth/register/password
  if (path === "/api/auth/register/password" && method === "POST") {
    let body: { username?: string; email?: string; password?: string; displayName?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse("リクエストJSONの形式が不正です。", 400, "INVALID_JSON");
    }

    const username = normalizeUsername(body.username);
    const email = body.email ? normalizeEmail(body.email) : null;
    const password = typeof body.password === "string" ? body.password : "";

    if (!username && !email) {
      return errorResponse("ユーザー名またはメールアドレスを指定してください。", 400, "MISSING_IDENTIFIER");
    }
    if (body.email && !email) {
      return errorResponse("メールアドレスの形式が正しくありません。", 400, "INVALID_EMAIL");
    }
    if (password.length < 10) {
      return errorResponse("パスワードは10文字以上で設定してください。", 400, "WEAK_PASSWORD");
    }

    const dup = await db
      .prepare(
        `SELECT id FROM users WHERE (username IS NOT NULL AND username = ?) OR (email IS NOT NULL AND email = ?)`,
      )
      .bind(username ?? "", email ?? "")
      .first<{ id: string }>();

    if (dup) {
      return errorResponse("このアカウント識別子は既に登録されています。", 409, "ALREADY_EXISTS");
    }

    const userId = crypto.randomUUID();
    const displayName = (body.displayName ?? username ?? email?.split("@")[0] ?? "運転指令").trim().slice(0, 40);
    const pwHash = await hashPassword(password);

    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, display_name, username, email, email_verified, created_at, last_active_at, zero_routes_since)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .bind(userId, displayName, username, email, nowIso, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO auth_credentials (id, user_id, type, secret_hash, label, created_at)
           VALUES (?, ?, 'password', ?, 'パスワード認証', ?)`,
        )
        .bind(crypto.randomUUID(), userId, pwHash, nowIso),
    ]);

    const { token } = await createSession(db, userId, nowIso);
    const credentials = await listUserCredentials(db, userId);

    return jsonResponse(
      {
        user: { id: userId, displayName, username, email, emailVerified: false },
        credentials,
      },
      201,
      { "Set-Cookie": buildSessionCookie(request.url, token) },
    );
  }

  // POST /api/auth/login/password
  if (path === "/api/auth/login/password" && method === "POST") {
    let body: { identifier?: string; password?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const identifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!identifier || !password) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const row = await db
      .prepare(
        `SELECT u.id, u.display_name, u.username, u.email, u.email_verified, c.secret_hash
         FROM users u
         JOIN auth_credentials c ON c.user_id = u.id AND c.type = 'password'
         WHERE u.username = ? OR u.email = ?
         LIMIT 1`,
      )
      .bind(identifier, identifier.toLowerCase())
      .first<{
        id: string;
        display_name: string;
        username: string | null;
        email: string | null;
        email_verified: number;
        secret_hash: string | null;
      }>();

    if (!row || !row.secret_hash) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const ok = await verifyPassword(password, row.secret_hash);
    if (!ok) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const { token } = await createSession(db, row.id, nowIso);
    const credentials = await listUserCredentials(db, row.id);

    return jsonResponse(
      {
        user: {
          id: row.id,
          displayName: row.display_name,
          username: row.username,
          email: row.email,
          emailVerified: row.email_verified === 1,
        },
        credentials,
      },
      200,
      { "Set-Cookie": buildSessionCookie(request.url, token) },
    );
  }

  // POST /api/auth/magic-link/request
  if (path === "/api/auth/magic-link/request" && method === "POST") {
    let body: { email?: string; purpose?: "login" | "register" | "link" };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse("リクエストJSONの形式が不正です。", 400, "INVALID_JSON");
    }

    const email = normalizeEmail(body.email);
    if (!email) {
      return errorResponse("有効なメールアドレスを入力してください。", 400, "INVALID_EMAIL");
    }

    const sessionUser = await getSessionUser(db, request, nowIso);
    const purpose =
      body.purpose === "link" && sessionUser
        ? "link"
        : body.purpose === "register"
          ? "register"
          : "login";

    const rawToken = generateSecureToken(32);
    const tokenHash = await sha256Hex(rawToken);
    const expiresAt = new Date(Date.parse(nowIso) + MAGIC_LINK_TTL_MS).toISOString();

    await db
      .prepare(
        `INSERT INTO magic_links (id, user_id, email, token_hash, purpose, expires_at, consumed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        purpose === "link" ? sessionUser!.id : null,
        email,
        tokenHash,
        purpose,
        expiresAt,
        nowIso,
      )
      .run();

    const previewUrl = `${url.origin}/?magicToken=${encodeURIComponent(rawToken)}`;
    const mailResult = await sendEmail(env, {
      to: email,
      subject: "【スジミア】ログイン用マジックリンク",
      text: `以下のリンク（15分間有効・1回限り）からログインしてください:\n${previewUrl}`,
      previewUrl,
    });

    // 列挙攻撃防止のため常に一律 200（dev-log 時のみ開発確認用プレビュー情報を返却）
    return jsonResponse({
      ok: true,
      message: "入力されたメールアドレス宛に認証リンクを送信しました（15分間有効）。",
      ...(mailResult.mode === "dev-log"
        ? { devMagicToken: rawToken, devPreviewUrl: previewUrl }
        : {}),
    });
  }

  // POST /api/auth/magic-link/verify
  if (path === "/api/auth/magic-link/verify" && method === "POST") {
    let body: { token?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse("認証リンクの形式が不正です。", 400, "INVALID_TOKEN");
    }

    const rawToken = typeof body.token === "string" ? body.token.trim() : "";
    if (!rawToken) {
      return errorResponse("認証リンクが指定されていません。", 400, "INVALID_TOKEN");
    }

    const tokenHash = await sha256Hex(rawToken);
    const link = await db
      .prepare(
        `SELECT id, user_id, email, purpose, expires_at, consumed_at
         FROM magic_links
         WHERE token_hash = ?`,
      )
      .bind(tokenHash)
      .first<{
        id: string;
        user_id: string | null;
        email: string;
        purpose: "login" | "register" | "link";
        expires_at: string;
        consumed_at: string | null;
      }>();

    if (!link) {
      return errorResponse("認証リンクが無効です。再送信してください。", 400, "INVALID_MAGIC_LINK");
    }
    if (link.consumed_at !== null) {
      return errorResponse("この認証リンクは既に使用済みです。再送信してください。", 400, "MAGIC_LINK_CONSUMED");
    }
    if (Date.parse(link.expires_at) <= Date.parse(nowIso)) {
      return errorResponse("認証リンクの有効期限が切れています。再送信してください。", 400, "MAGIC_LINK_EXPIRED");
    }

    // 消費マーク（ワンタイム保証）
    await db
      .prepare(`UPDATE magic_links SET consumed_at = ? WHERE id = ?`)
      .bind(nowIso, link.id)
      .run();

    let targetUserId: string;

    if (link.purpose === "link" && link.user_id) {
      targetUserId = link.user_id;
      await db
        .prepare(`UPDATE users SET email = ?, email_verified = 1, last_active_at = ? WHERE id = ?`)
        .bind(link.email, nowIso, targetUserId)
        .run();
    } else {
      const existing = await db
        .prepare(`SELECT id FROM users WHERE email = ?`)
        .bind(link.email)
        .first<{ id: string }>();

      if (existing) {
        targetUserId = existing.id;
        await db
          .prepare(`UPDATE users SET email_verified = 1, last_active_at = ? WHERE id = ?`)
          .bind(nowIso, targetUserId)
          .run();
      } else {
        targetUserId = crypto.randomUUID();
        const displayName = link.email.split("@")[0].slice(0, 40) || "利用者";
        await db
          .prepare(
            `INSERT INTO users (id, display_name, username, email, email_verified, created_at, last_active_at, zero_routes_since)
             VALUES (?, ?, NULL, ?, 1, ?, ?, ?)`,
          )
          .bind(targetUserId, displayName, link.email, nowIso, nowIso, nowIso)
          .run();
      }
    }

    const hasEmailCred = await db
      .prepare(`SELECT id FROM auth_credentials WHERE user_id = ? AND type = 'email_magic'`)
      .bind(targetUserId)
      .first<{ id: string }>();

    if (!hasEmailCred) {
      await db
        .prepare(
          `INSERT INTO auth_credentials (id, user_id, type, label, created_at)
           VALUES (?, ?, 'email_magic', ?, ?)`,
        )
        .bind(crypto.randomUUID(), targetUserId, `メール認証 (${link.email})`, nowIso)
        .run();
    }

    const userRow = await db
      .prepare(`SELECT id, display_name, username, email, email_verified FROM users WHERE id = ?`)
      .bind(targetUserId)
      .first<{
        id: string;
        display_name: string;
        username: string | null;
        email: string | null;
        email_verified: number;
      }>();

    const { token } = await createSession(db, targetUserId, nowIso);
    const credentials = await listUserCredentials(db, targetUserId);

    return jsonResponse(
      {
        user: userRow
          ? {
              id: userRow.id,
              displayName: userRow.display_name,
              username: userRow.username,
              email: userRow.email,
              emailVerified: userRow.email_verified === 1,
            }
          : null,
        credentials,
      },
      200,
      { "Set-Cookie": buildSessionCookie(request.url, token) },
    );
  }

  // POST /api/auth/credentials/password — 既存アカウントにパスワード追加
  if (path === "/api/auth/credentials/password" && method === "POST") {
    const user = await getSessionUser(db, request, nowIso);
    if (!user) {
      return errorResponse("ログインが必要です。", 401, "UNAUTHORIZED");
    }

    let body: { password?: string; username?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse("リクエストJSONの形式が不正です。", 400, "INVALID_JSON");
    }

    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 10) {
      return errorResponse("パスワードは10文字以上で設定してください。", 400, "WEAK_PASSWORD");
    }

    const pwHash = await hashPassword(password);
    const existingPw = await db
      .prepare(`SELECT id FROM auth_credentials WHERE user_id = ? AND type = 'password'`)
      .bind(user.id)
      .first<{ id: string }>();

    if (existingPw) {
      await db
        .prepare(`UPDATE auth_credentials SET secret_hash = ? WHERE id = ?`)
        .bind(pwHash, existingPw.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO auth_credentials (id, user_id, type, secret_hash, label, created_at)
           VALUES (?, ?, 'password', ?, 'パスワード認証', ?)`,
        )
        .bind(crypto.randomUUID(), user.id, pwHash, nowIso)
        .run();
    }

    if (body.username && !user.username) {
      const uname = normalizeUsername(body.username);
      if (uname) {
        await db.prepare(`UPDATE users SET username = ? WHERE id = ?`).bind(uname, user.id).run();
      }
    }

    const credentials = await listUserCredentials(db, user.id);
    return jsonResponse({ ok: true, credentials });
  }

  // DELETE /api/auth/credentials/:id
  const credMatch = /^\/api\/auth\/credentials\/([^/]+)$/.exec(path);
  if (credMatch && method === "DELETE") {
    const user = await getSessionUser(db, request, nowIso);
    if (!user) {
      return errorResponse("ログインが必要です。", 401, "UNAUTHORIZED");
    }
    const credId = credMatch[1];
    const creds = await listUserCredentials(db, user.id);
    if (creds.length <= 1) {
      return errorResponse("最低1つの認証方式を残す必要があるため解除できません。", 400, "LAST_CREDENTIAL");
    }
    const del = await db
      .prepare(`DELETE FROM auth_credentials WHERE id = ? AND user_id = ?`)
      .bind(credId, user.id)
      .run();
    if ((del.meta?.changes ?? 0) === 0) {
      return errorResponse("指定された認証方式が見つかりません。", 404, "NOT_FOUND");
    }
    return jsonResponse({ ok: true, credentials: await listUserCredentials(db, user.id) });
  }

  // POST /api/auth/passkey/register/options
  if (path === "/api/auth/passkey/register/options" && method === "POST") {
    let body: { username?: string; displayName?: string } = {};
    try {
      body = (await request.json()) as typeof body;
    } catch {
      body = {};
    }

    const sessionUser = await getSessionUser(db, request, nowIso);
    const { rpID } = deriveRpContext(request.url, env.APP_ORIGIN);

    let excludeIds: string[] = [];
    let userHandle: string = crypto.randomUUID();
    let userName = normalizeUsername(body.username) ?? "sujimia-user";

    if (sessionUser) {
      userHandle = sessionUser.id;
      userName = sessionUser.username ?? sessionUser.email ?? sessionUser.displayName;
      const existing = await db
        .prepare(`SELECT credential_id FROM auth_credentials WHERE user_id = ? AND type = 'passkey'`)
        .bind(sessionUser.id)
        .all<{ credential_id: string | null }>();
      excludeIds = existing.results
        .map((r) => r.credential_id)
        .filter((v): v is string => typeof v === "string");
    }

    const options = await createPasskeyRegistrationChallenge(
      db,
      {
        userId: sessionUser?.id ?? null,
        userHandle,
        userName,
        rpID,
        excludeCredentialIds: excludeIds,
      },
      nowIso,
    );

    return jsonResponse({ options });
  }

  // POST /api/auth/passkey/register/verify
  if (path === "/api/auth/passkey/register/verify" && method === "POST") {
    let body: {
      response?: RegistrationResponseJSON;
      username?: string;
      displayName?: string;
      label?: string;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse("パスキー応答が不正です。", 400, "INVALID_JSON");
    }
    if (!body.response) {
      return errorResponse("パスキー応答が不足しています。", 400, "MISSING_RESPONSE");
    }

    const challenge = extractClientDataChallenge(body.response);
    if (!challenge) {
      return errorResponse("パスキーのチャレンジを読み取れませんでした。", 400, "INVALID_CHALLENGE");
    }

    const challengeRecord = await consumePasskeyChallenge(db, challenge, "register", nowIso);
    if (!challengeRecord) {
      return errorResponse("パスキー登録チャレンジが無効または期限切れです。", 400, "EXPIRED_CHALLENGE");
    }

    const { rpID, expectedOrigins } = deriveRpContext(request.url, env.APP_ORIGIN);
    let verified;
    try {
      verified = await verifyPasskeyRegistration({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigins,
        expectedRPID: rpID,
      });
    } catch (err) {
      return errorResponse(
        `パスキー検証に失敗しました（${err instanceof Error ? err.message : String(err)}）。`,
        400,
        "PASSKEY_VERIFY_FAILED",
      );
    }
    if (!verified.verified) {
      return errorResponse("パスキーの検証に失敗しました。", 400, "PASSKEY_VERIFY_FAILED");
    }

    const sessionUser = await getSessionUser(db, request, nowIso);
    let targetUserId = challengeRecord.userId ?? sessionUser?.id ?? null;

    if (!targetUserId) {
      const uname = normalizeUsername(body.username);
      const displayName = (body.displayName ?? uname ?? "パスキー利用者").trim().slice(0, 40);
      targetUserId = crypto.randomUUID();
      await db
        .prepare(
          `INSERT INTO users (id, display_name, username, email, email_verified, created_at, last_active_at, zero_routes_since)
           VALUES (?, ?, ?, NULL, 0, ?, ?, ?)`,
        )
        .bind(targetUserId, displayName, uname, nowIso, nowIso, nowIso)
        .run();
    }

    await db
      .prepare(
        `INSERT INTO auth_credentials (id, user_id, type, credential_id, public_key, counter, transports, label, created_at)
         VALUES (?, ?, 'passkey', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        targetUserId,
        verified.credentialId,
        verified.publicKeyBase64Url,
        verified.counter,
        JSON.stringify(verified.transports),
        (body.label ?? "パスキー").trim().slice(0, 40),
        nowIso,
      )
      .run();

    const userRow = await db
      .prepare(`SELECT id, display_name, username, email, email_verified FROM users WHERE id = ?`)
      .bind(targetUserId)
      .first<{
        id: string;
        display_name: string;
        username: string | null;
        email: string | null;
        email_verified: number;
      }>();

    const { token } = await createSession(db, targetUserId, nowIso);
    const credentials = await listUserCredentials(db, targetUserId);

    return jsonResponse(
      {
        user: userRow
          ? {
              id: userRow.id,
              displayName: userRow.display_name,
              username: userRow.username,
              email: userRow.email,
              emailVerified: userRow.email_verified === 1,
            }
          : null,
        credentials,
      },
      201,
      { "Set-Cookie": buildSessionCookie(request.url, token) },
    );
  }

  // POST /api/auth/passkey/login/options
  if (path === "/api/auth/passkey/login/options" && method === "POST") {
    const { rpID } = deriveRpContext(request.url, env.APP_ORIGIN);
    const options = await createPasskeyAuthenticationChallenge(db, rpID, undefined, nowIso);
    return jsonResponse({ options });
  }

  // POST /api/auth/passkey/login/verify
  if (path === "/api/auth/passkey/login/verify" && method === "POST") {
    let body: { response?: AuthenticationResponseJSON };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }
    if (!body.response) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const challenge = extractClientDataChallenge(body.response);
    if (!challenge) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const challengeRecord = await consumePasskeyChallenge(db, challenge, "login", nowIso);
    if (!challengeRecord) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const credRow = await db
      .prepare(
        `SELECT c.id, c.user_id, c.credential_id, c.public_key, c.counter, c.transports,
                u.display_name, u.username, u.email, u.email_verified
         FROM auth_credentials c
         JOIN users u ON u.id = c.user_id
         WHERE c.credential_id = ? AND c.type = 'passkey'`,
      )
      .bind(body.response.id)
      .first<{
        id: string;
        user_id: string;
        credential_id: string;
        public_key: string;
        counter: number;
        transports: string | null;
        display_name: string;
        username: string | null;
        email: string | null;
        email_verified: number;
      }>();

    if (!credRow) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    const { rpID, expectedOrigins } = deriveRpContext(request.url, env.APP_ORIGIN);
    let assertion;
    try {
      assertion = await verifyPasskeyAssertion({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigins,
        expectedRPID: rpID,
        credentialId: credRow.credential_id,
        publicKeyBase64Url: credRow.public_key,
        counter: credRow.counter,
        transports: credRow.transports
          ? (JSON.parse(credRow.transports) as AuthenticatorTransport[])
          : undefined,
      });
    } catch {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    if (!assertion.verified) {
      return errorResponse(UNIFORM_AUTH_ERROR, 401, "AUTH_FAILED");
    }

    await db
      .prepare(`UPDATE auth_credentials SET counter = ? WHERE id = ?`)
      .bind(assertion.authenticationInfo.newCounter, credRow.id)
      .run();

    const { token } = await createSession(db, credRow.user_id, nowIso);
    const credentials = await listUserCredentials(db, credRow.user_id);

    return jsonResponse(
      {
        user: {
          id: credRow.user_id,
          displayName: credRow.display_name,
          username: credRow.username,
          email: credRow.email,
          emailVerified: credRow.email_verified === 1,
        },
        credentials,
      },
      200,
      { "Set-Cookie": buildSessionCookie(request.url, token) },
    );
  }

  return errorResponse("指定された認証エンドポイントは存在しません。", 404, "NOT_FOUND");
}
