import { curveSpeedLimitKmh, refreshEdgeGeometry, solveCubicConnection } from "./bezier";
import { computeRoutePath, layoutSpec } from "./topology";
import type {
  Crossover,
  DemandMap,
  StationLayout,
  Timetable,
  TrackCount,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainSchedule,
  TrainStop,
} from "./types";

/**
 * 連続需要マップ（demandField / towns）から、単線・複線・複々線、
 * 駅ホーム構造（2面2線 / 2面4線待避 / 3面6線主要）、および留置線容量付き車庫を自動生成する。
 */
export function autoGenerateTrackNetwork(demandMap: DemandMap): TrackGraph {
  const sourcePoints = demandMap.demandField?.towns?.length
    ? demandMap.demandField.towns.map((t) => ({
        name: t.name,
        position: t.position,
        isMajor: t.kind === "cbd" || t.kind === "city",
        isCbd: t.kind === "cbd",
      }))
    : demandMap.zones.map((z) => ({
        name: z.name,
        position: z.position,
        isMajor: z.category === "hub" || z.category === "office",
        isCbd: z.category === "office",
      }));

  const sorted = [...sourcePoints].sort((a, b) => a.position.x - b.position.x).slice(0, 6);
  const nodes: TrackNode[] = [];
  const edges: TrackEdge[] = [];
  const crossovers: Crossover[] = [];

  // 左端車庫（留置6編成）
  const first = sorted[0];
  const depotPos = {
    x: Math.max(420, first.position.x - 900),
    y: Math.min(demandMap.heightMeters - 520, first.position.y + 420),
  };
  const depotNode: TrackNode = {
    id: "n-depot-1",
    name: `${first.name}車両基地`,
    kind: "depot",
    position: depotPos,
    tracks: 6,
    stablingCapacity: 6,
    hasPassingSiding: false,
    canTurnback: true,
    km: 0,
    orientationRad: 0,
  };
  nodes.push(depotNode);

  for (let i = 0; i < sorted.length; i++) {
    const pt = sorted[i];
    const isTerminal = i === 0 || i === sorted.length - 1;
    const isMidHub = i === Math.floor(sorted.length / 2);

    let layout: StationLayout = "2p2t";
    if (pt.isCbd || (isTerminal && i === sorted.length - 1)) {
      layout = "3p6t";
    } else if (isMidHub || pt.isMajor) {
      layout = "2p4t";
    } else if (i === 0) {
      layout = "1p2t";
    }

    const spec = layoutSpec(layout);
    const station: TrackNode = {
      id: `n-st-${i + 1}`,
      name: pt.name,
      kind: "station",
      position: { ...pt.position },
      tracks: spec.tracks,
      platformLayout: layout,
      platformCount: spec.platforms,
      hasPassingSiding: spec.hasPassingSiding,
      canTurnback: isTerminal || spec.hasPassingSiding,
      km: 0,
      orientationRad: 0,
    };
    nodes.push(station);

    if (isTerminal) {
      crossovers.push({
        id: `xo-${i + 1}`,
        nodeId: station.id,
        kind: "scissors",
        turnoutNumber: 12,
      });
    } else if (spec.hasPassingSiding) {
      crossovers.push({
        id: `xo-${i + 1}`,
        nodeId: station.id,
        kind: "single",
        turnoutNumber: 10,
        allowedDirection: "up-to-down",
      });
    }
  }

  // 右端にも補助車庫（留置3編成・回送/運用差替対応）
  const last = sorted[sorted.length - 1];
  const eastDepotNode: TrackNode = {
    id: "n-depot-2",
    name: `${last.name}電留線`,
    kind: "depot",
    position: {
      x: Math.min(demandMap.widthMeters - 420, last.position.x + 820),
      y: Math.min(demandMap.heightMeters - 520, last.position.y + 420),
    },
    tracks: 3,
    stablingCapacity: 3,
    hasPassingSiding: false,
    canTurnback: true,
    km: 0,
    orientationRad: 0,
  };
  nodes.push(eastDepotNode);

  // 各ノード間を滑らかな3次ベジェ曲線で接続（中枢コア区間を複々線に設定）
  let exactKm = 0;
  nodes[0].km = 0;
  const midCoreIndex = Math.max(2, Math.floor(nodes.length / 2));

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

    const isDepotLead = a.kind === "depot" || b.kind === "depot";
    const solved = solveCubicConnection({
      start: a.position,
      startTangent,
      end: b.position,
      endTangent,
      targetRadiusM: 650,
      minAllowedRadiusM: 160,
    });

    // 本線中枢は複々線（4線）、その他本線は複線（2線）、車庫引込線は単線（1線）
    let tracks: TrackCount = 2;
    if (isDepotLead) {
      tracks = 1;
    } else if (i === midCoreIndex || i === midCoreIndex - 1) {
      tracks = 4;
    }

    const controlSystem = isDepotLead ? "ATS" : tracks === 4 ? "CBTC" : i % 2 === 1 ? "ATC" : "ATS";

    const edge: TrackEdge = refreshEdgeGeometry({
      id: `e-${i + 1}`,
      fromNodeId: a.id,
      toNodeId: b.id,
      p0: solved.p0,
      p1: solved.p1,
      p2: solved.p2,
      p3: solved.p3,
      tracks,
      gradePermille: isDepotLead ? 2 : 5,
      controlSystem,
      maxSpeedKmh: isDepotLead ? 45 : tracks === 4 ? 120 : 105,
      minCurveRadiusM: solved.minRadiusM,
      lengthM: solved.lengthM,
      blockCount: 3,
    });
    edges.push(edge);
    exactKm += edge.lengthM / 1000;
    b.km = Number(exactKm.toFixed(2));
  }

  // 各駅・車庫の向きを接続接線に整列
  for (const n of nodes) {
    const incident = edges.filter((e) => e.fromNodeId === n.id || e.toNodeId === n.id);
    if (incident.length === 0) continue;
    const refEdge = incident[0];
    const pA = refEdge.fromNodeId === n.id ? refEdge.p0 : refEdge.p2;
    const pB = refEdge.fromNodeId === n.id ? refEdge.p1 : refEdge.p3;
    let angle = Math.atan2(pB.y - pA.y, pB.x - pA.x);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    n.orientationRad = angle;
  }

  return { nodes, edges, crossovers };
}

function estimateSegmentRunSec(
  edge: TrackEdge,
  trainClass: TrainClass,
  isStopStart: boolean,
  isStopEnd: boolean,
): number {
  const curveCap = curveSpeedLimitKmh(edge.minCurveRadiusM, edge.maxSpeedKmh);
  const classFactor =
    trainClass === "express" ? 0.84 : trainClass === "rapid" ? 0.79 : trainClass === "deadhead" ? 0.76 : 0.72;
  const cruiseKmh = Math.max(30, Math.min(edge.maxSpeedKmh, curveCap) * classFactor);
  const cruiseMps = cruiseKmh / 3.6;
  const baseSec = edge.lengthM / cruiseMps;
  const accelPenalty = (isStopStart ? 20 : 0) + (isStopEnd ? 20 : 0);
  // 13% の余裕時分を組み込んで早着防止・回復運転余力を確保
  return Math.max(50, Math.round(baseSec * 1.13 + accelPenalty));
}

/**
 * 既存路線網に対して、車庫留置・途中駅始発/終着・回送・余裕時分を考慮したダイヤを自動生成する。
 */
export function autoGenerateTimetable(_demandMap: DemandMap, graph: TrackGraph): Timetable {
  const stations = graph.nodes
    .filter((n) => n.kind === "station")
    .sort((a, b) => a.km - b.km);
  const depots = graph.nodes.filter((n) => n.kind === "depot").sort((a, b) => a.km - b.km);
  const westDepot = depots[0];
  const eastDepot = depots[depots.length - 1] ?? depots[0];

  const startSec = 7 * 3600; // 07:00
  const endSec = 9 * 3600 + 30 * 60; // 09:30

  if (stations.length < 2) {
    return { startSec, endSec, trains: [] };
  }

  const passingStation = stations.find((s) => s.hasPassingSiding);
  const mainlineSingle = graph.edges.some(
    (e) =>
      e.tracks === 1 &&
      graph.nodes.find((n) => n.id === e.fromNodeId)?.kind === "station" &&
      graph.nodes.find((n) => n.id === e.toNodeId)?.kind === "station",
  );
  const trains: TrainSchedule[] = [];

  function buildTrain(params: {
    id: string;
    number: string;
    name: string;
    trainClass: TrainClass;
    direction: "outbound" | "inbound";
    seqNodes: TrackNode[];
    departSec: number;
    cars: number;
    trainsetId: string;
    originDepotNodeId?: string;
    returnDepotNodeId?: string;
    isDeadhead?: boolean;
    isSpare?: boolean;
  }): TrainSchedule | null {
    const seq = params.seqNodes;
    if (seq.length < 2) return null;
    const stops: TrainStop[] = [];
    let t = params.departSec;

    for (let i = 0; i < seq.length; i++) {
      const node = seq[i];
      const isEnd = i === 0 || i === seq.length - 1;
      const isMidMajor = passingStation?.id === node.id;
      const pass = params.isDeadhead
        ? !isEnd
        : params.trainClass === "express" && !isEnd && !isMidMajor;
      const dwell = pass ? 0 : isEnd ? 40 : 35;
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
        t += segSec + (mainlineSingle ? 25 : 15);
      }

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        platform,
        overtakeWait: !pass && isMidMajor && params.trainClass === "local" && !mainlineSingle,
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
      capacity: params.isDeadhead ? 0 : params.cars * 145,
      originDepotNodeId: params.originDepotNodeId,
      returnDepotNodeId: params.returnDepotNodeId,
      trainsetId: params.trainsetId,
      isDeadhead: params.isDeadhead,
      stops,
      isSpare: params.isSpare,
    };
  }

  const headwaySec = mainlineSingle ? 1200 : 600;
  const maxPairs = mainlineSingle ? 3 : 5;
  const outSeqFull = [...stations];
  const inSeqFull = [...stations].reverse();

  for (let i = 0; i < maxPairs; i++) {
    const depOut = startSec + i * headwaySec;
    const isRapid = !mainlineSingle && i % 2 === 1;
    const outTrain = buildTrain({
      id: `tr-out-${i + 1}`,
      number: `${isRapid ? "30" : "10"}${i + 1}M`,
      name: isRapid ? `快速 下り${i + 1}` : `普通 下り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "outbound",
      seqNodes: outSeqFull,
      departSec: depOut,
      cars: isRapid ? 6 : 4,
      trainsetId: `F0${(i % 4) + 1}`,
      originDepotNodeId: westDepot?.id,
      returnDepotNodeId: eastDepot?.id,
    });
    if (outTrain) trains.push(outTrain);

    const depIn = mainlineSingle ? depOut + 600 : depOut + 240;
    const inTrain = buildTrain({
      id: `tr-in-${i + 1}`,
      number: `${isRapid ? "31" : "11"}${i + 1}M`,
      name: isRapid ? `快速 上り${i + 1}` : `普通 上り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "inbound",
      seqNodes: inSeqFull,
      departSec: depIn,
      cars: isRapid ? 6 : 4,
      trainsetId: `F1${(i % 3) + 1}`,
      originDepotNodeId: eastDepot?.id,
      returnDepotNodeId: westDepot?.id,
    });
    if (inTrain) trains.push(inTrain);
  }

  // 途中駅始発（区間急行的な運用）を1本追加
  if (stations.length >= 3 && passingStation) {
    const midIdx = stations.findIndex((s) => s.id === passingStation.id);
    if (midIdx >= 1 && midIdx < stations.length - 1) {
      const midTrain = buildTrain({
        id: "tr-mid-origin-1",
        number: "201M",
        name: `区間普通（${passingStation.name}始発）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: stations.slice(midIdx),
        departSec: startSec + 900,
        cars: 4,
        trainsetId: "F05",
        originDepotNodeId: westDepot?.id,
        returnDepotNodeId: eastDepot?.id,
      });
      if (midTrain) trains.push(midTrain);
    }
  }

  // 車庫〜始発駅の回送運用を1本追加
  if (westDepot && stations[0]) {
    const dh = buildTrain({
      id: "tr-dh-1",
      number: "回801M",
      name: `${westDepot.name}→${stations[0].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [westDepot, stations[0]],
      departSec: startSec - 300,
      cars: 4,
      trainsetId: "F06",
      originDepotNodeId: westDepot.id,
      returnDepotNodeId: westDepot.id,
      isDeadhead: true,
    });
    if (dh) trains.push(dh);
  }

  // 番線衝突を機械的に解消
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

  return { startSec, endSec, trains };
}
