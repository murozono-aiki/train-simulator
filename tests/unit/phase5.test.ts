import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { findCrossingWithParams } from "../../src/core/bezier";
import {
  addOrUpdateDemandNucleus,
  createBlankDemandMap,
  generateProceduralDemandMap,
  removeDemandNucleus,
} from "../../src/core/demand";
import { auditTimetableWarnings } from "../../src/core/timetable";
import { parseTnet, serializeTnetBinary, serializeTnetJson, TNET_MAX_BYTES } from "../../src/core/tnet";
import {
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getStationDisplayGroups,
} from "../../src/core/topology";
import type { TnetDocument } from "../../src/core/types";

describe("Phase 5: custom demand, 30-station dense autogen, and parametric .tnet", () => {
  it("supports blank maps and custom demand nucleus add/remove", () => {
    const blank = createBlankDemandMap(60_000, 37_500, "カスタムテスト");
    expect(blank.demandField?.nuclei?.length).toBe(0);

    const added = addOrUpdateDemandNucleus(blank, {
      id: "nuc-c1",
      name: "都心駅",
      x: 30_000,
      y: 18_750,
      sigmaO: 2200,
      sigmaD: 2400,
      ampO: 45,
      ampD: 95,
      kind: "cbd",
    });
    expect(added.demandField?.nuclei?.length).toBe(1);
    expect(added.demandField?.towns[0]?.name).toBe("都心駅");
    expect(Math.max(...added.demandField!.destGrid)).toBeGreaterThan(50);

    const removed = removeDemandNucleus(added, "nuc-c1");
    expect(removed.demandField?.nuclei?.length).toBe(0);
  });

  it("generates a 30-station urban corridor with R>=160m, authentic names, terminal turnbacks, depot cycling, and fast conflict/audit checks (fatal=0)", () => {
    const dm = generateProceduralDemandMap(20261230, {
      widthMeters: 100_000,
      heightMeters: 62_000,
      mainTownCount: 24,
      branchTownCount: 6,
    });
    expect(dm.widthMeters).toBe(100_000);
    expect(dm.heightMeters).toBe(62_000);

    const graph = autoGenerateTrackNetwork(dm, { stationCount: 30 });
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
    expect(stations.length).toBe(30);
    // 「新駅(数字)」のフォールバック駅名が一切生成されないこと
    expect(stations.some((s) => /^新駅\d+$/.test(s.name))).toBe(false);
    expect(new Set(stations.map((s) => s.name)).size).toBe(30);
    expect(graph.edges.every((e) => e.minCurveRadiusM >= 160)).toBe(true);

    // 両端ターミナルで上下本線間の折返しおよび車庫全番線出入場が可能であること
    const mainStations = stations.filter((s) => !s.id.startsWith("st-branch")).sort((a, b) => a.km - b.km);
    const westSt = mainStations[0];
    const westNext = mainStations[1];
    const eastSt = mainStations[mainStations.length - 1];
    const eastPrev = mainStations[mainStations.length - 2];
    const westPlats = westSt.nodeIds.map((id) => graph.nodes.find((n) => n.id === id)!);
    const eastPlats = eastSt.nodeIds.map((id) => graph.nodes.find((n) => n.id === id)!);
    const westNextOut = graph.nodes.find((n) => n.id === westNext.nodeIds[0])!;
    const westNextIn = graph.nodes.find((n) => n.id === westNext.nodeIds[westNext.nodeIds.length - 1])!;
    const eastPrevOut = graph.nodes.find((n) => n.id === eastPrev.nodeIds[0])!;
    const eastPrevIn = graph.nodes.find((n) => n.id === eastPrev.nodeIds[eastPrev.nodeIds.length - 1])!;
    for (const wp of westPlats) {
      expect(computeRoutePathWithWaypoints(graph, westNextIn.id, wp.id, [], { allowSwitchback: false })).toBeTruthy();
      expect(computeRoutePathWithWaypoints(graph, wp.id, westNextOut.id, [], { allowSwitchback: false })).toBeTruthy();
    }
    for (const ep of eastPlats) {
      expect(computeRoutePathWithWaypoints(graph, eastPrevOut.id, ep.id, [], { allowSwitchback: false })).toBeTruthy();
      expect(computeRoutePathWithWaypoints(graph, ep.id, eastPrevIn.id, [], { allowSwitchback: false })).toBeTruthy();
    }

    // v1.7.0 / v1.10.1: 途中駅に折返し中線（2面3線）および途中駅片渡り線＋停止位置目標が生成されること
    const midMainStations = mainStations.slice(1, -1);
    const midTurnbackStations = midMainStations.filter((s) => s.trackCount === 3);
    expect(midTurnbackStations.length).toBeGreaterThanOrEqual(2);
    const crossoverEdges = graph.edges.filter((e) => e.edgeRole === "crossover");
    expect(crossoverEdges.length).toBeGreaterThanOrEqual(7);
    const singleCrossovers = (graph.crossovers ?? []).filter((c) => c.kind === "single");
    expect(singleCrossovers.length).toBeGreaterThanOrEqual(3);
    const turnbackStopMarkers = graph.nodes.filter((n) => n.kind === "stop_marker" && n.canTurnback !== false);
    expect(turnbackStopMarkers.length).toBeGreaterThanOrEqual(3);

    const tt = autoGenerateTimetable(dm, graph, { density: "urban-dense", daytimeHeadwayMin: 8 });
    // v1.7.0: 途中駅折返し中線を通常運行（区間普通）で実際に使用していること
    const midTurnbackNodeIds = new Set(midTurnbackStations.flatMap((s) => s.nodeIds));
    const midShortTurnTrains = tt.trains.filter(
      (t) =>
        !t.isDeadhead &&
        (midTurnbackNodeIds.has(t.stops[0]?.nodeId ?? "") ||
          midTurnbackNodeIds.has(t.stops[t.stops.length - 1]?.nodeId ?? "")),
    );
    expect(midShortTurnTrains.length).toBeGreaterThanOrEqual(4);
    const daytimeTrains = tt.trains.filter((t) => {
      const h = (t.stops[0]?.departureSec ?? 0) / 3600;
      return h >= 10 && h < 16;
    });
    expect(daytimeTrains.length).toBeGreaterThanOrEqual(40);
    // 11:30頃で途切れず、06時台〜21時台の全時間帯にわたり継続運行されること（v1.6.0）
    for (let h = 6; h <= 21; h++) {
      const cnt = tt.trains.filter((t) => {
        if (t.isDeadhead) return false;
        const depH = Math.floor((t.stops[0]?.departureSec ?? -1) / 3600);
        return depH === h;
      }).length;
      expect(cnt, `${h}時台の運行本数`).toBeGreaterThanOrEqual(6);
    }
    // 車庫からの出庫回送・入庫回送が実際に生成され、ターミナル同一番線への重複滞泊がないこと
    expect(tt.trains.some((t) => t.isDeadhead && t.originDepotNodeId)).toBe(true);
    const startNodes = new Set<string>();
    for (const ts of tt.trainsets ?? []) {
      if (ts.homeNodeId) {
        expect(startNodes.has(ts.homeNodeId)).toBe(false);
        startNodes.add(ts.homeNodeId);
      }
    }

    const t0 = performance.now();
    const conflicts = detectNetworkConflicts(graph, tt);
    const conflictMs = performance.now() - t0;
    const t1 = performance.now();
    auditTimetableWarnings(graph, tt);
    const auditMs = performance.now() - t1;

    expect(conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    expect(conflicts.filter((c) => c.kind === "depot_slot_overlap")).toHaveLength(0);
    expect(conflicts.filter((c) => c.kind === "trainset_warp")).toHaveLength(0);
    expect(conflicts.filter((c) => c.kind === "fleet_balance_mismatch")).toHaveLength(0);
    expect(conflictMs).toBeLessThan(400);
    expect(auditMs).toBeLessThan(400);
  }, 30000);

  it("diversifies corridor shapes across seeds and connects multi-station branches from outermost hub platforms without crossing mainline", () => {
    let sawNonHorizontal = false;
    for (const seed of [1001, 2025, 4242, 7777, 8888]) {
      const dm = generateProceduralDemandMap(seed);
      const graph = autoGenerateTrackNetwork(dm);
      const groups = getStationDisplayGroups(graph);
      const mainGroups = groups.filter((g) => g.kind === "station" && !g.id.startsWith("st-branch")).sort((a, b) => a.km - b.km);
      const ys = mainGroups.map((g) => g.position.y);
      const ySpread = Math.max(...ys) - Math.min(...ys);
      if (ySpread > 4000) sawNonHorizontal = true;

      const branchEdges = graph.edges.filter((e) => e.id.startsWith("e-branch-"));
      const mainEdges = graph.edges.filter((e) => !e.id.startsWith("e-branch-") && e.edgeRole === "mainline");
      expect(branchEdges.length).toBeGreaterThanOrEqual(2);

      // 支線エッジが本線をまたいで交差しないこと
      for (const be of branchEdges) {
        for (const me of mainEdges) {
          expect(findCrossingWithParams(be, me)).toBeNull();
        }
      }

      // ハブ駅の支線接続元は必ず端ホーム（1番線または最終番線）であること
      const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
      for (const be of branchEdges) {
        const fromN = nodeById.get(be.fromNodeId);
        if (fromN?.stationGroupId && !fromN.stationGroupId.startsWith("st-branch")) {
          const hubGroup = groups.find((g) => g.id === fromN.stationGroupId)!;
          expect(fromN.platformNumber === 1 || fromN.platformNumber === hubGroup.trackCount).toBe(true);
        }
      }
    }
    expect(sawNonHorizontal).toBe(true);
  });

  it("generates intermediate turnback middle track, intermediate crossovers, and normal-service short-turn trains on standard 8-station network (v1.7.0)", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);

    const groups = getStationDisplayGroups(graph).filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"));
    const mainSorted = [...groups].sort((a, b) => a.km - b.km);
    const mid3Track = mainSorted.slice(1, -1).filter((s) => s.trackCount === 3);
    expect(mid3Track.length).toBeGreaterThanOrEqual(1);

    // 両端ターミナル＋途中駅渡り線で合計 6 本以上の crossover エッジが存在すること
    const crossovers = graph.edges.filter((e) => e.edgeRole === "crossover");
    expect(crossovers.length).toBeGreaterThanOrEqual(6);

    // 途中駅中線（2番線）を発着する通常運行の区間普通が生成され、致命競合 0 であること
    const midNodeIds = new Set(mid3Track.flatMap((s) => s.nodeIds));
    const midShuttles = tt.trains.filter(
      (t) =>
        !t.isDeadhead &&
        (midNodeIds.has(t.stops[0]?.nodeId ?? "") || midNodeIds.has(t.stops[t.stops.length - 1]?.nodeId ?? "")),
    );
    expect(midShuttles.length).toBeGreaterThanOrEqual(4);
    const conflicts = detectNetworkConflicts(graph, tt);
    expect(conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    expect(conflicts.filter((c) => c.kind === "depot_slot_overlap")).toHaveLength(0);
    expect(conflicts.filter((c) => c.kind === "trainset_warp")).toHaveLength(0);
  });

  it("uses parametricOnly .tnet serialization to shrink JSON and restores grids seamlessly", async () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    const doc: TnetDocument = {
      format: "tnet",
      version: 1,
      name: "パラメトリック検証",
      savedAt: "2026-12-31T00:00:00.000Z",
      demandMap: dm,
      trackGraph: graph,
      timetable: tt,
    };

    const json = serializeTnetJson(doc);
    expect(json.length).toBeLessThan(TNET_MAX_BYTES);
    expect(json).toContain('"parametricOnly":true');

    const bin = await serializeTnetBinary(doc);
    const parsed = await parseTnet(bin);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.demandMap.demandField?.originGrid.length).toBe(
        dm.demandField!.gridCols * dm.demandField!.gridRows,
      );
      expect(parsed.document.demandMap.demandField?.parametricOnly).toBe(false);
    }
  });
});
