import { describe, expect, it } from "vitest";
import {
  computeEffectiveSpeedLimitKmh,
  signalAspectSpeedKmh,
} from "../../src/core/control";
import type { TrackEdge } from "../../src/core/types";

const baseEdge: TrackEdge = {
  id: "e-test",
  fromNodeId: "a",
  toNodeId: "b",
  p0: { x: 0, y: 0 },
  p1: { x: 500, y: 0 },
  p2: { x: 1000, y: 0 },
  p3: { x: 1500, y: 0 },
  tracks: 2,
  gradePermille: 5,
  controlSystem: "ATS",
  maxSpeedKmh: 120,
  minCurveRadiusM: 600,
  lengthM: 1500,
  blockCount: 3,
};

describe("列車制御・速度制限モデル", () => {
  it("曲線・分岐器・勾配・臨時徐行・信号の最小値を適用する", () => {
    const curveOnly = computeEffectiveSpeedLimitKmh({
      edge: baseEdge,
      radiusM: 250, // floor(4.2 * sqrt(250)) = 66
      signalAspectKmh: 120,
    });
    expect(curveOnly.limitKmh).toBe(66);

    const turnoutWin = computeEffectiveSpeedLimitKmh({
      edge: baseEdge,
      radiusM: 800,
      usingDivergingTurnout: true,
      turnoutNumber: 10, // 45km/h
      signalAspectKmh: 120,
    });
    expect(turnoutWin.limitKmh).toBe(45);

    const slowWin = computeEffectiveSpeedLimitKmh({
      edge: { ...baseEdge, tempSlowLimitKmh: 30 },
      radiusM: 800,
      usingDivergingTurnout: true,
      turnoutNumber: 10,
      signalAspectKmh: 120,
    });
    expect(slowWin.limitKmh).toBe(30);
  });

  it("ATS / ATC / CBTC の現示ロジックが追突を防止する", () => {
    expect(signalAspectSpeedKmh("ATS", 0, 0, 120)).toBe(0);
    expect(signalAspectSpeedKmh("ATS", 1, 500, 120)).toBe(45);
    expect(signalAspectSpeedKmh("ATS", 2, 1000, 120)).toBe(75);
    expect(signalAspectSpeedKmh("ATC", 1, 200, 120)).toBeLessThanOrEqual(75);
    // CBTC 移動閉塞は安全余裕120m以内なら 0km/h
    expect(signalAspectSpeedKmh("CBTC", 0, 100, 120)).toBe(0);
    expect(signalAspectSpeedKmh("CBTC", 1, 600, 120)).toBeGreaterThan(50);
  });
});
