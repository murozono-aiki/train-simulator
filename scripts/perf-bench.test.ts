import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../src/core/autogen";
import { refreshEdgeGeometry } from "../src/core/bezier";
import { computeSignalAspects, createSignalAspectConfig } from "../src/core/control";
import { generateProceduralDemandMap } from "../src/core/demand";
import { createInitialSimulationState, stepSimulation } from "../src/core/simulation";
import { serializeTnetBinary, serializeTnetJson, TNET_MAX_BYTES } from "../src/core/tnet";
import { buildDepotTopology, buildStationTopology } from "../src/core/topology";
import type {
  DemandMap,
  Timetable,
  TnetDocument,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainSchedule,
  TrainStop,
} from "../src/core/types";
import { renderDiagramDynamicLayerHtml, renderDiagramSvg } from "../src/client/canvas/diagramSvg";

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function buildScenarioB30Stations(): {
  demandMap: DemandMap;
  graph: TrackGraph;
  timetable: Timetable;
} {
  const stationCount = 30;
  const spacingM = 2800; // 2.8km 平均 -> 全長約 81.2km
  const widthMeters = 100_000;
  const heightMeters = 62_500;
  const yMid = heightMeters * 0.5;
  const startX = 9_400;

  let graph: TrackGraph = {
    nodes: [],
    edges: [],
    crossovers: [],
    signals: [],
    stationGroups: [],
    platforms: [],
  };

  const stationRes: ReturnType<typeof buildStationTopology>[] = [];
  for (let i = 0; i < stationCount; i++) {
    const isPassing = i % 4 === 2 || i === 0 || i === stationCount - 1;
    const tc = isPassing ? 4 : 2;
    const res = buildStationTopology(graph, {
      id: `st-b-${i + 1}`,
      name: `都市駅${i + 1}`,
      position: { x: startX + i * spacingM, y: yMid },
      orientationRad: 0,
      trackCount: tc,
      arrangement: "island",
      km: Number(((i * spacingM) / 1000).toFixed(2)),
      maxSpeedKmh: 110,
      controlSystem: "ATC",
    });
    graph = res.graph;
    stationRes.push(res);
  }

  // 両端に12線車庫
  const westDepot = buildDepotTopology(graph, {
    id: "dep-b-w",
    name: "西総合基地",
    entryPosition: { x: startX - 1800, y: yMid + 1200 },
    orientationRad: Math.PI,
    stablingCapacity: 12,
    km: -1.8,
  });
  graph = westDepot.graph;

  const eastDepot = buildDepotTopology(graph, {
    id: "dep-b-e",
    name: "東総合基地",
    entryPosition: { x: startX + (stationCount - 1) * spacingM + 1800, y: yMid + 1200 },
    orientationRad: 0,
    stablingCapacity: 12,
    km: Number((((stationCount - 1) * spacingM + 1800) / 1000).toFixed(2)),
  });
  graph = eastDepot.graph;

  const signals: TrackSignal[] = [...(graph.signals ?? [])];
  const newEdges: TrackEdge[] = [];
  let eSeq = 1;
  let sSeq = 1;

  const connect = (from: TrackNode, to: TrackNode, dir: "forward" | "backward") => {
    const eid = `e-b-m-${eSeq++}`;
    const dx = to.position.x - from.position.x;
    const dy = to.position.y - from.position.y;
    const edge = refreshEdgeGeometry({
      id: eid,
      fromNodeId: from.id,
      toNodeId: to.id,
      p0: { ...from.position },
      p1: { x: from.position.x + dx * 0.33, y: from.position.y + dy * 0.33 },
      p2: { x: to.position.x - dx * 0.33, y: to.position.y - dy * 0.33 },
      p3: { ...to.position },
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATC",
      maxSpeedKmh: 110,
      minCurveRadiusM: 999999,
      lengthM: Math.hypot(dx, dy),
      blockCount: 2,
      edgeRole: "mainline",
    });
    newEdges.push(edge);
    for (const tPos of [0.35, 0.72]) {
      signals.push({
        id: `sig-b-${sSeq++}`,
        name: `S${sSeq}`,
        edgeId: eid,
        t: dir === "forward" ? tPos : 1 - tPos,
        direction: dir,
        aspectConfig: createSignalAspectConfig("4-aspect"),
      });
    }
  };

  for (let i = 0; i < stationCount - 1; i++) {
    const a = stationRes[i];
    const b = stationRes[i + 1];
    // 下り (forward): 外側 0 番線同士 / 上り (backward): 外側末尾番線同士
    const aOut = a.eastNodes[0];
    const bOut = b.westNodes[0];
    const aIn = a.eastNodes[a.eastNodes.length - 1];
    const bIn = b.westNodes[b.westNodes.length - 1];
    if (aOut && bOut) connect(aOut, bOut, "forward");
    if (aIn && bIn) connect(bIn, aIn, "backward");
  }

  graph = {
    ...graph,
    edges: [...graph.edges, ...newEdges],
    signals,
  };

  // 駅グループ代表ノード（下り=先頭プラットフォーム, 上り=末尾プラットフォーム）
  const outNodes = stationRes.map((s) => s.centerNodes[0]);
  const inNodes = [...stationRes].reverse().map((s) => s.centerNodes[s.centerNodes.length - 1]);

  // 05:00〜24:00 で約 300 本（下り150 + 上り150、日中8分間隔 / ラッシュ4〜5分間隔相当）
  const depTimes: number[] = [];
  for (let t = 5 * 3600; t < 24 * 3600; ) {
    const h = t / 3600;
    const isRush = (h >= 7 && h < 9.5) || (h >= 17 && h < 20);
    depTimes.push(t);
    t += isRush ? 240 : 540; // ラッシュ4分 / 日中9分 -> 片道約150本・往復約300本
  }
  const trains: TrainSchedule[] = [];
  const legSec = 145; // 2.8km を平均 70km/h 程度
  const dwellSec = 30;
  let trIdx = 1;

  for (let i = 0; i < Math.min(150, depTimes.length); i++) {
    const baseDep = depTimes[i];
    const isRapid = i % 3 === 1;
    // 下り
    {
      let cur = baseDep;
      const stops: TrainStop[] = outNodes.map((n, idx) => {
        if (idx > 0) cur += isRapid && idx % 2 === 1 ? 115 : legSec;
        const isEnd = idx === 0 || idx === outNodes.length - 1;
        const pass = isRapid && !isEnd && idx % 2 === 1;
        const arr = cur;
        const dep = pass ? cur : cur + dwellSec;
        cur = dep;
        return {
          nodeId: n.id,
          arrivalSec: arr,
          departureSec: dep,
          pass,
          passTimeSpecified: false,
          platform: n.platformNumber ?? 1,
        };
      });
      trains.push({
        id: `tr-b-${trIdx}`,
        number: `${1000 + trIdx * 2 - 1}M`,
        name: `${isRapid ? "快速" : "普通"} 下り`,
        trainClass: isRapid ? "rapid" : "local",
        direction: "outbound",
        cars: 8,
        capacity: 1160,
        trainsetId: `BF${String((i % 28) + 1).padStart(2, "0")}`,
        dutyNumber: `${String((i % 28) + 1).padStart(2, "0")}運用`,
        dutyOrder: 1,
        stops,
      });
      trIdx++;
    }
    // 上り
    {
      let cur = baseDep + 120;
      const stops: TrainStop[] = inNodes.map((n, idx) => {
        if (idx > 0) cur += isRapid && idx % 2 === 1 ? 115 : legSec;
        const isEnd = idx === 0 || idx === inNodes.length - 1;
        const pass = isRapid && !isEnd && idx % 2 === 1;
        const arr = cur;
        const dep = pass ? cur : cur + dwellSec;
        cur = dep;
        return {
          nodeId: n.id,
          arrivalSec: arr,
          departureSec: dep,
          pass,
          passTimeSpecified: false,
          platform: n.platformNumber ?? 2,
        };
      });
      trains.push({
        id: `tr-b-${trIdx}`,
        number: `${1000 + trIdx * 2}M`,
        name: `${isRapid ? "快速" : "普通"} 上り`,
        trainClass: isRapid ? "rapid" : "local",
        direction: "inbound",
        cars: 8,
        capacity: 1160,
        trainsetId: `BF${String((i % 28) + 31).padStart(2, "0")}`,
        dutyNumber: `${String((i % 28) + 31).padStart(2, "0")}運用`,
        dutyOrder: 1,
        stops,
      });
      trIdx++;
    }
  }

  const timetable: Timetable = {
    startSec: 3 * 3600,
    endSec: 26 * 3600,
    trains,
  };

  const baseDemand = generateProceduralDemandMap(20261230);
  const demandMap: DemandMap = {
    ...baseDemand,
    id: "dm-bench-30",
    name: "ベンチマーク30駅都市圏",
    widthMeters,
    heightMeters,
  };

  return { demandMap, graph, timetable };
}

async function runScenarioBench(
  label: string,
  demandMap: DemandMap,
  graph: TrackGraph,
  timetable: Timetable,
  advanceToSec: number,
) {
  let sim = createInitialSimulationState(demandMap, graph, timetable, 20261230);
  while (sim.timeSec < advanceToSec) {
    sim = stepSimulation(sim, graph, Math.min(600, advanceToSec - sim.timeSec));
  }
  const activeCount = sim.trains.filter(
    (t) => !t.cancelled && t.status !== "scheduled" && t.status !== "returned",
  ).length;

  // 1) stepSimulation per frame multipliers
  const frameStats: Array<{ mult: number; avgMs: number; p95Ms: number }> = [];
  for (const mult of [1, 15, 30, 60, 120]) {
    const dtSim = (1 / 60) * mult;
    const times: number[] = [];
    let cur = sim;
    // warmup
    cur = stepSimulation(cur, graph, dtSim);
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      cur = stepSimulation(cur, graph, dtSim);
      times.push(performance.now() - t0);
    }
    frameStats.push({
      mult,
      avgMs: Number(avg(times).toFixed(3)),
      p95Ms: Number(percentile(times, 0.95).toFixed(3)),
    });
  }

  // 2) stepSimulation(600) bulk
  const bulkTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    stepSimulation(sim, graph, 600);
    bulkTimes.push(performance.now() - t0);
  }
  const bulk600Ms = Number(avg(bulkTimes).toFixed(2));

  // 3) computeSignalAspects single call
  const sigTimes: number[] = [];
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    computeSignalAspects(graph, sim.trains, sim.incidents, sim.parkedTrainsets);
    sigTimes.push(performance.now() - t0);
  }
  const sigAvgMs = Number(avg(sigTimes).toFixed(3));

  // 4) renderDiagramSvg full & 3h window
  const tFull0 = performance.now();
  const fullSvg = renderDiagramSvg({
    graph,
    timetable,
    sim,
    conflicts: [],
    selectedTrainId: null,
    lineMode: "all",
    viewRange: { minT: 3 * 3600, maxT: 26 * 3600 },
  });
  const fullSvgMs = Number((performance.now() - tFull0).toFixed(2));
  const fullPolys = (fullSvg.match(/<polyline/g) ?? []).length;
  const fullTexts = (fullSvg.match(/<text/g) ?? []).length;

  const tWin0 = performance.now();
  const winSvg = renderDiagramSvg({
    graph,
    timetable,
    sim,
    conflicts: [],
    selectedTrainId: null,
    lineMode: "all",
    viewRange: { minT: 7 * 3600, maxT: 10 * 3600 },
  });
  const winSvgMs = Number((performance.now() - tWin0).toFixed(2));
  const winPolys = (winSvg.match(/<polyline/g) ?? []).length;
  const winTexts = (winSvg.match(/<text/g) ?? []).length;

  const dynTimes: number[] = [];
  let lastDyn = "";
  for (let i = 0; i < 10; i++) {
    const tD0 = performance.now();
    lastDyn = renderDiagramDynamicLayerHtml({
      graph,
      timetable,
      sim,
      conflicts: [],
      selectedTrainId: null,
      lineMode: "all",
      viewRange: { minT: 7 * 3600, maxT: 10 * 3600 },
    });
    dynTimes.push(performance.now() - tD0);
  }
  const dynAvgMs = Number(avg(dynTimes).toFixed(2));
  const dynKb = Number((lastDyn.length / 1024).toFixed(2));

  // 5) .tnet / JSON size
  const doc: TnetDocument = {
    format: "tnet",
    version: 1,
    name: label,
    savedAt: "2026-12-31T00:00:00.000Z",
    demandMap,
    trackGraph: graph,
    timetable,
  };
  const jsonBytes = new TextEncoder().encode(serializeTnetJson(doc)).byteLength;
  const binBytes = (await serializeTnetBinary(doc)).byteLength;

  const summary = {
    label,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    signals: graph.signals?.length ?? 0,
    trains: timetable.trains.length,
    activeTrainsAtBench: activeCount,
    simTimeSec: Math.round(sim.timeSec),
    frameStats,
    bulk600Ms,
    sigAvgMs,
    diagramFull: { ms: fullSvgMs, kb: Number((fullSvg.length / 1024).toFixed(1)), polylines: fullPolys, texts: fullTexts },
    diagram3h: { ms: winSvgMs, kb: Number((winSvg.length / 1024).toFixed(1)), polylines: winPolys, texts: winTexts },
    diagramDynamic3h: { avgMs: dynAvgMs, kb: dynKb },
    tnetSize: {
      jsonKb: Number((jsonBytes / 1024).toFixed(1)),
      gzipKb: Number((binBytes / 1024).toFixed(1)),
      maxKb: TNET_MAX_BYTES / 1024,
      jsonOverLimit: jsonBytes > TNET_MAX_BYTES,
      gzipOverLimit: binBytes > TNET_MAX_BYTES,
    },
  };

  console.log(`\n=== PERF BENCH: ${label} ===`);
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

describe("Phase 0 performance benchmark", () => {
  it("measures Scenario A (8 stations / standard) and Scenario B (30 stations / dense)", async () => {
    const dmA = generateProceduralDemandMap(20261230);
    const graphA = autoGenerateTrackNetwork(dmA);
    const ttA = autoGenerateTimetable(dmA, graphA);
    const resA = await runScenarioBench("ScenarioA_8st", dmA, graphA, ttA, 7 * 3600 + 30 * 60);

    const b = buildScenarioB30Stations();
    const resB = await runScenarioBench("ScenarioB_30st", b.demandMap, b.graph, b.timetable, 8 * 3600);

    expect(resA.trains).toBeGreaterThan(0);
    expect(resB.trains).toBeGreaterThanOrEqual(200);
  }, 120_000);
});
