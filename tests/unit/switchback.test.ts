import { describe, expect, it } from "vitest";
import { refreshEdgeGeometry } from "../../src/core/bezier";
import { createInitialSimulationState, stepSimulation } from "../../src/core/simulation";
import { createCustomTrainSchedule, updateTrainStopTimes } from "../../src/core/timetable";
import { computeRoutePathWithWaypoints } from "../../src/core/topology";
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
});
