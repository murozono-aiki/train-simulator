import { describe, expect, it } from "vitest";
import {
  buildArcLengthTable,
  curvatureAt,
  curveSpeedLimitKmh,
  evaluateEdgeCurvatureCorrection,
  getCachedArcLengthTable,
  offsetCubicBezier,
  orientTangentTowardChord,
  solveCubicConnection,
} from "../../src/core/bezier";

describe("3次ベジェ曲線・曲率半径計算", () => {
  it("直線区間では曲率0・半径無限大・最高速度維持となる", () => {
    const c = curvatureAt(
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 600, y: 0 },
      { x: 900, y: 0 },
      0.5,
    );
    expect(c.kappa).toBe(0);
    expect(c.radiusM).toBe(Number.POSITIVE_INFINITY);
    expect(c.osculatingCenter).toBeNull();
    expect(curveSpeedLimitKmh(c.radiusM, 120)).toBe(120);
  });

  it("4分円近似ベジェ曲線で半径 R≈400m と接円中心を算出する", () => {
    const R = 400;
    const k = 0.5522847498;
    const c = curvatureAt(
      { x: R, y: 0 },
      { x: R, y: R * k },
      { x: R * k, y: R },
      { x: 0, y: R },
      0.5,
    );
    expect(c.radiusM).toBeGreaterThan(395);
    expect(c.radiusM).toBeLessThan(405);
    expect(c.osculatingCenter).not.toBeNull();
    expect(Math.abs(c.osculatingCenter!.x)).toBeLessThan(10);
    expect(Math.abs(c.osculatingCenter!.y)).toBeLessThan(10);
  });

  it("弧長テーブルが全長と最小半径を正しく算出する", () => {
    const lut = buildArcLengthTable(
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 700, y: 0 },
      { x: 1000, y: 0 },
      64,
    );
    expect(lut.totalLengthM).toBeCloseTo(1000, 1);
    expect(lut.minRadiusM).toBe(Number.POSITIVE_INFINITY);
  });

  it("曲率半径に応じた速度制限を算出する", () => {
    expect(curveSpeedLimitKmh(100, 130)).toBe(42);
    expect(curveSpeedLimitKmh(400, 130)).toBe(84);
    expect(curveSpeedLimitKmh(1000, 130)).toBe(130);
  });

  it("最小許容半径を下回る接続も拒否せず、警告と補正案を提示する", () => {
    const result = solveCubicConnection({
      start: { x: 0, y: 0 },
      startTangent: { x: 0, y: -1 },
      end: { x: 300, y: 0 },
      endTangent: { x: 0, y: 1 },
      minAllowedRadiusM: 160,
    });
    expect(result.warning).not.toBeNull();
    expect(result.warning?.code).toBe("CURVATURE_TOO_TIGHT");
    expect(result.suggestedCorrection).not.toBeNull();
    expect(result.suggestedCorrection!.minRadiusM).toBeGreaterThan(result.minRadiusM);
  });

  it("evaluateEdgeCurvatureCorrection が実制御点の急曲線を検出し、補正適用で R>=160m に改善する", () => {
    const tightEdge = {
      p0: { x: 0, y: 0 },
      p1: { x: 800, y: 600 },
      p2: { x: 200, y: -600 },
      p3: { x: 1000, y: 0 },
    };
    const check = evaluateEdgeCurvatureCorrection(tightEdge, 160);
    expect(check.minRadiusM).toBeLessThan(160);
    expect(check.warning?.code).toBe("CURVATURE_TOO_TIGHT");
    expect(check.suggestedCorrection).not.toBeNull();
    expect(check.suggestedCorrection!.minRadiusM).toBeGreaterThanOrEqual(160);

    const after = evaluateEdgeCurvatureCorrection(
      {
        p0: tightEdge.p0,
        p1: check.suggestedCorrection!.p1,
        p2: check.suggestedCorrection!.p2,
        p3: tightEdge.p3,
      },
      160,
    );
    expect(after.warning).toBeNull();
    expect(after.minRadiusM).toBeGreaterThanOrEqual(160);
  });

  it("offsetCubicBezier が曲線に沿って等間隔の平行オフセットを生成する", () => {
    const p0 = { x: 0, y: 0 };
    const p1 = { x: 400, y: 300 };
    const p2 = { x: 800, y: 300 };
    const p3 = { x: 1200, y: 0 };
    const off = offsetCubicBezier(p0, p1, p2, p3, 64);
    const baseLut = buildArcLengthTable(p0, p1, p2, p3, 24);
    const offLut = buildArcLengthTable(off.p0, off.p1, off.p2, off.p3, 24);
    for (const frac of [0, 0.33, 0.5, 0.67, 1]) {
      const idx = Math.round(frac * (baseLut.samples.length - 1));
      const a = baseLut.samples[idx].point;
      const b = offLut.samples[idx].point;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      expect(d).toBeGreaterThan(56);
      expect(d).toBeLessThan(72);
    }
  });

  it("orientTangentTowardChord が逆向き接線を自動反転し、getCachedArcLengthTable が同一インスタンスを返す", () => {
    const flipped = orientTangentTowardChord({ x: 1, y: 0 }, { x: -1200, y: 100 });
    expect(flipped.x).toBeLessThan(0);
    const same = orientTangentTowardChord({ x: 1, y: 0 }, { x: 1200, y: 100 });
    expect(same.x).toBeGreaterThan(0);

    const edge = {
      id: "e-cache",
      fromNodeId: "a",
      toNodeId: "b",
      p0: { x: 0, y: 0 },
      p1: { x: 300, y: 100 },
      p2: { x: 700, y: -100 },
      p3: { x: 1000, y: 0 },
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS" as const,
      maxSpeedKmh: 100,
      minCurveRadiusM: 600,
      lengthM: 1020,
      blockCount: 2,
    };
    const l1 = getCachedArcLengthTable(edge);
    const l2 = getCachedArcLengthTable(edge);
    expect(l1).toBe(l2);
    expect(l1.bounds.minX).toBeCloseTo(0, 1);
    expect(l1.bounds.maxX).toBeCloseTo(1000, 1);
  });
});
