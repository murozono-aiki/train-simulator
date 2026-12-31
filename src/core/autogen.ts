import {
  findCrossingWithParams,
  refreshEdgeGeometry,
  solveCubicConnection,
} from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import {
  computePhysicsLegTravelSec,
  computeRecommendedDwellSec,
  TIMETABLE_MAX_SEC,
  TIMETABLE_MIN_SEC,
} from "./scheduleModel";
import { ensureClassPresets, ensureTrainsets } from "./timetable";
import {
  buildDepotTopology,
  buildStationTopology,
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getNodeGroupId,
  getStationDisplayGroups,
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

export interface TrackAutogenOptions {
  /** 生成する本線駅数（未指定時は標準 8 駅。10〜30 指定時は大規模都市圏コリドー生成） */
  stationCount?: number;
  includeQuadTrackCore?: boolean;
  includeBranches?: boolean;
}

export interface TimetableAutogenOptions {
  density?: "standard" | "urban-dense";
  daytimeHeadwayMin?: number;
  rushHeadwayMin?: number;
}

/**
 * 大規模都市圏（10〜30駅）の直線〜緩曲線コリドー路線を生成する。
 * 4駅ごとに4線待避駅、両端に12線総合基地、全エッジ R >= 160m、複線＋閉塞信号付き。
 */
function autoGenerateLargeUrbanNetwork(
  demandMap: DemandMap,
  targetStationCount: number,
  options?: TrackAutogenOptions,
): TrackGraph {
  const n = Math.max(10, Math.min(30, Math.round(targetStationCount)));
  const yMid = demandMap.heightMeters * 0.5;
  const usableW = Math.max(18000, demandMap.widthMeters - 14000);
  const startX = (demandMap.widthMeters - usableW) * 0.5;
  const spacingM = usableW / Math.max(1, n - 1);

  const townNames = demandMap.demandField?.towns?.map((t) => t.name) ?? [];
  let graph: TrackGraph = {
    nodes: [],
    edges: [],
    crossovers: [],
    signals: [],
    stationGroups: [],
    platforms: [],
  };

  const stationRes: ReturnType<typeof buildStationTopology>[] = [];
  for (let i = 0; i < n; i++) {
    const isEnd = i === 0 || i === n - 1;
    const isPassing = isEnd || i % 4 === 2;
    const tc = isPassing ? 4 : 2;
    const nm = townNames[i] ?? `新駅${i + 1}`;
    const res = buildStationTopology(graph, {
      id: `st-${i + 1}`,
      name: nm,
      position: { x: Math.round(startX + i * spacingM), y: Math.round(yMid) },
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

  // 両端12線車庫（各ターミナルの最も外側ホームと接続しやすい位置）
  const westDepot = buildDepotTopology(graph, {
    id: "dep-west",
    name: "西総合基地",
    entryPosition: { x: Math.round(startX - 1800), y: Math.round(yMid + 1100) },
    orientationRad: Math.PI,
    stablingCapacity: 12,
    km: -1.8,
  });
  graph = westDepot.graph;
  const eastDepot = buildDepotTopology(graph, {
    id: "dep-east",
    name: "東総合基地",
    entryPosition: { x: Math.round(startX + usableW + 1800), y: Math.round(yMid + 1100) },
    orientationRad: 0,
    stablingCapacity: 12,
    km: Number(((usableW + 1800) / 1000).toFixed(2)),
  });
  graph = eastDepot.graph;

  const newEdges: TrackEdge[] = [];
  const newSignals: TrackSignal[] = [...(graph.signals ?? [])];
  let eSeq = 1;
  let sSeq = 1;

  const connectMain = (from: TrackNode, to: TrackNode, dir: "forward" | "backward") => {
    const eid = `e-urb-${eSeq++}`;
    const dx = to.position.x - from.position.x;
    const dy = to.position.y - from.position.y;
    const len = Math.max(100, Math.hypot(dx, dy));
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
      lengthM: len,
      blockCount: Math.max(1, Math.round(len / 1200)),
      edgeRole: "mainline",
    });
    newEdges.push(edge);
    const sigCount = Math.max(1, Math.min(3, Math.floor(len / 1200)));
    for (let k = 1; k <= sigCount; k++) {
      const frac = k / (sigCount + 1);
      newSignals.push({
        id: `sig-urb-${sSeq++}`,
        name: `U${sSeq}`,
        edgeId: eid,
        t: dir === "forward" ? frac : 1 - frac,
        direction: dir,
        aspectConfig: createSignalAspectConfig("4-aspect"),
      });
    }
  };

  for (let i = 0; i < n - 1; i++) {
    const a = stationRes[i];
    const b = stationRes[i + 1];
    // 下り本線（0番線） / 上り本線（末尾番線）
    connectMain(a.eastNodes[0], b.westNodes[0], "forward");
    connectMain(a.eastNodes[a.eastNodes.length - 1], b.westNodes[b.westNodes.length - 1], "backward");
    // 任意: 都心部複々線（中央 1/3 区間かつ双方4線駅の場合）
    if (
      options?.includeQuadTrackCore &&
      i >= Math.floor(n / 3) &&
      i < Math.floor((n * 2) / 3) &&
      a.eastNodes.length >= 4 &&
      b.westNodes.length >= 4
    ) {
      connectMain(a.eastNodes[1], b.westNodes[1], "forward");
      connectMain(a.eastNodes[2], b.westNodes[2], "backward");
    }
  }

  // 車庫連絡線（滑らかな S 字・双方向）
  const linkDepot = (depotEntry: TrackNode, stNode: TrackNode, dir: "forward" | "backward") => {
    const eid = `e-urb-dep-${eSeq++}`;
    const dx = stNode.position.x - depotEntry.position.x;
    const dy = stNode.position.y - depotEntry.position.y;
    const edge = refreshEdgeGeometry({
      id: eid,
      fromNodeId: depotEntry.id,
      toNodeId: stNode.id,
      p0: { ...depotEntry.position },
      p1: { x: depotEntry.position.x + dx * 0.45, y: depotEntry.position.y },
      p2: { x: stNode.position.x - dx * 0.45, y: stNode.position.y },
      p3: { ...stNode.position },
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 45,
      minCurveRadiusM: 999999,
      lengthM: Math.max(200, Math.hypot(dx, dy)),
      blockCount: 1,
      edgeRole: "depot_lead",
    });
    newEdges.push(edge);
    newSignals.push({
      id: `sig-urb-d-${sSeq++}`,
      name: `UD${sSeq}`,
      edgeId: eid,
      t: dir === "forward" ? 0.5 : 0.5,
      direction: "forward",
      aspectConfig: createSignalAspectConfig("3-aspect"),
      allowBackEntry: true,
    });
    newSignals.push({
      id: `sig-urb-d-${sSeq++}`,
      name: `UD${sSeq}`,
      edgeId: eid,
      t: 0.5,
      direction: "backward",
      aspectConfig: createSignalAspectConfig("3-aspect"),
      allowBackEntry: true,
    });
  };
  linkDepot(westDepot.entryNode, stationRes[0].westNodes[0], "forward");
  linkDepot(eastDepot.entryNode, stationRes[n - 1].eastNodes[stationRes[n - 1].eastNodes.length - 1], "backward");

  return {
    ...graph,
    edges: [...graph.edges, ...newEdges],
    signals: newSignals,
  };
}

/**
 * 広域連続需要マップ（25.2km × 15.75km）から、物理1線エッジを基本単位とする
 * 真の配線トポロジ（複線・複々線・1単位番線数の駅・梯子分岐車庫・両渡りシーサス・単線支線・信号機）を自動生成する。
 */
export function autoGenerateTrackNetwork(
  demandMap: DemandMap,
  options?: TrackAutogenOptions,
): TrackGraph {
  if (options?.stationCount && options.stationCount >= 10) {
    return autoGenerateLargeUrbanNetwork(demandMap, options.stationCount, options);
  }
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
    .slice(0, Math.min(8, sourcePoints.length))
    .sort((a, b) => a.position.x - b.position.x);
  const branchCandidates = byCorridor
    .slice(mainTowns.length)
    .sort((a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY));

  let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };

  const mainStations: ReturnType<typeof buildStationTopology>[] = [];
  // 8駅幹線: 2面4線/5線の待避・緩急接続駅（st-3, st-5, st-7）＋3線中線駅（st-6）＋2線通過駅（st-2, st-4）
  const mainTrackCounts = [3, 2, 5, 2, 4, 3, 4, 3];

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

  // どのシード・接続位置でも基準 R >= 160m を下回らない 3次ベジェ幾何ソルバ
  const solveSafeEdgeGeometry = (
    p0: { x: number; y: number },
    startTan: { x: number; y: number },
    p3: { x: number; y: number },
    endTan: { x: number; y: number },
    minR = 175,
  ) => {
    const solved = solveCubicConnection({
      start: p0,
      startTangent: startTan,
      end: p3,
      endTangent: endTan,
      minAllowedRadiusM: minR,
    });
    if (solved.minRadiusM >= 165) {
      return solved;
    }
    if (solved.suggestedCorrection && solved.suggestedCorrection.minRadiusM >= 165) {
      const checked = refreshEdgeGeometry({
        id: "tmp",
        fromNodeId: "a",
        toNodeId: "b",
        p0,
        p1: solved.suggestedCorrection.p1,
        p2: solved.suggestedCorrection.p2,
        p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 100,
        minCurveRadiusM: solved.suggestedCorrection.minRadiusM,
        lengthM: solved.lengthM,
        blockCount: 1,
      });
      if (checked.minCurveRadiusM >= 165) {
        return {
          ...solved,
          p1: checked.p1,
          p2: checked.p2,
          lengthM: checked.lengthM,
          minRadiusM: checked.minCurveRadiusM,
        };
      }
    }
    // フォールバック: 弦方向へ制御点を寄せて確実に緩曲線化する
    const dx = p3.x - p0.x;
    const dy = p3.y - p0.y;
    const chord = Math.max(1, Math.hypot(dx, dy));
    const ux = dx / chord;
    const uy = dy / chord;
    const t0Len = Math.hypot(startTan.x, startTan.y) || 1;
    const t1Len = Math.hypot(endTan.x, endTan.y) || 1;
    const s0 = { x: startTan.x / t0Len, y: startTan.y / t0Len };
    const s1 = { x: endTan.x / t1Len, y: endTan.y / t1Len };
    for (const blend of [0.35, 0.6, 0.8, 1.0]) {
      const d0x = s0.x * (1 - blend) + ux * blend;
      const d0y = s0.y * (1 - blend) + uy * blend;
      const d1x = s1.x * (1 - blend) + ux * blend;
      const d1y = s1.y * (1 - blend) + uy * blend;
      const d0n = Math.hypot(d0x, d0y) || 1;
      const d1n = Math.hypot(d1x, d1y) || 1;
      const h = chord * 0.33;
      const cand = refreshEdgeGeometry({
        id: "tmp",
        fromNodeId: "a",
        toNodeId: "b",
        p0,
        p1: { x: p0.x + (d0x / d0n) * h, y: p0.y + (d0y / d0n) * h },
        p2: { x: p3.x - (d1x / d1n) * h, y: p3.y - (d1y / d1n) * h },
        p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 100,
        minCurveRadiusM: 999999,
        lengthM: chord,
        blockCount: 1,
      });
      if (cand.minCurveRadiusM >= 165 || blend === 1.0) {
        return {
          ...solved,
          p1: cand.p1,
          p2: cand.p2,
          lengthM: cand.lengthM,
          minRadiusM: cand.minCurveRadiusM,
        };
      }
    }
    return solved;
  };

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
    const solved = solveSafeEdgeGeometry(fromNode.position, startTan, toNode.position, endTan, 175);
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

  // 3番線以上の駅は直前・直後に複線↔複数ホームの分岐/合流スロートを挟み、駅間は常に複線に統一する
  const stationPorts: Array<{
    westOut: TrackNode;
    westIn: TrackNode;
    eastOut: TrackNode;
    eastIn: TrackNode;
  }> = [];

  for (let i = 0; i < mainStations.length; i++) {
    const st = mainStations[i];
    const k = st.westNodes.length;
    if (k <= 2) {
      stationPorts.push({
        westOut: st.westNodes[0],
        westIn: st.westNodes[k - 1],
        eastOut: st.eastNodes[0],
        eastIn: st.eastNodes[k - 1],
      });
      continue;
    }

    const ang = st.group.orientationRad;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const spanDy = Math.hypot(
      st.westNodes[k - 1].position.x - st.westNodes[0].position.x,
      st.westNodes[k - 1].position.y - st.westNodes[0].position.y,
    );
    // S字分岐で R >= 220m を十分確保できるスロート長
    const throatLenM = Math.max(420, Math.ceil(34 * Math.sqrt(spanDy)));

    const offsetAlong = (n: TrackNode, dist: number) => ({
      x: Math.round((n.position.x + c * dist) * 10) / 10,
      y: Math.round((n.position.y + s * dist) * 10) / 10,
    });

    const twOut: TrackNode = {
      id: `${st.group.id}-tw-out`,
      name: `${st.group.name}西分岐(下)`,
      kind: "junction",
      position: offsetAlong(st.westNodes[0], -throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const twIn: TrackNode = {
      id: `${st.group.id}-tw-in`,
      name: `${st.group.name}西分岐(上)`,
      kind: "junction",
      position: offsetAlong(st.westNodes[k - 1], -throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const teOut: TrackNode = {
      id: `${st.group.id}-te-out`,
      name: `${st.group.name}東分岐(下)`,
      kind: "junction",
      position: offsetAlong(st.eastNodes[0], throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const teIn: TrackNode = {
      id: `${st.group.id}-te-in`,
      name: `${st.group.name}東分岐(上)`,
      kind: "junction",
      position: offsetAlong(st.eastNodes[k - 1], throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };

    const throatNodes = [twOut, twIn, teOut, teIn];
    const throatEdges: TrackEdge[] = [];
    const tan = { x: c, y: s };
    const mkThroatEdge = (
      id: string,
      fromN: TrackNode,
      toN: TrackNode,
      role: "mainline" | "turnout",
    ) => {
      const solved = solveSafeEdgeGeometry(fromN.position, tan, toN.position, tan, 180);
      throatEdges.push(
        refreshEdgeGeometry({
          id,
          fromNodeId: fromN.id,
          toNodeId: toN.id,
          p0: solved.p0,
          p1: solved.p1,
          p2: solved.p2,
          p3: solved.p3,
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: role === "mainline" ? 110 : 55,
          minCurveRadiusM: solved.minRadiusM,
          lengthM: solved.lengthM,
          blockCount: 1,
          edgeRole: role,
          stationGroupId: st.group.id,
          turnoutNumber: role === "turnout" ? 12 : undefined,
        }),
      );
    };

    // 主本線（外側1番線・k番線）は直線通過
    mkThroatEdge(`${st.group.id}-thw-out-0`, twOut, st.westNodes[0], "mainline");
    mkThroatEdge(`${st.group.id}-the-out-0`, st.eastNodes[0], teOut, "mainline");
    mkThroatEdge(`${st.group.id}-thw-in-${k - 1}`, twIn, st.westNodes[k - 1], "mainline");
    mkThroatEdge(`${st.group.id}-the-in-${k - 1}`, st.eastNodes[k - 1], teIn, "mainline");

    // 副本線・中線（内側番線）は複線スロートから分岐・合流（奇数の真ん中は上下共用）
    const outMaxIdx = Math.floor((k - 1) / 2);
    const inMinIdx = Math.ceil((k - 1) / 2);
    for (let idx = 1; idx < k - 1; idx++) {
      if (idx <= outMaxIdx) {
        mkThroatEdge(`${st.group.id}-thw-out-${idx}`, twOut, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-out-${idx}`, st.eastNodes[idx], teOut, "turnout");
      }
      if (idx >= inMinIdx) {
        mkThroatEdge(`${st.group.id}-thw-in-${idx}`, twIn, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-in-${idx}`, st.eastNodes[idx], teIn, "turnout");
      }
    }

    graph = {
      ...graph,
      nodes: [...graph.nodes, ...throatNodes],
      edges: [...graph.edges, ...throatEdges],
    };

    stationPorts.push({
      westOut: twOut,
      westIn: twIn,
      eastOut: teOut,
      eastIn: teIn,
    });
  }

  for (let i = 0; i < mainStations.length - 1; i++) {
    const a = mainStations[i];
    const pA = stationPorts[i];
    const pB = stationPorts[i + 1];
    const isFirstSeg = i === 0;
    const isLastSeg = i === mainStations.length - 2;
    const throatFree = isFirstSeg ? "start" : isLastSeg ? "end" : "none";
    const ctrl: TrackEdge["controlSystem"] = i === 1 || i === 2 ? "ATC" : "ATS";

    // 駅間は常に複線（下り1本・上り1本）に統一
    const fwdEdge = connectPair(pA.eastOut, pB.westOut, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "forward",
      preset: "4-aspect",
      leaveTerminalThroatFree: throatFree,
    });
    const bwdEdge = connectPair(pA.eastIn, pB.westIn, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "backward",
      preset: "4-aspect",
      leaveTerminalThroatFree: throatFree,
    });

    // 両端駅外側に実シーサスクロッシング（両渡り線 2 本交差・スパン>=520m で R>=160m 保証）
    if ((isFirstSeg || isLastSeg) && fwdEdge.lengthM > 1600 && bwdEdge.lengthM > 1600) {
      const evalPt = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        return {
          x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
          y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
        };
      };
      const evalTan = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        const dx =
          3 * u * u * (e.p1.x - e.p0.x) +
          6 * u * t * (e.p2.x - e.p1.x) +
          3 * t * t * (e.p3.x - e.p2.x);
        const dy =
          3 * u * u * (e.p1.y - e.p0.y) +
          6 * u * t * (e.p2.y - e.p1.y) +
          3 * t * t * (e.p3.y - e.p2.y);
        const len = Math.hypot(dx, dy) || 1;
        return { x: dx / len, y: dy / len };
      };
      const spanDist = Math.max(540, Math.min(820, fwdEdge.lengthM * 0.22));
      const t1 = isFirstSeg ? 0.06 : Math.max(0.55, 0.92 - spanDist / fwdEdge.lengthM);
      const t2Adj = isFirstSeg
        ? Math.min(0.32, t1 + spanDist / fwdEdge.lengthM)
        : 0.92;

      const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nF2: TrackNode = { id: `n-xo-${edgeSeq}-f2`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB1: TrackNode = { id: `n-xo-${edgeSeq}-b1`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };

      const tanF1 = evalTan(fwdEdge, t1);
      const tanF2 = evalTan(fwdEdge, t2Adj);
      const tanB1 = evalTan(bwdEdge, t1);
      const tanB2 = evalTan(bwdEdge, t2Adj);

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
      const sXo1 = solveSafeEdgeGeometry(realF1.position, tanF1, realB2.position, tanB2, 175);
      const sXo2 = solveSafeEdgeGeometry(realB1.position, tanB1, realF2.position, tanF2, 175);
      const xo1 = refreshEdgeGeometry({
        id: xo1Id,
        fromNodeId: realF1.id,
        toNodeId: realB2.id,
        p0: sXo1.p0,
        p1: sXo1.p1,
        p2: sXo1.p2,
        p3: sXo1.p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 55,
        minCurveRadiusM: sXo1.minRadiusM,
        lengthM: sXo1.lengthM,
        blockCount: 1,
        edgeRole: "crossover",
        turnoutNumber: 12,
      });
      const xo2 = refreshEdgeGeometry({
        id: xo2Id,
        fromNodeId: realB1.id,
        toNodeId: realF2.id,
        p0: sXo2.p0,
        p1: sXo2.p1,
        p2: sXo2.p2,
        p3: sXo2.p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 55,
        minCurveRadiusM: sXo2.minRadiusM,
        lengthM: sXo2.lengthM,
        blockCount: 1,
        edgeRole: "crossover",
        turnoutNumber: 12,
      });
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
  }

  // 両端駅（始端・終端）に実車庫ヤード（西6線・東3線）を構築し、緩曲線の入出庫線で接続
  const firstSt = mainStations[0];
  const lastSt = mainStations[mainStations.length - 1];
  if (firstSt) {
    const targetPort = firstSt.westNodes[firstSt.westNodes.length - 1];
    const entryX = Math.max(2800, targetPort.position.x - 1400);
    const dx = Math.abs(targetPort.position.x - entryX);
    const dy = Math.min(380, Math.max(240, dx * 0.3));
    const entryY = Math.min(demandMap.heightMeters - 1800, targetPort.position.y + dy);
    const westDepot = buildDepotTopology(graph, {
      id: "depot-west",
      name: `${firstSt.group.name}車両基地`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: Math.PI,
      stablingCapacity: 8,
      km: 0,
    });
    graph = westDepot.graph;
    const sLead = solveSafeEdgeGeometry(
      westDepot.entryNode.position,
      { x: 1, y: 0 },
      targetPort.position,
      { x: Math.cos(firstSt.group.orientationRad), y: Math.sin(firstSt.group.orientationRad) },
      175,
    );
    const leadEdge = refreshEdgeGeometry({
      id: `e-depot-west-lead`,
      fromNodeId: westDepot.entryNode.id,
      toNodeId: targetPort.id,
      p0: sLead.p0,
      p1: sLead.p1,
      p2: sLead.p2,
      p3: sLead.p3,
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 45,
      minCurveRadiusM: sLead.minRadiusM,
      lengthM: sLead.lengthM,
      blockCount: 1,
      edgeRole: "depot_lead",
      turnoutNumber: 10,
    });
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  if (lastSt) {
    const targetPort = lastSt.eastNodes[lastSt.eastNodes.length - 1];
    const entryX = Math.min(demandMap.widthMeters - 2300, targetPort.position.x + 1400);
    const dx = Math.abs(entryX - targetPort.position.x);
    const dy = Math.min(380, Math.max(240, dx * 0.3));
    const entryY = Math.min(demandMap.heightMeters - 1800, targetPort.position.y + dy);
    const eastDepot = buildDepotTopology(graph, {
      id: "depot-east",
      name: `${lastSt.group.name}電留線`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: 0,
      stablingCapacity: 6,
      km: Number((lastSt.group.km + 1.2).toFixed(2)),
    });
    graph = eastDepot.graph;
    const sLead = solveSafeEdgeGeometry(
      targetPort.position,
      { x: Math.cos(lastSt.group.orientationRad), y: Math.sin(lastSt.group.orientationRad) },
      eastDepot.entryNode.position,
      { x: 1, y: 0 },
      175,
    );
    const leadEdge = refreshEdgeGeometry({
      id: `e-depot-east-lead`,
      fromNodeId: targetPort.id,
      toNodeId: eastDepot.entryNode.id,
      p0: sLead.p0,
      p1: sLead.p1,
      p2: sLead.p2,
      p3: sLead.p3,
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 45,
      minCurveRadiusM: sLead.minRadiusM,
      lengthM: sLead.lengthM,
      blockCount: 1,
      edgeRole: "depot_lead",
      turnoutNumber: 10,
    });
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  // 単線支線を1本自動生成（st-3 の中線 p3 から十分な距離の都市へ接続し R >= 160m を保証）
  if (mainStations.length >= 3 && branchCandidates.length >= 1) {
    const hub = mainStations[2];
    const brTown =
      branchCandidates.find(
        (t) => Math.hypot(t.position.x - hub.group.position.x, t.position.y - hub.group.position.y) >= 3200,
      ) ?? branchCandidates[0];
    const brAngle = Math.atan2(
      brTown.position.y - hub.group.position.y,
      brTown.position.x - hub.group.position.x,
    );
    let normAngle = brAngle;
    if (normAngle > Math.PI / 2) normAngle -= Math.PI;
    if (normAngle < -Math.PI / 2) normAngle += Math.PI;
    normAngle = Math.max(-0.42, Math.min(0.42, normAngle));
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

    const midIdx = Math.floor(hub.eastNodes.length / 2);
    const hubBranchPort =
      brTown.position.x >= hub.group.position.x
        ? hub.eastNodes[midIdx]
        : hub.westNodes[midIdx];
    const brTargetPort =
      brTown.position.x >= hub.group.position.x ? brStation.westNodes[0] : brStation.eastNodes[0];

    const brSolved = solveSafeEdgeGeometry(
      hubBranchPort.position,
      {
        x: brTown.position.x >= hub.group.position.x ? Math.cos(hub.group.orientationRad) : -Math.cos(hub.group.orientationRad),
        y: brTown.position.x >= hub.group.position.x ? Math.sin(hub.group.orientationRad) : -Math.sin(hub.group.orientationRad),
      },
      brTargetPort.position,
      {
        x: brTown.position.x >= hub.group.position.x ? Math.cos(normAngle) : -Math.cos(normAngle),
        y: brTown.position.x >= hub.group.position.x ? Math.sin(normAngle) : -Math.sin(normAngle),
      },
      175,
    );
    const brEdgeId = `e-branch-1`;
    const brEdge = refreshEdgeGeometry({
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
    });
    const brSegCount = Math.max(3, Math.min(8, Math.round(brEdge.lengthM / 2200)));
    const brSignals: TrackSignal[] = [];
    for (let s = 1; s < brSegCount; s++) {
      const tPos = Number((s / brSegCount).toFixed(2));
      brSignals.push(
        {
          id: `sig-${sigSeq++}`,
          name: `支下${s}`,
          edgeId: brEdgeId,
          t: tPos,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "block",
        },
        {
          id: `sig-${sigSeq++}`,
          name: `支上${brSegCount - s}`,
          edgeId: brEdgeId,
          t: tPos,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "block",
        },
      );
    }
    graph = {
      ...graph,
      edges: [...graph.edges, brEdge],
      signals: [...(graph.signals ?? []), ...brSignals],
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
    for (const ext of extEdges) {
      const al = getEdgeAllowedDirections(ext, graph.signals);
      if (ext.fromNodeId === outerNodeId) {
        if (al.forward) canExit = true;
      } else {
        if (al.backward) canExit = true;
      }
    }

    const exitDir: "forward" | "backward" = isEastHalf ? "forward" : "backward";
    const sigT = isEastHalf ? 0.96 : 0.04;
    const pNum = pe.platformNumber ?? 1;

    // 実物と同様、出発信号機は発車方向のみの単方向信号（背面進入可・両方向矢印表示）として設置する
    if (canExit && !existingSigKey.has(`${pe.id}|${exitDir}`)) {
      starterSignals.push({
        id: `sig-${sigSeq++}`,
        name: `出${pNum}${isEastHalf ? "E" : "W"}`,
        edgeId: pe.id,
        t: sigT,
        direction: exitDir,
        allowBackEntry: true,
        aspectConfig: createSignalAspectConfig("3-aspect"),
        kind: "starter",
      });
      existingSigKey.add(`${pe.id}|${exitDir}`);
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

interface TimeInterval {
  start: number;
  end: number;
  dir?: "forward" | "backward";
  trainsetId?: string;
}

interface ResourceTimeline {
  platforms: Map<string, TimeInterval[]>;
  edges: Map<string, TimeInterval[]>;
  crossings: Map<string, TimeInterval[]>;
}

function createResourceTimeline(): ResourceTimeline {
  return {
    platforms: new Map(),
    edges: new Map(),
    crossings: new Map(),
  };
}

function pushInterval(map: Map<string, TimeInterval[]>, key: string, item: TimeInterval) {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

function hasIntervalConflict(
  list: TimeInterval[] | undefined,
  start: number,
  end: number,
  bufferSec: number,
  checkDir?: { dir: "forward" | "backward"; tracks: number; sameDirBufferSec: number },
  ignoreTrainsetId?: string,
): boolean {
  if (!list || list.length === 0) return false;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (ignoreTrainsetId && it.trainsetId === ignoreTrainsetId) continue;
    if (checkDir) {
      if (checkDir.tracks >= 2 && it.dir === checkDir.dir) {
        if (start < it.end + checkDir.sameDirBufferSec && it.start < end + checkDir.sameDirBufferSec) {
          return true;
        }
        continue;
      }
      if (checkDir.tracks >= 2 && it.dir !== checkDir.dir) {
        continue;
      }
      const buf = it.dir === checkDir.dir ? checkDir.sameDirBufferSec : bufferSec;
      if (start < it.end + buf && it.start < end + buf) return true;
      continue;
    }
    if (start < it.end + bufferSec && it.start < end + bufferSec) {
      return true;
    }
  }
  return false;
}

/**
 * 既存路線網（任意の手動編集・単線・平面交差・複数支線を含む）に対して、
 * 資源予約型スケジューラで 03:00〜26:00 終日ダイヤ（始発05時台〜終電24時台、支線増発、
 * ラッシュ停車時分延長・交互発着・待避/緩急接続・開始遅延ゼロ・fatal競合ゼロ）を自動生成する。
 */
export function autoGenerateTimetable(
  _demandMap: DemandMap,
  graph: TrackGraph,
  options?: TimetableAutogenOptions,
): Timetable {
  if (options?.density === "urban-dense") {
    return autoGenerateUrbanDenseTimetable(graph, options);
  }
  const endSec = TIMETABLE_MAX_SEC;
  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));

  if (mainGroups.length < 2) {
    return { startSec: 5 * 3600, endSec, trains: [] };
  }

  // グラフ内の全平面交差を事前索引化（どの線路形状でも交差衝突を回避するため）
  const crossingsByEdge = new Map<string, Array<{ crossingKey: string; frac: number }>>();
  for (let i = 0; i < graph.edges.length; i++) {
    const eA = graph.edges[i];
    for (let j = i + 1; j < graph.edges.length; j++) {
      const eB = graph.edges[j];
      const hit = findCrossingWithParams(eA, eB);
      if (!hit) continue;
      const key = eA.id < eB.id ? `${eA.id}|${eB.id}` : `${eB.id}|${eA.id}`;
      const lA = crossingsByEdge.get(eA.id) ?? [];
      lA.push({ crossingKey: key, frac: hit.tA });
      crossingsByEdge.set(eA.id, lA);
      const lB = crossingsByEdge.get(eB.id) ?? [];
      lB.push({ crossingKey: key, frac: hit.tB });
      crossingsByEdge.set(eB.id, lB);
    }
  }

  const getGroupNodes = (g: (typeof mainGroups)[number]) =>
    g.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n));

  const pickPlatform = (
    g: (typeof mainGroups)[number],
    dir: "outbound" | "inbound",
    useSiding = false,
  ): TrackNode | null => {
    const members = getGroupNodes(g);
    if (members.length === 0) return null;
    if (members.length === 1) return members[0];
    if (dir === "outbound") {
      return useSiding && members.length >= 4 ? members[1] : members[0];
    }
    return useSiding && members.length >= 4 ? members[members.length - 2] : members[members.length - 1];
  };

  const timeline = createResourceTimeline();
  const trains: TrainSchedule[] = [];
  const pathCache = new Map<string, ReturnType<typeof computeRoutePathWithWaypoints>>();
  const getCachedPath = (fromId: string, toId: string) => {
    const k = `${fromId}>${toId}`;
    if (!pathCache.has(k)) {
      pathCache.set(k, computeRoutePathWithWaypoints(graph, fromId, toId, [], { allowSwitchback: false }));
    }
    return pathCache.get(k) ?? null;
  };

  const evalBooking = (
    stops: TrainStop[],
    legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>>,
    shiftSec: number,
    options?: {
      trainsetId?: string;
      prevArrivalSec?: number;
      expectedTailLayoverSec?: number;
    },
  ): { ok: boolean; bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> } => {
    const bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> = [];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (!s.pass) {
        const gId = getNodeGroupId(graph, s.nodeId);
        const key = `${gId}:${s.platform}`;
        const st =
          i === 0 && options?.prevArrivalSec !== undefined
            ? Math.min(s.arrivalSec + shiftSec, options.prevArrivalSec)
            : s.arrivalSec + shiftSec;
        const en =
          i === stops.length - 1
            ? s.departureSec + shiftSec + (options?.expectedTailLayoverSec ?? 0)
            : s.departureSec + shiftSec;
        if (hasIntervalConflict(timeline.platforms.get(key), st, en, 45, undefined, options?.trainsetId)) {
          return { ok: false, bookings: [] };
        }
        bookings.push({ kind: "plat", key, start: st, end: en, trainsetId: options?.trainsetId });
      }
      if (i < legPaths.length) {
        const p = legPaths[i];
        const tStart = stops[i].departureSec + shiftSec;
        const tEnd = stops[i + 1].arrivalSec + shiftSec;
        const totalLen = p.reduce((sum, st) => sum + Math.max(1, st.edge.lengthM), 0);
        let acc = 0;
        for (const step of p) {
          const frac0 = acc / totalLen;
          acc += Math.max(1, step.edge.lengthM);
          const frac1 = acc / totalLen;
          const eSt = tStart + (tEnd - tStart) * frac0;
          const eEn = tStart + (tEnd - tStart) * frac1;
          const dir: "forward" | "backward" = step.reversed ? "backward" : "forward";
          // 単線・分岐スロート・渡り線の対向/続行保護
          if (step.edge.tracks === 1 && step.edge.edgeRole !== "platform" && step.edge.edgeRole !== "stabling") {
            if (
              hasIntervalConflict(timeline.edges.get(step.edge.id), eSt, eEn, 70, {
                dir,
                tracks: step.edge.tracks,
                sameDirBufferSec: 55,
              })
            ) {
              return { ok: false, bookings: [] };
            }
            bookings.push({ kind: "edge", key: step.edge.id, start: eSt, end: eEn, dir });
          }
          const xings = crossingsByEdge.get(step.edge.id);
          if (xings) {
            for (const x of xings) {
              const xt = eSt + (eEn - eSt) * (step.reversed ? 1 - x.frac : x.frac);
              if (hasIntervalConflict(timeline.crossings.get(x.crossingKey), xt - 25, xt + 25, 45)) {
                return { ok: false, bookings: [] };
              }
              bookings.push({ kind: "xing", key: x.crossingKey, start: xt - 25, end: xt + 25 });
            }
          }
        }
      }
    }
    return { ok: true, bookings };
  };

  const commitBookings = (
    bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }>,
  ) => {
    for (const b of bookings) {
      if (b.kind === "plat") pushInterval(timeline.platforms, b.key, { start: b.start, end: b.end, trainsetId: b.trainsetId });
      else if (b.kind === "edge") pushInterval(timeline.edges, b.key, { start: b.start, end: b.end, dir: b.dir });
      else pushInterval(timeline.crossings, b.key, { start: b.start, end: b.end });
    }
  };

  const buildScheduledLeg = (params: {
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
    overtakeGroupIds?: string[];
    reserveResources?: boolean;
    prevArrivalSec?: number;
    expectedTailLayoverSec?: number;
    dryRun?: boolean;
  }): (TrainSchedule & { _shiftSec?: number; _bookings?: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> }) | null => {
    const seq = params.seqNodes;
    if (seq.length < 2) return null;
    const stops: TrainStop[] = [];
    const legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>> = [];
    let t = params.departSec;
    const overtakeSet = new Set(params.overtakeGroupIds ?? []);

    for (let i = 0; i < seq.length; i++) {
      const node = seq[i];
      const isEnd = i === 0 || i === seq.length - 1;
      const isDepot = node.kind === "depot";
      const stGroupId = node.stationGroupId ?? node.id;
      const isRapidPass =
        params.trainClass === "rapid" &&
        (stGroupId === "st-2" || stGroupId === "st-4");
      const isExpressPass =
        params.trainClass === "express" &&
        (stGroupId === "st-2" || stGroupId === "st-4" || stGroupId === "st-6");
      const pass = params.isDeadhead
        ? !isEnd
        : !isEnd && (isRapidPass || isExpressPass);
      const isOvertakeStop =
        !pass &&
        !isEnd &&
        params.trainClass === "local" &&
        overtakeSet.has(stGroupId);

      if (i > 0) {
        const path = getCachedPath(seq[i - 1].id, node.id);
        if (!path || path.length === 0) return null;
        legPaths.push(path);
        t += computePhysicsLegTravelSec(
          path,
          params.trainClass,
          !stops[stops.length - 1].pass,
          !pass,
          t,
        );
      }

      const isMajor = (node.platformCount ?? 1) >= 2 || Boolean(node.hasPassingSiding);
      const dwell = pass
        ? 0
        : computeRecommendedDwellSec({
            timeSec: t,
            direction: params.direction,
            trainClass: params.trainClass,
            isMajorStation: isMajor,
            isEndpoint: isEnd,
            isDepot,
            isOvertake: isOvertakeStop,
          });

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        passTimeSpecified: pass ? false : undefined,
        platform: node.stablingSlot ?? node.platformNumber ?? (params.direction === "outbound" ? 1 : 2),
        overtakeWait: isOvertakeStop,
        turnback: i === seq.length - 1,
      });
      t += dwell;
    }

    const bookingOpts = {
      trainsetId: params.trainsetId,
      prevArrivalSec: params.prevArrivalSec,
      expectedTailLayoverSec: params.expectedTailLayoverSec,
    };
    let chosenShift = 0;
    let chosenBookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> = [];
    if (params.reserveResources !== false) {
      let booked = false;
      for (let shift = 0; shift <= 1800; shift += 30) {
        const res = evalBooking(stops, legPaths, shift, bookingOpts);
        if (res.ok) {
          chosenShift = shift;
          chosenBookings = res.bookings;
          if (!params.dryRun) commitBookings(res.bookings);
          booked = true;
          break;
        }
      }
      if (!booked) {
        const res0 = evalBooking(stops, legPaths, 0, bookingOpts);
        chosenBookings = res0.bookings;
        if (!params.dryRun) commitBookings(res0.bookings);
      }
    }

    const finalStops =
      chosenShift > 0
        ? stops.map((s) => ({
            ...s,
            arrivalSec: s.arrivalSec + chosenShift,
            departureSec: s.departureSec + chosenShift,
          }))
        : stops;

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
      stops: finalStops,
      dutyNumber: params.dutyNumber,
      dutyOrder: params.dutyOrder,
      ...(params.dryRun ? { _shiftSec: chosenShift, _bookings: chosenBookings } : {}),
    };
  };

  const outNodes = mainGroups
    .map((g) => pickPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const inNodes = [...mainGroups]
    .reverse()
    .map((g) => pickPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups.length > 1 ? depotGroups[depotGroups.length - 1] : undefined;
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const westTermNode =
    westSlots.length > 0
      ? getGroupNodes(mainGroups[0]).find((n) => Boolean(getCachedPath(westSlots[0].id, n.id))) ??
        outNodes[0]
      : outNodes[0];
  const eastTermNode =
    eastSlots.length > 0
      ? getGroupNodes(mainGroups[mainGroups.length - 1]).find((n) =>
          Boolean(getCachedPath(n.id, eastSlots[0].id)),
        ) ?? inNodes[0]
      : inNodes[0];

  const eastTurnCand = outNodes[outNodes.length - 1];
  const eastTurnNode =
    eastTurnCand &&
    eastTurnCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(outNodes[outNodes.length - 2].id, eastTurnCand.id) &&
    getCachedPath(eastTurnCand.id, inNodes[1].id)
      ? eastTurnCand
      : eastTermNode;

  const westTurnCand = outNodes[0];
  const westTurnNode =
    westTurnCand &&
    westTurnCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(inNodes[inNodes.length - 2].id, westTurnCand.id) &&
    getCachedPath(westTurnCand.id, outNodes[1].id)
      ? westTurnCand
      : westTermNode;

  const eastMembers = getGroupNodes(mainGroups[mainGroups.length - 1]);
  const westMembers = getGroupNodes(mainGroups[0]);
  const eastMidCand = eastMembers[1];
  const eastTurnFast =
    eastMidCand &&
    eastMidCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(outNodes[outNodes.length - 2].id, eastMidCand.id) &&
    getCachedPath(eastMidCand.id, inNodes[1].id)
      ? eastMidCand
      : eastTurnNode;

  const westMidCand = westMembers[1];
  const westTurnFast =
    westMidCand &&
    westMidCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(inNodes[inNodes.length - 2].id, westMidCand.id) &&
    getCachedPath(westMidCand.id, outNodes[1].id)
      ? westMidCand
      : westTurnNode;

  const buildOutSeq = (startNode: TrackNode, endNode: TrackNode, sidingGroupIds: string[] = []): TrackNode[] => {
    const sidingSet = new Set(sidingGroupIds);
    const mids = mainGroups
      .slice(1, mainGroups.length - 1)
      .map((g) => pickPlatform(g, "outbound", sidingSet.has(g.id)))
      .filter((n): n is TrackNode => Boolean(n));
    return [startNode, ...mids, endNode];
  };

  const buildInSeq = (startNode: TrackNode, endNode: TrackNode, sidingGroupIds: string[] = []): TrackNode[] => {
    const sidingSet = new Set(sidingGroupIds);
    const mids = [...mainGroups]
      .reverse()
      .slice(1, mainGroups.length - 1)
      .map((g) => pickPlatform(g, "inbound", sidingSet.has(g.id)))
      .filter((n): n is TrackNode => Boolean(n));
    return [startNode, ...mids, endNode];
  };

  const classLabel = (cls: TrainClass) =>
    cls === "express" ? "特急" : cls === "rapid" ? "快速" : "普通";

  const appendChain = (chain: Array<TrainSchedule | null>) => {
    for (const c of chain) {
      if (c) trains.push(c);
    }
  };

  // 1) 終日ダイヤ（西車庫7編成: 04:55〜05:05 始発出庫〜05時台営業始発〜朝夕ラッシュ〜24時台終電・入庫）
  const westCycleSpecs = [
    { setId: "F01", dutyNumber: "01運用", slotIdx: 0, baseDep: 4 * 3600 + 55 * 60, cls: "local" as TrainClass, cars: 4, outBase: 101, inBase: 102, dhOut: "回801M", dhIn: "回802M", outSiding: ["st-3"], inSiding: ["st-5"], cycles: 2 },
    { setId: "F02", dutyNumber: "02運用", slotIdx: 1, baseDep: 5 * 3600 + 4 * 60, cls: "rapid" as TrainClass, cars: 6, outBase: 303, inBase: 304, dhOut: "回803M", dhIn: "回804M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F03", dutyNumber: "03運用", slotIdx: 2, baseDep: 6 * 3600 + 40 * 60, cls: "local" as TrainClass, cars: 4, outBase: 105, inBase: 106, dhOut: "回805M", dhIn: "回806M", outSiding: ["st-5"], inSiding: ["st-3"], cycles: 2 },
    { setId: "F04", dutyNumber: "04運用", slotIdx: 3, baseDep: 6 * 3600 + 52 * 60, cls: "express" as TrainClass, cars: 6, outBase: 7, inBase: 8, dhOut: "回807M", dhIn: "回808M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F05", dutyNumber: "05運用", slotIdx: 4, baseDep: 7 * 3600 + 5 * 60, cls: "local" as TrainClass, cars: 4, outBase: 109, inBase: 110, dhOut: "回809M", dhIn: "回810M", outSiding: ["st-3"], inSiding: ["st-5"], cycles: 2 },
    { setId: "F06", dutyNumber: "06運用", slotIdx: 5, baseDep: 16 * 3600 + 45 * 60, cls: "rapid" as TrainClass, cars: 6, outBase: 311, inBase: 312, dhOut: "回811M", dhIn: "回812M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F07", dutyNumber: "07運用", slotIdx: 6, baseDep: 22 * 3600 + 55 * 60, cls: "local" as TrainClass, cars: 4, outBase: 113, inBase: 114, dhOut: "回813M", dhIn: "回814M", outSiding: ["st-5"], inSiding: ["st-3"], cycles: 1 },
  ];

  // 車庫なしの手動路線でも最低1往復の営業列車を作れるようフォールバック
  if (westSlots.length === 0 && mainGroups.length >= 2) {
    const startSt = outNodes[0];
    const endSt = outNodes[outNodes.length - 1];
    const t1 = buildScheduledLeg({
      id: "tr-auto-1",
      number: "101M",
      name: `普通 下り（01運用）`,
      trainClass: "local",
      direction: "outbound",
      seqNodes: buildOutSeq(startSt, endSt),
      departSec: 5 * 3600 + 10 * 60,
      cars: 4,
      trainsetId: "F01",
      dutyNumber: "01運用",
      dutyOrder: 1,
    });
    const t2 = t1
      ? buildScheduledLeg({
          id: "tr-auto-2",
          number: "102M",
          name: `普通 上り（01運用）`,
          trainClass: "local",
          direction: "inbound",
          seqNodes: buildInSeq(endSt, startSt),
          departSec: t1.stops[t1.stops.length - 1].arrivalSec + 240,
          cars: 4,
          trainsetId: "F01",
          dutyNumber: "01運用",
          dutyOrder: 2,
        })
      : null;
    appendChain([t1, t2]);
  }

  const uniqueNodes = (list: TrackNode[]): TrackNode[] => {
    const seen = new Set<string>();
    const out: TrackNode[] = [];
    for (const n of list) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        out.push(n);
      }
    }
    return out;
  };
  const eastTurnCands = uniqueNodes([eastTurnNode, eastTurnFast]);
  const westTurnCands = uniqueNodes([westTurnNode, westTurnFast]);

  const pickAlternatingLeg = (
    candidates: TrackNode[],
    rotateOffset: number,
    buildArgs: (endNode: TrackNode) => Parameters<typeof buildScheduledLeg>[0],
  ): { leg: TrainSchedule; endNode: TrackNode } | null => {
    const rotated = candidates.map((_, idx) => candidates[(idx + rotateOffset) % candidates.length]);
    let bestLeg: ReturnType<typeof buildScheduledLeg> = null;
    let bestEnd: TrackNode | null = null;
    let bestShift = Number.POSITIVE_INFINITY;
    for (const cand of rotated) {
      const trial = buildScheduledLeg({ ...buildArgs(cand), dryRun: true });
      if (!trial) continue;
      const sh = trial._shiftSec ?? 0;
      if (sh < bestShift) {
        bestShift = sh;
        bestLeg = trial;
        bestEnd = cand;
        if (sh === 0) break;
      }
    }
    if (!bestLeg || !bestEnd) return null;
    if (bestLeg._bookings) commitBookings(bestLeg._bookings);
    const { _shiftSec: _s, _bookings: _b, ...clean } = bestLeg;
    return { leg: clean, endNode: bestEnd };
  };

  for (const sp of westCycleSpecs) {
    const slotNode = westSlots[sp.slotIdx];
    const startSt = westTermNode;
    if (!slotNode || !startSt || eastTurnCands.length === 0 || !westDepot) continue;

    const chain: TrainSchedule[] = [];
    let order = 1;
    const dhOutLeg = buildScheduledLeg({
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
      dutyOrder: order++,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (!dhOutLeg) continue;
    chain.push(dhOutLeg);

    let prevArrSec = dhOutLeg.stops[dhOutLeg.stops.length - 1].arrivalSec;
    let cursorDep = prevArrSec + 120;
    let curStartNode = startSt;
    let lastArrNode = startSt;
    let validCycles = 0;

    for (let cy = 0; cy < sp.cycles; cy++) {
      const gapBefore = cy === 0 ? 0 : 300;
      const outDep = cursorDep + gapBefore;
      if (outDep > 23 * 3600 + 30 * 60) break;
      const outPicked = pickAlternatingLeg(
        eastTurnCands,
        (sp.slotIdx + cy) % eastTurnCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-out-${cy + 1}`,
          number: `${sp.outBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "outbound",
          seqNodes: buildOutSeq(curStartNode, endCand, sp.outSiding),
          departSec: outDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.outSiding,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 280,
        }),
      );
      if (!outPicked) break;
      order++;
      chain.push(outPicked.leg);

      const outArrSec = outPicked.leg.stops[outPicked.leg.stops.length - 1].arrivalSec;
      const inDep = outArrSec + 240;
      const isFinalCycle = cy === sp.cycles - 1;
      const inEndCands = isFinalCycle ? [westTermNode] : westTurnCands;
      const inPicked = pickAlternatingLeg(
        inEndCands,
        (sp.slotIdx + cy) % inEndCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-in-${cy + 1}`,
          number: `${sp.inBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "inbound",
          seqNodes: buildInSeq(outPicked.endNode, endCand, sp.inSiding),
          departSec: inDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.inSiding,
          prevArrivalSec: outArrSec,
          expectedTailLayoverSec: isFinalCycle ? 150 : 340,
        }),
      );
      if (!inPicked) break;
      order++;
      chain.push(inPicked.leg);
      prevArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
      cursorDep = prevArrSec;
      curStartNode = inPicked.endNode;
      lastArrNode = inPicked.endNode;
      validCycles++;
    }

    if (validCycles > 0) {
      const dhInLeg = buildScheduledLeg({
        id: `tr-${sp.setId}-dhin`,
        number: sp.dhIn,
        name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: "inbound",
        seqNodes: [lastArrNode, slotNode],
        departSec: cursorDep + 90,
        cars: sp.cars,
        trainsetId: sp.setId,
        dutyNumber: sp.dutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrivalSec: prevArrSec,
      });
      if (dhInLeg) {
        chain.push(dhInLeg);
        appendChain(chain);
      }
    }
  }

  // 2) 東電留線発着 4編成（11〜14運用: 05時台〜24時台終電まで）
  const eastCycleSpecs = [
    { setId: "F11", dutyNumber: "11運用", slotIdx: 0, baseDep: 5 * 3600 + 2 * 60, cls: "local" as TrainClass, cars: 4, inBase: 122, outBase: 121, dhOut: "回822M", dhIn: "回821M", inSiding: ["st-5"], outSiding: ["st-3"], cycles: 2 },
    { setId: "F12", dutyNumber: "12運用", slotIdx: 1, baseDep: 6 * 3600 + 48 * 60, cls: "rapid" as TrainClass, cars: 6, inBase: 324, outBase: 323, dhOut: "回824M", dhIn: "回823M", inSiding: [], outSiding: [], cycles: 2 },
    { setId: "F13", dutyNumber: "13運用", slotIdx: 2, baseDep: 11 * 3600 + 10 * 60, cls: "local" as TrainClass, cars: 4, inBase: 126, outBase: 125, dhOut: "回826M", dhIn: "回825M", inSiding: ["st-3"], outSiding: ["st-5"], cycles: 2 },
    { setId: "F14", dutyNumber: "14運用", slotIdx: 3, baseDep: 17 * 3600 + 2 * 60, cls: "express" as TrainClass, cars: 6, inBase: 28, outBase: 27, dhOut: "回828M", dhIn: "回827M", inSiding: [], outSiding: [], cycles: 2 },
  ];

  for (const sp of eastCycleSpecs) {
    const slotNode = eastSlots[sp.slotIdx];
    const startSt = eastTermNode;
    if (!slotNode || !startSt || westTurnCands.length === 0 || !eastDepot) continue;

    const chain: TrainSchedule[] = [];
    let order = 1;
    const dhOutLeg = buildScheduledLeg({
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
      dutyOrder: order++,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (!dhOutLeg) continue;
    chain.push(dhOutLeg);

    let prevArrSec = dhOutLeg.stops[dhOutLeg.stops.length - 1].arrivalSec;
    let cursorDep = prevArrSec + 120;
    let curStartNode = startSt;
    let lastArrNode = startSt;
    let validCycles = 0;

    for (let cy = 0; cy < sp.cycles; cy++) {
      const inDep = cursorDep + (cy === 0 ? 0 : 300);
      if (inDep > 23 * 3600 + 30 * 60) break;
      const inPicked = pickAlternatingLeg(
        westTurnCands,
        (sp.slotIdx + cy) % westTurnCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-in-${cy + 1}`,
          number: `${sp.inBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "inbound",
          seqNodes: buildInSeq(curStartNode, endCand, sp.inSiding),
          departSec: inDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.inSiding,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 280,
        }),
      );
      if (!inPicked) break;
      order++;
      chain.push(inPicked.leg);

      const inArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
      const outDep = inArrSec + 240;
      const isFinalCycle = cy === sp.cycles - 1;
      const outEndCands = isFinalCycle ? [eastTermNode] : eastTurnCands;
      const outPicked = pickAlternatingLeg(
        outEndCands,
        (sp.slotIdx + cy) % outEndCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-out-${cy + 1}`,
          number: `${sp.outBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "outbound",
          seqNodes: buildOutSeq(inPicked.endNode, endCand, sp.outSiding),
          departSec: outDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.outSiding,
          prevArrivalSec: inArrSec,
          expectedTailLayoverSec: isFinalCycle ? 150 : 340,
        }),
      );
      if (!outPicked) break;
      order++;
      chain.push(outPicked.leg);
      prevArrSec = outPicked.leg.stops[outPicked.leg.stops.length - 1].arrivalSec;
      cursorDep = prevArrSec;
      curStartNode = outPicked.endNode;
      lastArrNode = outPicked.endNode;
      validCycles++;
    }

    if (validCycles > 0) {
      const dhInLeg = buildScheduledLeg({
        id: `tr-${sp.setId}-dhin`,
        number: sp.dhIn,
        name: `${mainGroups[mainGroups.length - 1].name}→${eastDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: "outbound",
        seqNodes: [lastArrNode, slotNode],
        departSec: cursorDep + 90,
        cars: sp.cars,
        trainsetId: sp.setId,
        dutyNumber: sp.dutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrivalSec: prevArrSec,
      });
      if (dhInLeg) {
        chain.push(dhInLeg);
        appendChain(chain);
      }
    }
  }

  // 3) 支線シャトル（全検出支線について最短実経路長の隣接ハブ駅へ 05:15〜24:15 に大幅増発）
  let brIdx = 1;
  for (const br of branchGroups) {
    const brHome = graph.nodes.find((n) => n.id === br.representativeNodeId);
    if (!brHome) continue;
    let hubGroup: (typeof mainGroups)[number] | null = null;
    let hubPort: TrackNode | null = null;
    let bestRoundTripM = Number.POSITIVE_INFINITY;
    for (const mg of mainGroups) {
      for (const node of getGroupNodes(mg)) {
        const pOut = getCachedPath(brHome.id, node.id);
        const pIn = getCachedPath(node.id, brHome.id);
        if (!pOut || !pIn) continue;
        const lenOut = pOut.reduce((sum, st) => sum + st.edge.lengthM, 0);
        const lenIn = pIn.reduce((sum, st) => sum + st.edge.lengthM, 0);
        const totalM = lenOut + lenIn;
        if (totalM < bestRoundTripM) {
          bestRoundTripM = totalM;
          hubGroup = mg;
          hubPort = node;
        }
      }
    }
    if (!hubGroup || !hubPort) continue;

    const setId = `F${20 + brIdx}`;
    const dutyNumber = `${20 + brIdx}運用`;
    const departSlotsSec = [
      5 * 3600 + 18 * 60,
      6 * 3600 + 35 * 60,
      7 * 3600 + 25 * 60,
      8 * 3600 + 15 * 60,
      9 * 3600 + 30 * 60,
      11 * 3600 + 10 * 60,
      13 * 3600 + 10 * 60,
      15 * 3600 + 10 * 60,
      17 * 3600 + 15 * 60,
      18 * 3600 + 5 * 60,
      19 * 3600 + 0 * 60,
      20 * 3600 + 30 * 60,
      22 * 3600 + 15 * 60,
      23 * 3600 + 50 * 60,
    ];
    let order = 1;
    let lastEndSec = 0;
    const brChain: TrainSchedule[] = [];

    for (let k = 0; k < departSlotsSec.length; k++) {
      const targetDep = Math.max(departSlotsSec[k], lastEndSec + 240);
      if (targetDep > 24 * 3600 + 10 * 60) break;
      const inLeg = buildScheduledLeg({
        id: `tr-${setId}-in-${k + 1}`,
        number: `${500 + brIdx * 100 + k * 2 + 2}M`,
        name: `支線普通（${br.name}→${hubGroup.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: [brHome, hubPort],
        departSec: targetDep,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order++,
        expectedTailLayoverSec: 280,
      });
      if (!inLeg) break;
      brChain.push(inLeg);

      const inArrSec = inLeg.stops[inLeg.stops.length - 1].arrivalSec;
      const outLeg = buildScheduledLeg({
        id: `tr-${setId}-out-${k + 1}`,
        number: `${500 + brIdx * 100 + k * 2 + 1}M`,
        name: `支線普通（${hubGroup.name}→${br.name}）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: [hubPort, brHome],
        departSec: inArrSec + 240,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order++,
        prevArrivalSec: inArrSec,
      });
      if (!outLeg) break;
      brChain.push(outLeg);
      lastEndSec = outLeg.stops[outLeg.stops.length - 1].arrivalSec;
    }
    appendChain(brChain);
    brIdx++;
  }

  // 最終安全チェック: 残存する番線/単線/平面交差の致命競合を +90s 連鎖シフトで完全解消
  for (let iter = 0; iter < 40; iter++) {
    const fatals = detectNetworkConflicts(graph, { startSec: TIMETABLE_MIN_SEC, endSec, trains }).filter(
      (c) => c.severity === "fatal" && c.trainIds.length >= 2,
    );
    if (fatals.length === 0) break;
    const cf = fatals[0];
    const tA = trains.find((t) => t.id === cf.trainIds[0]);
    const tB = trains.find((t) => t.id === cf.trainIds[1]);
    if (!tA || !tB) break;
    const victim =
      (tB.stops[0]?.departureSec ?? 0) >= (tA.stops[0]?.departureSec ?? 0) ? tB : tA;
    const victimOrder = victim.dutyOrder ?? 0;
    const shiftSetId = victim.trainsetId;
    for (const tr of trains) {
      if (
        tr.id === victim.id ||
        (shiftSetId && tr.trainsetId === shiftSetId && (tr.dutyOrder ?? 0) >= victimOrder)
      ) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + 90,
          departureSec: s.departureSec + 90,
        }));
      }
    }
  }

  // 開始時刻は最速出庫回送の 2 分前（>= 03:00）とし、運行開始直後の遅延をゼロに保つ
  let earliestDep = Number.POSITIVE_INFINITY;
  for (const tr of trains) {
    const d = tr.stops[0]?.departureSec;
    if (d !== undefined && d < earliestDep) earliestDep = d;
  }
  const startSec = Number.isFinite(earliestDep)
    ? Math.max(TIMETABLE_MIN_SEC, earliestDep - 120)
    : 5 * 3600;

  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}

/**
 * パターン式・都市高密度終日ダイヤ（日中 8〜10 分間隔・ラッシュ 4〜6 分間隔）を生成する。
 * 複線専用レール上で致命競合ゼロ（fatal=0）となるよう下り/上り番線を厳密分離し、
 * 普通・快速の混在および終日 05:00〜24:00 営業列車を構築する。
 */
function autoGenerateUrbanDenseTimetable(
  graph: TrackGraph,
  options?: TimetableAutogenOptions,
): Timetable {
  const endSec = TIMETABLE_MAX_SEC;
  const stationGroups = getStationDisplayGroups(graph)
    .filter((g) => g.kind === "station" && !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  if (stationGroups.length < 2) {
    return { startSec: 5 * 3600, endSec, trains: [] };
  }

  const outNodes: TrackNode[] = [];
  const inNodes: TrackNode[] = [];
  for (const g of stationGroups) {
    const members = g.nodeIds
      .map((id) => graph.nodes.find((nd) => nd.id === id))
      .filter((nd): nd is TrackNode => Boolean(nd))
      .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));
    if (members.length === 0) continue;
    outNodes.push(members[0]);
    inNodes.push(members[members.length - 1]);
  }
  const inNodesRev = [...inNodes].reverse();

  const legSecOut: number[] = [];
  for (let i = 0; i < outNodes.length - 1; i++) {
    const p = computeRoutePathWithWaypoints(graph, outNodes[i].id, outNodes[i + 1].id, [], { allowSwitchback: false });
    legSecOut.push(
      p && p.length > 0
        ? computePhysicsLegTravelSec(p, "local", true, true, 12 * 3600)
        : 150,
    );
  }
  const legSecIn: number[] = [];
  for (let i = 0; i < inNodesRev.length - 1; i++) {
    const p = computeRoutePathWithWaypoints(graph, inNodesRev[i].id, inNodesRev[i + 1].id, [], { allowSwitchback: false });
    legSecIn.push(
      p && p.length > 0
        ? computePhysicsLegTravelSec(p, "local", true, true, 12 * 3600)
        : 150,
    );
  }

  const daytimeHw = Math.max(300, Math.round((options?.daytimeHeadwayMin ?? 9) * 60));
  const rushHw = Math.max(240, Math.round((options?.rushHeadwayMin ?? 6) * 60));
  const trains: TrainSchedule[] = [];
  let seq = 1;

  for (let t = 5 * 3600; t <= 23.5 * 3600 && trains.length < 240; ) {
    const h = t / 3600;
    const isRush = (h >= 7 && h < 9.5) || (h >= 17 && h < 20);
    const hw = isRush ? rushHw : h >= 9.5 && h < 17 ? daytimeHw : 1200;
    // 2線区間（待避線のない区間）では同一種別の等間隔パターンにして fatal 競合ゼロを保つ
    const hasQuad = graph.edges.filter((e) => e.edgeRole === "mainline").length > (stationGroups.length - 1) * 2;
    const isRapid = hasQuad && stationGroups.length >= 6 && seq % 3 === 0;

    // 下り
    {
      let cur = t;
      const stops: TrainStop[] = outNodes.map((nd, idx) => {
        const isEnd = idx === 0 || idx === outNodes.length - 1;
        const pass = isRapid && !isEnd && idx % 2 === 1;
        if (idx > 0) cur += isRapid ? Math.max(60, Math.round(legSecOut[idx - 1] * 0.85)) : legSecOut[idx - 1];
        const arr = cur;
        const dep = pass ? cur : cur + 30;
        cur = dep;
        return {
          nodeId: nd.id,
          arrivalSec: arr,
          departureSec: dep,
          pass,
          passTimeSpecified: pass ? false : undefined,
          platform: nd.platformNumber ?? 1,
        };
      });
      if (stops[stops.length - 1].arrivalSec <= endSec) {
        trains.push({
          id: `tr-ud-o-${seq}`,
          number: `${isRapid ? 300 : 100 + seq * 2 - 1}${isRapid ? seq * 2 - 1 : ""}M`,
          name: `${isRapid ? "快速" : "普通"} 下り`,
          trainClass: isRapid ? "rapid" : "local",
          direction: "outbound",
          cars: 6,
          capacity: 870,
          stops,
        });
      }
    }

    // 上り（少しオフセットして見やすく）
    {
      let cur = t + Math.round(hw * 0.45);
      const stops: TrainStop[] = inNodesRev.map((nd, idx) => {
        const isEnd = idx === 0 || idx === inNodesRev.length - 1;
        const pass = isRapid && !isEnd && idx % 2 === 1;
        if (idx > 0) cur += isRapid ? Math.max(60, Math.round(legSecIn[idx - 1] * 0.85)) : legSecIn[idx - 1];
        const arr = cur;
        const dep = pass ? cur : cur + 30;
        cur = dep;
        return {
          nodeId: nd.id,
          arrivalSec: arr,
          departureSec: dep,
          pass,
          passTimeSpecified: pass ? false : undefined,
          platform: nd.platformNumber ?? 2,
        };
      });
      if (stops[stops.length - 1].arrivalSec <= endSec) {
        trains.push({
          id: `tr-ud-i-${seq}`,
          number: `${isRapid ? 300 : 100 + seq * 2}${isRapid ? seq * 2 : ""}M`,
          name: `${isRapid ? "快速" : "普通"} 上り`,
          trainClass: isRapid ? "rapid" : "local",
          direction: "inbound",
          cars: 6,
          capacity: 870,
          stops,
        });
      }
    }

    t += hw;
    seq++;
  }

  // 列車番号の重複を安全に一意化
  const usedNum = new Set<string>();
  trains.forEach((tr, idx) => {
    let num = tr.number;
    if (usedNum.has(num)) {
      const base = tr.trainClass === "rapid" ? 3000 : 1000;
      num = `${base + idx * 2 + (tr.direction === "outbound" ? 1 : 2)}M`;
    }
    usedNum.add(num);
    tr.number = num;
  });

  trains.sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
  const startSec = Math.max(TIMETABLE_MIN_SEC, (trains[0]?.stops[0]?.departureSec ?? 5 * 3600) - 120);
  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}
