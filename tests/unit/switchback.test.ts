import { describe, expect, it } from "vitest";
import { refreshEdgeGeometry } from "../../src/core/bezier";
import { createInitialSimulationState, stepSimulation } from "../../src/core/simulation";
import { createCustomTrainSchedule, updateTrainStopTimes } from "../../src/core/timetable";
import { computeRoutePathWithWaypoints, deleteStopMarkerNode, placeStopMarkerOnEdge } from "../../src/core/topology";
import { createSignalAspectConfig } from "../../src/core/control";
import type { DemandMap, Timetable, TrackEdge, TrackGraph, TrackNode } from "../../src/core/types";

function buildZSwitchbackGraph(): TrackGraph {
  // 西駅A (0,0) -> スイッチバック駅SB (2000,0) <- 南駅B (0, 600)
  // A→SB と SB→B の両方が西側に出ているため、SB駅で進行方向反転（スイッチバック）が必須
  const nodes: TrackNode[] = [
    { id: "st-a", name: "西駅A", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0, platformNumber: 1 },
    { id: "st-sb", name: "スイッチバック駅", kind: "station", position: { x: 2000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2, platformNumber: 1 },
    { id: "st-b", name: "南駅B", kind: "station", position: { x: 0, y: 800 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 4, platformNumber: 1 },
  ];

  const makeEdge = (id: string, a: TrackNode, b: TrackNode): TrackEdge =>
    refreshEdgeGeometry({
      id,
      fromNodeId: a.id,
      toNodeId: b.id,
      p0: { ...a.position },
      p1: { x: a.position.x + (b.position.x - a.position.x) * 0.33, y: a.position.y + (b.position.y - a.position.y) * 0.33 },
      p2: { x: a.position.x + (b.position.x - a.position.x) * 0.67, y: a.position.y + (b.position.y - a.position.y) * 0.67 },
      p3: { ...b.position },
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 90,
      minCurveRadiusM: 999999,
      lengthM: Math.hypot(b.position.x - a.position.x, b.position.y - a.position.y),
      blockCount: 1,
      edgeRole: "mainline",
    });

  return {
    nodes,
    edges: [makeEdge("e-1", nodes[0], nodes[1]), makeEdge("e-2", nodes[2], nodes[1])],
    crossovers: [],
    signals: [],
  };
}

describe("Switchback special operation", () => {
  it("routes through a Z-type switchback station, enforces stop/no-pass, and completes simulation", () => {
    const graph = buildZSwitchbackGraph();
    const path = computeRoutePathWithWaypoints(graph, "st-a", "st-b", []);
    expect(path).not.toBeNull();
    expect(path!.length).toBe(2);
    expect(path![1].switchbackAtStart).toBe(true);

    const tr = createCustomTrainSchedule(graph, {
      id: "tr-sb-1",
      number: "501M",
      trainClass: "rapid",
      cars: 2,
      startNodeId: "st-a",
      endNodeId: "st-b",
      departSec: 8 * 3600,
    });
    expect(tr).not.toBeNull();
    const sbStop = tr!.stops.find((s) => s.nodeId === "st-sb");
    expect(sbStop).toBeDefined();
    expect(sbStop!.switchback).toBe(true);
    expect(sbStop!.pass).toBe(false);
    expect(sbStop!.departureSec - sbStop!.arrivalSec).toBeGreaterThanOrEqual(90);

    // 通過へ変更しようとしてもガードされること
    const tt: Timetable = { startSec: 8 * 3600 - 60, endSec: 9 * 3600, trains: [tr!] };
    const sbIdx = tr!.stops.findIndex((s) => s.nodeId === "st-sb");
    const guardedTt = updateTrainStopTimes(tt, tr!.id, sbIdx, { pass: true });
    expect(guardedTt.trains[0].stops[sbIdx].pass).toBe(false);

    // シミュレーション完走確認
    const dm: DemandMap = {
      id: "dm-sb",
      name: "SBテスト",
      description: "",
      widthMeters: 4000,
      heightMeters: 2000,
      zones: [],
      odPairs: [],
      targetTransportRate: 0,
      targetTravelTimeRate: 0,
    };
    let sim = createInitialSimulationState(dm, graph, tt, 1);
    sim = stepSimulation(sim, graph, 1800);
    expect(sim.trains[0].status).toBe("returned");
  });

  it("places and deletes stop_marker preserving signals, and runs Shojaku-style forward-then-reverse depot shunting", () => {
    // 駅A (0,0) -> 分岐J (1200,0) -> 本線先E (2400,0)
    //                    \-> 車庫D (200, 500) （西向き・駅A側へ分岐）
    // 駅Aから分岐Jを通り本線先E側の停止位置目標(sm-1)まで前進し、そこで折返して車庫Dへ入庫する（正雀スタイル）
    const nodes: TrackNode[] = [
      { id: "st-a", name: "正雀駅", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0, platformNumber: 1 },
      { id: "j-1", name: "分岐J", kind: "junction", position: { x: 1200, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.2 },
      { id: "st-e", name: "本線東", kind: "station", position: { x: 2400, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2.4, platformNumber: 1 },
      { id: "dp-1", name: "車庫1番", kind: "depot", position: { x: 200, y: 500 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0.2, platformNumber: 1 },
    ];
    const mkEdge = (id: string, a: TrackNode, b: TrackNode): TrackEdge =>
      refreshEdgeGeometry({
        id,
        fromNodeId: a.id,
        toNodeId: b.id,
        p0: { ...a.position },
        p1: { x: a.position.x + (b.position.x - a.position.x) * 0.33, y: a.position.y + (b.position.y - a.position.y) * 0.33 },
        p2: { x: a.position.x + (b.position.x - a.position.x) * 0.67, y: a.position.y + (b.position.y - a.position.y) * 0.67 },
        p3: { ...b.position },
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 80,
        minCurveRadiusM: 999999,
        lengthM: Math.hypot(b.position.x - a.position.x, b.position.y - a.position.y),
        blockCount: 1,
        edgeRole: "mainline",
      });

    const baseGraph: TrackGraph = {
      nodes,
      edges: [
        mkEdge("e-aj", nodes[0], nodes[1]),
        mkEdge("e-je", nodes[1], nodes[2]),
        mkEdge("e-dj", nodes[3], nodes[1]),
      ],
      crossovers: [],
      signals: [
        {
          id: "sig-je",
          name: "本線東閉塞",
          edgeId: "e-je",
          t: 0.8,
          direction: "forward",
          kind: "block",
          aspectConfig: createSignalAspectConfig("3-aspect"),
        },
        {
          id: "sig-je-shunt",
          name: "入換信号",
          edgeId: "e-je",
          t: 0.2,
          direction: "backward",
          kind: "shunt",
          allowBackEntry: true,
          aspectConfig: createSignalAspectConfig("3-aspect"),
        },
      ],
    };

    // 本線東側エッジ(e-je)の t=0.4 に停止位置目標を配置
    const placed = placeStopMarkerOnEdge(baseGraph, "e-je", 0.4, { name: "引上停目1" });
    expect(placed).not.toBeNull();
    const { graph, node: marker } = placed!;
    expect(marker.kind).toBe("stop_marker");
    expect(marker.name).toBe("引上停目1");
    expect(graph.edges.length).toBe(baseGraph.edges.length + 1);
    // 既存信号が分割後の後半エッジへ再マップされていること
    const remappedSig = graph.signals?.find((s) => s.id === "sig-je");
    expect(remappedSig).toBeDefined();
    expect(remappedSig!.edgeId).not.toBe("e-je");

    const markerWp = { id: "wp-sm-1", kind: "node" as const, refId: marker.id, label: marker.name };
    expect(computeRoutePathWithWaypoints(graph, "st-a", marker.id, [])).not.toBeNull();
    expect(computeRoutePathWithWaypoints(graph, marker.id, "dp-1", [])).not.toBeNull();
    expect(computeRoutePathWithWaypoints(graph, "st-a", "dp-1", [markerWp])).not.toBeNull();

    // 駅A → 引上停目1（スイッチバック・25秒停車）→ 車庫1番 の入庫回送ダイヤを作成
    const tr = createCustomTrainSchedule(graph, {
      id: "tr-shojaku",
      number: "回901",
      trainClass: "deadhead",
      isDeadhead: true,
      cars: 4,
      startNodeId: "st-a",
      endNodeId: "dp-1",
      departSec: 10 * 3600,
      waypoints: [markerWp],
      switchbackDwellSec: 25,
    });
    expect(tr).not.toBeNull();
    const markerStop = tr!.stops.find((s) => s.nodeId === marker.id);
    expect(markerStop).toBeDefined();
    expect(markerStop!.switchback).toBe(true);
    expect(markerStop!.departureSec - markerStop!.arrivalSec).toBe(25);

    const tt: Timetable = { startSec: 10 * 3600 - 60, endSec: 11 * 3600, trains: [tr!] };
    const dm: DemandMap = {
      id: "dm-shojaku",
      name: "正雀入換テスト",
      description: "",
      widthMeters: 4000,
      heightMeters: 2000,
      zones: [],
      odPairs: [],
      targetTransportRate: 0,
      targetTravelTimeRate: 0,
    };
    let sim = createInitialSimulationState(dm, graph, tt, 1);
    sim = stepSimulation(sim, graph, 1800);
    expect(sim.trains[0].status).toBe("returned");

    // 停止目標削除でエッジが 1 本に復元され、信号も保持されること
    const restored = deleteStopMarkerNode(graph, marker.id);
    expect(restored.nodes.find((n) => n.id === marker.id)).toBeUndefined();
    expect(restored.edges.length).toBe(baseGraph.edges.length);
    expect(restored.signals?.find((s) => s.id === "sig-je")).toBeDefined();
  });

  it("automatically holds a local train for two consecutive scheduled passing expresses without manual overtake flag", () => {
    // 駅A (0,0) -> 分岐W (1000,0) -> [本線B-p1 / 副本線B-p2（実ホームエッジ付）] -> 合流E (3000,0) -> 駅C (4500,0)
    const nodes: TrackNode[] = [
      { id: "st-a", name: "始発A", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0, platformNumber: 1 },
      { id: "j-w", name: "B西分岐", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
      { id: "st-b-w1", name: "待避駅B西1", kind: "junction", position: { x: 1760, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.76, stationGroupId: "st-b", platformNumber: 1 },
      { id: "st-b-p1", name: "待避駅B", kind: "station", position: { x: 2000, y: 0 }, tracks: 1, hasPassingSiding: true, canTurnback: true, km: 2, stationGroupId: "st-b", platformNumber: 1 },
      { id: "st-b-e1", name: "待避駅B東1", kind: "junction", position: { x: 2240, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 2.24, stationGroupId: "st-b", platformNumber: 1 },
      { id: "st-b-w2", name: "待避駅B西2", kind: "junction", position: { x: 1760, y: 120 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1.76, stationGroupId: "st-b", platformNumber: 2 },
      { id: "st-b-p2", name: "待避駅B", kind: "station", position: { x: 2000, y: 120 }, tracks: 1, hasPassingSiding: true, canTurnback: true, km: 2, stationGroupId: "st-b", platformNumber: 2 },
      { id: "st-b-e2", name: "待避駅B東2", kind: "junction", position: { x: 2240, y: 120 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 2.24, stationGroupId: "st-b", platformNumber: 2 },
      { id: "j-e", name: "B東合流", kind: "junction", position: { x: 3000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 3 },
      { id: "st-c", name: "終点C", kind: "station", position: { x: 4500, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 4.5, platformNumber: 1 },
    ];
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    const mkEdge = (
      id: string,
      aId: string,
      bId: string,
      role: TrackEdge["edgeRole"] = "mainline",
      platNum?: number,
    ): TrackEdge => {
      const a = byId[aId];
      const b = byId[bId];
      return refreshEdgeGeometry({
        id,
        fromNodeId: a.id,
        toNodeId: b.id,
        p0: { ...a.position },
        p1: { x: a.position.x + (b.position.x - a.position.x) * 0.33, y: a.position.y + (b.position.y - a.position.y) * 0.33 },
        p2: { x: a.position.x + (b.position.x - a.position.x) * 0.67, y: a.position.y + (b.position.y - a.position.y) * 0.67 },
        p3: { ...b.position },
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 100,
        minCurveRadiusM: 999999,
        lengthM: Math.hypot(b.position.x - a.position.x, b.position.y - a.position.y),
        blockCount: 2,
        edgeRole: role,
        ...(platNum !== undefined ? { stationGroupId: "st-b", platformNumber: platNum } : {}),
      });
    };

    const graph: TrackGraph = {
      nodes,
      edges: [
        mkEdge("e-aw", "st-a", "j-w"),
        mkEdge("e-wb1", "j-w", "st-b-w1", "turnout"),
        mkEdge("e-epw1", "st-b-w1", "st-b-p1", "platform", 1),
        mkEdge("e-epe1", "st-b-p1", "st-b-e1", "platform", 1),
        mkEdge("e-b1e", "st-b-e1", "j-e", "turnout"),
        mkEdge("e-wb2", "j-w", "st-b-w2", "turnout"),
        mkEdge("e-epw2", "st-b-w2", "st-b-p2", "platform", 2),
        mkEdge("e-epe2", "st-b-p2", "st-b-e2", "platform", 2),
        mkEdge("e-b2e", "st-b-e2", "j-e", "turnout"),
        mkEdge("e-ec", "j-e", "st-c"),
      ],
      crossovers: [],
      signals: [
        {
          id: "sig-b-home",
          name: "待避駅B場内",
          edgeId: "e-aw",
          t: 0.85,
          direction: "forward",
          kind: "home",
          aspectConfig: createSignalAspectConfig("3-aspect"),
        },
        {
          id: "sig-b1-start",
          name: "待避駅B1番出発",
          edgeId: "e-epe1",
          t: 0.85,
          direction: "forward",
          kind: "starter",
          aspectConfig: createSignalAspectConfig("3-aspect"),
        },
        {
          id: "sig-b2-start",
          name: "待避駅B2番出発",
          edgeId: "e-epe2",
          t: 0.85,
          direction: "forward",
          kind: "starter",
          aspectConfig: createSignalAspectConfig("3-aspect"),
        },
      ],
    };

    const t0 = 8 * 3600;
    // 普通列車: A 08:00発 -> B(2番線) 08:02着 / 08:09発（手動 overtake フラグなし）-> C 08:13着
    const localTr = {
      id: "tr-local",
      number: "101M",
      name: "普通101M",
      trainClass: "local" as const,
      direction: "outbound" as const,
      cars: 4,
      capacity: 560,
      stops: [
        { nodeId: "st-a", stationName: "始発A", arrivalSec: t0, departureSec: t0, platform: 1, pass: false },
        { nodeId: "st-b-p2", stationName: "待避駅B", arrivalSec: t0 + 120, departureSec: t0 + 540, platform: 2, pass: false },
        { nodeId: "st-c", stationName: "終点C", arrivalSec: t0 + 780, departureSec: t0 + 780, platform: 1, pass: false },
      ],
    };
    // 特急1号: A 08:03発 -> B(1番線) 08:05通過 -> C 08:08着
    const exp1 = {
      id: "tr-exp1",
      number: "1M",
      name: "特急1M",
      trainClass: "express" as const,
      direction: "outbound" as const,
      cars: 6,
      capacity: 720,
      stops: [
        { nodeId: "st-a", stationName: "始発A", arrivalSec: t0 + 180, departureSec: t0 + 180, platform: 1, pass: false },
        { nodeId: "st-b-p1", stationName: "待避駅B", arrivalSec: t0 + 300, departureSec: t0 + 300, platform: 1, pass: true },
        { nodeId: "st-c", stationName: "終点C", arrivalSec: t0 + 480, departureSec: t0 + 480, platform: 1, pass: false },
      ],
    };
    // 特急2号: A 08:06発 -> B(1番線) 08:08通過予定（実際はA発車を遅延させて08:09:30頃にB通過）-> C着
    const exp2 = {
      id: "tr-exp2",
      number: "3M",
      name: "特急3M",
      trainClass: "express" as const,
      direction: "outbound" as const,
      cars: 6,
      capacity: 720,
      stops: [
        { nodeId: "st-a", stationName: "始発A", arrivalSec: t0 + 360, departureSec: t0 + 360, platform: 1, pass: false },
        { nodeId: "st-b-p1", stationName: "待避駅B", arrivalSec: t0 + 480, departureSec: t0 + 480, platform: 1, pass: true },
        { nodeId: "st-c", stationName: "終点C", arrivalSec: t0 + 660, departureSec: t0 + 660, platform: 1, pass: false },
      ],
    };

    const tt: Timetable = { startSec: t0, endSec: t0 + 3600, trains: [localTr, exp1, exp2] };
    const dm: DemandMap = {
      id: "dm-overtake",
      name: "2列車自動待避テスト",
      description: "",
      widthMeters: 5000,
      heightMeters: 1000,
      zones: [],
      odPairs: [],
      targetTransportRate: 0,
      targetTravelTimeRate: 0,
    };

    let sim = createInitialSimulationState(dm, graph, tt, 1);
    // 特急2号の始発発車を 160 秒遅らせ、08:09 の普通発車時刻時点でまだ B 未通過にする
    sim = {
      ...sim,
      trains: sim.trains.map((tr) =>
        tr.trainId === "tr-exp2"
          ? {
              ...tr,
              effectiveStops: tr.effectiveStops.map((s, idx) =>
                idx === 0 ? { ...s, departureSec: s.departureSec + 160 } : s,
              ),
            }
          : tr,
      ),
    };

    // 08:09:15 (t0 + 555s) 時点では特急2号がまだBを通過していないため、普通はBで自動待避中であること
    // initialTimeSec は t0 - 60 なので 615 秒進める（600s上限のため分割）
    sim = stepSimulation(sim, graph, 500);
    sim = stepSimulation(sim, graph, 115);
    const localAt555 = sim.trains.find((t) => t.trainId === "tr-local")!;
    expect(localAt555.status).toBe("stopped");
    expect(localAt555.limitReason).toContain("追抜き待ち");
    expect(localAt555.limitReason).toContain("3M");

    // さらに進めると特急1号・2号の双方が通過したあとに普通が発車して完走すること
    sim = stepSimulation(sim, graph, 600);
    sim = stepSimulation(sim, graph, 600);
    expect(sim.trains.find((t) => t.trainId === "tr-exp1")!.status).toBe("returned");
    expect(sim.trains.find((t) => t.trainId === "tr-exp2")!.status).toBe("returned");
    expect(sim.trains.find((t) => t.trainId === "tr-local")!.status).toBe("returned");
  });
});
