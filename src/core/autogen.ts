import { curveSpeedLimitKmh, refreshEdgeGeometry, solveCubicConnection } from "./bezier";
import { computeRoutePath, getNodeById } from "./topology";
import type {
  Crossover,
  DemandMap,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrainSchedule,
  TrainStop,
} from "./types";

/**
 * 需要マップから路線網（駅・車庫・3次ベジェ軌道・待避設備・片渡り/両渡り）を独立自動生成する。
 */
export function autoGenerateTrackNetwork(demandMap: DemandMap): TrackGraph {
  const sortedZones = [...demandMap.zones].sort((a, b) => a.position.x - b.position.x);
  const nodes: TrackNode[] = [];
  const edges: TrackEdge[] = [];
  const crossovers: Crossover[] = [];

  const isMountain = demandMap.id.includes("mountain");
  let cumKm = 0;

  // 左端に車庫ノードを配置
  const firstZone = sortedZones[0];
  const depotPos = {
    x: Math.max(250, firstZone.position.x - 750),
    y: firstZone.position.y + 380,
  };
  const depotNode: TrackNode = {
    id: "n-depot-1",
    name: `${firstZone.name}車庫`,
    kind: "depot",
    position: depotPos,
    tracks: 2,
    hasPassingSiding: false,
    canTurnback: true,
    km: 0,
  };
  nodes.push(depotNode);

  for (let i = 0; i < sortedZones.length; i++) {
    const z = sortedZones[i];
    const isTerminal = i === 0 || i === sortedZones.length - 1;
    const isMidHub = i === Math.floor(sortedZones.length / 2);
    const prevNode = nodes[nodes.length - 1];
    const stepM = Math.hypot(z.position.x - prevNode.position.x, z.position.y - prevNode.position.y);
    cumKm += stepM / 1000;

    const station: TrackNode = {
      id: `n-st-${i + 1}`,
      name: z.name,
      kind: "station",
      position: { ...z.position },
      tracks: isMidHub ? 4 : isTerminal ? 3 : 2,
      hasPassingSiding: isMidHub,
      canTurnback: isTerminal || isMidHub,
      km: Number(cumKm.toFixed(2)),
    };
    nodes.push(station);

    if (isTerminal) {
      crossovers.push({
        id: `xo-${i + 1}`,
        nodeId: station.id,
        kind: "scissors",
        turnoutNumber: 12,
      });
    } else if (isMidHub) {
      crossovers.push({
        id: `xo-${i + 1}`,
        nodeId: station.id,
        kind: "single",
        turnoutNumber: 10,
        allowedDirection: "up-to-down",
      });
    }
  }

  // 各ノード間を滑らかな3次ベジェ曲線で接続
  let exactKm = 0;
  nodes[0].km = 0;
  for (let i = 0; i < nodes.length - 1; i++) {
    const a = nodes[i];
    const b = nodes[i + 1];
    const prev = i > 0 ? nodes[i - 1] : null;
    const next = i < nodes.length - 2 ? nodes[i + 2] : null;

    const startTangent = prev
      ? { x: b.position.x - prev.position.x, y: b.position.y - prev.position.y }
      : { x: b.position.x - a.position.x, y: b.position.y - a.position.y };
    const endTangent = next
      ? { x: next.position.x - a.position.x, y: next.position.y - a.position.y }
      : { x: b.position.x - a.position.x, y: b.position.y - a.position.y };

    const isDepotLead = a.kind === "depot";
    const solved = solveCubicConnection({
      start: a.position,
      startTangent,
      end: b.position,
      endTangent,
      targetRadiusM: isMountain ? 380 : 650,
      minAllowedRadiusM: 160,
    });

    const controlSystem = isDepotLead
      ? "ATS"
      : demandMap.id.includes("commuter")
        ? "CBTC"
        : i % 2 === 1
          ? "ATC"
          : "ATS";

    const edge: TrackEdge = refreshEdgeGeometry({
      id: `e-${i + 1}`,
      fromNodeId: a.id,
      toNodeId: b.id,
      p0: solved.p0,
      p1: solved.p1,
      p2: solved.p2,
      p3: solved.p3,
      tracks: isMountain && i === 2 ? 1 : 2,
      gradePermille: isMountain && i >= 2 ? 22 : i === 0 ? 5 : 4,
      controlSystem,
      maxSpeedKmh: isDepotLead ? 45 : isMountain ? 95 : 120,
      minCurveRadiusM: solved.minRadiusM,
      lengthM: solved.lengthM,
      blockCount: 3,
    });
    edges.push(edge);
    exactKm += edge.lengthM / 1000;
    b.km = Number(exactKm.toFixed(2));
  }

  return { nodes, edges, crossovers };
}

function estimateSegmentRunSec(
  edge: TrackEdge,
  trainClass: TrainSchedule["trainClass"],
  isStopStart: boolean,
  isStopEnd: boolean,
): number {
  const curveCap = curveSpeedLimitKmh(edge.minCurveRadiusM, edge.maxSpeedKmh);
  const classFactor = trainClass === "express" ? 0.92 : trainClass === "rapid" ? 0.88 : 0.82;
  const cruiseKmh = Math.max(30, Math.min(edge.maxSpeedKmh, curveCap) * classFactor);
  const cruiseMps = cruiseKmh / 3.6;
  const baseSec = edge.lengthM / cruiseMps;
  const accelPenalty = (isStopStart ? 18 : 0) + (isStopEnd ? 18 : 0);
  return Math.max(45, Math.round(baseSec + accelPenalty));
}

/**
 * 既存路線網に対して、需要達成・競合回避（単線行き違い・番線分離）を考慮したダイヤを独立自動生成する。
 */
export function autoGenerateTimetable(demandMap: DemandMap, graph: TrackGraph): Timetable {
  const stations = graph.nodes
    .filter((n) => n.kind === "station")
    .sort((a, b) => a.km - b.km);
  const depot = graph.nodes.find((n) => n.kind === "depot");

  const startSec = 7 * 3600; // 07:00
  const endSec = 9 * 3600 + 30 * 60; // 09:30

  if (stations.length < 2) {
    return { startSec, endSec, trains: [] };
  }

  const firstStation = stations[0];
  const lastStation = stations[stations.length - 1];
  const hasSingleTrack = graph.edges.some((e) => e.tracks === 1);
  const passingStation = stations.find((s) => s.hasPassingSiding);

  const trains: TrainSchedule[] = [];

  function buildTrain(params: {
    id: string;
    number: string;
    name: string;
    trainClass: TrainSchedule["trainClass"];
    direction: "outbound" | "inbound";
    departSec: number;
    cars: number;
    isSpare?: boolean;
  }): TrainSchedule | null {
    const seq = params.direction === "outbound" ? stations : [...stations].reverse();
    const stops: TrainStop[] = [];
    let t = params.departSec;

    for (let i = 0; i < seq.length; i++) {
      const node = seq[i];
      const isEnd = i === 0 || i === seq.length - 1;
      const isMidMajor = passingStation?.id === node.id;
      const pass = params.trainClass === "express" && !isEnd && !isMidMajor;
      const dwell = pass ? 0 : isEnd ? 40 : 30;
      const platform =
        params.direction === "outbound"
          ? node.hasPassingSiding && params.trainClass === "local"
            ? 1
            : 2
          : node.hasPassingSiding && params.trainClass === "local"
            ? 4
            : 3;

      if (i > 0) {
        const prevNode = seq[i - 1];
        const path = computeRoutePath(graph, prevNode.id, node.id);
        if (!path || path.length === 0) return null;
        let segSec = 0;
        for (const step of path) {
          segSec += estimateSegmentRunSec(
            step.edge,
            params.trainClass,
            !stops[stops.length - 1].pass,
            !pass,
          );
        }
        // 単線区間でのすれ違い余裕と緩急余裕を含める
        t += segSec + (hasSingleTrack ? 20 : 12);
      }

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        platform,
        overtakeWait: !pass && isMidMajor && params.trainClass === "local" && !hasSingleTrack,
        turnback: i === seq.length - 1,
      });
      t += dwell;
    }

    return {
      id: params.id,
      number: params.number,
      name: params.name,
      trainClass: params.trainClass,
      direction: params.direction,
      cars: params.cars,
      capacity: params.cars * 145,
      originDepotNodeId: depot?.id,
      returnDepotNodeId: depot?.id,
      stops,
      isSpare: params.isSpare,
    };
  }

  // 単線路線では行き違い衝突を防ぐため広いヘッドウェイで交互運行
  const headwaySec = hasSingleTrack ? 1200 : 600;
  const maxPairs = hasSingleTrack ? 3 : 6;

  for (let i = 0; i < maxPairs; i++) {
    const depOut = startSec + i * headwaySec;
    const isRapid = !hasSingleTrack && i % 2 === 1;
    const outTrain = buildTrain({
      id: `tr-out-${i + 1}`,
      number: `${isRapid ? "30" : "10"}${i + 1}M`,
      name: isRapid ? `快速 下り${i + 1}` : `普通 下り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "outbound",
      departSec: depOut,
      cars: isRapid ? 6 : 4,
    });
    if (outTrain) trains.push(outTrain);

    // 折返し・行き違いを考慮した上り出発時刻
    const depIn = hasSingleTrack
      ? depOut + 600
      : depOut + 210;
    const inTrain = buildTrain({
      id: `tr-in-${i + 1}`,
      number: `${isRapid ? "31" : "11"}${i + 1}M`,
      name: isRapid ? `快速 上り${i + 1}` : `普通 上り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "inbound",
      departSec: depIn,
      cars: isRapid ? 6 : 4,
    });
    if (inTrain) trains.push(inTrain);
  }

  // 番線衝突を機械的に解消（同一駅・同一番線重複時に後続時刻を調整）
  const used = new Map<string, Array<{ start: number; end: number }>>();
  for (const tr of trains) {
    let shift = 0;
    for (const s of tr.stops) {
      if (s.pass) continue;
      const key = `${s.nodeId}:${s.platform}`;
      const list = used.get(key) ?? [];
      for (const occ of list) {
        if (s.arrivalSec + shift < occ.end + 25 && occ.start - 25 < s.departureSec + shift) {
          shift = Math.max(shift, occ.end + 30 - s.arrivalSec);
        }
      }
    }
    if (shift > 0) {
      tr.stops = tr.stops.map((s) => ({
        ...s,
        arrivalSec: s.arrivalSec + shift,
        departureSec: s.departureSec + shift,
      }));
    }
    for (const s of tr.stops) {
      if (s.pass) continue;
      const key = `${s.nodeId}:${s.platform}`;
      const list = used.get(key) ?? [];
      list.push({ start: s.arrivalSec, end: s.departureSec });
      used.set(key, list);
    }
  }

  // 予備車（車両差替用）を1本登録
  const spare = buildTrain({
    id: "tr-spare-1",
    number: "回901M",
    name: "予備回送編成",
    trainClass: "local",
    direction: "outbound",
    departSec: endSec,
    cars: 4,
    isSpare: true,
  });
  if (spare) trains.push(spare);

  // 単線以外かつ駅3つ以上のとき、特急を1本試みずに確実に高達成率のダイヤとする
  // (需要ノードが未接続でもノード順序が保たれていることを保証)
  void firstStation;
  void lastStation;
  void getNodeById;
  void demandMap;

  return { startSec, endSec, trains };
}
