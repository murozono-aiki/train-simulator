import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { getPresetDemandMaps } from "../../src/core/demand";
import type { TnetDocument } from "../../src/core/types";

function makeDoc(name: string): TnetDocument {
  const demand = getPresetDemandMaps()[0];
  const graph = autoGenerateTrackNetwork(demand);
  const tt = autoGenerateTimetable(demand, graph);
  return {
    format: "tnet",
    version: 1,
    savedAt: "2026-12-30T00:00:00.000Z",
    name,
    demandMap: demand,
    trackGraph: graph,
    timetable: tt,
  };
}

function extractCookie(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}

describe("保存路線 API（10件上限・上書き・最終使用更新・0件検知）", () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM saved_routes"),
      env.DB.prepare("DELETE FROM sessions"),
      env.DB.prepare("DELETE FROM auth_credentials"),
      env.DB.prepare("DELETE FROM users"),
    ]);
  });

  it("10件まで保存でき、11件目は409 ROUTE_LIMIT_REACHEDを返す", async () => {
    const reg = await exports.default.fetch("http://localhost:8787/api/auth/register/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "limituser", password: "password-limit-123" }),
    });
    const cookie = extractCookie(reg);

    let firstId = "";
    for (let i = 1; i <= 10; i++) {
      const save = await exports.default.fetch("http://localhost:8787/api/routes", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `路線${i}`, document: makeDoc(`路線${i}`) }),
      });
      expect(save.status).toBe(201);
      if (i === 1) firstId = ((await save.json()) as { id: string }).id;
    }

    // 11件目は 409
    const save11 = await exports.default.fetch("http://localhost:8787/api/routes", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "路線11", document: makeDoc("路線11") }),
    });
    expect(save11.status).toBe(409);
    const errJson = (await save11.json()) as { code: string; existingRoutes: unknown[] };
    expect(errJson.code).toBe("ROUTE_LIMIT_REACHED");
    expect(errJson.existingRoutes).toHaveLength(10);

    // 上書き保存は成功
    const overwrite = await exports.default.fetch("http://localhost:8787/api/routes", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "上書き路線1",
        document: makeDoc("上書き路線1"),
        overwriteId: firstId,
      }),
    });
    expect(overwrite.status).toBe(200);

    // 読込時に last_used_at / expires_at が返却される
    const loaded = await exports.default.fetch(`http://localhost:8787/api/routes/${firstId}`, {
      headers: { Cookie: cookie },
    });
    expect(loaded.status).toBe(200);
    const loadedJson = (await loaded.json()) as { name: string; expiresAt: string };
    expect(loadedJson.name).toBe("上書き路線1");
    expect(Date.parse(loadedJson.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("最後の1路線を削除すると zero_routes_since が記録される", async () => {
    const reg = await exports.default.fetch("http://localhost:8787/api/auth/register/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "zerouser", password: "password-zero-123" }),
    });
    const cookie = extractCookie(reg);

    const save = await exports.default.fetch("http://localhost:8787/api/routes", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "単一路線", document: makeDoc("単一路線") }),
    });
    const routeId = ((await save.json()) as { id: string }).id;

    const del = await exports.default.fetch(`http://localhost:8787/api/routes/${routeId}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(del.status).toBe(200);

    const userRow = await env.DB.prepare(`SELECT zero_routes_since FROM users WHERE username = 'zerouser'`).first<{
      zero_routes_since: string | null;
    }>();
    expect(userRow?.zero_routes_since).not.toBeNull();
  });

  it("512KB 超の大規模 JSON（30駅級相当）を D1 gz: 圧縮で保存・透過復元できる", async () => {
    const reg = await exports.default.fetch("http://localhost:8787/api/auth/register/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "bigrouteuser", password: "password-big-123" }),
    });
    const cookie = extractCookie(reg);

    const bigDoc = makeDoc("大規模テスト");
    // 550KB 超となるよう説明文字列を拡張（gzip では非常に小さくなる）
    bigDoc.demandMap.description = "あ".repeat(220_000);
    const save = await exports.default.fetch("http://localhost:8787/api/routes", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "大規模テスト", document: bigDoc }),
    });
    expect(save.status).toBe(201);
    const routeId = ((await save.json()) as { id: string }).id;

    const rawRow = await env.DB.prepare(`SELECT payload_json FROM saved_routes WHERE id = ?`).bind(routeId).first<{
      payload_json: string;
    }>();
    expect(rawRow?.payload_json.startsWith("gz:")).toBe(true);

    const loaded = await exports.default.fetch(`http://localhost:8787/api/routes/${routeId}`, {
      headers: { Cookie: cookie },
    });
    expect(loaded.status).toBe(200);
    const loadedJson = (await loaded.json()) as { document: { name: string; demandMap: { description: string } } };
    expect(loadedJson.document.name).toBe("大規模テスト");
    expect(loadedJson.document.demandMap.description.length).toBe(220_000);
  });
});
