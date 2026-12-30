import { describe, expect, it } from "vitest";
import {
  computeEffectiveSpeedLimitKmh,
  computeSignalAspects,
  createSignalAspectConfig,
  evaluateSignalAspectForClearBlocks,
  getEdgeAllowedDirections,
  signalAspectSpeedKmh,
} from "../../src/core/control";
import type { TrackEdge, TrackGraph, TrackSignal } from "../../src/core/types";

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

  it("配置信号機の3/4/5現示・カスタム制限速度（50/55km/h等）・許可進行方向が機能する", () => {
    const cfg3 = createSignalAspectConfig("3-aspect");
    expect(cfg3.enabledAspects).toEqual(["R", "Y", "G"]);
    expect(evaluateSignalAspectForClearBlocks(cfg3, 0, 120).aspect).toBe("R");
    expect(evaluateSignalAspectForClearBlocks(cfg3, 1, 120)).toEqual({ aspect: "Y", speedLimitKmh: 45 });
    expect(evaluateSignalAspectForClearBlocks(cfg3, 2, 120)).toEqual({ aspect: "G", speedLimitKmh: 120 });

    const cfgCustom = createSignalAspectConfig("custom", {
      enabledAspects: ["R", "Y", "YG", "G"],
      speedLimitsKmh: { Y: 55, YG: 75, G: 105 },
    });
    expect(evaluateSignalAspectForClearBlocks(cfgCustom, 1, 120)).toEqual({ aspect: "Y", speedLimitKmh: 55 });
    expect(evaluateSignalAspectForClearBlocks(cfgCustom, 2, 120)).toEqual({ aspect: "YG", speedLimitKmh: 75 });
    expect(evaluateSignalAspectForClearBlocks(cfgCustom, 3, 120)).toEqual({ aspect: "G", speedLimitKmh: 105 });

    const sigFwd: TrackSignal = {
      id: "s1",
      name: "S1",
      edgeId: "e-test",
      t: 0.3,
      direction: "forward",
      aspectConfig: createSignalAspectConfig("custom", { enabledAspects: ["R", "Y", "G"], speedLimitsKmh: { Y: 50 } }),
    };
    expect(getEdgeAllowedDirections(baseEdge, [sigFwd])).toEqual({ forward: true, backward: false });
    expect(getEdgeAllowedDirections(baseEdge, [{ ...sigFwd, id: "s2", direction: "backward" }, sigFwd])).toEqual({
      forward: true,
      backward: true,
    });

    const graph: TrackGraph = {
      nodes: [
        { id: "a", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "b", name: "乙", kind: "station", position: { x: 1500, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.5 },
      ],
      edges: [baseEdge],
      crossovers: [],
      signals: [sigFwd],
    };
    const clearMap = computeSignalAspects(graph, [], []);
    expect(clearMap.s1.aspect).not.toBe("R");
    const emgMap = computeSignalAspects(graph, [], [
      { id: "i1", type: "EMERGENCY_STOP", title: "非常", description: "", startedAtSec: 0, estimatedClearAtSec: 99, resolved: false },
    ]);
    expect(emgMap.s1.aspect).toBe("R");
    expect(emgMap.s1.speedLimitKmh).toBe(0);
  });
});
