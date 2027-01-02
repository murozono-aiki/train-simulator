import type { TnetDocument, TnetSummary } from "../core/types";

export interface AuthUser {
  id: string;
  displayName: string;
  username: string | null;
  email: string | null;
  emailVerified: boolean;
}

export interface AuthCredentialMeta {
  id: string;
  type: "password" | "email_magic" | "passkey";
  label: string;
  createdAt: string;
}

export interface SavedRouteMeta {
  id: string;
  name: string;
  summary: TnetSummary;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
  raw?: Record<string, unknown>;
}

async function callApi<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      credentials: "same-origin",
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object") {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        // HTML エラーページ（502/504/403 等）などの非 JSON 応答でも HTTP ステータスを保持する
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: `サーバーエラーが発生しました（HTTP ${res.status}）。`,
            code: "NON_JSON_ERROR",
          };
        }
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: typeof json.error === "string" ? json.error : `HTTP ${res.status}`,
        code: typeof json.code === "string" ? json.code : undefined,
        raw: json,
      };
    }
    return { ok: true, status: res.status, data: json as T, raw: json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: `通信エラーが発生しました（${err instanceof Error ? err.message : String(err)}）。`,
    };
  }
}

export const api = {
  getMe: () => callApi<{ user: AuthUser | null; credentials: AuthCredentialMeta[] }>("/api/auth/me"),
  logout: () => callApi<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  registerPassword: (payload: { username: string; email?: string; password: string }) =>
    callApi<{ user: AuthUser; credentials: AuthCredentialMeta[] }>("/api/auth/register/password", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  loginPassword: (payload: { identifier: string; password: string }) =>
    callApi<{ user: AuthUser; credentials: AuthCredentialMeta[] }>("/api/auth/login/password", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  requestMagicLink: (payload: { email: string; purpose?: "login" | "register" | "link" }) =>
    callApi<{ ok: boolean; message: string; devMagicToken?: string; devPreviewUrl?: string }>(
      "/api/auth/magic-link/request",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  verifyMagicLink: (token: string) =>
    callApi<{ user: AuthUser; credentials: AuthCredentialMeta[] }>("/api/auth/magic-link/verify", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  linkPassword: (payload: { password: string; username?: string }) =>
    callApi<{ ok: boolean; credentials: AuthCredentialMeta[] }>("/api/auth/credentials/password", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteCredential: (id: string) =>
    callApi<{ ok: boolean; credentials: AuthCredentialMeta[] }>(`/api/auth/credentials/${id}`, {
      method: "DELETE",
    }),
  passkeyRegisterOptions: (payload: { username?: string }) =>
    callApi<{ options: Record<string, unknown> }>("/api/auth/passkey/register/options", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  passkeyRegisterVerify: (payload: { response: unknown; username?: string; label?: string }) =>
    callApi<{ user: AuthUser; credentials: AuthCredentialMeta[] }>(
      "/api/auth/passkey/register/verify",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  passkeyLoginOptions: () =>
    callApi<{ options: Record<string, unknown> }>("/api/auth/passkey/login/options", {
      method: "POST",
    }),
  passkeyLoginVerify: (response: unknown) =>
    callApi<{ user: AuthUser; credentials: AuthCredentialMeta[] }>("/api/auth/passkey/login/verify", {
      method: "POST",
      body: JSON.stringify({ response }),
    }),

  listRoutes: () =>
    callApi<{ routes: SavedRouteMeta[]; count: number; maxRoutes: number }>("/api/routes"),
  saveRoute: (payload: { name: string; document: TnetDocument; overwriteId?: string }) =>
    callApi<SavedRouteMeta>("/api/routes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  loadRoute: (id: string) =>
    callApi<SavedRouteMeta & { document: TnetDocument }>(`/api/routes/${id}`),
  deleteRoute: (id: string) =>
    callApi<{ deleted: boolean; remainingCount: number }>(`/api/routes/${id}`, {
      method: "DELETE",
    }),
};
