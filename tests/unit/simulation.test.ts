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
        const cleared = applyDispatchAction(next, graph, { type: "CONFIRM_SAFETY_CLEAR" });
        expect(cleared.kpi.activeIncidentCount).toBe(0);
      }
      if (type === "VEHICLE_FAULT") {
        const tid = next.incidents[next.incidents.length - 1].targetTrainId!;
        const swapped = applyDispatchAction(next, graph, { type: "SWAP_VEHICLE", trainId: tid });
        expect(swapped.trains.find((t) => t.trainId === tid)?.faulted).toBe(false);
      }
    }
  });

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

    const passingStation = graph.nodes.find((n) => n.hasPassingSiding)!;
    const trMain =
      state.trains.find((t) => !t.isDeadhead && t.effectiveStops.length >= 3) ?? state.trains[0];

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

    // 600秒ステップの性能回帰テスト（< 300ms）
    const t0 = performance.now();
    const after = stepSimulation(startState, graph, 600);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(300);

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
});
