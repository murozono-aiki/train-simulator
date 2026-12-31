import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import {
  addOrUpdateDemandNucleus,
  createBlankDemandMap,
  generateProceduralDemandMap,
  removeDemandNucleus,
} from "../../src/core/demand";
import { parseTnet, serializeTnetBinary, serializeTnetJson, TNET_MAX_BYTES } from "../../src/core/tnet";
import { detectNetworkConflicts, getStationDisplayGroups } from "../../src/core/topology";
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

  it("generates a 30-station urban corridor with R>=160m and dense daytime timetable (fatal=0)", () => {
    const dm = generateProceduralDemandMap(20261230, {
      widthMeters: 100_000,
      heightMeters: 62_500,
      mainTownCount: 24,
      branchTownCount: 6,
    });
    const graph = autoGenerateTrackNetwork(dm, { stationCount: 30 });
    const stations = getStationDisplayGroups(graph).filter((g) => g.kind === "station");
    expect(stations.length).toBe(30);
    expect(graph.edges.every((e) => e.minCurveRadiusM >= 160)).toBe(true);

    const tt = autoGenerateTimetable(dm, graph, { density: "urban-dense", daytimeHeadwayMin: 8 });
    const daytimeTrains = tt.trains.filter((t) => {
      const h = (t.stops[0]?.departureSec ?? 0) / 3600;
      return h >= 10 && h < 16;
    });
    expect(daytimeTrains.length).toBeGreaterThanOrEqual(40);
    const fatals = detectNetworkConflicts(graph, tt).filter((c) => c.severity === "fatal");
    expect(fatals.length).toBe(0);
  }, 30000);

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
