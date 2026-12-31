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

  it("下流信号からの逆向き現示連鎖（R→YY/Y→YG→G）と自己赤化防止が正しく機能する", () => {
    const chainGraph: TrackGraph = {
      nodes: [
        { id: "n0", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "n1", name: "乙", kind: "station", position: { x: 4000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 4 },
      ],
      edges: [
        {
          id: "e-chain",
          fromNodeId: "n0",
          toNodeId: "n1",
          p0: { x: 0, y: 0 },
          p1: { x: 1300, y: 0 },
          p2: { x: 2700, y: 0 },
          p3: { x: 4000, y: 0 },
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 120,
          minCurveRadiusM: 999999,
          lengthM: 4000,
          blockCount: 4,
        },
      ],
      crossovers: [],
      signals: [
        // S1 (400m) -> S2 (1400m) -> S3 (2400m, 第1場内) -> S4 (2900m, 第2場内, 間隔500m<620m -> YY!)
        { id: "s1", name: "S1", edgeId: "e-chain", t: 0.1, direction: "forward", kind: "starter", aspectConfig: createSignalAspectConfig("5-aspect") },
        { id: "s2", name: "S2", edgeId: "e-chain", t: 0.35, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("5-aspect") },
        { id: "s3", name: "1場", edgeId: "e-chain", t: 0.6, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("5-aspect") },
        { id: "s4", name: "2場", edgeId: "e-chain", t: 0.725, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("4-aspect") },
      ],
    };

    const dummyTrain = (id: string, distM: number) => ({
      trainId: id,
      number: id,
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 2,
      status: "running" as const,
      edgeId: "e-chain",
      edgeReversed: false,
      edgeT: distM / 4000,
      distanceOnEdgeM: distM,
      km: distM / 1000,
      speedKmh: 0,
      targetSpeedKmh: 0,
      delaySec: 0,
      currentStopIndex: 0,
      dwellRemainingSec: 0,
      pacingActive: false,
      heldByUser: false,
      faulted: false,
      cancelled: false,
      effectiveStops: [],
      actualTrail: [],
      signalLimitKmh: 0,
      limitReason: "",
      position: { x: distM, y: 0 },
      headingRad: 0,
      passengers: 0,
    });

    // 先行列車が 2場(2900m) の前方 3300m に在線、後続列車が S1(400m) の手前 380m に接近中
    const aspects = computeSignalAspects(
      chainGraph,
      [dummyTrain("ahead", 3300), dummyTrain("follower", 380)],
      [],
    );
    expect(aspects.s4.aspect).toBe("R"); // 直下閉塞占有
    expect(aspects.s3.aspect).toBe("YY"); // 第1場内→第2場内(500m短閉塞)は警戒(YY)
    expect(aspects.s2.aspect).toBe("Y"); // YY の手前は注意(Y)
    expect(aspects.s1.aspect).toBe("YG"); // Y の手前は減速(YG)、しかも手前 380m の自列車で自己赤化しない！
  });
});
