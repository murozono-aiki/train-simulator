import { describe, expect, it } from "vitest";
import { evaluateCubic } from "../../src/core/bezier";
import { createSignalAspectConfig } from "../../src/core/control";
import {
  analyzeStationReachability,
  buildDepotTopology,
  buildParallelTrackBundle,
  buildStationTopology,
  computeBestStationRoute,
  computeRoutePath,
  computeRoutePathWithWaypoints,
  deleteStationOrDepotGroup,
  detectNetworkConflicts,
  detectRouteAmbiguity,
  renameStationOrDepot,
  resizeDepotTracks,
  resizeStationTracks,
  splitEdgeAtPoint,
  turnoutSpeedLimitKmh,
  verifyCrossoverRoute,
} from "../../src/core/topology";
import type { Crossover, Timetable, TrackGraph } from "../../src/core/types";

describe("渡り線・物理1線トポロジ・1単位増減・信号方向・経由地経路", () => {
  it("分岐器番数に応じた制限速度を返す", () => {
    expect(turnoutSpeedLimitKmh(8)).toBe(35);
    expect(turnoutSpeedLimitKmh(10)).toBe(45);
    expect(turnoutSpeedLimitKmh(12)).toBe(55);
    expect(turnoutSpeedLimitKmh(16)).toBe(70);
  });

  it("片渡りは逆方向進路を拒否し、両渡りは競合鎖錠時に拒否する", () => {
    const single: Crossover = {
      id: "xo-s",
      nodeId: "n1",
      kind: "single",
      turnoutNumber: 10,
      allowedDirection: "up-to-down",
    };
    expect(verifyCrossoverRoute(single, "up-to-down").allowed).toBe(true);
    expect(verifyCrossoverRoute(single, "up-to-down").speedLimitKmh).toBe(45);
    expect(verifyCrossoverRoute(single, "down-to-up").allowed).toBe(false);

    const scissors: Crossover = {
      id: "xo-x",
      nodeId: "n2",
      kind: "scissors",
      turnoutNumber: 12,
    };
    expect(verifyCrossoverRoute(scissors, "down-to-up", []).allowed).toBe(true);
    expect(verifyCrossoverRoute(scissors, "down-to-up", ["up-to-down"]).allowed).toBe(false);

    const faulted: Crossover = { ...scissors, faulted: true };
    expect(verifyCrossoverRoute(faulted, "up-to-down", [], false).allowed).toBe(false);
    expect(verifyCrossoverRoute(faulted, "up-to-down", [], true).speedLimitKmh).toBe(25);
  });

  it("1単位の並設線路(3本/5本)・駅番線(3番線/5番線)・車庫線(5線)を構築・リサイズでき、隣接線接続で渡り線になる", () => {
    let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const st = buildStationTopology(graph, {
      id: "st-a",
      name: "中央駅",
      position: { x: 0, y: 0 },
      trackCount: 3,
      arrangement: "island",
    });
    graph = st.graph;
    expect(st.centerNodes).toHaveLength(3);
    expect(graph.stationGroups?.[0].trackCount).toBe(3);

    graph = resizeStationTracks(graph, "st-a", 5, "island");
    expect(graph.stationGroups?.find((g) => g.id === "st-a")?.trackCount).toBe(5);
    expect(graph.nodes.filter((n) => n.stationGroupId === "st-a" && n.kind === "station")).toHaveLength(5);

    const dp = buildDepotTopology(graph, {
      id: "dp-1",
      name: "西基地",
      entryPosition: { x: 0, y: 1200 },
      stablingCapacity: 5,
    });
    graph = dp.graph;
    expect(dp.stablingNodes).toHaveLength(5);
    graph = resizeDepotTracks(graph, "dp-1", 6);
    expect(graph.stationGroups?.find((g) => g.id === "dp-1")?.stablingCapacity).toBe(6);

    // 並設線路3本
    const bundle = buildParallelTrackBundle(graph, {
      idPrefix: "e-tri",
      startPoint: { x: 1000, y: 0 },
      startTangent: { x: 1, y: 0 },
      endPoint: { x: 3000, y: 0 },
      count: 3,
    });
    graph = bundle.graph;
    expect(bundle.createdEdgeIds).toHaveLength(3);

    // 隣接する既存2線路を1本で鋭角・短距離接続 → 自動渡り線
    const e1 = graph.edges.find((e) => e.id === bundle.createdEdgeIds[0])!;
    const e2 = graph.edges.find((e) => e.id === bundle.createdEdgeIds[1])!;
    const xo = buildParallelTrackBundle(graph, {
      idPrefix: "e-xo-auto",
      startPoint: e1.p0,
      startTangent: { x: 1, y: 0 },
      endPoint: { x: e2.p0.x + 420, y: e2.p0.y },
      endTangent: { x: 1, y: 0 },
      count: 1,
      startNodeId: e1.fromNodeId,
      startIsExistingTrack: true,
      endIsExistingTrack: true,
    });
    expect(xo.isAutoCrossover).toBe(true);
    expect(xo.graph.edges.find((e) => e.id === "e-xo-auto")?.edgeRole).toBe("crossover");
    expect(xo.graph.crossovers.some((c) => c.edgeId === "e-xo-auto")).toBe(true);
  });

  it("信号の進行方向で逆走を防止し、環状線・支線の複数経路を経由地で一意化できる", () => {
    // A -> B (上回り/下回り2経路) + 環状線 A->B->C->A
    const graph: TrackGraph = {
      nodes: [
        { id: "A", name: "駅A", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "B", name: "駅B", kind: "station", position: { x: 1000, y: -500 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1 },
        { id: "C", name: "駅C", kind: "station", position: { x: 1000, y: 500 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1 },
        { id: "D", name: "駅D", kind: "station", position: { x: 2000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e-ab", fromNodeId: "A", toNodeId: "B", p0: { x: 0, y: 0 }, p1: { x: 300, y: -300 }, p2: { x: 700, y: -500 }, p3: { x: 1000, y: -500 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 600, lengthM: 1200, blockCount: 2, edgeRole: "mainline" },
        { id: "e-bd", fromNodeId: "B", toNodeId: "D", p0: { x: 1000, y: -500 }, p1: { x: 1300, y: -500 }, p2: { x: 1700, y: -300 }, p3: { x: 2000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 600, lengthM: 1200, blockCount: 2, edgeRole: "mainline" },
        { id: "e-ac", fromNodeId: "A", toNodeId: "C", p0: { x: 0, y: 0 }, p1: { x: 300, y: 300 }, p2: { x: 700, y: 500 }, p3: { x: 1000, y: 500 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 600, lengthM: 1250, blockCount: 2, edgeRole: "mainline" },
        { id: "e-cd", fromNodeId: "C", toNodeId: "D", p0: { x: 1000, y: 500 }, p1: { x: 1300, y: 500 }, p2: { x: 1700, y: 300 }, p3: { x: 2000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 600, lengthM: 1250, blockCount: 2, edgeRole: "mainline" },
      ],
      crossovers: [],
      signals: [
        // 上ルートは A->B->D のみ一方通行許可
        { id: "sig-ab", name: "S-AB", edgeId: "e-ab", t: 0.3, direction: "forward", aspectConfig: createSignalAspectConfig("3-aspect") },
        { id: "sig-bd", name: "S-BD", edgeId: "e-bd", t: 0.3, direction: "forward", aspectConfig: createSignalAspectConfig("3-aspect") },
        // 下ルートは逆向き D->C->A のみ許可しないテスト用にまず双方向のまま複数経路を検出
      ],
    };

    // 上ルートは逆走不可（B->A は e-ab を逆走せず、e-bd->D->C->A 迂回か null になる）
    const bToA = computeRoutePath(graph, "B", "A");
    expect(bToA?.some((s) => s.edge.id === "e-ab") ?? false).toBe(false);
    // 単線エッジ e-ab 単体に forward 信号がある場合、e-ab だけ通る逆方向経路は存在しない
    const singleDirGraph: TrackGraph = {
      ...graph,
      edges: [graph.edges[0]],
      signals: [graph.signals![0]],
    };
    expect(computeRoutePath(singleDirGraph, "B", "A")).toBeNull();
    // A->D は上下2経路あり曖昧判定
    const amb = detectRouteAmbiguity(graph, "A", "D", []);
    expect(amb.ambiguous).toBe(true);

    // 経由地 C を指定すると下ルート (e-ac, e-cd) を通る
    const viaC = computeRoutePathWithWaypoints(graph, "A", "D", [
      { id: "w1", kind: "station", refId: "C", label: "駅C" },
    ]);
    expect(viaC?.map((s) => s.edge.id)).toEqual(["e-ac", "e-cd"]);

    // 信号 sig-ab を経由地指定すると上ルート (e-ab, e-bd) を通る
    const viaSig = computeRoutePathWithWaypoints(graph, "A", "D", [
      { id: "w2", kind: "signal", refId: "sig-ab", label: "S-AB" },
    ]);
    expect(viaSig?.map((s) => s.edge.id)).toEqual(["e-ab", "e-bd"]);
  });

  it("単線行き違い不能・番線競合・車庫留置容量超過を検出する", () => {
    const graph: TrackGraph = {
      nodes: [
        { id: "d1", name: "甲車庫", kind: "depot", position: { x: -300, y: 0 }, tracks: 1, stablingCapacity: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "a", name: "甲駅", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0.3 },
        { id: "b", name: "乙駅", kind: "station", position: { x: 1000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 1.3 },
      ],
      edges: [
        {
          id: "e1",
          fromNodeId: "a",
          toNodeId: "b",
          p0: { x: 0, y: 0 },
          p1: { x: 300, y: 0 },
          p2: { x: 700, y: 0 },
          p3: { x: 1000, y: 0 },
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 90,
          minCurveRadiusM: 999999,
          lengthM: 1000,
          blockCount: 2,
        },
      ],
      crossovers: [],
    };
    const tt: Timetable = {
      startSec: 0,
      endSec: 3600,
      trains: [
        {
          id: "t1",
          number: "1M",
          name: "下り1",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 250,
          trainsetId: "F1",
          originDepotNodeId: "d1",
          stops: [
            { nodeId: "a", arrivalSec: 100, departureSec: 120, pass: false, platform: 1 },
            { nodeId: "b", arrivalSec: 220, departureSec: 260, pass: false, platform: 1 },
          ],
        },
        {
          id: "t2",
          number: "2M",
          name: "上り2",
          trainClass: "local",
          direction: "inbound",
          cars: 2,
          capacity: 250,
          trainsetId: "F2",
          originDepotNodeId: "d1",
          stops: [
            { nodeId: "b", arrivalSec: 100, departureSec: 140, pass: false, platform: 1 },
            { nodeId: "a", arrivalSec: 260, departureSec: 300, pass: false, platform: 1 },
          ],
        },
        {
          id: "t3",
          number: "3M",
          name: "上り3（番線競合）",
          trainClass: "local",
          direction: "inbound",
          cars: 2,
          capacity: 250,
          stops: [
            { nodeId: "b", arrivalSec: 230, departureSec: 280, pass: false, platform: 1 },
            { nodeId: "a", arrivalSec: 380, departureSec: 420, pass: false, platform: 2 },
          ],
        },
      ],
    };
    const conflicts = detectNetworkConflicts(graph, tt);
    expect(conflicts.some((c) => c.kind === "single_track_collision")).toBe(true);
    expect(conflicts.some((c) => c.kind === "platform_conflict")).toBe(true);
    expect(conflicts.some((c) => c.kind === "depot_capacity")).toBe(true);
  });

  it("splitEdgeAtPoint が De Casteljau 分割で曲線形状を厳密に保持する", () => {
    const p0 = { x: 0, y: 0 };
    const p1 = { x: 400, y: 600 };
    const p2 = { x: 800, y: -400 };
    const p3 = { x: 1200, y: 200 };
    const graph: TrackGraph = {
      nodes: [
        { id: "n1", name: "始", kind: "station", position: p0, tracks: 4, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "n2", name: "終", kind: "station", position: p3, tracks: 4, hasPassingSiding: false, canTurnback: true, km: 1.5 },
      ],
      edges: [
        {
          id: "e-quad",
          fromNodeId: "n1",
          toNodeId: "n2",
          p0,
          p1,
          p2,
          p3,
          tracks: 4,
          gradePermille: 0,
          controlSystem: "CBTC",
          maxSpeedKmh: 120,
          minCurveRadiusM: 500,
          lengthM: 1500,
          blockCount: 4,
        },
      ],
      crossovers: [],
    };

    const split = splitEdgeAtPoint(graph, "e-quad", 0.5, {
      id: "n-mid",
      name: "中間駅",
      kind: "station",
      position: { x: 0, y: 0 },
      tracks: 4,
      platformLayout: "2p4t",
      hasPassingSiding: true,
      canTurnback: true,
      km: 0,
    });

    expect(split.edges).toHaveLength(2);
    expect(split.edges.every((e) => e.tracks === 4)).toBe(true);
    const midPt = evaluateCubic(p0, p1, p2, p3, 0.5);
    const midNode = split.nodes.find((n) => n.id === "n-mid")!;
    expect(midNode.position.x).toBeCloseTo(midPt.x, 3);
    expect(midNode.position.y).toBeCloseTo(midPt.y, 3);
  });

  it("逆向き接線から敷設しても自動反転して滑らかな曲線（R>=160m）になり、運用不整合（重複出庫・ワープ・配置不一致）を検出する", () => {
    const graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    // 右向き接線 (+1, 0) を持った始点から左方向 (-1500, 0) へ敷設
    const rev = buildParallelTrackBundle(graph, {
      idPrefix: "e-rev",
      startPoint: { x: 2000, y: 0 },
      startTangent: { x: 1, y: 0 },
      endPoint: { x: 500, y: 120 },
      endTangent: { x: 1, y: 0 },
      count: 1,
    });
    expect(rev.minRadiusM).toBeGreaterThanOrEqual(160);

    // 重複出庫・ワープ・始終配置不一致の検出
    const depotGraph: TrackGraph = {
      nodes: [
        { id: "d-s1", name: "車庫", kind: "depot", position: { x: 0, y: 0 }, tracks: 1, depotGroupId: "dp", stablingSlot: 1, stablingCapacity: 3, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "a", name: "甲", kind: "station", position: { x: 500, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0.5 },
        { id: "b", name: "乙", kind: "station", position: { x: 1500, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 1.5 },
      ],
      edges: [
        { id: "e-da", fromNodeId: "d-s1", toNodeId: "a", p0: { x: 0, y: 0 }, p1: { x: 150, y: 0 }, p2: { x: 350, y: 0 }, p3: { x: 500, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 45, minCurveRadiusM: 999999, lengthM: 500, blockCount: 1 },
        { id: "e-ab", fromNodeId: "a", toNodeId: "b", p0: { x: 500, y: 0 }, p1: { x: 800, y: 0 }, p2: { x: 1200, y: 0 }, p3: { x: 1500, y: 0 }, tracks: 2, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 2 },
      ],
      crossovers: [],
    };
    const badTt: Timetable = {
      startSec: 0,
      endSec: 3600,
      trains: [
        { id: "t1", number: "1M", name: "1", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, trainsetId: "F1", stops: [{ nodeId: "d-s1", arrivalSec: 0, departureSec: 0, pass: false, platform: 1 }, { nodeId: "a", arrivalSec: 60, departureSec: 80, pass: false, platform: 1 }] },
        { id: "t2", number: "2M", name: "2", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, trainsetId: "F1", stops: [{ nodeId: "b", arrivalSec: 300, departureSec: 300, pass: false, platform: 1 }, { nodeId: "a", arrivalSec: 400, departureSec: 420, pass: false, platform: 1 }] },
        { id: "t3", number: "3M", name: "3", trainClass: "local", direction: "outbound", cars: 2, capacity: 200, trainsetId: "F2", stops: [{ nodeId: "d-s1", arrivalSec: 500, departureSec: 500, pass: false, platform: 1 }, { nodeId: "a", arrivalSec: 560, departureSec: 580, pass: false, platform: 1 }] },
      ],
    };
    const conflicts = detectNetworkConflicts(depotGraph, badTt);
    expect(conflicts.some((c) => c.kind === "depot_slot_overlap")).toBe(true);
    expect(conflicts.some((c) => c.kind === "trainset_warp")).toBe(true);
    expect(conflicts.some((c) => c.kind === "fleet_balance_mismatch")).toBe(true);
  });

  it("到達経路解析が到達可・信号逆向・分岐逆向・物理未接続・直接リンクを識別し、複数番線最適経路を探索する", () => {
    const graph: TrackGraph = {
      nodes: [
        { id: "A", name: "甲", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "B", name: "乙", kind: "station", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 1 },
        { id: "C", name: "丙", kind: "station", position: { x: 2000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
        { id: "D", name: "丁", kind: "station", position: { x: 500, y: 600 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 3 },
        { id: "I", name: "孤", kind: "station", position: { x: 3000, y: 600 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 4 },
      ],
      edges: [
        // A -> B (forward 信号のみで片道)
        { id: "e-ab", fromNodeId: "A", toNodeId: "B", p0: { x: 0, y: 0 }, p1: { x: 300, y: 0 }, p2: { x: 700, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        // B <-> C (双方向)
        { id: "e-bc", fromNodeId: "B", toNodeId: "C", p0: { x: 1000, y: 0 }, p1: { x: 1300, y: 0 }, p2: { x: 1700, y: 0 }, p3: { x: 2000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        // B -> D が A->B と鋭角折返し（dot < -0.15）になる接続
        { id: "e-bd", fromNodeId: "B", toNodeId: "D", p0: { x: 1000, y: 0 }, p1: { x: 700, y: 120 }, p2: { x: 600, y: 400 }, p3: { x: 500, y: 600 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 60, minCurveRadiusM: 400, lengthM: 800, blockCount: 1 },
      ],
      crossovers: [],
      signals: [
        { id: "s-ab", name: "S1", edgeId: "e-ab", t: 0.5, direction: "forward", aspectConfig: { preset: "3-aspect", enabledAspects: ["R", "Y", "G"], speedLimitsKmh: { R: 0, YY: 25, Y: 45, YG: 70, G: null } } },
      ],
    };

    const report = analyzeStationReachability(graph);
    expect(report.matrix.A.C.status).toBe("reachable");
    expect(report.matrix.B.A.status).toBe("blocked_by_signal");
    expect(report.matrix.A.D.status).toBe("blocked_by_turnout");
    expect(report.matrix.A.I.status).toBe("disconnected");

    const bcLink = report.directLinks.find((l) => l.fromGroupId === "B" && l.toGroupId === "C");
    expect(bcLink?.bidirectional).toBe(true);
    const abLink = report.directLinks.find((l) => l.fromGroupId === "A" && l.toGroupId === "B");
    expect(abLink?.bidirectional).toBe(false);
    expect(report.blockedDirectLinks.some((l) => l.fromGroupId === "B" && l.toGroupId === "A")).toBe(true);

    // 複数番線・複線一方通行駅で、p1 を渡しても逆方向到達可能な p2→p2 を自動解決できる
    let dGraph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const st1 = buildStationTopology(dGraph, { id: "s1", name: "西駅", position: { x: 0, y: 0 }, trackCount: 2, arrangement: "island" });
    dGraph = st1.graph;
    const st2 = buildStationTopology(dGraph, { id: "s2", name: "東駅", position: { x: 2000, y: 0 }, trackCount: 2, arrangement: "island" });
    dGraph = st2.graph;
    dGraph = {
      ...dGraph,
      edges: [
        ...dGraph.edges,
        { id: "e-out", fromNodeId: st1.eastNodes[0].id, toNodeId: st2.westNodes[0].id, p0: st1.eastNodes[0].position, p1: { x: 600, y: 0 }, p2: { x: 1400, y: 0 }, p3: st2.westNodes[0].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1520, blockCount: 2 },
        { id: "e-in", fromNodeId: st1.eastNodes[1].id, toNodeId: st2.westNodes[1].id, p0: st1.eastNodes[1].position, p1: { x: 600, y: 88 }, p2: { x: 1400, y: 88 }, p3: st2.westNodes[1].position, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 100, minCurveRadiusM: 999999, lengthM: 1520, blockCount: 2 },
      ],
      signals: [
        { id: "sig-out", name: "下", edgeId: "e-out", t: 0.5, direction: "forward", aspectConfig: { preset: "3-aspect", enabledAspects: ["R", "Y", "G"], speedLimitsKmh: { R: 0, YY: 25, Y: 45, YG: 70, G: null } } },
        { id: "sig-in", name: "上", edgeId: "e-in", t: 0.5, direction: "backward", aspectConfig: { preset: "3-aspect", enabledAspects: ["R", "Y", "G"], speedLimitsKmh: { R: 0, YY: 25, Y: 45, YG: 70, G: null } } },
      ],
    };
    const matchIn = computeBestStationRoute(dGraph, st2.centerNodes[0].id, st1.centerNodes[0].id);
    expect(matchIn).not.toBeNull();
    expect(matchIn?.fromNodeId).toBe(st2.centerNodes[1].id);
    expect(matchIn?.toNodeId).toBe(st1.centerNodes[1].id);
  });

  it("車庫の各留置番線（単方向出庫）・入口ネック（双方向）に入換信号機が自動設置され、背面入庫・リサイズ同期が可能", () => {
    let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const dp = buildDepotTopology(g, {
      id: "dp-sig",
      name: "北車庫",
      entryPosition: { x: 0, y: 0 },
      stablingCapacity: 3,
    });
    g = dp.graph;
    const shuntSigs = (g.signals ?? []).filter((s) => s.kind === "shunt");
    // 入口ネック(双方向2基) + 留置3番線(各単方向出庫1基 = 3基) = 計5基
    expect(shuntSigs).toHaveLength(5);
    expect(shuntSigs.some((s) => s.edgeId === "dp-sig-neck" && s.direction === "forward")).toBe(true);
    expect(shuntSigs.some((s) => s.edgeId === "dp-sig-neck" && s.direction === "backward")).toBe(true);
    for (let slot = 1; slot <= 3; slot++) {
      expect(shuntSigs.some((s) => s.edgeId === `dp-sig-estab${slot}` && s.direction === "backward")).toBe(true);
      expect(shuntSigs.some((s) => s.edgeId === `dp-sig-estab${slot}` && s.direction === "forward")).toBe(false);
      // 背面からの入庫・出庫のいずれも到達可能
      expect(computeRoutePath(g, dp.entryNode.id, `dp-sig-s${slot}`)).not.toBeNull();
      expect(computeRoutePath(g, `dp-sig-s${slot}`, dp.entryNode.id)).not.toBeNull();
    }

    // 5線へリサイズ → 入口ネック2基 + 留置5番線×1 = 計7基（旧信号は孤立残留しない）
    const resized = resizeDepotTracks(g, "dp-sig", 5);
    expect((resized.signals ?? []).filter((s) => s.kind === "shunt")).toHaveLength(7);
    const edgeIds = new Set(resized.edges.map((e) => e.id));
    expect((resized.signals ?? []).every((s) => edgeIds.has(s.edgeId))).toBe(true);
  });

  it("駅・車庫の名称変更（非破壊）とグループ一括削除が正しく動作する", () => {
    let g: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };
    const stA = buildStationTopology(g, { id: "st-a", name: "旧駅A", position: { x: 0, y: 0 }, trackCount: 2 });
    g = stA.graph;
    const stB = buildStationTopology(g, { id: "st-b", name: "駅B", position: { x: 2000, y: 0 }, trackCount: 2 });
    g = stB.graph;
    const dp = buildDepotTopology(g, { id: "dp-x", name: "旧車庫X", entryPosition: { x: 0, y: 1200 }, stablingCapacity: 2 });
    g = dp.graph;

    const edgeCountBefore = g.edges.length;
    const sigCountBefore = g.signals?.length ?? 0;

    // 駅名・車庫名の非破壊リネーム
    g = renameStationOrDepot(g, "st-a", "新中央駅");
    expect(g.stationGroups?.find((sg) => sg.id === "st-a")?.name).toBe("新中央駅");
    expect(g.nodes.find((n) => n.id === "st-a-p1")?.name).toBe("新中央駅");
    expect(g.nodes.find((n) => n.id === "st-a-w1")?.name).toBe("新中央駅西1");
    expect(g.edges).toHaveLength(edgeCountBefore);
    expect(g.signals ?? []).toHaveLength(sigCountBefore);

    g = renameStationOrDepot(g, "dp-x", "新基地");
    expect(g.stationGroups?.find((sg) => sg.id === "dp-x")?.name).toBe("新基地");
    expect(g.nodes.find((n) => n.id === "dp-x-entry")?.name).toBe("新基地入口");
    expect(g.nodes.find((n) => n.id === "dp-x-s1")?.name).toBe("新基地");

    // 駅一括削除: st-a のみ完全消去され st-b / dp-x は保持される
    const delSt = deleteStationOrDepotGroup(g, "st-a");
    expect(delSt?.removedName).toBe("新中央駅");
    expect(delSt?.kind).toBe("station");
    g = delSt!.graph;
    expect(g.nodes.some((n) => n.stationGroupId === "st-a")).toBe(false);
    expect(g.edges.some((e) => e.stationGroupId === "st-a")).toBe(false);
    expect((g.platforms ?? []).some((p) => p.stationGroupId === "st-a")).toBe(false);
    expect(g.nodes.some((n) => n.stationGroupId === "st-b")).toBe(true);

    // 車庫一括削除: 配下の全入換信号も含めて完全消去される
    const delDp = deleteStationOrDepotGroup(g, "dp-x");
    expect(delDp?.removedName).toBe("新基地");
    expect(delDp?.kind).toBe("depot");
    g = delDp!.graph;
    expect(g.nodes.some((n) => n.depotGroupId === "dp-x")).toBe(false);
    expect(g.edges.some((e) => e.depotGroupId === "dp-x")).toBe(false);
    expect((g.signals ?? []).length).toBe(0);
  });

  it("対向分岐（分岐方向）は手前信号なしでは進入不可、合流方向（背向）は信号なしで通行可、信号設置後は開通する", () => {
    const base: TrackGraph = {
      nodes: [
        { id: "A", name: "駅A", kind: "station", position: { x: 0, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "J", name: "分岐J", kind: "junction", position: { x: 1000, y: 0 }, tracks: 1, hasPassingSiding: false, canTurnback: false, km: 1 },
        { id: "B", name: "駅B", kind: "station", position: { x: 2000, y: -120 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
        { id: "C", name: "駅C", kind: "station", position: { x: 2000, y: 120 }, tracks: 1, hasPassingSiding: false, canTurnback: true, km: 2 },
      ],
      edges: [
        { id: "e-aj", fromNodeId: "A", toNodeId: "J", p0: { x: 0, y: 0 }, p1: { x: 350, y: 0 }, p2: { x: 650, y: 0 }, p3: { x: 1000, y: 0 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 999999, lengthM: 1000, blockCount: 1 },
        { id: "e-jb", fromNodeId: "J", toNodeId: "B", p0: { x: 1000, y: 0 }, p1: { x: 1350, y: -40 }, p2: { x: 1650, y: -100 }, p3: { x: 2000, y: -120 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 800, lengthM: 1020, blockCount: 1 },
        { id: "e-jc", fromNodeId: "J", toNodeId: "C", p0: { x: 1000, y: 0 }, p1: { x: 1350, y: 40 }, p2: { x: 1650, y: 100 }, p3: { x: 2000, y: 120 }, tracks: 1, gradePermille: 0, controlSystem: "ATS", maxSpeedKmh: 90, minCurveRadiusM: 800, lengthM: 1020, blockCount: 1 },
      ],
      crossovers: [],
      signals: [],
    };

    // 信号なし: 分岐方向（A→B / A→C）は不可、合流方向（B→A / C→A）は可
    expect(computeRoutePath(base, "A", "B")).toBeNull();
    expect(computeRoutePath(base, "A", "C")).toBeNull();
    expect(computeRoutePath(base, "B", "A")).not.toBeNull();
    expect(computeRoutePath(base, "C", "A")).not.toBeNull();

    const rNoSig = analyzeStationReachability(base);
    expect(rNoSig.matrix.A.B.status).toBe("blocked_by_unprotected_turnout");
    expect(rNoSig.matrix.A.C.status).toBe("blocked_by_unprotected_turnout");
    expect(rNoSig.matrix.B.A.status).toBe("reachable");

    // 分岐手前（e-aj forward）に信号を設置すると A→B / A→C が開通する
    const withSig: TrackGraph = {
      ...base,
      signals: [
        { id: "s-j", name: "場内J", edgeId: "e-aj", t: 0.8, direction: "forward", kind: "home", aspectConfig: createSignalAspectConfig("3-aspect") },
      ],
    };
    expect(computeRoutePath(withSig, "A", "B")).not.toBeNull();
    expect(computeRoutePath(withSig, "A", "C")).not.toBeNull();
    expect(analyzeStationReachability(withSig).matrix.A.B.status).toBe("reachable");
  });
});
