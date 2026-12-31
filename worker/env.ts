export type RuntimeEnv = Env & {
  MAIL_API_KEY?: string;
};

export function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(
  error: string,
  status = 400,
  code?: string,
  extra?: Record<string, unknown>,
): Response {
  return jsonResponse({ error, ...(code ? { code } : {}), ...(extra ?? {}) }, status);
}
