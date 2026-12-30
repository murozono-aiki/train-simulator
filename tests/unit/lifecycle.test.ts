import { describe, expect, it } from "vitest";
import {
  addDaysIso,
  computeRouteExpiryIso,
  isRouteExpired,
  shouldDeleteInactiveUser,
  shouldNotifyRouteExpiry,
} from "../../src/core/lifecycle";

describe("保存期限（1年）および 0件90日削除の境界判定", () => {
  const base = "2026-01-01T00:00:00.000Z";

  it("保存路線は364日では有効、365日で期限切れ", () => {
    const expiresAt = computeRouteExpiryIso(base);
    expect(isRouteExpired(expiresAt, addDaysIso(base, 364))).toBe(false);
    expect(isRouteExpired(expiresAt, addDaysIso(base, 365))).toBe(true);
    expect(shouldNotifyRouteExpiry(expiresAt, null, addDaysIso(base, 340))).toBe(false);
    expect(shouldNotifyRouteExpiry(expiresAt, null, addDaysIso(base, 355))).toBe(true);
    expect(shouldNotifyRouteExpiry(expiresAt, addDaysIso(base, 355), addDaysIso(base, 356))).toBe(false);
  });

  it("保存路線0件ユーザーは89日では保持、90日で削除対象", () => {
    expect(shouldDeleteInactiveUser(0, base, addDaysIso(base, 89))).toBe(false);
    expect(shouldDeleteInactiveUser(0, base, addDaysIso(base, 90))).toBe(true);
    expect(shouldDeleteInactiveUser(1, base, addDaysIso(base, 120))).toBe(false);
    expect(shouldDeleteInactiveUser(0, null, addDaysIso(base, 120))).toBe(false);
  });
});
