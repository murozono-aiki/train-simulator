export const MAX_ROUTES_PER_USER = 10;
export const ROUTE_EXPIRY_DAYS = 365;
export const ZERO_ROUTES_DELETE_DAYS = 90;
export const EXPIRY_GRACE_NOTICE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export function addDaysIso(baseIso: string, days: number): string {
  const baseMs = Date.parse(baseIso);
  return new Date(baseMs + days * DAY_MS).toISOString();
}

export function computeRouteExpiryIso(lastUsedAtIso: string): string {
  return addDaysIso(lastUsedAtIso, ROUTE_EXPIRY_DAYS);
}

export function isRouteExpired(expiresAtIso: string, nowIso: string): boolean {
  return Date.parse(nowIso) >= Date.parse(expiresAtIso);
}

export function shouldNotifyRouteExpiry(
  expiresAtIso: string,
  expiryNotifiedAtIso: string | null,
  nowIso: string,
): boolean {
  if (expiryNotifiedAtIso !== null) return false;
  const nowMs = Date.parse(nowIso);
  const expMs = Date.parse(expiresAtIso);
  if (nowMs >= expMs) return false;
  return expMs - nowMs <= EXPIRY_GRACE_NOTICE_DAYS * DAY_MS;
}

/**
 * 保存路線 0 件の状態がちょうど 90 日以上継続しているかを境界厳密に判定する。
 * 例: 89日23時間59分59秒 -> false, 90日00時間00分00秒 -> true
 */
export function shouldDeleteInactiveUser(
  routeCount: number,
  zeroRoutesSinceIso: string | null,
  nowIso: string,
): boolean {
  if (routeCount > 0 || zeroRoutesSinceIso === null) return false;
  const elapsedMs = Date.parse(nowIso) - Date.parse(zeroRoutesSinceIso);
  return elapsedMs >= ZERO_ROUTES_DELETE_DAYS * DAY_MS;
}
