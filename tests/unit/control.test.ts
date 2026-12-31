import { describe, expect, it } from "vitest";
import { signalAspectColor } from "../../src/client/format";
import { autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import {
  computeEffectiveSpeedLimitKmh,
  computeSignalAspects,
  createSignalAspectConfig,
  evaluateSignalAspectForClearBlocks,
  getEdgeAllowedDirections,
  isSignalBackEntryAllowed,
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

  it("単線対向・同一番線対向・異番線同時進入・平面交差（ダイヤモンド）が正しく相互排他鎖錠される", () => {
    const mkTrain = (id: string, edgeId: string, reversed: boolean, distM: number, lenM = 1000) => ({
      trainId: id,
      number: id,
      trainClass: "local" as const,
      direction: reversed ? ("inbound" as const) : ("outbound" as const),
      cars: 2,
      status: "running" as const,
      edgeId,
      edgeReversed: reversed,
      edgeT: distM / lenM,
      distanceOnEdgeM: distM,
      km: 0,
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

    // 1) 単線エッジ上の双方向信号: アイドル時も同時進行不可、接近側を優先開通
    const singleGraph: TrackGraph = {
      nodes: [
        { id: "a", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "b", name: "乙", kind: "station", position: { x: 2000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        {
          id: "e-single",
          fromNodeId: "a",
          toNodeId: "b",
          p0: { x: 0, y: 0 },
          p1: { x: 700, y: 0 },
          p2: { x: 1300, y: 0 },
          p3: { x: 2000, y: 0 },
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 100,
          minCurveRadiusM: 999999,
          lengthM: 2000,
          blockCount: 2,
        },
      ],
      crossovers: [],
      signals: [
        { id: "s-fwd", name: "下り", edgeId: "e-single", t: 0.5, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "s-bwd", name: "上り", edgeId: "e-single", t: 0.5, direction: "backward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const idleSingle = computeSignalAspects(singleGraph, [], []);
    expect(idleSingle["s-fwd"].aspect !== "R" && idleSingle["s-bwd"].aspect !== "R").toBe(false);

    // 逆方向（backward）のみ接近中は s-bwd を開通し s-fwd を R に鎖錠
    const bwdApproach = computeSignalAspects(singleGraph, [mkTrain("tb", "e-single", true, 1400, 2000)], []);
    expect(bwdApproach["s-bwd"].aspect).not.toBe("R");
    expect(bwdApproach["s-fwd"].aspect).toBe("R");

    // 2) 同一番線（epw1 + epe1）への東西対向進入は同時進行不可
    const platGraph: TrackGraph = {
      nodes: [
        { id: "w0", name: "西", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "pw", name: "駅西", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1, stationGroupId: "st", platformNumber: 1 },
        { id: "pc", name: "駅", kind: "station", position: { x: 1240, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.24, stationGroupId: "st", platformNumber: 1 },
        { id: "pe", name: "駅東", kind: "junction", position: { x: 1480, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.48, stationGroupId: "st", platformNumber: 1 },
        { id: "e0", name: "東", kind: "station", position: { x: 2480, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2.48 },
      ],
      edges: [
        { id: "ew", fromNodeId: "w0", toNodeId: "pw", p0: { x: 0, y: 0 }, p1: { x: 300, y: 0 }, p2: { x: 700, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "epw1", fromNodeId: "pw", toNodeId: "pc", p0: { x: 1000, y: 0 }, p1: { x: 1080, y: 0 }, p2: { x: 1160, y: 0 }, p3: { x: 1240, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 240, blockCount: 1, edgeRole: "platform", stationGroupId: "st", platformNumber: 1 },
        { id: "epe1", fromNodeId: "pc", toNodeId: "pe", p0: { x: 1240, y: 0 }, p1: { x: 1320, y: 0 }, p2: { x: 1400, y: 0 }, p3: { x: 1480, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 240, blockCount: 1, edgeRole: "platform", stationGroupId: "st", platformNumber: 1 },
        { id: "ee", fromNodeId: "pe", toNodeId: "e0", p0: { x: 1480, y: 0 }, p1: { x: 1800, y: 0 }, p2: { x: 2150, y: 0 }, p3: { x: 2480, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        { id: "home-w", name: "西場内", edgeId: "ew", t: 0.7, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "home-e", name: "東場内", edgeId: "ee", t: 0.3, direction: "backward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const platRes = computeSignalAspects(platGraph, [], []);
    expect(platRes["home-w"].aspect !== "R" && platRes["home-e"].aspect !== "R").toBe(false);

    // 3) 平面交差（東西線 × 南北線ダイヤモンドクロッシング）は同時進行不可
    const xGraph: TrackGraph = {
      nodes: [
        { id: "w", name: "西", kind: "station", position: { x: 0, y: 1000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "e", name: "東", kind: "station", position: { x: 2000, y: 1000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
        { id: "n", name: "北", kind: "station", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "s", name: "南", kind: "station", position: { x: 1000, y: 2000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e-ew", fromNodeId: "w", toNodeId: "e", p0: { x: 0, y: 1000 }, p1: { x: 700, y: 1000 }, p2: { x: 1300, y: 1000 }, p3: { x: 2000, y: 1000 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 2000, blockCount: 2 },
        { id: "e-ns", fromNodeId: "n", toNodeId: "s", p0: { x: 1000, y: 0 }, p1: { x: 1000, y: 700 }, p2: { x: 1000, y: 1300 }, p3: { x: 1000, y: 2000 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 2000, blockCount: 2 },
      ],
      crossovers: [],
      signals: [
        { id: "sig-ew", name: "東西", edgeId: "e-ew", t: 0.25, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "sig-ns", name: "南北", edgeId: "e-ns", t: 0.25, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const xIdle = computeSignalAspects(xGraph, [], []);
    expect(xIdle["sig-ew"].aspect !== "R" && xIdle["sig-ns"].aspect !== "R").toBe(false);

    // 東西線の交差点付近(1000m)に在線中は南北線信号が確実に R
    const xOcc = computeSignalAspects(xGraph, [mkTrain("tew", "e-ew", false, 1020, 2000)], []);
    expect(xOcc["sig-ns"].aspect).toBe("R");

    // 減速現示（YG）は青系色であること（進行の緑系と明確に区別）
    expect(signalAspectColor("YG")).toBe("#2563eb");
    expect(signalAspectColor("YG")).not.toBe(signalAspectColor("G"));
  });

  it("合流点の手前に出発信号がない複数ホームは同一閉塞として結合され、1ホーム在線中は場内が停止(R)となる", () => {
    // W --(場内)--> J1 --[1番線 p1 / 2番線 p2]--> J2 --> E
    const mergeGraph: TrackGraph = {
      nodes: [
        { id: "W", name: "西", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "J1", name: "分", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
        { id: "P1", name: "駅1", kind: "station", position: { x: 1400, y: -80 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.4, stationGroupId: "st-m", platformNumber: 1 },
        { id: "P2", name: "駅2", kind: "station", position: { x: 1400, y: 80 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.4, stationGroupId: "st-m", platformNumber: 2 },
        { id: "J2", name: "合", kind: "junction", position: { x: 1800, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.8 },
        { id: "E", name: "東", kind: "station", position: { x: 2800, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2.8 },
      ],
      edges: [
        { id: "e-in", fromNodeId: "W", toNodeId: "J1", p0: { x: 0, y: 0 }, p1: { x: 350, y: 0 }, p2: { x: 650, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "p1w", fromNodeId: "J1", toNodeId: "P1", p0: { x: 1000, y: 0 }, p1: { x: 1120, y: -30 }, p2: { x: 1280, y: -80 }, p3: { x: 1400, y: -80 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 410, blockCount: 1, edgeRole: "platform", stationGroupId: "st-m", platformNumber: 1 },
        { id: "p1e", fromNodeId: "P1", toNodeId: "J2", p0: { x: 1400, y: -80 }, p1: { x: 1520, y: -80 }, p2: { x: 1680, y: -30 }, p3: { x: 1800, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 410, blockCount: 1, edgeRole: "platform", stationGroupId: "st-m", platformNumber: 1 },
        { id: "p2w", fromNodeId: "J1", toNodeId: "P2", p0: { x: 1000, y: 0 }, p1: { x: 1120, y: 30 }, p2: { x: 1280, y: 80 }, p3: { x: 1400, y: 80 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 410, blockCount: 1, edgeRole: "platform", stationGroupId: "st-m", platformNumber: 2 },
        { id: "p2e", fromNodeId: "P2", toNodeId: "J2", p0: { x: 1400, y: 80 }, p1: { x: 1520, y: 80 }, p2: { x: 1680, y: 30 }, p3: { x: 1800, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 410, blockCount: 1, edgeRole: "platform", stationGroupId: "st-m", platformNumber: 2 },
        { id: "e-out", fromNodeId: "J2", toNodeId: "E", p0: { x: 1800, y: 0 }, p1: { x: 2150, y: 0 }, p2: { x: 2450, y: 0 }, p3: { x: 2800, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        { id: "sig-home", name: "場内", edgeId: "e-in", t: 0.7, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };

    const trainAtP1 = {
      trainId: "tr-p1",
      number: "1M",
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 2,
      status: "stopped" as const,
      edgeId: "p1e",
      edgeReversed: false,
      edgeT: 0.5,
      distanceOnEdgeM: 200,
      km: 1.5,
      speedKmh: 0,
      targetSpeedKmh: 0,
      delaySec: 0,
      currentStopIndex: 0,
      dwellRemainingSec: 30,
      pacingActive: false,
      heldByUser: false,
      faulted: false,
      cancelled: false,
      effectiveStops: [],
      actualTrail: [],
      signalLimitKmh: 0,
      limitReason: "",
      position: { x: 1600, y: -40 },
      headingRad: 0,
      passengers: 0,
    };

    // 出発信号なし: P1 在線中は P2 側ルートも合流結合で同一閉塞扱い → 場内信号は確実に R
    const withoutStarters = computeSignalAspects(mergeGraph, [trainAtP1], []);
    expect(withoutStarters["sig-home"].aspect).toBe("R");

    // 両ホームに出発信号（合流前）を設置 → P1 在線中でも空いている P2 側へ場内信号が開通可能
    const withStarters: TrackGraph = {
      ...mergeGraph,
      signals: [
        ...mergeGraph.signals!,
        { id: "st-p1", name: "1出", edgeId: "p1e", t: 0.85, direction: "forward", kind: "starter", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "st-p2", name: "2出", edgeId: "p2e", t: 0.85, direction: "forward", kind: "starter", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const withStartersAspects = computeSignalAspects(withStarters, [trainAtP1], []);
    expect(withStartersAspects["sig-home"].aspect).not.toBe("R");
  });

  it("頭端式ターミナル駅で単方向出発信号機の背面から場内信号機が進路を開通し、1番線在線中も2番線へ入線できる", () => {
    // 幹線 --(場内 sig-term-home, forward)--> J --[P1 + 出1W(backward)] / [P2 + 出2W(backward)]（行き止まり）
    const termGraph: TrackGraph = {
      nodes: [
        { id: "W", name: "本線", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "J", name: "分岐", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
        { id: "P1", name: "終端1", kind: "station", position: { x: 1500, y: -64 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.5, stationGroupId: "term", platformNumber: 1 },
        { id: "P2", name: "終端2", kind: "station", position: { x: 1500, y: 64 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.5, stationGroupId: "term", platformNumber: 2 },
      ],
      edges: [
        { id: "e-in", fromNodeId: "W", toNodeId: "J", p0: { x: 0, y: 0 }, p1: { x: 350, y: 0 }, p2: { x: 650, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "e-p1", fromNodeId: "J", toNodeId: "P1", p0: { x: 1000, y: 0 }, p1: { x: 1180, y: -24 }, p2: { x: 1320, y: -64 }, p3: { x: 1500, y: -64 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 45, minCurveRadiusM: 600, lengthM: 510, blockCount: 1, edgeRole: "platform", stationGroupId: "term", platformNumber: 1 },
        { id: "e-p2", fromNodeId: "J", toNodeId: "P2", p0: { x: 1000, y: 0 }, p1: { x: 1180, y: 24 }, p2: { x: 1320, y: 64 }, p3: { x: 1500, y: 64 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 45, minCurveRadiusM: 600, lengthM: 510, blockCount: 1, edgeRole: "platform", stationGroupId: "term", platformNumber: 2 },
      ],
      crossovers: [],
      signals: [
        { id: "sig-home", name: "場内", edgeId: "e-in", t: 0.7, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("4-aspect") },
        { id: "sig-st1", name: "出1W", edgeId: "e-p1", t: 0.2, direction: "backward", kind: "starter", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "sig-st2", name: "出2W", edgeId: "e-p2", t: 0.2, direction: "backward", kind: "starter", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };

    // 1) 単方向出発信号機があっても、背面からの到着方向（forward）が許可されること
    expect(getEdgeAllowedDirections(termGraph.edges[1], termGraph.signals)).toEqual({
      forward: true,
      backward: true,
    });

    const mkStopped = (id: string, edgeId: string, y: number) => ({
      trainId: id,
      number: id,
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 2,
      status: "stopped" as const,
      edgeId,
      edgeReversed: false,
      edgeT: 0.8,
      distanceOnEdgeM: 400,
      km: 1.4,
      speedKmh: 0,
      targetSpeedKmh: 0,
      delaySec: 0,
      currentStopIndex: 0,
      dwellRemainingSec: 30,
      pacingActive: false,
      heldByUser: false,
      faulted: false,
      cancelled: false,
      effectiveStops: [],
      actualTrail: [],
      signalLimitKmh: 0,
      limitReason: "",
      position: { x: 1400, y },
      headingRad: 0,
      passengers: 0,
    });

    // 2) 空き時: 終端行き止まりのため G ではなく Y（または YY）を現示
    const idleAspects = computeSignalAspects(termGraph, [], []);
    expect(["Y", "YY"]).toContain(idleAspects["sig-home"].aspect);

    // 3) P1 在線中: 空いている P2 側ルートで場内信号が開通（R ではない）
    const p1Occ = computeSignalAspects(termGraph, [mkStopped("t1", "e-p1", -64)], []);
    expect(p1Occ["sig-home"].aspect).not.toBe("R");

    // 4) P1・P2 両方在線中: 場内信号は確実に停止（R）
    const bothOcc = computeSignalAspects(termGraph, [mkStopped("t1", "e-p1", -64), mkStopped("t2", "e-p2", 64)], []);
    expect(bothOcc["sig-home"].aspect).toBe("R");
  });

  it("allowBackEntry による背面進入制御と、分岐・行き止まり閉塞での自動場内相当判定（YY 警戒）が機能する", () => {
    const mainEdge: TrackEdge = { ...baseEdge, id: "e-main-be", edgeRole: "mainline" };
    const sigOneWay: TrackSignal = {
      id: "s-one",
      name: "片",
      edgeId: mainEdge.id,
      t: 0.5,
      direction: "forward",
      allowBackEntry: false,
      aspectConfig: createSignalAspectConfig("5-aspect"),
    };
    const sigBackOk: TrackSignal = {
      ...sigOneWay,
      id: "s-back",
      name: "背",
      allowBackEntry: true,
    };
    expect(isSignalBackEntryAllowed(sigOneWay, mainEdge)).toBe(false);
    expect(isSignalBackEntryAllowed(sigBackOk, mainEdge)).toBe(true);
    expect(getEdgeAllowedDirections(mainEdge, [sigOneWay])).toEqual({ forward: true, backward: false });
    expect(getEdgeAllowedDirections(mainEdge, [sigBackOk])).toEqual({ forward: true, backward: true });

    // 種別（kind）未指定の信号でも、その閉塞が分岐して行き止まり／下流停止信号を持つ場合は自動で警戒(YY)相当
    const autoHomeGraph: TrackGraph = {
      nodes: [
        { id: "W", name: "西", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "J", name: "分", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
        { id: "B1", name: "支1", kind: "station", position: { x: 2000, y: -80 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
        { id: "B2", name: "支2", kind: "station", position: { x: 2000, y: 80 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e-in", fromNodeId: "W", toNodeId: "J", p0: { x: 0, y: 0 }, p1: { x: 350, y: 0 }, p2: { x: 650, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "e-b1", fromNodeId: "J", toNodeId: "B1", p0: { x: 1000, y: 0 }, p1: { x: 1350, y: -30 }, p2: { x: 1650, y: -80 }, p3: { x: 2000, y: -80 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 1010, blockCount: 1 },
        { id: "e-b2", fromNodeId: "J", toNodeId: "B2", p0: { x: 1000, y: 0 }, p1: { x: 1350, y: 30 }, p2: { x: 1650, y: 80 }, p3: { x: 2000, y: 80 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 700, lengthM: 1010, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        { id: "sig-auto", name: "自動場内", edgeId: "e-in", t: 0.7, direction: "forward", aspectConfig: createSignalAspectConfig("5-aspect") },
      ],
    };
    const autoAsp = computeSignalAspects(autoHomeGraph, [], []);
    expect(autoAsp["sig-auto"].aspect).toBe("YY");
  });

  it("自動生成路線で出発信号機が自己番線ロックや隣ホーム占有で誤って赤(R)にならず進行現示を開通する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const idle = computeSignalAspects(graph, [], []);

    const starterOn = (edgeId: string) =>
      graph.signals?.find((s) => s.edgeId === edgeId && s.direction === "forward");

    for (const edgeId of ["st-2-epe1", "st-3-epe1", "st-4-epe1"]) {
      const sig = starterOn(edgeId);
      expect(sig).toBeDefined();
      expect(idle[sig!.id].aspect).not.toBe("R");
    }

    // st-1-epe2 はアイドル時は隣接番線との相互排他（先行ID優先）で R になり得るが、列車接近時は確実に開通する
    const sig1e2 = starterOn("st-1-epe2")!;
    expect(sig1e2).toBeDefined();
    const withApproach1e2 = computeSignalAspects(
      graph,
      [
        {
          trainId: "t-1e2",
          number: "t-1e2",
          trainClass: "local" as const,
          direction: "outbound" as const,
          cars: 4,
          status: "stopped" as const,
          edgeId: "st-1-epe2",
          edgeReversed: false,
          edgeT: 210 / 240,
          distanceOnEdgeM: 210,
          km: 0,
          speedKmh: 0,
          targetSpeedKmh: 0,
          delaySec: 0,
          currentStopIndex: 0,
          dwellRemainingSec: 20,
          pacingActive: false,
          heldByUser: false,
          faulted: false,
          cancelled: false,
          effectiveStops: [],
          actualTrail: [],
          signalLimitKmh: 0,
          limitReason: "",
          position: { x: 0, y: 0 },
          headingRad: 0,
          passengers: 0,
        },
      ],
      [],
    );
    expect(withApproach1e2[sig1e2.id].aspect).not.toBe("R");

    // st-2 1番線に発車待機中の自列車がいても出1Eは自己赤化しない
    const mkPlatStopped = (id: string, edgeId: string, dM: number) => ({
      trainId: id,
      number: id,
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 4,
      status: "stopped" as const,
      edgeId,
      edgeReversed: false,
      edgeT: dM / 240,
      distanceOnEdgeM: dM,
      km: 0,
      speedKmh: 0,
      targetSpeedKmh: 0,
      delaySec: 0,
      currentStopIndex: 0,
      dwellRemainingSec: 20,
      pacingActive: false,
      heldByUser: false,
      faulted: false,
      cancelled: false,
      effectiveStops: [],
      actualTrail: [],
      signalLimitKmh: 0,
      limitReason: "",
      position: { x: 0, y: 0 },
      headingRad: 0,
      passengers: 0,
    });
    const sig2e1 = starterOn("st-2-epe1")!;
    const withSelf = computeSignalAspects(graph, [mkPlatStopped("t-p1", "st-2-epe1", 210)], []);
    expect(withSelf[sig2e1.id].aspect).not.toBe("R");

    // 隣番線（2番線）の出発信号手前に他列車がいても1番線の出1Eは赤にならない
    const withNeighbor = computeSignalAspects(
      graph,
      [mkPlatStopped("t-p1", "st-2-epe1", 210), mkPlatStopped("t-p2", "st-2-epe2", 210)],
      [],
    );
    expect(withNeighbor[sig2e1.id].aspect).not.toBe("R");
  });
});
