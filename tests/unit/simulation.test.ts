import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import { createSignalAspectConfig, computeTrainLengthM } from "../../src/core/control";
import { buildStationTopology } from "../../src/core/topology";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
  triggerRandomIncident,
} from "../../src/core/simulation";
import { getNodeGroupId } from "../../src/core/topology";
import type { IncidentType, Timetable, TrackGraph } from "../../src/core/types";

describe("運行シミュレーション・定時調整・早発防止・車庫留置・運行整理", () => {
  const demand = generateProceduralDemandMap(20261230);
  const graph = autoGenerateTrackNetwork(demand);
  const timetable = autoGenerateTimetable(demand, graph);

  it("5種類すべてのトラブルが発生でき、適切な解除・差替が可能", () => {
    let state = createInitialSimulationState(demand, graph, timetable, 42);
    state = stepSimulation(state, graph, 60);

    const types: IncidentType[] = [
      "PASSENGER_SURGE",
      "VEHICLE_FAULT",
      "EMERGENCY_STOP",
      "SIGNAL_POINT_FAULT",
      "LINE_SUSPENSION",
    ];
    for (const type of types) {
      const next = triggerRandomIncident(state, graph, type);
      expect(next.incidents[next.incidents.length - 1].type).toBe(type);

      if (type === "EMERGENCY_STOP") {
        // 発生直後は現場安全確認中（3分間）のため解除不可
        const tooEarly = applyDispatchAction(next, graph, { type: "CONFIRM_SAFETY_CLEAR" });
        expect(tooEarly.kpi.activeIncidentCount).toBe(1);
        const waited = stepSimulation(next, graph, 180);
        const cleared = applyDispatchAction(waited, graph, { type: "CONFIRM_SAFETY_CLEAR" });
        expect(cleared.kpi.activeIncidentCount).toBe(0);
      }
      if (type === "VEHICLE_FAULT") {
        const tid = next.incidents[next.incidents.length - 1].targetTrainId!;
        // 車両差替で即時復旧
        const swapped = applyDispatchAction(next, graph, { type: "SWAP_VEHICLE", trainId: tid });
        expect(swapped.trains.find((t) => t.trainId === tid)?.faulted).toBe(false);
        // 10分（600秒）経過で自動応急復旧
        const autoRecovered = stepSimulation(next, graph, 600);
        expect(autoRecovered.kpi.activeIncidentCount).toBe(0);
        expect(autoRecovered.trains.find((t) => t.trainId === tid)?.faulted).toBe(false);
      }
      if (type === "LINE_SUSPENSION") {
        const inc = next.incidents[next.incidents.length - 1];
        expect(inc.affectedZone).toBeDefined();
        expect(inc.affectedZone!.radiusM).toBeGreaterThanOrEqual(2800);
        expect((inc.affectedEdgeIds ?? []).length).toBeGreaterThanOrEqual(2);
        const dur = inc.estimatedClearAtSec - inc.startedAtSec;
        expect(dur).toBeGreaterThanOrEqual(12 * 3600);
        expect(dur).toBeLessThanOrEqual(24 * 3600);
        // 2時間経過しても半日〜1日の強風不通は自動復旧しない
        let stillBlocked = next;
        for (let i = 0; i < 12; i++) {
          stillBlocked = stepSimulation(stillBlocked, graph, 600);
        }
        expect(stillBlocked.incidents[stillBlocked.incidents.length - 1].resolved).toBe(false);
      }
    }
  }, 20000);

  it("早着しても発車時刻まで待機し、余裕時分がある場合は速度調整（pacingActive）する", () => {
    const simpleGraph: TrackGraph = {
      nodes: [
        { id: "s1", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "s2", name: "乙", kind: "station", position: { x: 1000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 1 },
        { id: "s3", name: "丙", kind: "station", position: { x: 2000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e1", fromNodeId: "s1", toNodeId: "s2", p0: { x: 0, y: 0 }, p1: { x: 300, y: 0 }, p2: { x: 700, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 2, gradePermille: 0, controlSystem: "ATC", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 2 },
        { id: "e2", fromNodeId: "s2", toNodeId: "s3", p0: { x: 1000, y: 0 }, p1: { x: 1300, y: 0 }, p2: { x: 1700, y: 0 }, p3: { x: 2000, y: 0 }, tracks: 2, gradePermille: 0, controlSystem: "ATC", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 2 },
      ],
      crossovers: [],
    };
    const simpleTt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "tr-pace",
          number: "1M",
          name: "ペース検証",
          trainClass: "local",
          direction: "outbound",
          cars: 4,
          capacity: 500,
          stops: [
            { nodeId: "s1", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: "s2", arrivalSec: 120, departureSec: 220, pass: false, platform: 1 },
            { nodeId: "s3", arrivalSec: 340, departureSec: 380, pass: false, platform: 1 },
          ],
        },
      ],
    };

    let state = createInitialSimulationState(demand, simpleGraph, simpleTt, 1);
    state = stepSimulation(state, simpleGraph, 25);
    expect(state.trains[0].pacingActive).toBe(true);

    // 乙駅到着後、発車時刻 220秒になるまで決して発車しないこと
    state = stepSimulation(state, simpleGraph, 160); // timeSec = 185
    expect(state.trains[0].status).toBe("stopped");
    expect(state.trains[0].currentStopIndex).toBe(1);
    expect(state.trains[0].limitReason).toBe("発車時刻待ち");

    // 220秒を超えると発車すること
    state = stepSimulation(state, simpleGraph, 45); // timeSec = 230
    expect(state.trains[0].status).toBe("running");
  });

  it("山切り・抑止・待避変更・全運休により全列車終了時にフェーズ2完了となる", () => {
    let state = createInitialSimulationState(demand, graph, timetable, 100);
    state = triggerRandomIncident(state, graph, "LINE_SUSPENSION");
    expect(state.depots.length).toBeGreaterThanOrEqual(2);

    const trMain =
      state.trains.find((t) => !t.isDeadhead && t.effectiveStops.length >= 3) ?? state.trains[0];
    const trStartGroup = getNodeGroupId(graph, trMain.effectiveStops[0].nodeId);
    const passingStation =
      graph.nodes.find(
        (n) =>
          n.hasPassingSiding &&
          getNodeGroupId(graph, n.id) !== trStartGroup &&
          trMain.effectiveStops.some((s) => getNodeGroupId(graph, s.nodeId) === getNodeGroupId(graph, n.id)),
      ) ?? graph.nodes.find((n) => n.hasPassingSiding && getNodeGroupId(graph, n.id) !== trStartGroup)!;

    state = applyDispatchAction(state, graph, { type: "HOLD_TRAIN", trainId: trMain.trainId });
    expect(state.trains.find((t) => t.trainId === trMain.trainId)?.heldByUser).toBe(true);
    state = applyDispatchAction(state, graph, { type: "RELEASE_HOLD", trainId: trMain.trainId });
    expect(state.trains.find((t) => t.trainId === trMain.trainId)?.heldByUser).toBe(false);
    state = applyDispatchAction(state, graph, {
      type: "CHANGE_PASSING_STATION",
      trainId: trMain.trainId,
      stationNodeId: passingStation.id,
    });
    state = applyDispatchAction(state, graph, {
      type: "SHORT_TURN",
      trainId: trMain.trainId,
      turnbackNodeId: passingStation.id,
    });
    const updatedMain = state.trains.find((t) => t.trainId === trMain.trainId)!;
    expect(getNodeGroupId(graph, updatedMain.shortTurnNodeId!)).toBe(getNodeGroupId(graph, passingStation.id));

    for (const tr of state.trains) {
      state = applyDispatchAction(state, graph, { type: "CANCEL_TRAIN", trainId: tr.trainId });
    }
    expect(state.phase2Complete).toBe(true);
    expect(state.phase2Reason).toBe("all_returned");
  });

  it("配置したカスタム信号（注意=50km/h・停止=0km/h）を遵守して複数エッジを連続走行する", () => {
    const g: TrackGraph = {
      nodes: [
        { id: "n1", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "n2", name: "分岐", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
        { id: "n3", name: "乙", kind: "station", position: { x: 2000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e1", fromNodeId: "n1", toNodeId: "n2", p0: { x: 0, y: 0 }, p1: { x: 300, y: 0 }, p2: { x: 700, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "e2", fromNodeId: "n2", toNodeId: "n3", p0: { x: 1000, y: 0 }, p1: { x: 1300, y: 0 }, p2: { x: 1700, y: 0 }, p3: { x: 2000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        {
          id: "sig-c1",
          name: "S1",
          edgeId: "e1",
          t: 0.1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("custom", { enabledAspects: ["R", "Y", "G"], speedLimitsKmh: { Y: 50, G: 120 } }),
        },
      ],
    };
    const tt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "t-multi",
          number: "1M",
          name: "連続",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 250,
          stops: [
            { nodeId: "n1", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: "n3", arrivalSec: 180, departureSec: 220, pass: false, platform: 1 },
          ],
        },
      ],
    };
    let s = createInitialSimulationState(demand, g, tt, 1);
    s = stepSimulation(s, g, 120);
    // e1 を越えて e2 に入っていること
    expect(s.trains[0].edgeId === "e2" || s.trains[0].status === "returned").toBe(true);
    expect(s.trains[0].speedKmh).toBeLessThanOrEqual(120);
  });

  it("車庫の個別留置スロットから重複なく出庫し、前列車到着までワープ待機し、stepSimulation(600) が高速完了する", () => {
    const startState = createInitialSimulationState(demand, graph, timetable, 7);
    const parkedInit = startState.parkedTrainsets ?? [];
    expect(parkedInit.length).toBeGreaterThanOrEqual(5);

    // 初期留置ノードがすべて固有（重複なし）
    const initNodes = new Set(parkedInit.map((p) => p.nodeId));
    expect(initNodes.size).toBe(parkedInit.length);

    // 600秒ステップの性能回帰テスト（キャッシュ・JIT ウォームアップ後に計測。42km/48本スケール・並列揺らぎ考慮で < 900ms）
    stepSimulation(startState, graph, 1);
    const t0 = performance.now();
    const after = stepSimulation(startState, graph, 600);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(900);

    // 編成チェーンがリンクされていること
    const chained = after.trains.find((t) => t.previousTrainId);
    expect(chained).toBeDefined();
  });

  it("赤信号（R）の手前で確実に停止し、信号位置を越えて冒進（SPAD）しない", () => {
    const g: TrackGraph = {
      nodes: [
        { id: "a", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "b", name: "乙", kind: "station", position: { x: 3000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 3 },
      ],
      edges: [
        {
          id: "e1",
          fromNodeId: "a",
          toNodeId: "b",
          p0: { x: 0, y: 0 },
          p1: { x: 1000, y: 0 },
          p2: { x: 2000, y: 0 },
          p3: { x: 3000, y: 0 },
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 120,
          minCurveRadiusM: 999999,
          lengthM: 3000,
          blockCount: 3,
        },
      ],
      crossovers: [],
      signals: [
        // 1500m 地点の閉塞信号（ahead 列車が 2400m に停止しているので R になる）
        { id: "sig-red", name: "閉塞1", edgeId: "e1", t: 0.5, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("4-aspect") },
      ],
    };

    const tt: Timetable = {
      startSec: 0,
      endSec: 900,
      trains: [
        {
          id: "t-ahead",
          number: "101M",
          name: "先行",
          trainClass: "local",
          direction: "outbound",
          cars: 4,
          capacity: 500,
          stops: [
            { nodeId: "a", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: "b", arrivalSec: 120, departureSec: 900, pass: false, platform: 1 },
          ],
        },
        {
          id: "t-follow",
          number: "103M",
          name: "後続",
          trainClass: "express",
          direction: "outbound",
          cars: 4,
          capacity: 500,
          stops: [
            { nodeId: "a", arrivalSec: 100, departureSec: 100, pass: false, platform: 1 },
            { nodeId: "b", arrivalSec: 220, departureSec: 900, pass: false, platform: 1 },
          ],
        },
      ],
    };

    let s = createInitialSimulationState(demand, g, tt, 1);
    // 先行列車を途中(2400m)で抑止し、後続列車を赤信号へ向かって走らせる
    s = stepSimulation(s, g, 95);
    s = applyDispatchAction(s, g, { type: "HOLD_TRAIN", trainId: "t-ahead" });
    s = stepSimulation(s, g, 140);

    const ahead = s.trains.find((t) => t.trainId === "t-ahead")!;
    const follow = s.trains.find((t) => t.trainId === "t-follow")!;
    expect(ahead.distanceOnEdgeM).toBeGreaterThan(1500);
    expect(s.signalAspects?.["sig-red"]?.aspect).toBe("R");
    // SPAD ゼロ: 赤信号 1500m を絶対に越えないこと
    expect(follow.distanceOnEdgeM).toBeLessThan(1500);
    expect(follow.speedKmh).toBe(0);
  });

  it("物理ホーム駅で先頭がホーム進行方向先端に揃って停車し、6両編成がはみ出さない", () => {
    let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const st1 = buildStationTopology(g, {
      id: "s1",
      name: "始発",
      position: { x: 0, y: 0 },
      trackCount: 1,
      km: 0,
      maxSpeedKmh: 100,
    });
    g = st1.graph;
    const st2 = buildStationTopology(g, {
      id: "s2",
      name: "到着",
      position: { x: 2000, y: 0 },
      trackCount: 1,
      km: 2,
      maxSpeedKmh: 100,
    });
    g = st2.graph;
    const st3 = buildStationTopology(g, {
      id: "s3",
      name: "終点",
      position: { x: 4000, y: 0 },
      trackCount: 1,
      km: 4,
      maxSpeedKmh: 100,
    });
    g = st3.graph;

    g = {
      ...g,
      edges: [
        ...g.edges,
        { id: "e-12", fromNodeId: st1.eastNodes[0].id, toNodeId: st2.westNodes[0].id, p0: st1.eastNodes[0].position, p1: { x: 700, y: 0 }, p2: { x: 1300, y: 0 }, p3: st2.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: st2.westNodes[0].position.x - st1.eastNodes[0].position.x, blockCount: 2, edgeRole: "mainline" },
        { id: "e-23", fromNodeId: st2.eastNodes[0].id, toNodeId: st3.westNodes[0].id, p0: st2.eastNodes[0].position, p1: { x: 2700, y: 0 }, p2: { x: 3300, y: 0 }, p3: st3.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: st3.westNodes[0].position.x - st2.eastNodes[0].position.x, blockCount: 2, edgeRole: "mainline" },
      ],
    };

    const tt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "t-plat",
          number: "101M",
          name: "ホーム検証",
          trainClass: "local",
          direction: "outbound",
          cars: 6,
          capacity: 800,
          stops: [
            { nodeId: st1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: st2.centerNodes[0].id, arrivalSec: 90, departureSec: 260, pass: false, platform: 1 },
            { nodeId: st3.centerNodes[0].id, arrivalSec: 360, departureSec: 400, pass: false, platform: 1 },
          ],
        },
      ],
    };

    let s = createInitialSimulationState(demand, g, tt, 1);
    s = stepSimulation(s, g, 180);
    const tr = s.trains[0];
    expect(tr.status).toBe("stopped");
    expect(tr.currentStopIndex).toBe(1);
    // st2 のホームは x in [1760, 2240] (480m)。先頭は 2212m (e端から28m手前)、後尾は 2212 - 325 = 1887m > 1760m！
    const trainLen = computeTrainLengthM(6);
    expect(tr.position.x).toBeGreaterThan(2180);
    expect(tr.position.x).toBeLessThan(2240);
    expect(tr.position.x - trainLen).toBeGreaterThan(1760);
  });

  it("単線対向列車・平面交差列車のいずれも同時進入せず安全に通過完了する", () => {
    // 1) 単線同一番線への対向同時発車: 同時に番線へ入らないこと
    const sGraph: TrackGraph = {
      nodes: [
        { id: "w0", name: "西", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "pw", name: "駅西", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1, stationGroupId: "st", platformNumber: 1 },
        { id: "pc", name: "駅", kind: "station", position: { x: 1240, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1.24, stationGroupId: "st", platformNumber: 1 },
        { id: "pe", name: "駅東", kind: "junction", position: { x: 1480, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.48, stationGroupId: "st", platformNumber: 1 },
        { id: "e0", name: "東", kind: "station", position: { x: 2480, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2.48 },
      ],
      edges: [
        { id: "ew", fromNodeId: "w0", toNodeId: "pw", p0: { x: 0, y: 0 }, p1: { x: 300, y: 0 }, p2: { x: 700, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "epw1", fromNodeId: "pw", toNodeId: "pc", p0: { x: 1000, y: 0 }, p1: { x: 1080, y: 0 }, p2: { x: 1160, y: 0 }, p3: { x: 1240, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 240, blockCount: 1, edgeRole: "platform", stationGroupId: "st", platformNumber: 1 },
        { id: "epe1", fromNodeId: "pc", toNodeId: "pe", p0: { x: 1240, y: 0 }, p1: { x: 1320, y: 0 }, p2: { x: 1400, y: 0 }, p3: { x: 1480, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 240, blockCount: 1, edgeRole: "platform", stationGroupId: "st", platformNumber: 1 },
        { id: "ee", fromNodeId: "pe", toNodeId: "e0", p0: { x: 1480, y: 0 }, p1: { x: 1800, y: 0 }, p2: { x: 2150, y: 0 }, p3: { x: 2480, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        { id: "hw", name: "西場", edgeId: "ew", t: 0.65, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "he", name: "東場", edgeId: "ee", t: 0.35, direction: "backward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const sTt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        { id: "tw", number: "101M", name: "西発", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, stops: [{ nodeId: "w0", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 }, { nodeId: "pc", arrivalSec: 120, departureSec: 600, pass: false, platform: 1 }] },
        { id: "te", number: "102M", name: "東発", trainClass: "local", direction: "inbound", cars: 2, capacity: 200, stops: [{ nodeId: "e0", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 }, { nodeId: "pc", arrivalSec: 120, departureSec: 600, pass: false, platform: 1 }] },
      ],
    };
    let s1 = createInitialSimulationState(demand, sGraph, sTt, 1);
    let bothInPlatform = false;
    for (let i = 0; i < 40; i++) {
      s1 = stepSimulation(s1, sGraph, 3);
      const asp = s1.signalAspects ?? {};
      expect(asp.hw?.aspect !== "R" && asp.he?.aspect !== "R").toBe(false);
      const tw = s1.trains.find((t) => t.trainId === "tw")!;
      const te = s1.trains.find((t) => t.trainId === "te")!;
      const inPlat = (eId: string | null) => eId === "epw1" || eId === "epe1";
      if (inPlat(tw.edgeId) && inPlat(te.edgeId)) bothInPlatform = true;
    }
    expect(bothInPlatform).toBe(false);

    // 2) 平面交差（東西線 × 南北線）: 衝突せず片方が待機後に両方完走できること
    const xGraph: TrackGraph = {
      nodes: [
        { id: "w", name: "西", kind: "station", position: { x: 0, y: 1000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "e", name: "東", kind: "station", position: { x: 2000, y: 1000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
        { id: "n", name: "北", kind: "station", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "s", name: "南", kind: "station", position: { x: 1000, y: 2000 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e-ew", fromNodeId: "w", toNodeId: "e", p0: { x: 0, y: 1000 }, p1: { x: 700, y: 1000 }, p2: { x: 1300, y: 1000 }, p3: { x: 2000, y: 1000 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 2000, blockCount: 2 },
        { id: "e-ns", fromNodeId: "n", toNodeId: "s", p0: { x: 1000, y: 0 }, p1: { x: 1000, y: 700 }, p2: { x: 1000, y: 1300 }, p3: { x: 1000, y: 2000 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 2000, blockCount: 2 },
      ],
      crossovers: [],
      signals: [
        { id: "sig-ew", name: "東西", edgeId: "e-ew", t: 0.35, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "sig-ns", name: "南北", edgeId: "e-ns", t: 0.35, direction: "forward", kind: "block", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const xTt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        { id: "tew", number: "1M", name: "東西", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, stops: [{ nodeId: "w", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 }, { nodeId: "e", arrivalSec: 120, departureSec: 200, pass: false, platform: 1 }] },
        { id: "tns", number: "3M", name: "南北", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, stops: [{ nodeId: "n", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 }, { nodeId: "s", arrivalSec: 120, departureSec: 200, pass: false, platform: 1 }] },
      ],
    };
    let sx = createInitialSimulationState(demand, xGraph, xTt, 1);
    let collided = false;
    for (let i = 0; i < 100; i++) {
      sx = stepSimulation(sx, xGraph, 3);
      const asp = sx.signalAspects ?? {};
      expect(asp["sig-ew"]?.aspect !== "R" && asp["sig-ns"]?.aspect !== "R").toBe(false);
      const a = sx.trains.find((t) => t.trainId === "tew")!;
      const b = sx.trains.find((t) => t.trainId === "tns")!;
      if (a.edgeId === "e-ew" && b.edgeId === "e-ns") {
        if (Math.abs(a.distanceOnEdgeM - 1000) < 40 && Math.abs(b.distanceOnEdgeM - 1000) < 40) {
          collided = true;
        }
      }
    }
    expect(collided).toBe(false);
    expect(sx.trains.every((t) => t.status === "returned")).toBe(true);
  });

  it("折返し駅で到着と同時に向き反転し、最後尾＝ホーム端からワープせず出発する（2両・4両）", () => {
    for (const cars of [2, 4]) {
      let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
      const st1 = buildStationTopology(g, { id: "s1", name: "始発", position: { x: 0, y: 0 }, trackCount: 1, km: 0, maxSpeedKmh: 100 });
      g = st1.graph;
      const st2 = buildStationTopology(g, { id: "s2", name: "折返", position: { x: 2000, y: 0 }, trackCount: 1, km: 2, maxSpeedKmh: 100 });
      g = st2.graph;
      g = {
        ...g,
        edges: [
          ...g.edges,
          { id: "e-12", fromNodeId: st1.eastNodes[0].id, toNodeId: st2.westNodes[0].id, p0: st1.eastNodes[0].position, p1: { x: 700, y: 0 }, p2: { x: 1300, y: 0 }, p3: st2.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: st2.westNodes[0].position.x - st1.eastNodes[0].position.x, blockCount: 2, edgeRole: "mainline" },
        ],
      };
      const tt: Timetable = {
        startSec: 0,
        endSec: 600,
        trains: [
          {
            id: "t-out",
            number: "101M",
            name: "往路",
            trainClass: "local",
            direction: "outbound",
            cars,
            capacity: cars * 145,
            trainsetId: "FT",
            stops: [
              { nodeId: st1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
              { nodeId: st2.centerNodes[0].id, arrivalSec: 120, departureSec: 120, pass: false, platform: 1 },
            ],
          },
          {
            id: "t-in",
            number: "102M",
            name: "復路",
            trainClass: "local",
            direction: "inbound",
            cars,
            capacity: cars * 145,
            trainsetId: "FT",
            stops: [
              { nodeId: st2.centerNodes[0].id, arrivalSec: 200, departureSec: 200, pass: false, platform: 1 },
              { nodeId: st1.centerNodes[0].id, arrivalSec: 340, departureSec: 340, pass: false, platform: 1 },
            ],
          },
        ],
      };

      const trainLen = computeTrainLengthM(cars);
      let s = createInitialSimulationState(demand, g, tt, 1);
      // 到着後・復路発車前の折返し待機状態（arrivedEndSign=+1, facingSign=-1 に即反転！）
      s = stepSimulation(s, g, 160);
      expect(s.trains.find((t) => t.trainId === "t-out")?.status).toBe("returned");
      const parked = s.parkedTrainsets?.find((p) => p.trainsetId === "FT");
      expect(parked?.arrivedEndSign).toBe(1);
      expect(parked?.facingSign).toBe(-1);

      // 復路発車直後: 新先頭が x = 2212 - trainLen 付近（西向き・ワープなし）から出発していること
      s = stepSimulation(s, g, 42); // timeSec = 202
      const tIn = s.trains.find((t) => t.trainId === "t-in")!;
      expect(tIn.status).toBe("running");
      const expectedNoseX = 2212 - trainLen;
      expect(tIn.position.x).toBeLessThanOrEqual(expectedNoseX + 2);
      expect(tIn.position.x).toBeGreaterThan(expectedNoseX - 25);
      expect(Math.cos(tIn.headingRad)).toBeLessThan(-0.9); // 確実に西向き
    }
  });

  it("通過駅（pass=true）で停止・座標スナップ・速度低下せずシームレスに通過完了する", () => {
    let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const st1 = buildStationTopology(g, { id: "s1", name: "始発", position: { x: 0, y: 0 }, trackCount: 1, km: 0, maxSpeedKmh: 120 });
    g = st1.graph;
    const st2 = buildStationTopology(g, { id: "s2", name: "通過駅", position: { x: 2500, y: 0 }, trackCount: 1, km: 2.5, maxSpeedKmh: 120 });
    g = st2.graph;
    const st3 = buildStationTopology(g, { id: "s3", name: "終点", position: { x: 5000, y: 0 }, trackCount: 1, km: 5.0, maxSpeedKmh: 120 });
    g = st3.graph;
    g = {
      ...g,
      edges: [
        ...g.edges,
        { id: "e-12", fromNodeId: st1.eastNodes[0].id, toNodeId: st2.westNodes[0].id, p0: st1.eastNodes[0].position, p1: { x: 900, y: 0 }, p2: { x: 1600, y: 0 }, p3: st2.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: st2.westNodes[0].position.x - st1.eastNodes[0].position.x, blockCount: 2, edgeRole: "mainline" },
        { id: "e-23", fromNodeId: st2.eastNodes[0].id, toNodeId: st3.westNodes[0].id, p0: st2.eastNodes[0].position, p1: { x: 3400, y: 0 }, p2: { x: 4100, y: 0 }, p3: st3.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 120, minCurveRadiusM: 999999, lengthM: st3.westNodes[0].position.x - st2.eastNodes[0].position.x, blockCount: 2, edgeRole: "mainline" },
      ],
    };

    const tt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "t-pass",
          number: "901M",
          name: "特急通過",
          trainClass: "express",
          direction: "outbound",
          cars: 4,
          capacity: 580,
          stops: [
            { nodeId: st1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: st2.centerNodes[0].id, arrivalSec: 95, departureSec: 95, pass: true, passTimeSpecified: false, platform: 1 },
            { nodeId: st3.centerNodes[0].id, arrivalSec: 190, departureSec: 210, pass: false, platform: 1 },
          ],
        },
      ],
    };

    let s = createInitialSimulationState(demand, g, tt, 1);
    let sawStoppedAtMid = false;
    let speedWhenCrossingMid = 0;
    let sawTraveledPlatformOnPass = false;
    let prevStopIdx = 0;

    for (let i = 0; i < 260; i++) {
      s = stepSimulation(s, g, 1);
      const tr = s.trains[0];
      if (tr.currentStopIndex === 1 && tr.status === "stopped") {
        sawStoppedAtMid = true;
      }
      if (prevStopIdx === 0 && tr.currentStopIndex === 1) {
        speedWhenCrossingMid = tr.speedKmh;
        sawTraveledPlatformOnPass = Boolean(
          tr.traveledEdges?.some((te) => te.edgeId.includes("s2-epw1")),
        );
      }
      prevStopIdx = tr.currentStopIndex;
      if (tr.status === "returned") break;
    }

    expect(sawStoppedAtMid).toBe(false);
    expect(speedWhenCrossingMid).toBeGreaterThan(50);
    expect(sawTraveledPlatformOnPass).toBe(true);
    expect(s.trains[0].status).toBe("returned");
  });

  it("折返し時の番線不一致が到達可能なら起動時自動補正、到達不能なら発車抑止してワープを防ぐ", () => {
    // 1) 到達可能（両番線に本線接続あり）→ 自動補正でそのまま発車
    let gOk: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const a1 = buildStationTopology(gOk, { id: "a", name: "始発", position: { x: 0, y: 0 }, trackCount: 2, km: 0, maxSpeedKmh: 100 });
    gOk = a1.graph;
    const b1 = buildStationTopology(gOk, { id: "b", name: "折返", position: { x: 2000, y: 0 }, trackCount: 2, km: 2, maxSpeedKmh: 100 });
    gOk = b1.graph;
    gOk = {
      ...gOk,
      edges: [
        ...gOk.edges,
        { id: "em1", fromNodeId: a1.eastNodes[0].id, toNodeId: b1.westNodes[0].id, p0: a1.eastNodes[0].position, p1: { x: 700, y: -30 }, p2: { x: 1300, y: -30 }, p3: b1.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1520, blockCount: 2, edgeRole: "mainline" },
        { id: "em2", fromNodeId: a1.eastNodes[1].id, toNodeId: b1.westNodes[1].id, p0: a1.eastNodes[1].position, p1: { x: 700, y: 30 }, p2: { x: 1300, y: 30 }, p3: b1.westNodes[1].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1520, blockCount: 2, edgeRole: "mainline" },
      ],
    };
    const ttMismatchOk: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "t1",
          number: "101M",
          name: "往路",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 290,
          trainsetId: "FX",
          stops: [
            { nodeId: a1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: b1.centerNodes[0].id, arrivalSec: 120, departureSec: 120, pass: false, platform: 1 },
          ],
        },
        {
          id: "t2",
          number: "102M",
          name: "復路",
          trainClass: "local",
          direction: "inbound",
          cars: 2,
          capacity: 290,
          trainsetId: "FX",
          stops: [
            { nodeId: b1.centerNodes[1].id, arrivalSec: 180, departureSec: 180, pass: false, platform: 2 },
            { nodeId: a1.centerNodes[0].id, arrivalSec: 320, departureSec: 320, pass: false, platform: 1 },
          ],
        },
      ],
    };
    const sOk = createInitialSimulationState(demand, gOk, ttMismatchOk, 1);
    expect(sOk.trains.find((t) => t.trainId === "t2")?.effectiveStops[0].nodeId).toBe(b1.centerNodes[0].id);

    // 2) 物理的に到達不能（2番線のみ片側遮断で1番線→2番線へ移れない）→ 発車抑止してワープしない
    const gBlock: TrackGraph = {
      ...gOk,
      edges: gOk.edges.filter((e) => e.id !== "em2"),
      signals: [
        { id: "sb1-in", name: "1番進入", edgeId: b1.eastNodes[0].id, t: 0.5, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    const gBlockIsolated: TrackGraph = {
      ...gBlock,
      nodes: [
        ...gBlock.nodes,
        { id: "iso", name: "孤立駅", kind: "station", position: { x: 4000, y: 500 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 4 },
      ],
      edges: [
        ...gBlock.edges,
        { id: "e-iso", fromNodeId: b1.eastNodes[1].id, toNodeId: "iso", p0: b1.eastNodes[1].position, p1: { x: 2800, y: 200 }, p2: { x: 3400, y: 400 }, p3: { x: 4000, y: 500 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1800, blockCount: 1, edgeRole: "mainline" },
      ],
    };
    const ttMismatchBlocked: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "tb1",
          number: "201M",
          name: "往路",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 290,
          trainsetId: "FY",
          stops: [
            { nodeId: a1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: b1.centerNodes[0].id, arrivalSec: 120, departureSec: 120, pass: false, platform: 1 },
          ],
        },
        {
          id: "tb2",
          number: "202M",
          name: "復路",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 290,
          trainsetId: "FY",
          stops: [
            { nodeId: b1.centerNodes[1].id, arrivalSec: 180, departureSec: 180, pass: false, platform: 2 },
            { nodeId: "iso", arrivalSec: 320, departureSec: 320, pass: false, platform: 1 },
          ],
        },
      ],
    };
    let sBlk = createInitialSimulationState(demand, gBlockIsolated, ttMismatchBlocked, 1);
    sBlk = stepSimulation(sBlk, gBlockIsolated, 240);
    const tb2 = sBlk.trains.find((t) => t.trainId === "tb2")!;
    expect(tb2.status).toBe("scheduled");
    expect(tb2.limitReason).toBe("番線不一致（ワープ防止抑止）");
  });

  it("無信号区間でも同一駅番線に2列車が重複進入しない", () => {
    let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const st1 = buildStationTopology(g, { id: "s1", name: "出発", position: { x: 0, y: 0 }, trackCount: 1, km: 0, maxSpeedKmh: 90 });
    g = st1.graph;
    const st2 = buildStationTopology(g, { id: "s2", name: "目標", position: { x: 1600, y: 0 }, trackCount: 1, km: 1.6, maxSpeedKmh: 90 });
    g = st2.graph;
    g = {
      ...g,
      edges: [
        ...g.edges,
        {
          id: "e-unsig",
          fromNodeId: st1.eastNodes[0].id,
          toNodeId: st2.westNodes[0].id,
          p0: st1.eastNodes[0].position,
          p1: { x: 550, y: 0 },
          p2: { x: 1050, y: 0 },
          p3: st2.westNodes[0].position,
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 90,
          minCurveRadiusM: 999999,
          lengthM: st2.westNodes[0].position.x - st1.eastNodes[0].position.x,
          blockCount: 2,
          edgeRole: "mainline",
        },
      ],
    };

    const tt: Timetable = {
      startSec: 0,
      endSec: 600,
      trains: [
        {
          id: "u1",
          number: "1M",
          name: "先発",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 290,
          stops: [
            { nodeId: st1.centerNodes[0].id, arrivalSec: 0, departureSec: 0, pass: false, platform: 1 },
            { nodeId: st2.centerNodes[0].id, arrivalSec: 90, departureSec: 500, pass: false, platform: 1 },
          ],
        },
        {
          id: "u2",
          number: "3M",
          name: "後続",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 290,
          stops: [
            { nodeId: st1.centerNodes[0].id, arrivalSec: 40, departureSec: 40, pass: false, platform: 1 },
            { nodeId: st2.centerNodes[0].id, arrivalSec: 130, departureSec: 500, pass: false, platform: 1 },
          ],
        },
      ],
    };

    let s = createInitialSimulationState(demand, g, tt, 1);
    let overlapCount = 0;
    for (let i = 0; i < 160; i++) {
      s = stepSimulation(s, g, 1);
      const t1 = s.trains.find((t) => t.trainId === "u1")!;
      const t2 = s.trains.find((t) => t.trainId === "u2")!;
      const onS2Plat = (edgeId: string | null) => Boolean(edgeId && edgeId.startsWith("s2-ep"));
      if (onS2Plat(t1.edgeId) && onS2Plat(t2.edgeId)) overlapCount++;
    }
    expect(overlapCount).toBe(0);
  });

  it("デフォルト自動生成マップ・ダイヤで出発信号が青になって朝ラッシュを永久スタックなく正常運行する", () => {
    let s = createInitialSimulationState(demand, graph, timetable, 20261230);
    const targetEnd = 9 * 3600 + 30 * 60;
    while (s.timeSec < targetEnd) {
      s = stepSimulation(s, graph, 20);
    }
    const started = s.trains.filter(
      (t) => t.status === "running" || t.status === "returned",
    );
    const stuck = s.trains.filter((t) => t.status === "running" && t.delaySec > 600);
    const onTime = started.filter((t) => t.delaySec <= 60).length;
    expect(stuck.length).toBe(0);
    expect(started.length).toBeGreaterThanOrEqual(40);
    expect(onTime / Math.max(1, started.length)).toBeGreaterThanOrEqual(0.9);
  }, 25000);

  it("開始直後に初期遅延が発生せず、開始後15分間も全列車の遅延が30秒未満に収まる", () => {
    let s = createInitialSimulationState(demand, graph, timetable, 20261230);
    const earliestDep = Math.min(...timetable.trains.map((t) => t.stops[0].departureSec));
    expect(s.timeSec).toBeLessThanOrEqual(earliestDep);
    expect(Math.max(...s.trains.map((t) => t.delaySec))).toBe(0);

    for (let sec = 0; sec < 900; sec += 20) {
      s = stepSimulation(s, graph, 20);
    }
    expect(Math.max(...s.trains.map((t) => t.delaySec))).toBeLessThan(30);
  });

  it("朝ラッシュは日中より乗降遅延が大きくなり、先行列車との間隔拡大でバンチング遅延が発生する", () => {
    const stations = graph.nodes.filter((n) => n.kind === "station" && n.stationGroupId === "st-1");
    const st1 = stations[0];
    const st2 = graph.nodes.find((n) => n.kind === "station" && n.stationGroupId === "st-2" && n.platformNumber === 1)!;
    const st3 = graph.nodes.find((n) => n.kind === "station" && n.stationGroupId === "st-3" && n.platformNumber === 1)!;

    const runShortDwellAt = (departSec: number, prevDepSec?: number) => {
      const miniTt: Timetable = {
        startSec: departSec - 60,
        endSec: departSec + 3600,
        trains: [
          {
            id: "tr-dwell-test",
            number: "901M",
            name: "乗降テスト",
            trainClass: "local",
            direction: "outbound",
            cars: 4,
            capacity: 580,
            stops: [
              { nodeId: st1.id, arrivalSec: departSec, departureSec: departSec, pass: false, platform: st1.platformNumber ?? 1 },
              { nodeId: st2.id, arrivalSec: departSec + 280, departureSec: departSec + 300, pass: false, platform: st2.platformNumber ?? 1 },
              { nodeId: st3.id, arrivalSec: departSec + 580, departureSec: departSec + 600, pass: false, platform: st3.platformNumber ?? 1 },
            ],
          },
        ],
      };
      let sim = createInitialSimulationState(demand, graph, miniTt, 123);
      if (prevDepSec !== undefined) {
        sim = {
          ...sim,
          lastStationDepartureSec: {
            "st-2:outbound": prevDepSec,
          },
        };
      }
      let peakReq = 0;
      let peakReason = "";
      let peakDelay = 0;
      for (let i = 0; i < 420; i++) {
        sim = stepSimulation(sim, graph, 1);
        const tr = sim.trains[0];
        if (tr.requiredDwellSec && tr.requiredDwellSec > peakReq) {
          peakReq = tr.requiredDwellSec;
          peakReason = tr.dwellDelayReason ?? "";
        }
        if (tr.delaySec > peakDelay) peakDelay = tr.delaySec;
      }
      return { peakReq, peakReason, peakDelay };
    };

    const rush = runShortDwellAt(8 * 3600);
    const day = runShortDwellAt(13 * 3600);
    expect(rush.peakReq).toBeGreaterThan(20);
    expect(rush.peakReq).toBeGreaterThan(day.peakReq);

    const normalGap = runShortDwellAt(8 * 3600, 8 * 3600 + 280 - 360);
    const wideGap = runShortDwellAt(8 * 3600, 8 * 3600 + 280 - 1080);
    expect(wideGap.peakReq).toBeGreaterThan(normalGap.peakReq);
    expect(wideGap.peakReason).toBe("bunching");
  });

  it("遅延発生時、先行列車がすでにホームを抜けて次区間へ進出済みなのにホーム手前スロートで誤停止しない", () => {
    let s = createInitialSimulationState(demand, graph, timetable, 20261230);
    let falseThroatStops = 0;

    for (let sec = 0; sec < 3600; sec++) {
      if (sec === 900) {
        s = triggerRandomIncident(s, graph, "PASSENGER_SURGE");
      }
      s = stepSimulation(s, graph, 1);

      for (const tr of s.trains) {
        if (tr.status !== "running" || !tr.edgeId || tr.speedKmh >= 5) continue;
        if (!tr.edgeId.includes("-thw-") && !tr.edgeId.includes("-the-")) continue;
        if (!tr.limitReason.includes("同番線占有") && !tr.limitReason.includes("停止現示")) continue;

        const nextStep = tr.legPaths?.[tr.currentStopIndex]?.[(tr.currentLegStepIndex ?? 0) + 1];
        if (!nextStep) continue;
        const nextEdge = graph.edges.find((e) => e.id === nextStep.edgeId);
        if (!nextEdge || nextEdge.edgeRole !== "platform" || !nextEdge.stationGroupId) continue;

        // 実際にそのホーム（stationGroupId + platformNumber）上に物理的に在線している他列車がいないのに停止していないか
        const physicallyOccupied = s.trains.some((o) => {
          if (o.trainId === tr.trainId || o.cancelled || o.status === "scheduled" || o.status === "returned") {
            return false;
          }
          if (!o.edgeId) return false;
          const oEdge = graph.edges.find((e) => e.id === o.edgeId);
          if (!oEdge) return false;
          if (
            oEdge.edgeRole === "platform" &&
            oEdge.stationGroupId === nextEdge.stationGroupId &&
            oEdge.platformNumber === nextEdge.platformNumber
          ) {
            return true;
          }
          const oLen = computeTrainLengthM(o.cars);
          const oHeadProg = o.edgeReversed ? oEdge.lengthM - o.distanceOnEdgeM : o.distanceOnEdgeM;
          let remTail = oLen - oHeadProg;
          for (const te of o.traveledEdges ?? []) {
            if (remTail <= 0) break;
            const pe = graph.edges.find((e) => e.id === te.edgeId);
            if (!pe) break;
            if (
              pe.edgeRole === "platform" &&
              pe.stationGroupId === nextEdge.stationGroupId &&
              pe.platformNumber === nextEdge.platformNumber
            ) {
              return true;
            }
            remTail -= pe.lengthM;
          }
          return false;
        });

        if (!physicallyOccupied) falseThroatStops++;
      }
    }

    expect(falseThroatStops).toBe(0);
  }, 20000);

  it("構造共有・稼働中絞り込み最適化後も 10分一括と 1秒×600回が完全一致する", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const init = createInitialSimulationState(dm, graph, tt, 20261230);

    // 朝ラッシュの途中から開始
    let base = init;
    const targetStart = 7 * 3600 + 20 * 60;
    while (base.timeSec < targetStart) {
      base = stepSimulation(base, graph, Math.min(600, targetStart - base.timeSec));
    }

    const bulk = stepSimulation(base, graph, 600);
    let stepByStep = base;
    for (let i = 0; i < 600; i++) {
      stepByStep = stepSimulation(stepByStep, graph, 1);
    }

    expect(Math.round(bulk.timeSec)).toBe(Math.round(stepByStep.timeSec));
    expect(bulk.kpi.onTimeRate).toBeCloseTo(stepByStep.kpi.onTimeRate, 5);
    expect(bulk.kpi.avgDelaySec).toBeCloseTo(stepByStep.kpi.avgDelaySec, 3);
    expect(bulk.trains.length).toBe(stepByStep.trains.length);
    for (let i = 0; i < bulk.trains.length; i++) {
      expect(bulk.trains[i].status).toBe(stepByStep.trains[i].status);
      expect(bulk.trains[i].edgeId).toBe(stepByStep.trains[i].edgeId);
      expect(bulk.trains[i].distanceOnEdgeM).toBeCloseTo(stepByStep.trains[i].distanceOnEdgeM, 3);
    }
  }, 20000);
});
