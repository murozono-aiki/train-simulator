import { curveSpeedLimitKmh, refreshEdgeGeometry, solveCubicConnection } from "./bezier";
import { createSignalAspectConfig } from "./control";
import {
  buildDepotTopology,
  buildStationTopology,
  computeRoutePathWithWaypoints,
  getStationDisplayGroups,
  makeScurveEdge,
  splitEdgeAtPoint,
} from "./topology";
import type {
  DemandMap,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainClass,
  TrainSchedule,
  TrainStop,
} from "./types";

/**
 * 広域連続需要マップ（25.2km × 15.75km）から、物理1線エッジを基本単位とする
 * 真の配線トポロジ（複線・複々線・1単位番線数の駅・梯子分岐車庫・渡り線・単線支線・信号機）を自動生成する。
 */
export function autoGenerateTrackNetwork(demandMap: DemandMap): TrackGraph {
  const sourcePoints = demandMap.demandField?.towns?.length
    ? demandMap.demandField.towns.map((t) => ({
        name: t.name,
        position: t.position,
        isMajor: t.kind === "cbd" || t.kind === "city",
        isCbd: t.kind === "cbd",
        kind: t.kind,
      }))
    : demandMap.zones.map((z) => ({
        name: z.name,
        position: z.position,
        isMajor: z.category === "hub" || z.category === "office",
        isCbd: z.category === "office",
        kind: z.category === "office" ? ("cbd" as const) : ("city" as const),
      }));

  // 中央東西コリドーに近い 5 都市を本線として採用
  const midY = demandMap.heightMeters * 0.5;
  const byCorridor = [...sourcePoints].sort(
    (a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY),
  );
  const mainTowns = byCorridor.slice(0, Math.min(5, sourcePoints.length)).sort((a, b) => a.position.x - b.position.x);
  const branchCandidates = byCorridor
    .slice(mainTowns.length)
    .sort((a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY));

  let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };

  // 各駅の向きを前後駅方向に合わせて滑らかに決定
  const mainStations: ReturnType<typeof buildStationTopology>[] = [];
  const mainTrackCounts = [2, 3, 4, 5, 3]; // 1単位の現実的なバリエーション（2線・3線待避・4線・5線主要・3線終端）

  let cumulativeKm = 0;
  for (let i = 0; i < mainTowns.length; i++) {
    const pt = mainTowns[i];
    const prev = i > 0 ? mainTowns[i - 1] : null;
    const next = i < mainTowns.length - 1 ? mainTowns[i + 1] : null;
    const tx = (next?.position.x ?? pt.position.x) - (prev?.position.x ?? pt.position.x);
    const ty = (next?.position.y ?? pt.position.y) - (prev?.position.y ?? pt.position.y);
    let angle = Math.atan2(ty, tx);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    // 急角度で駅が重なりにくいよう緩やかな方位にクランプ
    angle = Math.max(-0.28, Math.min(0.28, angle));

    if (i > 0) {
      cumulativeKm += Math.hypot(pt.position.x - mainTowns[i - 1].position.x, pt.position.y - mainTowns[i - 1].position.y) / 1000;
    }

    const tc = mainTrackCounts[i] ?? 2;
    const stRes = buildStationTopology(graph, {
      id: `st-${i + 1}`,
      name: pt.name,
      position: { ...pt.position },
      orientationRad: angle,
      trackCount: tc,
      arrangement: "island",
      km: Number(cumulativeKm.toFixed(2)),
      maxSpeedKmh: 110,
      controlSystem: i >= 2 ? "ATC" : "ATS",
    });
    graph = stRes.graph;
    mainStations.push(stRes);
  }

  // 本線区間を物理1線エッジの並設（複線=2本, 中枢=複々線4本）で接続
  let edgeSeq = 1;
  let sigSeq = 1;
  const connectPair = (
    fromNode: TrackNode,
    toNode: TrackNode,
    opts: { maxSpeedKmh: number; controlSystem: TrackEdge["controlSystem"]; dir: "forward" | "backward" | "both"; preset: "3-aspect" | "4-aspect" },
  ): TrackEdge => {
    const startTan = { x: Math.cos(fromNode.orientationRad ?? 0), y: Math.sin(fromNode.orientationRad ?? 0) };
    const endTan = { x: Math.cos(toNode.orientationRad ?? 0), y: Math.sin(toNode.orientationRad ?? 0) };
    const solved = solveCubicConnection({
      start: fromNode.position,
      startTangent: startTan,
      end: toNode.position,
      endTangent: endTan,
      minAllowedRadiusM: 160,
    });
    const eid = `e-m-${edgeSeq++}`;
    const edge = refreshEdgeGeometry({
      id: eid,
      fromNodeId: fromNode.id,
      toNodeId: toNode.id,
      p0: solved.p0,
      p1: solved.p1,
      p2: solved.p2,
      p3: solved.p3,
      tracks: 1,
      gradePermille: 4,
      controlSystem: opts.controlSystem,
      maxSpeedKmh: opts.maxSpeedKmh,
      minCurveRadiusM: solved.minRadiusM,
      lengthM: solved.lengthM,
      blockCount: 2,
      edgeRole: "mainline",
    });
    const newSigs: TrackSignal[] = [];
    if (opts.dir === "forward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: 0.25,
        direction: "forward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: 0.72,
          direction: "forward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
    }
    if (opts.dir === "backward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: 0.75,
        direction: "backward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: 0.28,
          direction: "backward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
    }
    graph = {
      ...graph,
      edges: [...graph.edges, edge],
      signals: [...(graph.signals ?? []), ...newSigs],
    };
    return edge;
  };

  for (let i = 0; i < mainStations.length - 1; i++) {
    const a = mainStations[i];
    const b = mainStations[i + 1];
    const isCoreQuad = i === 1 || i === 2;

    if (isCoreQuad && a.eastNodes.length >= 3 && b.westNodes.length >= 3) {
      // 複々線（または3線+分岐）: 上下本線と急行/緩行ペアを実エッジで接続
      const countA = a.eastNodes.length;
      const countB = b.westNodes.length;
      const pairCount = Math.min(4, Math.max(2, Math.min(countA, countB)));
      const aIndices = Array.from({ length: pairCount }, (_, idx) =>
        Math.min(countA - 1, Math.round((idx * (countA - 1)) / Math.max(1, pairCount - 1))),
      );
      const bIndices = Array.from({ length: pairCount }, (_, idx) =>
        Math.min(countB - 1, Math.round((idx * (countB - 1)) / Math.max(1, pairCount - 1))),
      );
      const seenPairs = new Set<string>();
      for (let k = 0; k < pairCount; k++) {
        const na = a.eastNodes[aIndices[k]];
        const nb = b.westNodes[bIndices[k]];
        const key = `${na.id}->${nb.id}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        const isOut = k < pairCount / 2;
        connectPair(na, nb, {
          maxSpeedKmh: 120,
          controlSystem: "CBTC",
          dir: isOut ? "forward" : "backward",
          preset: "4-aspect",
        });
      }
      // 未接続の駅番線があれば最寄り本線スロートへ分岐接続
      for (let idx = 0; idx < a.eastNodes.length; idx++) {
        if (aIndices.includes(idx)) continue;
        const targetB = b.westNodes[Math.min(b.westNodes.length - 1, idx)];
        connectPair(a.eastNodes[idx], targetB, {
          maxSpeedKmh: 100,
          controlSystem: "ATC",
          dir: idx < a.eastNodes.length / 2 ? "forward" : "backward",
          preset: "3-aspect",
        });
      }
      for (let idx = 0; idx < b.westNodes.length; idx++) {
        if (bIndices.includes(idx)) continue;
        const srcA = a.eastNodes[Math.min(a.eastNodes.length - 1, idx)];
        connectPair(srcA, b.westNodes[idx], {
          maxSpeedKmh: 100,
          controlSystem: "ATC",
          dir: idx < b.westNodes.length / 2 ? "forward" : "backward",
          preset: "3-aspect",
        });
      }
    } else {
      // 複線区間（外側）
      const outA = a.eastNodes[0];
      const outB = b.westNodes[0];
      const inA = a.eastNodes[a.eastNodes.length - 1];
      const inB = b.westNodes[b.westNodes.length - 1];
      connectPair(outA, outB, { maxSpeedKmh: 105, controlSystem: "ATS", dir: "forward", preset: "3-aspect" });
      connectPair(inA, inB, { maxSpeedKmh: 105, controlSystem: "ATS", dir: "backward", preset: "3-aspect" });

      // 中間番線（3線駅の中線など）は隣接本線ノードへ緩やかな分岐接続
      for (let idx = 1; idx < a.eastNodes.length - 1; idx++) {
        const edge = connectPair(a.eastNodes[idx], b.westNodes[0], {
          maxSpeedKmh: 75,
          controlSystem: "ATS",
          dir: "both",
          preset: "3-aspect",
        });
        void edge;
      }
      for (let idx = 1; idx < b.westNodes.length - 1; idx++) {
        connectPair(a.eastNodes[0], b.westNodes[idx], {
          maxSpeedKmh: 75,
          controlSystem: "ATS",
          dir: "both",
          preset: "3-aspect",
        });
      }
    }

    // 渡り線（実エッジ crossover）: 始端・終端の外側本線2線を分割し、S字渡り線エッジで物理接続（R>=160m保証）
    if (i === 0 || i === mainStations.length - 2) {
      const a0 = a.eastNodes[0];
      const a1 = a.eastNodes[a.eastNodes.length - 1];
      const fwdEdge = graph.edges.find((e) => e.fromNodeId === a0.id && e.edgeRole === "mainline");
      const bwdEdge = graph.edges.find((e) => e.fromNodeId === a1.id && e.edgeRole === "mainline");
      if (fwdEdge && bwdEdge && fwdEdge.lengthM > 1400 && bwdEdge.lengthM > 1400) {
        const evalPt = (e: TrackEdge, t: number) => {
          const u = 1 - t;
          return {
            x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
            y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
          };
        };
        const t1 = Math.max(0.08, Math.min(0.25, 360 / fwdEdge.lengthM));
        const t2 = Math.max(t1 + 0.1, Math.min(0.55, (360 + 520) / fwdEdge.lengthM));
        const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
        const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t2), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
        graph = splitEdgeAtPoint(graph, fwdEdge.id, t1, nF1);
        graph = splitEdgeAtPoint(graph, bwdEdge.id, t2, nB2);
        const xoId = `e-xo-${edgeSeq++}`;
        const realF = graph.nodes.find((n) => n.id === nF1.id)!;
        const realB = graph.nodes.find((n) => n.id === nB2.id)!;
        const xoEdge = makeScurveEdge(
          xoId,
          realF.id,
          realB.id,
          realF.position,
          realB.position,
          a.group.orientationRad,
          "crossover",
          12,
          55,
        );
        graph = {
          ...graph,
          edges: [...graph.edges, xoEdge],
          crossovers: [
            ...graph.crossovers,
            { id: `xo-auto-${xoId}`, nodeId: realF.id, edgeId: xoId, kind: "single", turnoutNumber: 12 },
          ],
        };
      }
    }
  }

  // 両端駅（始端・終端）に実車庫ヤード（西6線・東3線）を構築し、入出庫線で接続
  const firstSt = mainStations[0];
  const lastSt = mainStations[mainStations.length - 1];
  if (firstSt) {
    const westDepot = buildDepotTopology(graph, {
      id: "depot-west",
      name: `${firstSt.group.name}車両基地`,
      entryPosition: {
        x: Math.max(2200, firstSt.group.position.x - 1200),
        y: Math.min(demandMap.heightMeters - 1600, firstSt.group.position.y + 680),
      },
      orientationRad: Math.PI, // 右端の入口から左へ留置線を伸ばす
      stablingCapacity: 6,
      km: 0,
    });
    graph = westDepot.graph;
    const leadEdge = makeScurveEdge(
      `e-depot-west-lead`,
      westDepot.entryNode.id,
      firstSt.westNodes[firstSt.westNodes.length - 1].id,
      westDepot.entryNode.position,
      firstSt.westNodes[firstSt.westNodes.length - 1].position,
      0,
      "depot_lead",
      10,
      45,
    );
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  if (lastSt) {
    const eastDepot = buildDepotTopology(graph, {
      id: "depot-east",
      name: `${lastSt.group.name}電留線`,
      entryPosition: {
        x: Math.min(demandMap.widthMeters - 2600, lastSt.group.position.x + 1200),
        y: Math.min(demandMap.heightMeters - 1600, lastSt.group.position.y + 680),
      },
      orientationRad: 0,
      stablingCapacity: 3,
      km: Number((lastSt.group.km + 1.2).toFixed(2)),
    });
    graph = eastDepot.graph;
    const leadEdge = makeScurveEdge(
      `e-depot-east-lead`,
      lastSt.eastNodes[lastSt.eastNodes.length - 1].id,
      eastDepot.entryNode.id,
      lastSt.eastNodes[lastSt.eastNodes.length - 1].position,
      eastDepot.entryNode.position,
      0,
      "depot_lead",
      10,
      45,
    );
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  // 単線支線を1本だけ自動生成（残りの北/南都市はユーザーが支線・環状線を自由敷設する余白）
  if (mainStations.length >= 3 && branchCandidates.length >= 1) {
    const hub = mainStations[1];
    const brTown = branchCandidates[0];
    const brAngle = Math.atan2(
      brTown.position.y - hub.group.position.y,
      brTown.position.x - hub.group.position.x,
    );
    let normAngle = brAngle;
    if (normAngle > Math.PI / 2) normAngle -= Math.PI;
    if (normAngle < -Math.PI / 2) normAngle += Math.PI;
    normAngle = Math.max(-0.45, Math.min(0.45, normAngle));
    const brDistKm = Math.hypot(
      brTown.position.x - hub.group.position.x,
      brTown.position.y - hub.group.position.y,
    ) / 1000;

    const brStation = buildStationTopology(graph, {
      id: "st-branch-1",
      name: brTown.name,
      position: { ...brTown.position },
      orientationRad: normAngle,
      trackCount: 2,
      arrangement: "island",
      km: Number((hub.group.km + brDistKm).toFixed(2)),
      maxSpeedKmh: 85,
      controlSystem: "ATS",
    });
    graph = brStation.graph;

    // 分岐駅（hub）の中線または端番線から単線支線エッジを接続
    const hubBranchPort =
      hub.eastNodes.length >= 3
        ? hub.eastNodes[1]
        : hub.eastNodes[hub.eastNodes.length - 1];
    const brTargetPort =
      brTown.position.x >= hub.group.position.x ? brStation.westNodes[0] : brStation.eastNodes[0];

    const brSolved = solveCubicConnection({
      start: hubBranchPort.position,
      startTangent: { x: Math.cos(hub.group.orientationRad), y: Math.sin(hub.group.orientationRad) },
      end: brTargetPort.position,
      endTangent: { x: brTown.position.x >= hub.group.position.x ? Math.cos(normAngle) : -Math.cos(normAngle), y: brTown.position.x >= hub.group.position.x ? Math.sin(normAngle) : -Math.sin(normAngle) },
      minAllowedRadiusM: 160,
    });
    const brEdgeId = `e-branch-1`;
    graph = {
      ...graph,
      edges: [
        ...graph.edges,
        refreshEdgeGeometry({
          id: brEdgeId,
          fromNodeId: hubBranchPort.id,
          toNodeId: brTargetPort.id,
          p0: brSolved.p0,
          p1: brSolved.p1,
          p2: brSolved.p2,
          p3: brSolved.p3,
          tracks: 1,
          gradePermille: 8,
          controlSystem: "ATS",
          maxSpeedKmh: 85,
          minCurveRadiusM: brSolved.minRadiusM,
          lengthM: brSolved.lengthM,
          blockCount: 2,
          edgeRole: "mainline",
        }),
      ],
    };
    // 単線支線は双方向信号ペア（3現示）
    graph = {
      ...graph,
      signals: [
        ...(graph.signals ?? []),
        {
          id: `sig-${sigSeq++}`,
          name: `支1`,
          edgeId: brEdgeId,
          t: 0.25,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "starter",
        },
        {
          id: `sig-${sigSeq++}`,
          name: `支2`,
          edgeId: brEdgeId,
          t: 0.75,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "starter",
        },
      ],
    };
  }

  return graph;
}

function estimateTravelSecFromPath(
  path: NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>,
  trainClass: TrainClass,
  isStopStart: boolean,
  isStopEnd: boolean,
): number {
  let total = 0;
  for (const step of path) {
    const edge = step.edge;
    const curveCap = curveSpeedLimitKmh(edge.minCurveRadiusM, edge.maxSpeedKmh);
    const classFactor =
      trainClass === "express" ? 0.84 : trainClass === "rapid" ? 0.79 : trainClass === "deadhead" ? 0.75 : 0.72;
    const cruiseKmh = Math.max(25, Math.min(edge.maxSpeedKmh, curveCap) * classFactor);
    const baseSec = edge.lengthM / (cruiseKmh / 3.6);
    // 13% 余裕時分を確保
    total += baseSec * 1.13;
  }
  return Math.max(50, Math.round(total + (isStopStart ? 18 : 0) + (isStopEnd ? 18 : 0)));
}

/**
 * 既存路線網に対して、複数番線駅・支線・途中駅始発・車庫出庫回送を考慮し、
 * 到達可能かつ致命的競合ゼロのダイヤを自動生成する。
 */
export function autoGenerateTimetable(_demandMap: DemandMap, graph: TrackGraph): Timetable {
  const startSec = 7 * 3600;
  const endSec = 9 * 3600 + 30 * 60;

  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  // 本線駅（st-branch 以外）と支線駅を分類
  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));

  if (mainGroups.length < 2) {
    return { startSec, endSec, trains: [] };
  }

  const pickPlatformNode = (group: (typeof mainGroups)[number], dir: "outbound" | "inbound", preferSiding: boolean): TrackNode | null => {
    const members = group.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n));
    if (members.length === 0) return null;
    if (members.length === 1) return members[0];
    if (dir === "outbound") {
      return preferSiding ? members[0] : members[Math.min(1, members.length - 1)] ?? members[0];
    }
    return members[members.length - 1];
  };

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups[depotGroups.length - 1] ?? depotGroups[0];
  const trains: TrainSchedule[] = [];

  const buildTrainFromNodes = (params: {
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
  }): TrainSchedule | null => {
    const seq = params.seqNodes;
    if (seq.length < 2) return null;
    const stops: TrainStop[] = [];
    let t = params.departSec;

    for (let i = 0; i < seq.length; i++) {
      const node = seq[i];
      const isEnd = i === 0 || i === seq.length - 1;
      const pass = params.isDeadhead ? !isEnd : params.trainClass === "rapid" && !isEnd && !node.hasPassingSiding;
      const dwell = pass ? 0 : isEnd ? 40 : 35;

      if (i > 0) {
        const path = computeRoutePathWithWaypoints(graph, seq[i - 1].id, node.id, []);
        if (!path || path.length === 0) return null;
        t += estimateTravelSecFromPath(path, params.trainClass, !stops[stops.length - 1].pass, !pass) + 15;
      }

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        platform: node.platformNumber ?? (params.direction === "outbound" ? 1 : 2),
        overtakeWait: !pass && node.hasPassingSiding && params.trainClass === "local",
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
    };
  };

  // 本線上下列車（4往復）
  const outNodes = mainGroups.map((g) => pickPlatformNode(g, "outbound", false)).filter((n): n is TrackNode => Boolean(n));
  const inNodes = [...mainGroups]
    .reverse()
    .map((g) => pickPlatformNode(g, "inbound", false))
    .filter((n): n is TrackNode => Boolean(n));

  for (let i = 0; i < 4; i++) {
    const depOut = startSec + i * 720;
    const isRapid = i % 2 === 1;
    const trOut = buildTrainFromNodes({
      id: `tr-out-${i + 1}`,
      number: `${isRapid ? "30" : "10"}${i + 1}M`,
      name: isRapid ? `快速 下り${i + 1}` : `普通 下り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "outbound",
      seqNodes: outNodes,
      departSec: depOut,
      cars: isRapid ? 6 : 4,
      trainsetId: `F0${(i % 4) + 1}`,
      originDepotNodeId: westDepot?.representativeNodeId,
      returnDepotNodeId: eastDepot?.representativeNodeId,
    });
    if (trOut) trains.push(trOut);

    const trIn = buildTrainFromNodes({
      id: `tr-in-${i + 1}`,
      number: `${isRapid ? "31" : "11"}${i + 1}M`,
      name: isRapid ? `快速 上り${i + 1}` : `普通 上り${i + 1}`,
      trainClass: isRapid ? "rapid" : "local",
      direction: "inbound",
      seqNodes: inNodes,
      departSec: depOut + 240,
      cars: isRapid ? 6 : 4,
      trainsetId: `F1${(i % 3) + 1}`,
      originDepotNodeId: eastDepot?.representativeNodeId,
      returnDepotNodeId: westDepot?.representativeNodeId,
    });
    if (trIn) trains.push(trIn);
  }

  // 途中駅始発列車（中枢区間）
  if (mainGroups.length >= 4) {
    const midNodes = outNodes.slice(1);
    const midTr = buildTrainFromNodes({
      id: "tr-mid-1",
      number: "201M",
      name: `区間普通（${mainGroups[1].name}始発）`,
      trainClass: "local",
      direction: "outbound",
      seqNodes: midNodes,
      departSec: startSec + 960,
      cars: 4,
      trainsetId: "F05",
      originDepotNodeId: westDepot?.representativeNodeId,
      returnDepotNodeId: eastDepot?.representativeNodeId,
    });
    if (midTr) trains.push(midTr);
  }

  // 支線シャトル列車（分岐駅〜支線駅）
  if (branchGroups.length > 0 && mainGroups.length >= 2) {
    const hub = mainGroups[1];
    const br = branchGroups[0];
    const hubPort = hub.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .find((n) => n && computeRoutePathWithWaypoints(graph, n.id, br.representativeNodeId, []));
    if (hubPort) {
      const brTarget = graph.nodes.find((n) => n.id === br.representativeNodeId);
      if (brTarget) {
        const brOut = buildTrainFromNodes({
          id: "tr-br-1",
          number: "501M",
          name: `支線普通（${hub.name}→${br.name}）`,
          trainClass: "local",
          direction: "outbound",
          seqNodes: [hubPort, brTarget],
          departSec: startSec + 420,
          cars: 2,
          trainsetId: "F21",
          originDepotNodeId: westDepot?.representativeNodeId,
          returnDepotNodeId: westDepot?.representativeNodeId,
        });
        if (brOut) trains.push(brOut);
      }
    }
  }

  // 車庫〜始発駅の出庫回送列車
  if (westDepot && outNodes[0]) {
    const dhPath = computeRoutePathWithWaypoints(graph, westDepot.representativeNodeId, outNodes[0].id, []);
    if (dhPath && dhPath.length > 0) {
      const dh = buildTrainFromNodes({
        id: "tr-dh-1",
        number: "回801M",
        name: `${westDepot.name}→${mainGroups[0].name} 出庫回送`,
        trainClass: "deadhead",
        direction: "outbound",
        seqNodes: [graph.nodes.find((n) => n.id === westDepot.representativeNodeId)!, outNodes[0]],
        departSec: startSec - 480,
        cars: 4,
        trainsetId: "F06",
        originDepotNodeId: westDepot.representativeNodeId,
        returnDepotNodeId: westDepot.representativeNodeId,
        isDeadhead: true,
      });
      if (dh) trains.push(dh);
    }
  }

  // 番線重複の自動解消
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
