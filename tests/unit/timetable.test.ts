import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { getPresetDemandMaps } from "../../src/core/demand";
import { evaluateTimetableKpis } from "../../src/core/timetable";

describe("自動生成とダイヤ達成判定", () => {
  it("需要マップから路線とダイヤを独立生成し、フェーズ1目標を達成する", () => {
    const demand = getPresetDemandMaps()[0];
    const graph = autoGenerateTrackNetwork(demand);
    expect(graph.nodes.filter((n) => n.kind === "station").length).toBe(demand.zones.length);
    expect(graph.crossovers.length).toBeGreaterThanOrEqual(2);
    expect(graph.edges.every((e) => e.minCurveRadiusM >= 160)).toBe(true);

    const timetable = autoGenerateTimetable(demand, graph);
    const evalRes = evaluateTimetableKpis(demand, graph, timetable);
    expect(evalRes.conflicts.filter((c) => c.severity === "fatal")).toHaveLength(0);
    expect(evalRes.transportAchievementRate).toBeGreaterThanOrEqual(demand.targetTransportRate);
    expect(evalRes.travelTimeAchievementRate).toBeGreaterThanOrEqual(demand.targetTravelTimeRate);
    expect(evalRes.isPhase1Complete).toBe(true);
  });
});
