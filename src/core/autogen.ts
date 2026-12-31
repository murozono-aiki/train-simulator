import { curveSpeedLimitKmh, refreshEdgeGeometry, solveCubicConnection } from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import { ensureClassPresets, ensureTrainsets } from "./timetable";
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
 * 真の配線トポロジ（複線・複々線・1単位番線数の駅・梯子分岐車庫・両渡りシーサス・単線支線・信号機）を自動生成する。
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

  const midY = demandMap.heightMeters * 0.5;
  const byCorridor = [...sourcePoints].sort(
    (a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY),
  );
  const mainTowns = byCorridor
    .slice(0, Math.min(5, sourcePoints.length))
    .sort((a, b) => a.position.x - b.position.x);
  const branchCandidates = byCorridor
    .slice(mainTowns.length)
    .sort((a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY));

  let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };

  const mainStations: ReturnType<typeof buildStationTopology>[] = [];
  const mainTrackCounts = [2, 3, 4, 5, 3];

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
    angle = Math.max(-0.28, Math.min(0.28, angle));

    if (i > 0) {
      cumulativeKm +=
        Math.hypot(pt.position.x - mainTowns[i - 1].position.x, pt.position.y - mainTowns[i - 1].position.y) / 1000;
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

  let edgeSeq = 1;
  let sigSeq = 1;
  const connectPair = (
    fromNode: TrackNode,
    toNode: TrackNode,
    opts: {
      maxSpeedKmh: number;
      controlSystem: TrackEdge["controlSystem"];
      dir: "forward" | "backward" | "both";
      preset: "3-aspect" | "4-aspect";
      leaveTerminalThroatFree?: "start" | "end" | "none";
    },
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

    // 両端シーサス渡り線の外側に信号を置く（スロート区間を双方向フリーにして折返し進入を可能にする）
    const isLongCore = edge.lengthM > 2600 && opts.leaveTerminalThroatFree === "none";
    const tFwdStarter = opts.leaveTerminalThroatFree === "start" ? 0.34 : 0.16;
    const tFwdBlock = 0.46;
    const tFwdHome1 = isLongCore ? 0.74 : 0.70;
    const tFwdHome2 = 0.90;

    const tBwdStarter = opts.leaveTerminalThroatFree === "end" ? 0.62 : 0.84;
    const tBwdBlock = 0.54;
    const tBwdHome1 = isLongCore ? 0.26 : 0.30;
    const tBwdHome2 = 0.10;

    const newSigs: TrackSignal[] = [];
    if (opts.dir === "forward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: tFwdStarter,
        direction: "forward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdBlock,
          direction: "forward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
      if (isLongCore) {
        // 第1場内（5現示: R/YY/Y/YG/G）→ 第2場内（短閉塞で YY 警戒を現示）
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `1場${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdHome1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdHome2,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 1800 && opts.leaveTerminalThroatFree !== "end") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: eid,
          t: opts.leaveTerminalThroatFree === "start" ? 0.86 : tFwdHome1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      }
    }
    if (opts.dir === "backward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: tBwdStarter,
        direction: "backward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdBlock,
          direction: "backward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
      if (isLongCore) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `1場${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdHome2,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 1800 && opts.leaveTerminalThroatFree !== "start") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: eid,
          t: opts.leaveTerminalThroatFree === "end" ? 0.14 : tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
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
    const isFirstSeg = i === 0;
    const isLastSeg = i === mainStations.length - 2;
    const throatFree = isFirstSeg ? "start" : isLastSeg ? "end" : "none";

    if (isCoreQuad && a.eastNodes.length >= 3 && b.westNodes.length >= 3) {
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
          leaveTerminalThroatFree: throatFree,
        });
      }
      for (let idx = 0; idx < a.eastNodes.length; idx++) {
        if (aIndices.includes(idx)) continue;
        const targetB = b.westNodes[Math.min(b.westNodes.length - 1, idx)];
        connectPair(a.eastNodes[idx], targetB, {
          maxSpeedKmh: 100,
          controlSystem: "ATC",
          dir: idx < a.eastNodes.length / 2 ? "forward" : "backward",
          preset: "3-aspect",
          leaveTerminalThroatFree: throatFree,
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
          leaveTerminalThroatFree: throatFree,
        });
      }
    } else {
      const outA = a.eastNodes[0];
      const outB = b.westNodes[0];
      const inA = a.eastNodes[a.eastNodes.length - 1];
      const inB = b.westNodes[b.westNodes.length - 1];
      const fwdEdge = connectPair(outA, outB, {
        maxSpeedKmh: 105,
        controlSystem: "ATS",
        dir: "forward",
        preset: "3-aspect",
        leaveTerminalThroatFree: throatFree,
      });
      const bwdEdge = connectPair(inA, inB, {
        maxSpeedKmh: 105,
        controlSystem: "ATS",
        dir: "backward",
        preset: "3-aspect",
        leaveTerminalThroatFree: throatFree,
      });

      // 両端駅外側に実シーサスクロッシング（両渡り線 2 本交差・スパン>=420m で R>=160m 保証）
      if ((isFirstSeg || isLastSeg) && fwdEdge.lengthM > 1800 && bwdEdge.lengthM > 1800) {
        const evalPt = (e: TrackEdge, t: number) => {
          const u = 1 - t;
          return {
            x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
            y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
          };
        };
        const t1 = isFirstSeg ? 0.08 : 0.78;
        const t2 = isFirstSeg ? 0.22 : 0.90;
        const midSpan = Math.max(460, Math.abs(t2 - t1) * fwdEdge.lengthM);
        const t2Adj = isFirstSeg
          ? Math.min(0.24, Math.max(t1 + 0.12, t1 + midSpan / fwdEdge.lengthM))
          : Math.max(0.76, Math.min(0.92, t1 + midSpan / fwdEdge.lengthM));

        const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
        const nF2: TrackNode = { id: `n-xo-${edgeSeq}-f2`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
        const nB1: TrackNode = { id: `n-xo-${edgeSeq}-b1`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
        const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };

        const t2Rel = (t2Adj - t1) / (1 - t1);
        graph = splitEdgeAtPoint(graph, fwdEdge.id, t1, nF1);
        graph = splitEdgeAtPoint(graph, `${fwdEdge.id}-b`, t2Rel, nF2);
        graph = splitEdgeAtPoint(graph, bwdEdge.id, t1, nB1);
        graph = splitEdgeAtPoint(graph, `${bwdEdge.id}-b`, t2Rel, nB2);

        const realF1 = graph.nodes.find((n) => n.id === nF1.id)!;
        const realF2 = graph.nodes.find((n) => n.id === nF2.id)!;
        const realB1 = graph.nodes.find((n) => n.id === nB1.id)!;
        const realB2 = graph.nodes.find((n) => n.id === nB2.id)!;

        const xo1Id = `e-xo-${edgeSeq++}`;
        const xo2Id = `e-xo-${edgeSeq++}`;
        const xo1 = makeScurveEdge(xo1Id, realF1.id, realB2.id, realF1.position, realB2.position, a.group.orientationRad, "crossover", 12, 55);
        const xo2 = makeScurveEdge(xo2Id, realB1.id, realF2.id, realB1.position, realF2.position, a.group.orientationRad, "crossover", 12, 55);
        graph = {
          ...graph,
          edges: [...graph.edges, xo1, xo2],
          crossovers: [
            ...graph.crossovers,
            { id: `xo-sc-${xo1Id}`, nodeId: realF1.id, edgeId: xo1Id, kind: "scissors", turnoutNumber: 12 },
            { id: `xo-sc-${xo2Id}`, nodeId: realB1.id, edgeId: xo2Id, kind: "scissors", turnoutNumber: 12 },
          ],
        };
      }

      // 中間番線は隣接本線スロートへ接続
      for (let idx = 1; idx < a.eastNodes.length - 1; idx++) {
        connectPair(a.eastNodes[idx], b.westNodes[0], {
          maxSpeedKmh: 75,
          controlSystem: "ATS",
          dir: "both",
          preset: "3-aspect",
        });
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
      orientationRad: Math.PI,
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

  // 単線支線を1本自動生成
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
      endTangent: {
        x: brTown.position.x >= hub.group.position.x ? Math.cos(normAngle) : -Math.cos(normAngle),
        y: brTown.position.x >= hub.group.position.x ? Math.sin(normAngle) : -Math.sin(normAngle),
      },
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

  // 複数番線駅の各ホーム出口（epe / epw）に、外部接続方向を保持する出発信号機を自動設置する
  const starterSignals: TrackSignal[] = [];
  const existingSigKey = new Set(
    (graph.signals ?? []).map((s) => `${s.edgeId}|${s.direction}`),
  );
  const platEdges = graph.edges.filter((e) => e.edgeRole === "platform" && e.stationGroupId);
  for (const pe of platEdges) {
    const isEastHalf = pe.id.includes("-epe");
    const isWestHalf = pe.id.includes("-epw");
    if (!isEastHalf && !isWestHalf) continue;
    const outerNodeId = isEastHalf ? pe.toNodeId : pe.fromNodeId;
    const extEdges = graph.edges.filter(
      (e) => e.id !== pe.id && (e.fromNodeId === outerNodeId || e.toNodeId === outerNodeId),
    );
    if (extEdges.length === 0) continue;

    let canExit = false;
    let canEnter = false;
    for (const ext of extEdges) {
      const al = getEdgeAllowedDirections(ext, graph.signals);
      if (ext.fromNodeId === outerNodeId) {
        if (al.forward) canExit = true;
        if (al.backward) canEnter = true;
      } else {
        if (al.backward) canExit = true;
        if (al.forward) canEnter = true;
      }
    }

    const exitDir: "forward" | "backward" = isEastHalf ? "forward" : "backward";
    const enterDir: "forward" | "backward" = isEastHalf ? "backward" : "forward";
    const sigT = isEastHalf ? 0.82 : 0.18;
    const pNum = pe.platformNumber ?? 1;

    if (canExit && !existingSigKey.has(`${pe.id}|${exitDir}`)) {
      starterSignals.push({
        id: `sig-${sigSeq++}`,
        name: `出${pNum}${isEastHalf ? "E" : "W"}`,
        edgeId: pe.id,
        t: sigT,
        direction: exitDir,
        aspectConfig: createSignalAspectConfig("3-aspect"),
        kind: "starter",
      });
      existingSigKey.add(`${pe.id}|${exitDir}`);
    }
    if (canEnter && !existingSigKey.has(`${pe.id}|${enterDir}`)) {
      starterSignals.push({
        id: `sig-${sigSeq++}`,
        name: `入${pNum}${isEastHalf ? "E" : "W"}`,
        edgeId: pe.id,
        t: sigT,
        direction: enterDir,
        aspectConfig: createSignalAspectConfig("3-aspect"),
        kind: "shunt",
      });
      existingSigKey.add(`${pe.id}|${enterDir}`);
    }
  }
  if (starterSignals.length > 0) {
    graph = {
      ...graph,
      signals: [...(graph.signals ?? []), ...starterSignals],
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
    total += baseSec * 1.13;
  }
  return Math.max(50, Math.round(total + (isStopStart ? 18 : 0) + (isStopEnd ? 18 : 0)));
}

/**
 * 既存路線網に対して、重複なし車庫出庫・ワープなし連続運用・運行開始時＝終了時車両配置一致の
 * ダイヤを自動生成する。
 */
export function autoGenerateTimetable(_demandMap: DemandMap, graph: TrackGraph): Timetable {
  const startSec = 7 * 3600;
  const endSec = 10 * 3600;

  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));

  if (mainGroups.length < 2) {
    return { startSec, endSec, trains: [] };
  }

  const getGroupNodes = (g: (typeof mainGroups)[number]) =>
    g.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n));

  const pickPlatform = (g: (typeof mainGroups)[number], dir: "outbound" | "inbound"): TrackNode | null => {
    const members = getGroupNodes(g);
    if (members.length === 0) return null;
    if (members.length === 1) return members[0];
    return dir === "outbound" ? members[0] : members[members.length - 1];
  };

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups[depotGroups.length - 1] ?? depotGroups[0];
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const trains: TrainSchedule[] = [];

  const buildLeg = (params: {
    id: string;
    number: string;
    name: string;
    trainClass: TrainClass;
    direction: "outbound" | "inbound";
    seqNodes: TrackNode[];
    departSec: number;
    cars: number;
    trainsetId: string;
    dutyNumber: string;
    dutyOrder: number;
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
      const isDepot = node.kind === "depot";
      const pass = params.isDeadhead
        ? !isEnd
        : params.trainClass === "rapid" && !isEnd && !node.hasPassingSiding;
      const dwell = pass ? 0 : isDepot ? 20 : isEnd ? 40 : 35;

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
        passTimeSpecified: pass ? false : undefined,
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
      dutyNumber: params.dutyNumber,
      dutyOrder: params.dutyOrder,
    };
  };

  // 到達可能な駅番線シーケンス（終端折返しで渡り線を通れるよう、両端駅は発着同一ノードを優先）
  const outNodes = mainGroups
    .map((g) => pickPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const inNodes = [...mainGroups]
    .reverse()
    .map((g) => pickPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  // 西終端の車庫接続側ノード（depot-west と直結する番線）
  const westTermNode =
    westSlots.length > 0
      ? getGroupNodes(mainGroups[0]).find((n) => computeRoutePathWithWaypoints(graph, westSlots[0].id, n.id, [])) ??
        outNodes[0]
      : outNodes[0];
  // 東終端の車庫接続側ノード（depot-east と直結する番線）
  const eastTermNode =
    eastSlots.length > 0
      ? getGroupNodes(mainGroups[mainGroups.length - 1]).find((n) =>
          computeRoutePathWithWaypoints(graph, n.id, eastSlots[0].id, []),
        ) ?? inNodes[0]
      : inNodes[0];

  const outChainSeq = [westTermNode, ...outNodes.slice(1, outNodes.length - 1), eastTermNode];
  const inChainSeq = [eastTermNode, ...inNodes.slice(1, inNodes.length - 1), westTermNode];

  const appendChain = (chain: Array<TrainSchedule | null>) => {
    const valid = chain.filter((c): c is TrainSchedule => Boolean(c));
    for (const c of valid) trains.push(c);
  };

  // 1) 西車両基地発着 3編成（下り=奇数, 上り=偶数, 回送=回 接頭辞, 運用番号=01/02/03運用）
  const westSpecs = [
    { setId: "F01", dutyNumber: "01運用", slotIdx: 0, baseDep: startSec - 360, cls: "local" as TrainClass, cars: 4, outNum: "101M", inNum: "102M", dhOut: "回801M", dhIn: "回802M" },
    { setId: "F02", dutyNumber: "02運用", slotIdx: 1, baseDep: startSec + 600, cls: "rapid" as TrainClass, cars: 6, outNum: "303M", inNum: "304M", dhOut: "回803M", dhIn: "回804M" },
    { setId: "F03", dutyNumber: "03運用", slotIdx: 2, baseDep: startSec + 1560, cls: "local" as TrainClass, cars: 4, outNum: "105M", inNum: "106M", dhOut: "回805M", dhIn: "回806M" },
  ];

  for (const sp of westSpecs) {
    const slotNode = westSlots[sp.slotIdx];
    const startSt = outChainSeq[0];
    const endSt = outChainSeq[outChainSeq.length - 1];
    if (!slotNode || !startSt || !endSt) continue;

    const leg1 = buildLeg({
      id: `tr-${sp.setId}-dhout`,
      number: sp.dhOut,
      name: `${westDepot.name}→${mainGroups[0].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [slotNode, startSt],
      departSec: sp.baseDep,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 1,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (!leg1) continue;

    const leg2 = buildLeg({
      id: `tr-${sp.setId}-out`,
      number: sp.outNum,
      name: `${sp.cls === "rapid" ? "快速" : "普通"} 下り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "outbound",
      seqNodes: outChainSeq,
      departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 2,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
    });
    if (!leg2) continue;

    const leg3 = buildLeg({
      id: `tr-${sp.setId}-in`,
      number: sp.inNum,
      name: `${sp.cls === "rapid" ? "快速" : "普通"} 上り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "inbound",
      seqNodes: inChainSeq,
      departSec: leg2.stops[leg2.stops.length - 1].arrivalSec + 240,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 3,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
    });
    if (!leg3) continue;

    const leg4 = buildLeg({
      id: `tr-${sp.setId}-dhin`,
      number: sp.dhIn,
      name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
      trainClass: "deadhead",
      direction: "inbound",
      seqNodes: [startSt, slotNode],
      departSec: leg3.stops[leg3.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 4,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (leg4) appendChain([leg1, leg2, leg3, leg4]);
  }

  // 2) 東電留線発着 2編成（上り=偶数, 下り=奇数, 回送=回 接頭辞, 運用番号=11/12運用）
  const eastSpecs = [
    { setId: "F11", dutyNumber: "11運用", slotIdx: 0, baseDep: startSec + 120, cls: "local" as TrainClass, cars: 4, inNum: "112M", outNum: "111M", dhOut: "回822M", dhIn: "回821M" },
    { setId: "F12", dutyNumber: "12運用", slotIdx: 1, baseDep: startSec + 1080, cls: "rapid" as TrainClass, cars: 6, inNum: "314M", outNum: "313M", dhOut: "回824M", dhIn: "回823M" },
  ];

  for (const sp of eastSpecs) {
    const slotNode = eastSlots[sp.slotIdx];
    const startSt = inChainSeq[0];
    if (!slotNode || !startSt) continue;

    const leg1 = buildLeg({
      id: `tr-${sp.setId}-dhout`,
      number: sp.dhOut,
      name: `${eastDepot.name}→${mainGroups[mainGroups.length - 1].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "inbound",
      seqNodes: [slotNode, startSt],
      departSec: sp.baseDep,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 1,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (!leg1) continue;

    const leg2 = buildLeg({
      id: `tr-${sp.setId}-in`,
      number: sp.inNum,
      name: `${sp.cls === "rapid" ? "快速" : "普通"} 上り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "inbound",
      seqNodes: inChainSeq,
      departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 2,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
    });
    if (!leg2) continue;

    const leg3 = buildLeg({
      id: `tr-${sp.setId}-out`,
      number: sp.outNum,
      name: `${sp.cls === "rapid" ? "快速" : "普通"} 下り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "outbound",
      seqNodes: outChainSeq,
      departSec: leg2.stops[leg2.stops.length - 1].arrivalSec + 240,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 3,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
    });
    if (!leg3) continue;

    const leg4 = buildLeg({
      id: `tr-${sp.setId}-dhin`,
      number: sp.dhIn,
      name: `${mainGroups[mainGroups.length - 1].name}→${eastDepot.name} 入庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [startSt, slotNode],
      departSec: leg3.stops[leg3.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 4,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (leg4) appendChain([leg1, leg2, leg3, leg4]);
  }

  // 3) 支線駅夜間滞泊 1編成（上り偶数 502M → 下り奇数 501M, 21運用）
  if (branchGroups.length > 0 && mainGroups.length >= 2) {
    const hub = mainGroups[1];
    const br = branchGroups[0];
    const brHome = graph.nodes.find((n) => n.id === br.representativeNodeId);
    const hubPort = getGroupNodes(hub).find(
      (n) =>
        brHome &&
        computeRoutePathWithWaypoints(graph, brHome.id, n.id, []) &&
        computeRoutePathWithWaypoints(graph, n.id, brHome.id, []),
    );
    if (brHome && hubPort) {
      const leg1 = buildLeg({
        id: "tr-F21-1",
        number: "502M",
        name: `支線普通（${br.name}→${hub.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: [brHome, hubPort],
        departSec: startSec + 300,
        cars: 2,
        trainsetId: "F21",
        dutyNumber: "21運用",
        dutyOrder: 1,
      });
      if (leg1) {
        const leg2 = buildLeg({
          id: "tr-F21-2",
          number: "501M",
          name: `支線普通（${hub.name}→${br.name}）`,
          trainClass: "local",
          direction: "outbound",
          seqNodes: [hubPort, brHome],
          departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 240,
          cars: 2,
          trainsetId: "F21",
          dutyNumber: "21運用",
          dutyOrder: 2,
        });
        if (leg2) appendChain([leg1, leg2]);
      }
    }
  }

  // 番線重複解消（同一 trainsetId の後続列車にも同じシフト量を連動適用しチェーン整合性を維持）
  const used = new Map<string, Array<{ start: number; end: number }>>();
  const grouped = new Map<string, TrainSchedule[]>();
  for (const tr of trains) {
    const key = tr.trainsetId ?? tr.id;
    const list = grouped.get(key) ?? [];
    list.push(tr);
    grouped.set(key, list);
  }
  for (const list of grouped.values()) {
    let chainShift = 0;
    for (const tr of list) {
      if (chainShift > 0) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + chainShift,
          departureSec: s.departureSec + chainShift,
        }));
      }
      let extraShift = 0;
      for (const s of tr.stops) {
        if (s.pass) continue;
        const key = `${s.nodeId}:${s.platform}`;
        const occs = used.get(key) ?? [];
        for (const occ of occs) {
          if (s.arrivalSec + extraShift < occ.end + 25 && occ.start - 25 < s.departureSec + extraShift) {
            extraShift = Math.max(extraShift, occ.end + 30 - s.arrivalSec);
          }
        }
      }
      if (extraShift > 0) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + extraShift,
          departureSec: s.departureSec + extraShift,
        }));
        chainShift += extraShift;
      }
      for (const s of tr.stops) {
        if (s.pass) continue;
        const key = `${s.nodeId}:${s.platform}`;
        const occs = used.get(key) ?? [];
        occs.push({ start: s.arrivalSec, end: s.departureSec });
        used.set(key, occs);
      }
    }
  }

  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}
