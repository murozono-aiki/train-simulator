import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap, sampleDemandField } from "../../src/core/demand";
import {
  createCustomTrainSchedule,
  evaluateTimetableKpis,
  updateTrainStopTimes,
} from "../../src/core/timetable";

describe("連続需要マップ・自動生成・駅別時刻表編集・途中駅発着/回送", () => {
  it("異なるシードで異なる連続2D需要分布が生成される", () => {
    const mapA = generateProceduralDemandMap(1001);
    const mapB = generateProceduralDemandMap(9999);
    expect(mapA.demandField).toBeDefined();
    expect(mapB.demandField).toBeDefined();
    expect(mapA.demandField!.originGrid.length).toBe(88 * 36);
    const sampleA = sampleDemandField(mapA.demandField!, 3500, 2000);
    const sampleB = sampleDemandField(mapB.demandField!, 3500, 2000);
    expect(sampleA.origin !== sampleB.origin || sampleA.dest !== sampleB.dest).toBe(true);
  });

  it("連続需要マップから複々線・車庫・回送・途中駅始発付きで自動生成できる", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    expect(graph.nodes.filter((n) => n.kind === "depot").length).toBeGreaterThanOrEqual(2);
    expect(graph.edges.some((e) => e.tracks === 4)).toBe(true);
    expect(graph.edges.every((e) => e.minCurveRadiusM >= 160)).toBe(true);

    const timetable = autoGenerateTimetable(demand, graph);
    expect(timetable.trains.some((t) => t.isDeadhead)).toBe(true);

    const evalRes = evaluateTimetableKpis(demand, graph, timetable);
    expect(evalRes.conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    expect(evalRes.transportAchievementRate).toBeGreaterThan(0.2);
  });

  it("駅別発時刻編集と連動シフト・途中駅発着・回送列車作成が機能する", () => {
    const demand = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(demand);
    const stations = graph.nodes.filter((n) => n.kind === "station").sort((a, b) => a.km - b.km);
    const depot = graph.nodes.find((n) => n.kind === "depot")!;

    const midTrain = createCustomTrainSchedule(graph, {
      number: "205M",
      trainClass: "local",
      cars: 4,
      startNodeId: stations[1].id,
      endNodeId: stations[stations.length - 2].id,
      departSec: 7 * 3600 + 1800,
      originDepotNodeId: depot.id,
      trainsetId: "F-MID",
    });
    expect(midTrain).not.toBeNull();
    expect(midTrain!.stops[0].nodeId).toBe(stations[1].id);
    expect(midTrain!.stops[midTrain!.stops.length - 1].nodeId).toBe(stations[stations.length - 2].id);

    const tt = { startSec: 7 * 3600, endSec: 9 * 3600, trains: [midTrain!] };
    const oldNextArr = midTrain!.stops[1].arrivalSec;
    const updated = updateTrainStopTimes(
      tt,
      midTrain!.id,
      0,
      { departureSec: midTrain!.stops[0].departureSec + 120 },
      true,
    );
    expect(updated.trains[0].stops[1].arrivalSec).toBe(oldNextArr + 120);
  });
});
