import { computeRouteExpiryIso, MAX_ROUTES_PER_USER } from "../../src/core/lifecycle";
import {
  serializeTnetJson,
  summarizeTnet,
  TNET_MAX_BYTES,
  TNET_MAX_COMPRESSED_BYTES,
  validateTnetDocument,
} from "../../src/core/tnet";
import { errorResponse, jsonResponse } from "../env";
import { getSessionUser } from "../session";

const GZIP_THRESHOLD_BYTES = 200 * 1024;
const GZ_PREFIX = "gz:";

function bytesToBase64Chunked(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    for (let j = 0; j < sub.length; j++) {
      binary += String.fromCharCode(sub[j]);
    }
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function encodePayloadForD1(payloadJson: string): Promise<{ stored: string; tooLarge: boolean }> {
  const rawBytes = new TextEncoder().encode(payloadJson);
  if (rawBytes.byteLength > TNET_MAX_BYTES) {
    return { stored: "", tooLarge: true };
  }
  if (rawBytes.byteLength <= GZIP_THRESHOLD_BYTES || typeof CompressionStream === "undefined") {
    return { stored: payloadJson, tooLarge: false };
  }
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const [buf] = await Promise.all([
    new Response(cs.readable).arrayBuffer(),
    (async () => {
      await writer.write(rawBytes as BufferSource);
      await writer.close();
    })(),
  ]);
  const gzBytes = new Uint8Array(buf);
  if (gzBytes.byteLength > TNET_MAX_COMPRESSED_BYTES) {
    return { stored: "", tooLarge: true };
  }
  return { stored: `${GZ_PREFIX}${bytesToBase64Chunked(gzBytes)}`, tooLarge: false };
}

async function decodePayloadFromD1(stored: string): Promise<string> {
  if (!stored.startsWith(GZ_PREFIX)) return stored;
  const gzBytes = base64ToBytes(stored.slice(GZ_PREFIX.length));
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const [buf] = await Promise.all([
    new Response(ds.readable).arrayBuffer(),
    (async () => {
      await writer.write(gzBytes as BufferSource);
      await writer.close();
    })(),
  ]);
  return new TextDecoder().decode(buf);
}

interface SavedRouteMetaRow {
  id: string;
  name: string;
  summary_json: string;
  created_at: string;
  updated_at: string;
  last_used_at: string;
  expires_at: string;
}

function mapMeta(row: SavedRouteMetaRow) {
  return {
    id: row.id,
    name: row.name,
    summary: JSON.parse(row.summary_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

export async function handleRoutesApi(
  request: Request,
  db: D1Database,
  url: URL,
): Promise<Response> {
  const nowIso = new Date().toISOString();
  const user = await getSessionUser(db, request, nowIso);
  if (!user) {
    return errorResponse("ログインが必要です。", 401, "UNAUTHORIZED");
  }

  const path = url.pathname;
  const method = request.method;

  // GET /api/routes — 一覧
  if (path === "/api/routes" && method === "GET") {
    const rows = await db
      .prepare(
        `SELECT id, name, summary_json, created_at, updated_at, last_used_at, expires_at
         FROM saved_routes
         WHERE user_id = ?
         ORDER BY updated_at DESC`,
      )
      .bind(user.id)
      .all<SavedRouteMetaRow>();

    return jsonResponse({
      routes: rows.results.map(mapMeta),
      count: rows.results.length,
      maxRoutes: MAX_ROUTES_PER_USER,
    });
  }

  // POST /api/routes — 新規保存または上書き
  if (path === "/api/routes" && method === "POST") {
    let body: { name?: string; document?: unknown; overwriteId?: string };
    try {
      body = (await request.json()) as { name?: string; document?: unknown; overwriteId?: string };
    } catch {
      return errorResponse("リクエストJSONの形式が不正です。", 400, "INVALID_JSON");
    }

    const parsed = validateTnetDocument(body.document);
    if (!parsed.ok) {
      return errorResponse(parsed.error, 400, parsed.code);
    }

    const doc = parsed.document;
    const routeName = (body.name ?? doc.name).trim().slice(0, 80);
    if (!routeName) {
      return errorResponse("路線名を入力してください。", 400, "MISSING_NAME");
    }

    const normalizedDoc = { ...doc, name: routeName, savedAt: nowIso };
    const payloadJson = serializeTnetJson(normalizedDoc);
    const encoded = await encodePayloadForD1(payloadJson);
    if (encoded.tooLarge) {
      return errorResponse("保存データが上限（非圧縮4MB / gzip後512KB）を超えています。", 413, "PAYLOAD_TOO_LARGE");
    }
    const storedPayload = encoded.stored;

    const summaryJson = JSON.stringify(summarizeTnet(normalizedDoc));
    const expiresAt = computeRouteExpiryIso(nowIso);

    if (body.overwriteId) {
      const existing = await db
        .prepare(`SELECT id FROM saved_routes WHERE id = ? AND user_id = ?`)
        .bind(body.overwriteId, user.id)
        .first<{ id: string }>();
      if (!existing) {
        return errorResponse("上書き対象の保存路線が見つかりません。", 404, "NOT_FOUND");
      }

      await db.batch([
        db
          .prepare(
            `UPDATE saved_routes
             SET name = ?, summary_json = ?, payload_json = ?, updated_at = ?, last_used_at = ?, expires_at = ?, expiry_notified_at = NULL
             WHERE id = ? AND user_id = ?`,
          )
          .bind(routeName, summaryJson, storedPayload, nowIso, nowIso, expiresAt, body.overwriteId, user.id),
        db
          .prepare(`UPDATE users SET zero_routes_since = NULL, last_active_at = ? WHERE id = ?`)
          .bind(nowIso, user.id),
      ]);

      return jsonResponse({
        id: body.overwriteId,
        name: routeName,
        summary: JSON.parse(summaryJson),
        updatedAt: nowIso,
        lastUsedAt: nowIso,
        expiresAt,
        overwritten: true,
      });
    }

    // 上限 10 件チェック
    const existingRows = await db
      .prepare(
        `SELECT id, name, summary_json, created_at, updated_at, last_used_at, expires_at
         FROM saved_routes
         WHERE user_id = ?
         ORDER BY last_used_at ASC`,
      )
      .bind(user.id)
      .all<SavedRouteMetaRow>();

    if (existingRows.results.length >= MAX_ROUTES_PER_USER) {
      return errorResponse(
        `保存上限（最大${MAX_ROUTES_PER_USER}路線）に達しています。既存の路線を上書きまたは削除してください。`,
        409,
        "ROUTE_LIMIT_REACHED",
        {
          maxRoutes: MAX_ROUTES_PER_USER,
          existingRoutes: existingRows.results.map(mapMeta),
        },
      );
    }

    const id = crypto.randomUUID();
    await db.batch([
      db
        .prepare(
          `INSERT INTO saved_routes
           (id, user_id, name, summary_json, payload_json, created_at, updated_at, last_used_at, expires_at, expiry_notified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .bind(id, user.id, routeName, summaryJson, storedPayload, nowIso, nowIso, nowIso, expiresAt),
      db
        .prepare(`UPDATE users SET zero_routes_since = NULL, last_active_at = ? WHERE id = ?`)
        .bind(nowIso, user.id),
    ]);

    return jsonResponse(
      {
        id,
        name: routeName,
        summary: JSON.parse(summaryJson),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastUsedAt: nowIso,
        expiresAt,
      },
      201,
    );
  }

  // GET /api/routes/:id — 読込（最終使用日 & 有効期限を更新）
  const routeIdMatch = /^\/api\/routes\/([^/]+)$/.exec(path);
  if (routeIdMatch && method === "GET") {
    const id = routeIdMatch[1];
    const row = await db
      .prepare(
        `SELECT id, name, summary_json, payload_json, created_at, updated_at, last_used_at, expires_at
         FROM saved_routes
         WHERE id = ? AND user_id = ?`,
      )
      .bind(id, user.id)
      .first<SavedRouteMetaRow & { payload_json: string }>();

    if (!row) {
      return errorResponse("指定された保存路線が見つかりません。", 404, "NOT_FOUND");
    }

    const newExpiresAt = computeRouteExpiryIso(nowIso);
    await db.batch([
      db
        .prepare(
          `UPDATE saved_routes
           SET last_used_at = ?, expires_at = ?, expiry_notified_at = NULL
           WHERE id = ? AND user_id = ?`,
        )
        .bind(nowIso, newExpiresAt, id, user.id),
      db.prepare(`UPDATE users SET last_active_at = ? WHERE id = ?`).bind(nowIso, user.id),
    ]);

    const decodedJson = await decodePayloadFromD1(row.payload_json);
    const parsedOut = validateTnetDocument(JSON.parse(decodedJson));
    return jsonResponse({
      ...mapMeta({ ...row, last_used_at: nowIso, expires_at: newExpiresAt }),
      document: parsedOut.ok ? parsedOut.document : JSON.parse(decodedJson),
    });
  }

  // DELETE /api/routes/:id — 削除
  if (routeIdMatch && method === "DELETE") {
    const id = routeIdMatch[1];
    const del = await db
      .prepare(`DELETE FROM saved_routes WHERE id = ? AND user_id = ?`)
      .bind(id, user.id)
      .run();

    if ((del.meta?.changes ?? 0) === 0) {
      return errorResponse("削除対象の保存路線が見つかりません。", 404, "NOT_FOUND");
    }

    const countRow = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM saved_routes WHERE user_id = ?`)
      .bind(user.id)
      .first<{ cnt: number }>();

    const remaining = Number(countRow?.cnt ?? 0);
    if (remaining === 0) {
      await db
        .prepare(`UPDATE users SET zero_routes_since = COALESCE(zero_routes_since, ?) WHERE id = ?`)
        .bind(nowIso, user.id)
        .run();
    }

    return jsonResponse({ deleted: true, remainingCount: remaining });
  }

  return errorResponse("指定されたエンドポイントは存在しません。", 404, "NOT_FOUND");
}
