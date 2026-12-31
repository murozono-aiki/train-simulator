import {
  findCrossingWithParams,
  refreshEdgeGeometry,
  solveCubicConnection,
} from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import { generateUniqueTownName, sampleCorridorSpine } from "./demand";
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

function makeAutogenRng(seed: number): () => number {
  let x = (Math.floor(seed) >>> 0) || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

/**
 * 広域連続需要マップ（標準 8 駅〜大都市圏 30 駅）から、物理1線エッジを基本単位とする
 * 真の配線トポロジ（複線・複々線・複数番線スロート分岐・両端車庫・両渡りシーサス・端ホーム接続の単線支線・信号機）を自動生成する。
 */
export function autoGenerateTrackNetwork(
  demandMap: DemandMap,
  options?: TrackAutogenOptions,
): TrackGraph {
  const seed = (Math.floor(demandMap.seed ?? demandMap.demandField?.seed ?? 20261230) >>> 0) || 1;
  const rng = makeAutogenRng(seed ^ 0x9e3779b9);
  const W = demandMap.widthMeters;
  const H = demandMap.heightMeters;
  const isLargeUrban = Boolean(options?.stationCount && options.stationCount >= 10);
  const includeBranches = options?.includeBranches ?? true;

  const hasDemandFieldTowns = Boolean(demandMap.demandField?.towns?.length);
  const sourcePoints = hasDemandFieldTowns
    ? demandMap.demandField!.towns.map((t) => ({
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

  // 支線数と各支線駅数をシードと規模に応じて決定（1〜2本・各1〜3駅）
  let mainCount: number;
  let branchSizes: number[];
  if (isLargeUrban) {
    const totalTarget = Math.max(10, Math.min(30, Math.round(options!.stationCount!)));
    if (!includeBranches) {
      branchSizes = [];
    } else if (totalTarget >= 18) {
      branchSizes = seed % 3 === 0 ? [3] : [2, 2];
    } else {
      branchSizes = [2];
    }
    const branchTotal = branchSizes.reduce((sum, v) => sum + v, 0);
    mainCount = Math.max(8, totalTarget - branchTotal);
  } else {
    mainCount = Math.min(8, Math.max(2, sourcePoints.length));
    if (!includeBranches || mainCount < 4) {
      branchSizes = [];
    } else if (seed === 20261230) {
      branchSizes = [2];
    } else {
      branchSizes = seed % 3 === 2 ? [2, 1] : [2];
    }
  }

  const usedNames = new Set<string>();
  const claimName = (preferred?: string): string => {
    if (preferred && !usedNames.has(preferred) && !/^新駅\d+$/.test(preferred)) {
      usedNames.add(preferred);
      return preferred;
    }
    return generateUniqueTownName(rng, usedNames);
  };

  interface MainTownPt {
    name: string;
    position: { x: number; y: number };
    isMajor: boolean;
    isCbd: boolean;
  }
  const mainTowns: MainTownPt[] = [];
  const unusedBranchCandidates: Array<{ name: string; position: { x: number; y: number } }> = [];

  if (isLargeUrban) {
    // 10〜30 駅規模: コリドースパイン（斜め・J字・逆J字・S字）に沿って均等間隔で配置し、
    // 駅間距離を確実に確保しつつ需要マップの地名（不足時は固有地名生成）を割り当てる
    for (let i = 0; i < mainCount; i++) {
      const frac = i / Math.max(1, mainCount - 1);
      const sp = sampleCorridorSpine(seed, W, H, frac);
      const name = claimName(sourcePoints[i]?.name);
      mainTowns.push({
        name,
        position: { x: Math.round(sp.x), y: Math.round(sp.y) },
        isMajor: i === 0 || i === mainCount - 1 || i % 4 === 2,
        isCbd: i === Math.floor(mainCount * 0.5),
      });
    }
    for (let i = mainCount; i < sourcePoints.length; i++) {
      unusedBranchCandidates.push({
        name: sourcePoints[i].name,
        position: { ...sourcePoints[i].position },
      });
    }
  } else {
    // 標準 8 駅: demandField.towns の先頭 mainCount 件は既にコリドー順に並んでいる
    const orderedMain = hasDemandFieldTowns
      ? sourcePoints.slice(0, mainCount)
      : [...sourcePoints]
          .sort((a, b) => Math.abs(a.position.y - H * 0.5) - Math.abs(b.position.y - H * 0.5))
          .slice(0, mainCount)
          .sort((a, b) => a.position.x - b.position.x);
    for (const pt of orderedMain) {
      mainTowns.push({
        name: claimName(pt.name),
        position: { x: Math.round(pt.position.x), y: Math.round(pt.position.y) },
        isMajor: pt.isMajor,
        isCbd: pt.isCbd,
      });
    }
    const usedPtSet = new Set(orderedMain);
    for (const pt of sourcePoints) {
      if (!usedPtSet.has(pt)) {
        unusedBranchCandidates.push({ name: pt.name, position: { ...pt.position } });
      }
    }
  }

  // 各本線駅の向き（接線角）を事前算出（±68°まで許容し斜め・J字・S字に自然に追従）
  const mainAngles: number[] = [];
  for (let i = 0; i < mainTowns.length; i++) {
    const pt = mainTowns[i];
    const prev = i > 0 ? mainTowns[i - 1] : null;
    const next = i < mainTowns.length - 1 ? mainTowns[i + 1] : null;
    const tx = (next?.position.x ?? pt.position.x) - (prev?.position.x ?? pt.position.x);
    const ty = (next?.position.y ?? pt.position.y) - (prev?.position.y ?? pt.position.y);
    let angle = Math.atan2(ty, tx);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    angle = Math.max(-1.18, Math.min(1.18, angle));
    mainAngles.push(angle);
  }

  // 支線ハブ計画: 駅生成前に接続ハブ・接続側（-1=1番線側 / +1=最終番線側）・分岐方向を決定する
  interface BranchHubPlan {
    hubIdx: number;
    side: -1 | 1;
    dirSign: 1 | -1;
    stationCount: number;
  }
  const branchPlans: BranchHubPlan[] = [];
  const hubPlanByIdx = new Map<number, BranchHubPlan>();

  const rayClearanceToBorder = (
    origin: { x: number; y: number },
    dx: number,
    dy: number,
    margin = 2200,
  ): number => {
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    let maxD = Number.POSITIVE_INFINITY;
    if (ux > 1e-6) maxD = Math.min(maxD, (W - margin - origin.x) / ux);
    else if (ux < -1e-6) maxD = Math.min(maxD, (margin - origin.x) / ux);
    if (uy > 1e-6) maxD = Math.min(maxD, (H - margin - origin.y) / uy);
    else if (uy < -1e-6) maxD = Math.min(maxD, (margin - origin.y) / uy);
    return Math.max(0, maxD);
  };

  for (let bIdx = 0; bIdx < branchSizes.length; bIdx++) {
    let hubIdx: number;
    if (branchSizes.length === 1) {
      hubIdx =
        mainTowns.length === 8
          ? 2
          : Math.max(2, Math.min(mainTowns.length - 3, Math.floor(mainTowns.length * 0.35)));
    } else if (bIdx === 0) {
      hubIdx = Math.max(2, Math.min(mainTowns.length - 5, Math.floor(mainTowns.length * 0.28)));
    } else {
      const prevHub = branchPlans[0]?.hubIdx ?? 2;
      hubIdx = Math.max(
        prevHub + 3,
        Math.min(mainTowns.length - 3, Math.floor(mainTowns.length * 0.68)),
      );
    }
    if (hubIdx < 2 || hubIdx > mainTowns.length - 3 || hubPlanByIdx.has(hubIdx)) continue;

    const hubPos = mainTowns[hubIdx].position;
    const ang = mainAngles[hubIdx];
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    // side = -1 -> 1番線外側法線 (+sin, -cos) / side = +1 -> 末尾番線外側法線 (-sin, +cos)
    const clearNeg = rayClearanceToBorder(hubPos, s, -c);
    const clearPos = rayClearanceToBorder(hubPos, -s, c);

    let side: -1 | 1;
    if (bIdx === 1 && branchPlans[0]) {
      const opp: -1 | 1 = branchPlans[0].side === -1 ? 1 : -1;
      const oppClear = opp === -1 ? clearNeg : clearPos;
      side = oppClear >= 4500 ? opp : clearNeg >= clearPos ? -1 : 1;
    } else {
      if (Math.abs(clearNeg - clearPos) < 1200) {
        side = (seed + bIdx) % 2 === 0 ? -1 : 1;
      } else {
        side = clearNeg >= clearPos ? -1 : 1;
      }
    }

    const nx = side === -1 ? s : -s;
    const ny = side === -1 ? -c : c;
    const clearEast = rayClearanceToBorder(hubPos, c * 0.65 + nx * 0.76, s * 0.65 + ny * 0.76);
    const clearWest = rayClearanceToBorder(hubPos, -c * 0.65 + nx * 0.76, -s * 0.65 + ny * 0.76);
    const dirSign: 1 | -1 = clearEast >= clearWest ? 1 : -1;

    const plan: BranchHubPlan = {
      hubIdx,
      side,
      dirSign,
      stationCount: branchSizes[bIdx],
    };
    branchPlans.push(plan);
    hubPlanByIdx.set(hubIdx, plan);
  }

  let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };

  const mainStations: ReturnType<typeof buildStationTopology>[] = [];
  // 標準 8 駅幹線: st-3(支線ハブ5線)・st-5/st-7(4線待避)・st-6(3線・中線折返し駅)・両端(3線)
  const stdTrackCounts = [3, 2, 5, 2, 4, 3, 4, 3];

  // 大都市圏（10〜30駅）では途中主要駅1〜2箇所に2面3線（上下共用の中線折返し線）を配置
  const midTurnbackIndices = new Set<number>();
  if (isLargeUrban && mainTowns.length >= 10) {
    const rawTargets =
      mainTowns.length >= 18
        ? [Math.round(mainTowns.length * 0.42), Math.round(mainTowns.length * 0.72)]
        : [Math.round(mainTowns.length * 0.5)];
    for (const raw of rawTargets) {
      for (const delta of [0, 1, -1, 2, -2]) {
        const cand = raw + delta;
        if (
          cand >= 2 &&
          cand <= mainTowns.length - 3 &&
          !hubPlanByIdx.has(cand) &&
          !hubPlanByIdx.has(cand - 1) &&
          !hubPlanByIdx.has(cand + 1) &&
          !midTurnbackIndices.has(cand) &&
          !midTurnbackIndices.has(cand - 1) &&
          !midTurnbackIndices.has(cand + 1)
        ) {
          midTurnbackIndices.add(cand);
          break;
        }
      }
    }
  }

  let cumulativeKm = 0;
  for (let i = 0; i < mainTowns.length; i++) {
    const pt = mainTowns[i];
    if (i > 0) {
      cumulativeKm +=
        Math.hypot(pt.position.x - mainTowns[i - 1].position.x, pt.position.y - mainTowns[i - 1].position.y) / 1000;
    }

    let tc: number;
    if (hubPlanByIdx.has(i)) {
      // 支線接続ハブは 5 番線（端の 1 番線 or 5 番線を支線専用端ホーム、残り 4 線を本線 2 面 4 線）
      tc = 5;
    } else if (!isLargeUrban) {
      tc = stdTrackCounts[i] ?? 2;
    } else if (i === 0 || i === mainTowns.length - 1) {
      // 大都市圏ターミナルは 4 番線（交互発着・両渡り折返し対応）
      tc = 4;
    } else if (midTurnbackIndices.has(i)) {
      // 途中折返し対応駅（2面3線: 2番線が上下共用の中線折返し線・通常区間運転および異常時山切り兼用）
      tc = 3;
    } else if (i === 1 || i === mainTowns.length - 2 || hubPlanByIdx.has(i - 1) || hubPlanByIdx.has(i + 1)) {
      // ターミナル隣接駅・ハブ隣接駅は 2 番線にしてスロート干渉を防止
      tc = 2;
    } else {
      tc = i % 4 === 2 ? 4 : 2;
    }

    const stRes = buildStationTopology(graph, {
      id: `st-${i + 1}`,
      name: pt.name,
      position: { ...pt.position },
      orientationRad: mainAngles[i],
      trackCount: tc,
      arrangement: "island",
      km: Number(cumulativeKm.toFixed(2)),
      maxSpeedKmh: 110,
      controlSystem: isLargeUrban || i >= 2 ? "ATC" : "ATS",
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

  const addMainlineSignalsOnEdge = (
    edge: TrackEdge,
    opts: {
      dir: "forward" | "backward" | "both";
      preset: "3-aspect" | "4-aspect";
      leaveTerminalThroatFree?: "start" | "end" | "none";
    },
  ) => {
    const isLongCore = edge.lengthM > 2600 && (opts.leaveTerminalThroatFree ?? "none") === "none";
    const tFwdStarter = opts.leaveTerminalThroatFree === "start" ? 0.34 : 0.16;
    const tFwdBlock = 0.48;
    const tFwdHome1 = isLongCore ? 0.74 : 0.78;
    const tFwdHome2 = 0.90;

    const tBwdStarter = opts.leaveTerminalThroatFree === "end" ? 0.66 : 0.84;
    const tBwdBlock = 0.52;
    const tBwdHome1 = isLongCore ? 0.26 : 0.22;
    const tBwdHome2 = 0.10;

    const newSigs: TrackSignal[] = [];
    if (opts.dir === "forward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: edge.id,
        t: tFwdStarter,
        direction: "forward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 1700) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: edge.id,
          t: tFwdBlock,
          direction: "forward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
      if (isLongCore) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `1場${sigSeq - 1}`,
          edgeId: edge.id,
          t: tFwdHome1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: edge.id,
          t: tFwdHome2,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 900 && opts.leaveTerminalThroatFree !== "end") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: edge.id,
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
        edgeId: edge.id,
        t: tBwdStarter,
        direction: "backward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 1700) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: edge.id,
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
          edgeId: edge.id,
          t: tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: edge.id,
          t: tBwdHome2,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 900 && opts.leaveTerminalThroatFree !== "start") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: edge.id,
          t: opts.leaveTerminalThroatFree === "end" ? 0.14 : tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      }
    }
    if (newSigs.length > 0) {
      graph = {
        ...graph,
        signals: [...(graph.signals ?? []), ...newSigs],
      };
    }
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
      deferSignals?: boolean;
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
    graph = {
      ...graph,
      edges: [...graph.edges, edge],
    };
    if (!opts.deferSignals) {
      addMainlineSignalsOnEdge(edge, opts);
    }
    return edge;
  };

  // 3番線以上の駅は直前・直後に複線↔複数ホームの分岐/合流スロートを挟み、駅間は複線（任意で中央複々線）に統一する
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
    const hubPlan = hubPlanByIdx.get(i);
    const branchOuterIdx =
      hubPlan && k >= 5 ? (hubPlan.side === -1 ? 0 : k - 1) : -1;
    const mainOutIdx = branchOuterIdx === 0 ? 1 : 0;
    const mainInIdx = branchOuterIdx === k - 1 ? k - 2 : k - 1;

    const spanDy = Math.hypot(
      st.westNodes[mainInIdx].position.x - st.westNodes[mainOutIdx].position.x,
      st.westNodes[mainInIdx].position.y - st.westNodes[mainOutIdx].position.y,
    );
    const distPrev =
      i > 0
        ? Math.hypot(
            st.group.position.x - mainStations[i - 1].group.position.x,
            st.group.position.y - mainStations[i - 1].group.position.y,
          )
        : 4000;
    const distNext =
      i < mainStations.length - 1
        ? Math.hypot(
            mainStations[i + 1].group.position.x - st.group.position.x,
            mainStations[i + 1].group.position.y - st.group.position.y,
          )
        : 4000;
    const minNeighbor = Math.min(distPrev, distNext);
    const maxThroat = Math.max(300, Math.min(460, Math.floor(minNeighbor * 0.24)));
    // S字分岐で R >= 175m を確保しつつ隣接駅と干渉しないスロート長
    const throatLenM = Math.max(300, Math.min(maxThroat, Math.ceil(32 * Math.sqrt(Math.max(40, spanDy)))));

    const offsetAlong = (n: TrackNode, dist: number) => ({
      x: Math.round((n.position.x + c * dist) * 10) / 10,
      y: Math.round((n.position.y + s * dist) * 10) / 10,
    });

    const twOut: TrackNode = {
      id: `${st.group.id}-tw-out`,
      name: `${st.group.name}西分岐(下)`,
      kind: "junction",
      position: offsetAlong(st.westNodes[mainOutIdx], -throatLenM),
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
      position: offsetAlong(st.westNodes[mainInIdx], -throatLenM),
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
      position: offsetAlong(st.eastNodes[mainOutIdx], throatLenM),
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
      position: offsetAlong(st.eastNodes[mainInIdx], throatLenM),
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
      const solved = solveSafeEdgeGeometry(fromN.position, tan, toN.position, tan, 175);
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

    // 主本線は直線通過
    mkThroatEdge(`${st.group.id}-thw-out-${mainOutIdx}`, twOut, st.westNodes[mainOutIdx], "mainline");
    mkThroatEdge(`${st.group.id}-the-out-${mainOutIdx}`, st.eastNodes[mainOutIdx], teOut, "mainline");
    mkThroatEdge(`${st.group.id}-thw-in-${mainInIdx}`, twIn, st.westNodes[mainInIdx], "mainline");
    mkThroatEdge(`${st.group.id}-the-in-${mainInIdx}`, st.eastNodes[mainInIdx], teIn, "mainline");

    // 副本線・中線（本線ホームの内側）は複線スロートから分岐・合流（奇数の真ん中は上下共用）
    const midSpan = mainInIdx - mainOutIdx;
    const outMaxIdx = mainOutIdx + Math.floor(midSpan / 2);
    const inMinIdx = mainOutIdx + Math.ceil(midSpan / 2);
    for (let idx = mainOutIdx + 1; idx < mainInIdx; idx++) {
      if (idx <= outMaxIdx) {
        mkThroatEdge(`${st.group.id}-thw-out-${idx}`, twOut, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-out-${idx}`, st.eastNodes[idx], teOut, "turnout");
      }
      if (idx >= inMinIdx) {
        mkThroatEdge(`${st.group.id}-thw-in-${idx}`, twIn, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-in-${idx}`, st.eastNodes[idx], teIn, "turnout");
      }
    }

    // 支線用端ホーム（1番線 or 最終番線）は非支線側のスロートへ渡り分岐を設け、本線直通・回送にも対応
    if (hubPlan && branchOuterIdx >= 0) {
      const throatW = branchOuterIdx === 0 ? twOut : twIn;
      const throatE = branchOuterIdx === 0 ? teOut : teIn;
      if (hubPlan.dirSign > 0) {
        mkThroatEdge(`${st.group.id}-thw-br-${branchOuterIdx}`, throatW, st.westNodes[branchOuterIdx], "turnout");
      } else {
        mkThroatEdge(`${st.group.id}-the-br-${branchOuterIdx}`, st.eastNodes[branchOuterIdx], throatE, "turnout");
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

  let lastIntermediateScissorsSeg = -10;
  for (let i = 0; i < mainStations.length - 1; i++) {
    const a = mainStations[i];
    const pA = stationPorts[i];
    const pB = stationPorts[i + 1];
    const isFirstSeg = i === 0;
    const isLastSeg = i === mainStations.length - 2;
    // 途中主要駅（4番線・5番線）の外側にも実両渡り線（シーサス）を設置し、異常時山切り・途中折返しを可能にする
    const isIntermediateScissorsCandidate =
      !isFirstSeg &&
      !isLastSeg &&
      a.westNodes.length >= 4 &&
      i - lastIntermediateScissorsSeg >= 4 &&
      (isLargeUrban ? i >= 2 && i <= mainStations.length - 3 : i === 4);
    const willTryScissors = isFirstSeg || isLastSeg || isIntermediateScissorsCandidate;
    const ctrl: TrackEdge["controlSystem"] = isLargeUrban || i === 1 || i === 2 ? "ATC" : "ATS";

    // 駅間は複線（下り1本・上り1本）を接続。両端および途中渡り線区間はシーサス分割後に外側本線へ信号を配置する
    const fwdEdge = connectPair(pA.eastOut, pB.westOut, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "forward",
      preset: "4-aspect",
      deferSignals: willTryScissors,
    });
    const bwdEdge = connectPair(pA.eastIn, pB.westIn, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "backward",
      preset: "4-aspect",
      deferSignals: willTryScissors,
    });

    // 両端駅および一部途中主要駅の外側に実シーサスクロッシング（両渡り線 2 本交差・スパン確保で R>=165m 保証）
    // 分割後の「シーサスより外側」の本線サブエッジのみに信号を置くことで、
    // 対象駅の全番線↔上下本線間の折返し経路を 100% 双方向フリー＋対向分岐防護済みとする
    let placedScissors = false;
    const minScissorsEdgeLenM = isIntermediateScissorsCandidate ? 860 : 620;
    if (willTryScissors && fwdEdge.lengthM >= minScissorsEdgeLenM && bwdEdge.lengthM >= minScissorsEdgeLenM) {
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
      const minLen = Math.min(fwdEdge.lengthM, bwdEdge.lengthM);
      const spanDist = Math.min(Math.max(460, Math.min(780, minLen * 0.28)), minLen * 0.58);
      const nearWestSide = isFirstSeg || isIntermediateScissorsCandidate;
      const t1 = nearWestSide ? 0.05 : Math.max(0.28, 0.95 - spanDist / minLen);
      const t2Adj = nearWestSide ? Math.min(0.72, t1 + spanDist / minLen) : 0.95;

      const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: `${a.group.name}渡り分岐`, kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nF2: TrackNode = { id: `n-xo-${edgeSeq}-f2`, name: `${a.group.name}渡り分岐`, kind: "junction", position: evalPt(fwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB1: TrackNode = { id: `n-xo-${edgeSeq}-b1`, name: `${a.group.name}渡り分岐`, kind: "junction", position: evalPt(bwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: `${a.group.name}渡り分岐`, kind: "junction", position: evalPt(bwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };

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

      // シーサス外側の本線サブエッジへ信号機を設置（内側の渡り線・スロートは完全に双方向フリー）
      const outerFwdId = nearWestSide ? `${fwdEdge.id}-b-b` : `${fwdEdge.id}-a`;
      const outerBwdId = nearWestSide ? `${bwdEdge.id}-b-b` : `${bwdEdge.id}-a`;
      const outerFwd = graph.edges.find((e) => e.id === outerFwdId);
      const outerBwd = graph.edges.find((e) => e.id === outerBwdId);
      if (outerFwd) {
        addMainlineSignalsOnEdge(outerFwd, {
          dir: "forward",
          preset: "4-aspect",
          leaveTerminalThroatFree: "none",
        });
      }
      if (outerBwd) {
        addMainlineSignalsOnEdge(outerBwd, {
          dir: "backward",
          preset: "4-aspect",
          leaveTerminalThroatFree: "none",
        });
      }
      if (isIntermediateScissorsCandidate) {
        lastIntermediateScissorsSeg = i;
      }
      placedScissors = true;
    }

    if (willTryScissors && !placedScissors) {
      addMainlineSignalsOnEdge(fwdEdge, { dir: "forward", preset: "4-aspect", leaveTerminalThroatFree: "none" });
      addMainlineSignalsOnEdge(bwdEdge, { dir: "backward", preset: "4-aspect", leaveTerminalThroatFree: "none" });
    }
  }

  // 両端駅（始端・終端）に実車庫ヤードを構築し、上下両スロート（全番線）へ滑らかな入出庫線で接続
  const firstSt = mainStations[0];
  const lastSt = mainStations[mainStations.length - 1];
  if (firstSt && stationPorts[0]) {
    const portOut = stationPorts[0].westOut;
    const portIn = stationPorts[0].westIn;
    const ang0 = firstSt.group.orientationRad;
    const c0 = Math.cos(ang0);
    const s0 = Math.sin(ang0);
    const midX = (portOut.position.x + portIn.position.x) * 0.5;
    const midY = (portOut.position.y + portIn.position.y) * 0.5;
    const entryX = Math.max(1800, Math.min(W - 1800, Math.round(midX - c0 * 1350)));
    const entryY = Math.max(1800, Math.min(H - 1800, Math.round(midY - s0 * 1350)));
    const depotAng = Math.atan2(entryY - midY, entryX - midX);
    const exitTan = { x: -Math.cos(depotAng), y: -Math.sin(depotAng) };
    const westDepot = buildDepotTopology(graph, {
      id: "depot-west",
      name: `${firstSt.group.name}車両基地`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: depotAng,
      stablingCapacity: isLargeUrban ? 16 : 9,
      km: 0,
    });
    graph = westDepot.graph;

    const westTargets = portOut.id === portIn.id ? [portOut] : [portOut, portIn];
    const leadEdges: TrackEdge[] = westTargets.map((targetPort, idx) => {
      const sLead = solveSafeEdgeGeometry(
        westDepot.entryNode.position,
        exitTan,
        targetPort.position,
        { x: c0, y: s0 },
        175,
      );
      return refreshEdgeGeometry({
        id: idx === 0 ? "e-depot-west-lead-out" : "e-depot-west-lead-in",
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
    });
    graph = { ...graph, edges: [...graph.edges, ...leadEdges] };
  }

  if (lastSt && stationPorts[stationPorts.length - 1]) {
    const portOut = stationPorts[stationPorts.length - 1].eastOut;
    const portIn = stationPorts[stationPorts.length - 1].eastIn;
    const angL = lastSt.group.orientationRad;
    const cL = Math.cos(angL);
    const sL = Math.sin(angL);
    const midX = (portOut.position.x + portIn.position.x) * 0.5;
    const midY = (portOut.position.y + portIn.position.y) * 0.5;
    const entryX = Math.max(1800, Math.min(W - 1800, Math.round(midX + cL * 1350)));
    const entryY = Math.max(1800, Math.min(H - 1800, Math.round(midY + sL * 1350)));
    const depotAng = Math.atan2(entryY - midY, entryX - midX);
    const enterTan = { x: Math.cos(depotAng), y: Math.sin(depotAng) };
    const eastDepot = buildDepotTopology(graph, {
      id: "depot-east",
      name: `${lastSt.group.name}電留線`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: depotAng,
      stablingCapacity: isLargeUrban ? 16 : 6,
      km: Number((lastSt.group.km + 1.2).toFixed(2)),
    });
    graph = eastDepot.graph;

    const eastTargets = portOut.id === portIn.id ? [portOut] : [portOut, portIn];
    const leadEdges: TrackEdge[] = eastTargets.map((targetPort, idx) => {
      const sLead = solveSafeEdgeGeometry(
        targetPort.position,
        { x: cL, y: sL },
        eastDepot.entryNode.position,
        enterTan,
        175,
      );
      return refreshEdgeGeometry({
        id: idx === 0 ? "e-depot-east-lead-out" : "e-depot-east-lead-in",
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
    });
    graph = { ...graph, edges: [...graph.edges, ...leadEdges] };
  }

  // 単線支線を 1〜2 本（各 1〜3 駅）自動生成:
  // ハブ駅の端ホーム（1番線 or 最終番線）から外側法線側へ緩やかに分岐させ、
  // 本線・既存エッジとの平面交差ゼロ＆適度な駅間距離（2.4〜4.2km）＆ R >= 175m を保証する
  const existingMainAndDepotEdges = [...graph.edges];
  const createdBranchEdges: TrackEdge[] = [];
  const usedBranchCandIdx = new Set<number>();
  let branchStationSeq = 1;
  let branchEdgeSeq = 1;

  for (const plan of branchPlans) {
    const hub = mainStations[plan.hubIdx];
    if (!hub) continue;
    const hubAng = hub.group.orientationRad;
    const hc = Math.cos(hubAng);
    const hs = Math.sin(hubAng);
    const nx = plan.side === -1 ? hs : -hs;
    const ny = plan.side === -1 ? -hc : hc;
    const outerPlatIdx = plan.side === -1 ? 0 : hub.eastNodes.length - 1;

    let prevPort = plan.dirSign > 0 ? hub.eastNodes[outerPlatIdx] : hub.westNodes[outerPlatIdx];
    let prevTan = { x: plan.dirSign * hc, y: plan.dirSign * hs };
    let cumBrKm = hub.group.km;

    for (let step = 0; step < plan.stationCount; step++) {
      // まず同サイドの近傍需要都市（距離 2.4〜4.6km・本線非交差）があれば優先採用
      let chosenPos: { x: number; y: number } | null = null;
      let chosenName: string | undefined;
      let chosenAngle = 0;
      let chosenEdge: TrackEdge | null = null;
      let chosenGoingEast = true;

      const testPlacement = (
        candPos: { x: number; y: number },
      ): { ok: boolean; edge: TrackEdge; normAngle: number; goingEast: boolean } | null => {
        const dx = candPos.x - prevPort.position.x;
        const dy = candPos.y - prevPort.position.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 1800) return null;
        // 必ずハブの外側法線側（本線をまたがない側）に留める
        const sideDot = (candPos.x - hub.group.position.x) * nx + (candPos.y - hub.group.position.y) * ny;
        if (sideDot < 1100) return null;

        let normAngle = Math.atan2(dy, dx);
        if (normAngle > Math.PI / 2) normAngle -= Math.PI;
        if (normAngle < -Math.PI / 2) normAngle += Math.PI;
        normAngle = Math.max(-1.18, Math.min(1.18, normAngle));
        const ex = Math.cos(normAngle);
        const ey = Math.sin(normAngle);
        const goingEast = dx * ex + dy * ey >= 0;
        const halfPlat = 200;
        const endPortPos = {
          x: candPos.x + (goingEast ? -ex : ex) * halfPlat,
          y: candPos.y + (goingEast ? -ey : ey) * halfPlat,
        };
        const endTan = goingEast ? { x: ex, y: ey } : { x: -ex, y: -ey };
        const solved = solveSafeEdgeGeometry(prevPort.position, prevTan, endPortPos, endTan, 175);
        if (solved.minRadiusM < 165) return null;
        const testEdge = refreshEdgeGeometry({
          id: "tmp-br",
          fromNodeId: prevPort.id,
          toNodeId: "tmp-br-to",
          p0: solved.p0,
          p1: solved.p1,
          p2: solved.p2,
          p3: solved.p3,
          tracks: 1,
          gradePermille: 8,
          controlSystem: "ATS",
          maxSpeedKmh: 85,
          minCurveRadiusM: solved.minRadiusM,
          lengthM: solved.lengthM,
          blockCount: 2,
          edgeRole: "mainline",
        });
        // 本線・スロート・既存支線との平面交差を厳密検査（端点共有を除く）
        for (const exEdge of existingMainAndDepotEdges) {
          if (findCrossingWithParams(testEdge, exEdge)) return null;
        }
        for (const exBr of createdBranchEdges) {
          if (findCrossingWithParams(testEdge, exBr)) return null;
        }
        return { ok: true, edge: testEdge, normAngle, goingEast };
      };

      // 近傍の需要都市候補をチェック
      let bestCandIdx = -1;
      let bestCandDist = Number.POSITIVE_INFINITY;
      for (let ci = 0; ci < unusedBranchCandidates.length; ci++) {
        if (usedBranchCandIdx.has(ci)) continue;
        const cand = unusedBranchCandidates[ci];
        const d = Math.hypot(cand.position.x - prevPort.position.x, cand.position.y - prevPort.position.y);
        if (d < 2400 || d > 4600) continue;
        const forwardDot =
          ((cand.position.x - prevPort.position.x) * prevTan.x +
            (cand.position.y - prevPort.position.y) * prevTan.y) /
          d;
        if (forwardDot < 0.15) continue;
        const res = testPlacement(cand.position);
        if (res && d < bestCandDist) {
          bestCandDist = d;
          bestCandIdx = ci;
          chosenPos = { x: Math.round(cand.position.x), y: Math.round(cand.position.y) };
          chosenName = cand.name;
          chosenAngle = res.normAngle;
          chosenEdge = res.edge;
          chosenGoingEast = res.goingEast;
        }
      }
      if (bestCandIdx >= 0) {
        usedBranchCandIdx.add(bestCandIdx);
      }

      // 該当する近傍候補がなければ、外側法線方向へ自然な距離（2.6〜3.4km）で配置
      if (!chosenPos || !chosenEdge) {
        const angleMixes: Array<[number, number]> =
          step === 0
            ? [
                [0.64, 0.77],
                [0.45, 0.89],
                [0.78, 0.62],
                [0.25, 0.97],
              ]
            : [
                [0.82, 0.57],
                [0.95, 0.31],
                [0.60, 0.80],
                [0.35, 0.94],
              ];
        const hopDists = [3300, 2800, 2400];
        outerSearch: for (const hop of hopDists) {
          for (const [tw, nw] of angleMixes) {
            const vx = prevTan.x * tw + nx * nw;
            const vy = prevTan.y * tw + ny * nw;
            const vn = Math.hypot(vx, vy) || 1;
            const candPos = {
              x: Math.round(Math.max(2000, Math.min(W - 2000, prevPort.position.x + (vx / vn) * hop))),
              y: Math.round(Math.max(2000, Math.min(H - 2000, prevPort.position.y + (vy / vn) * hop))),
            };
            const res = testPlacement(candPos);
            if (res) {
              chosenPos = candPos;
              chosenAngle = res.normAngle;
              chosenEdge = res.edge;
              chosenGoingEast = res.goingEast;
              break outerSearch;
            }
          }
        }
      }

      // 最終フォールバック（マップ極端狭小時の安全配置）
      if (!chosenPos || !chosenEdge) {
        const vx = prevTan.x * 0.4 + nx * 0.92;
        const vy = prevTan.y * 0.4 + ny * 0.92;
        const vn = Math.hypot(vx, vy) || 1;
        chosenPos = {
          x: Math.round(Math.max(2000, Math.min(W - 2000, prevPort.position.x + (vx / vn) * 2400))),
          y: Math.round(Math.max(2000, Math.min(H - 2000, prevPort.position.y + (vy / vn) * 2400))),
        };
        const dx = chosenPos.x - prevPort.position.x;
        const dy = chosenPos.y - prevPort.position.y;
        let normAngle = Math.atan2(dy, dx);
        if (normAngle > Math.PI / 2) normAngle -= Math.PI;
        if (normAngle < -Math.PI / 2) normAngle += Math.PI;
        chosenAngle = Math.max(-1.18, Math.min(1.18, normAngle));
        chosenGoingEast = dx * Math.cos(chosenAngle) + dy * Math.sin(chosenAngle) >= 0;
      }

      // 駅名: 近傍未採用都市名があれば優先、なければ固有地名生成（新駅Nは使わない）
      if (!chosenName) {
        let nearestIdx = -1;
        let nearestD = Number.POSITIVE_INFINITY;
        for (let ci = 0; ci < unusedBranchCandidates.length; ci++) {
          if (usedBranchCandIdx.has(ci)) continue;
          const d = Math.hypot(
            unusedBranchCandidates[ci].position.x - chosenPos.x,
            unusedBranchCandidates[ci].position.y - chosenPos.y,
          );
          if (d < nearestD) {
            nearestD = d;
            nearestIdx = ci;
          }
        }
        if (nearestIdx >= 0 && nearestD < 6000) {
          usedBranchCandIdx.add(nearestIdx);
          chosenName = unusedBranchCandidates[nearestIdx].name;
        }
      }
      const brName = claimName(chosenName);
      const distKm =
        Math.hypot(chosenPos.x - prevPort.position.x, chosenPos.y - prevPort.position.y) / 1000;
      cumBrKm += distKm;

      const brStation = buildStationTopology(graph, {
        id: `st-branch-${branchStationSeq++}`,
        name: brName,
        position: { ...chosenPos },
        orientationRad: chosenAngle,
        trackCount: 2,
        arrangement: "island",
        km: Number(cumBrKm.toFixed(2)),
        maxSpeedKmh: 85,
        controlSystem: "ATS",
      });
      graph = brStation.graph;

      const brEntryPort = chosenGoingEast ? brStation.westNodes[0] : brStation.eastNodes[0];
      const brExitPort = chosenGoingEast ? brStation.eastNodes[0] : brStation.westNodes[0];
      const brTan = chosenGoingEast
        ? { x: Math.cos(chosenAngle), y: Math.sin(chosenAngle) }
        : { x: -Math.cos(chosenAngle), y: -Math.sin(chosenAngle) };

      const brSolved = solveSafeEdgeGeometry(
        prevPort.position,
        prevTan,
        brEntryPort.position,
        brTan,
        175,
      );
      const brEdgeId = `e-branch-${branchEdgeSeq++}`;
      const brEdge = refreshEdgeGeometry({
        id: brEdgeId,
        fromNodeId: prevPort.id,
        toNodeId: brEntryPort.id,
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

      const brSegCount = Math.max(2, Math.min(6, Math.round(brEdge.lengthM / 1800)));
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

      createdBranchEdges.push(brEdge);
      graph = {
        ...graph,
        edges: [...graph.edges, brEdge],
        signals: [...(graph.signals ?? []), ...brSignals],
      };

      prevPort = brExitPort;
      prevTan = brTan;
    }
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
 * 支線専用端ホーム（e-branch-* が直接接続するハブ駅番線ノード ID）を抽出する。
 * 本線列車の番線選定から除外することで、支線シャトルと本線列車の番線競合を防止する。
 */
function detectDedicatedBranchPlatformIds(graph: TrackGraph): Set<string> {
  const result = new Set<string>();
  const branchPortIds = new Set<string>();
  for (const e of graph.edges) {
    if (e.id.startsWith("e-branch-")) {
      branchPortIds.add(e.fromNodeId);
      branchPortIds.add(e.toNodeId);
    }
  }
  if (branchPortIds.size === 0) return result;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const portId of branchPortIds) {
    const port = nodeById.get(portId);
    if (!port || !port.stationGroupId || port.stationGroupId.startsWith("st-branch")) continue;
    const platNum = port.platformNumber;
    if (!platNum) continue;
    const center = graph.nodes.find(
      (n) =>
        n.stationGroupId === port.stationGroupId &&
        n.kind === "station" &&
        n.platformNumber === platNum,
    );
    if (center) result.add(center.id);
  }
  return result;
}

interface BranchChainInfo {
  hubGroup: ReturnType<typeof getStationDisplayGroups>[number];
  hubPort: TrackNode;
  chainGroups: Array<ReturnType<typeof getStationDisplayGroups>[number]>;
  chainNodes: TrackNode[];
}

/**
 * 複数の支線・複数駅の支線（hub → br1 → br2 → ...）を連結鎖として検出し、
 * ハブ駅の接続端ホームと各支線駅の代表ホーム列を返す。
 */
function detectBranchChains(
  graph: TrackGraph,
  mainGroups: ReturnType<typeof getStationDisplayGroups>,
  branchGroups: ReturnType<typeof getStationDisplayGroups>,
  getCachedPath: (fromId: string, toId: string) => ReturnType<typeof computeRoutePathWithWaypoints>,
): BranchChainInfo[] {
  if (branchGroups.length === 0 || mainGroups.length === 0) return [];
  const mainGroupIds = new Set(mainGroups.map((g) => g.id));
  const branchGroupById = new Map(branchGroups.map((g) => [g.id, g]));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  // 駅グループ間の直接隣接関係（支線駅↔支線駅、本線ハブ↔支線駅）を構築
  const adjBranch = new Map<string, Set<string>>();
  const hubCandidatesForBranch = new Map<string, Array<{ hubGroupId: string; hubPortNodeId: string }>>();

  const groupOfNode = (nodeId: string): string | null => {
    const nd = nodeById.get(nodeId);
    return nd?.stationGroupId ?? null;
  };

  for (const e of graph.edges) {
    if (e.edgeRole === "platform" || e.edgeRole === "stabling") continue;
    const gA = groupOfNode(e.fromNodeId);
    const gB = groupOfNode(e.toNodeId);
    if (!gA || !gB || gA === gB) continue;
    const aIsBr = branchGroupById.has(gA);
    const bIsBr = branchGroupById.has(gB);
    if (aIsBr && bIsBr) {
      if (!adjBranch.has(gA)) adjBranch.set(gA, new Set());
      if (!adjBranch.has(gB)) adjBranch.set(gB, new Set());
      adjBranch.get(gA)!.add(gB);
      adjBranch.get(gB)!.add(gA);
    } else if (aIsBr && mainGroupIds.has(gB)) {
      const port = nodeById.get(e.toNodeId);
      const center = port?.platformNumber
        ? graph.nodes.find((n) => n.stationGroupId === gB && n.kind === "station" && n.platformNumber === port.platformNumber)
        : undefined;
      const list = hubCandidatesForBranch.get(gA) ?? [];
      list.push({ hubGroupId: gB, hubPortNodeId: center?.id ?? mainGroups.find((m) => m.id === gB)!.representativeNodeId });
      hubCandidatesForBranch.set(gA, list);
    } else if (bIsBr && mainGroupIds.has(gA)) {
      const port = nodeById.get(e.fromNodeId);
      const center = port?.platformNumber
        ? graph.nodes.find((n) => n.stationGroupId === gA && n.kind === "station" && n.platformNumber === port.platformNumber)
        : undefined;
      const list = hubCandidatesForBranch.get(gB) ?? [];
      list.push({ hubGroupId: gA, hubPortNodeId: center?.id ?? mainGroups.find((m) => m.id === gA)!.representativeNodeId });
      hubCandidatesForBranch.set(gB, list);
    }
  }

  const visited = new Set<string>();
  const chains: BranchChainInfo[] = [];

  for (const br of branchGroups) {
    if (visited.has(br.id)) continue;
    // BFS で連結成分を収集
    const comp: string[] = [];
    const q = [br.id];
    visited.add(br.id);
    while (q.length > 0) {
      const cur = q.shift()!;
      comp.push(cur);
      for (const nxt of adjBranch.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }

    // ハブに直結している支線入口駅を探す
    let entryBrId = comp.find((id) => (hubCandidatesForBranch.get(id)?.length ?? 0) > 0);
    let hubGroup: ReturnType<typeof getStationDisplayGroups>[number] | null = null;
    let hubPort: TrackNode | null = null;

    if (entryBrId) {
      const cand = hubCandidatesForBranch.get(entryBrId)![0];
      hubGroup = mainGroups.find((g) => g.id === cand.hubGroupId) ?? null;
      hubPort = nodeById.get(cand.hubPortNodeId) ?? null;
    }

    // 手動配線などで中間ジャンクションを挟んでいる場合のフォールバック: 最短往復経路のハブを探索
    if (!hubGroup || !hubPort) {
      let bestRoundTripM = Number.POSITIVE_INFINITY;
      for (const brId of comp) {
        const bg = branchGroupById.get(brId)!;
        const brHome = nodeById.get(bg.representativeNodeId);
        if (!brHome) continue;
        for (const mg of mainGroups) {
          for (const nid of mg.nodeIds) {
            const pOut = getCachedPath(brHome.id, nid);
            const pIn = getCachedPath(nid, brHome.id);
            if (!pOut || !pIn) continue;
            const totalM =
              pOut.reduce((s, st) => s + st.edge.lengthM, 0) +
              pIn.reduce((s, st) => s + st.edge.lengthM, 0);
            if (totalM < bestRoundTripM) {
              bestRoundTripM = totalM;
              entryBrId = brId;
              hubGroup = mg;
              hubPort = nodeById.get(nid) ?? null;
            }
          }
        }
      }
    }
    if (!entryBrId || !hubGroup || !hubPort) continue;

    // entryBrId から奥側終端まで BFS 順に並べる
    const orderedIds: string[] = [];
    const seenOrder = new Set<string>([entryBrId]);
    const oq = [entryBrId];
    while (oq.length > 0) {
      const cur = oq.shift()!;
      orderedIds.push(cur);
      for (const nxt of adjBranch.get(cur) ?? []) {
        if (!seenOrder.has(nxt)) {
          seenOrder.add(nxt);
          oq.push(nxt);
        }
      }
    }
    const chainGroups = orderedIds
      .map((id) => branchGroupById.get(id))
      .filter((g): g is ReturnType<typeof getStationDisplayGroups>[number] => Boolean(g));
    const chainNodes = chainGroups
      .map((g) => nodeById.get(g.representativeNodeId))
      .filter((n): n is TrackNode => Boolean(n));
    if (chainNodes.length === 0) continue;

    chains.push({ hubGroup, hubPort, chainGroups, chainNodes });
  }

  return chains;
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

  const dedicatedBranchPlatIds = detectDedicatedBranchPlatformIds(graph);

  const getGroupNodes = (g: (typeof mainGroups)[number]) =>
    g.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n))
      .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));

  const pickPlatform = (
    g: (typeof mainGroups)[number],
    dir: "outbound" | "inbound",
    useSiding = false,
  ): TrackNode | null => {
    const allMembers = getGroupNodes(g);
    const nonBranch = allMembers.filter((m) => !dedicatedBranchPlatIds.has(m.id));
    const members = nonBranch.length >= 2 ? nonBranch : allMembers;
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

  // 2.5) 途中駅の中線折返し線（2面3線の中線）を通常運行でも活用する区間普通（西ターミナル↔途中折返し駅）
  let midTurnbackGroupIdx = -1;
  let midTurnbackNode: TrackNode | null = null;
  for (let gi = mainGroups.length - 2; gi >= 2; gi--) {
    const members = getGroupNodes(mainGroups[gi]).filter((m) => !dedicatedBranchPlatIds.has(m.id));
    if (members.length === 3) {
      midTurnbackGroupIdx = gi;
      midTurnbackNode = members[1];
      break;
    }
  }
  const usedWestSlotIds = new Set(trains.map((t) => t.originDepotNodeId).filter(Boolean));
  const midSlotNode = [...westSlots].reverse().find((s) => !usedWestSlotIds.has(s.id));
  if (midTurnbackGroupIdx >= 2 && midTurnbackNode && midSlotNode && westTermNode && westDepot) {
    const midGroup = mainGroups[midTurnbackGroupIdx];
    const buildMidOutSeq = (startNode: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [startNode];
      for (let i = 1; i < midTurnbackGroupIdx; i++) {
        const p = pickPlatform(mainGroups[i], "outbound", false);
        if (p) seq.push(p);
      }
      seq.push(midTurnbackNode!);
      return seq;
    };
    const buildMidInSeq = (endNode: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [midTurnbackNode!];
      for (let i = midTurnbackGroupIdx - 1; i >= 1; i--) {
        const p = pickPlatform(mainGroups[i], "inbound", false);
        if (p) seq.push(p);
      }
      seq.push(endNode);
      return seq;
    };

    const setId = "F09";
    const dutyNumber = "09運用";
    const midChain: TrainSchedule[] = [];
    let order = 1;
    const dhOutMid = buildScheduledLeg({
      id: `tr-${setId}-dhout`,
      number: "回809M",
      name: `${westDepot.name}→${mainGroups[0].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [midSlotNode, westTermNode],
      departSec: 6 * 3600 + 25 * 60,
      cars: 4,
      trainsetId: setId,
      dutyNumber,
      dutyOrder: order++,
      originDepotNodeId: midSlotNode.id,
      returnDepotNodeId: midSlotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (dhOutMid) {
      midChain.push(dhOutMid);
      let prevArrSec = dhOutMid.stops[dhOutMid.stops.length - 1].arrivalSec;
      let curStartNode = westTermNode;
      let lastArrNode = westTermNode;
      let validCycles = 0;
      const cycleTargetDeps = [prevArrSec + 120, 11 * 3600 + 35 * 60, 17 * 3600 + 25 * 60];

      for (let cy = 0; cy < cycleTargetDeps.length; cy++) {
        const outDep = Math.max(prevArrSec + 240, cycleTargetDeps[cy]);
        const outLeg = buildScheduledLeg({
          id: `tr-${setId}-out-${cy + 1}`,
          number: `${151 + cy * 20}M`,
          name: `区間普通 ${mainGroups[0].name}→${midGroup.name}（中線折返し）`,
          trainClass: "local",
          direction: "outbound",
          seqNodes: buildMidOutSeq(curStartNode),
          departSec: outDep,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 260,
        });
        if (!outLeg) break;
        order++;
        midChain.push(outLeg);

        const outArrSec = outLeg.stops[outLeg.stops.length - 1].arrivalSec;
        const isFinal = cy === cycleTargetDeps.length - 1;
        const inEndCands = isFinal ? [westTermNode] : westTurnCands;
        const inPicked = pickAlternatingLeg(inEndCands, cy % inEndCands.length, (endCand) => ({
          id: `tr-${setId}-in-${cy + 1}`,
          number: `${152 + cy * 20}M`,
          name: `区間普通 ${midGroup.name}→${mainGroups[0].name}（中線始発）`,
          trainClass: "local",
          direction: "inbound",
          seqNodes: buildMidInSeq(endCand),
          departSec: outArrSec + 210,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          prevArrivalSec: outArrSec,
          expectedTailLayoverSec: isFinal ? 150 : 300,
        }));
        if (!inPicked) break;
        order++;
        midChain.push(inPicked.leg);
        prevArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
        curStartNode = inPicked.endNode;
        lastArrNode = inPicked.endNode;
        validCycles++;
      }

      if (validCycles > 0) {
        const dhInMid = buildScheduledLeg({
          id: `tr-${setId}-dhin`,
          number: "回810M",
          name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
          trainClass: "deadhead",
          direction: "inbound",
          seqNodes: [lastArrNode, midSlotNode],
          departSec: prevArrSec + 90,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order++,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          isDeadhead: true,
          prevArrivalSec: prevArrSec,
        });
        if (dhInMid) {
          midChain.push(dhInMid);
          appendChain(midChain);
        }
      }
    }
  }

  // 3) 支線シャトル（複数駅支線チェーンにも対応し、各支線ごとに端ホーム↔終端駅を 05:18〜24:10 往復）
  const branchChains = detectBranchChains(graph, mainGroups, branchGroups, getCachedPath);
  let brIdx = 1;
  for (const chain of branchChains) {
    const { hubGroup, hubPort, chainGroups, chainNodes } = chain;
    const endGroup = chainGroups[chainGroups.length - 1];
    const inSeq = [...chainNodes].reverse().concat([hubPort]);
    const outSeq = [hubPort, ...chainNodes];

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
        name: `支線普通（${endGroup.name}→${hubGroup.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: inSeq,
        departSec: targetDep,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order++,
        expectedTailLayoverSec: 260,
      });
      if (!inLeg) break;
      brChain.push(inLeg);

      const inArrSec = inLeg.stops[inLeg.stops.length - 1].arrivalSec;
      const outLeg = buildScheduledLeg({
        id: `tr-${setId}-out-${k + 1}`,
        number: `${500 + brIdx * 100 + k * 2 + 1}M`,
        name: `支線普通（${hubGroup.name}→${endGroup.name}）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: outSeq,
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
 * パターン式・都市高密度終日ダイヤ（日中 8〜10 分間隔・ラッシュ 5〜6 分間隔）を生成する。
 * 両端車両基地（depot-west / depot-east）から出庫回送→両端シーサス経由の交互番線折返し循環→入庫回送
 * まで一貫運用し、ターミナル同一番線への重複留置ゼロ・支線シャトル完備・致命競合ゼロ（fatal=0）を保証する。
 */
function autoGenerateUrbanDenseTimetable(
  graph: TrackGraph,
  options?: TimetableAutogenOptions,
): Timetable {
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

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const dedicatedBranchPlatIds = detectDedicatedBranchPlatformIds(graph);

  const getGroupNodes = (g: (typeof groups)[number]) =>
    g.nodeIds
      .map((id) => nodeById.get(id))
      .filter((n): n is TrackNode => Boolean(n))
      .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));

  const pickMainPlatform = (g: (typeof mainGroups)[number], dir: "outbound" | "inbound"): TrackNode | null => {
    const all = getGroupNodes(g);
    const nonBr = all.filter((m) => !dedicatedBranchPlatIds.has(m.id));
    const list = nonBr.length >= 2 ? nonBr : all;
    if (list.length === 0) return null;
    return dir === "outbound" ? list[0] : list[list.length - 1];
  };

  const pathCache = new Map<string, ReturnType<typeof computeRoutePathWithWaypoints>>();
  const getCachedPath = (fromId: string, toId: string) => {
    const k = `${fromId}>${toId}`;
    if (!pathCache.has(k)) {
      pathCache.set(k, computeRoutePathWithWaypoints(graph, fromId, toId, [], { allowSwitchback: false }));
    }
    return pathCache.get(k) ?? null;
  };

  // 平面交差索引（両渡り線シーサス等での同時通過回避）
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

  const westGroup = mainGroups[0];
  const eastGroup = mainGroups[mainGroups.length - 1];
  const midOutNodes = mainGroups
    .slice(1, mainGroups.length - 1)
    .map((g) => pickMainPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const midInNodes = [...mainGroups]
    .reverse()
    .slice(1, mainGroups.length - 1)
    .map((g) => pickMainPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups.length > 1 ? depotGroups[depotGroups.length - 1] : undefined;
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const nextOutAfterWest = midOutNodes[0] ?? pickMainPlatform(eastGroup, "outbound")!;
  const prevInBeforeWest = midInNodes[midInNodes.length - 1] ?? pickMainPlatform(eastGroup, "inbound")!;
  const prevOutBeforeEast = midOutNodes[midOutNodes.length - 1] ?? pickMainPlatform(westGroup, "outbound")!;
  const nextInAfterEast = midInNodes[0] ?? pickMainPlatform(westGroup, "inbound")!;

  const westAll = getGroupNodes(westGroup);
  const eastAll = getGroupNodes(eastGroup);
  const westTurnPlats = westAll.filter(
    (p) =>
      Boolean(getCachedPath(p.id, nextOutAfterWest.id)) &&
      Boolean(getCachedPath(prevInBeforeWest.id, p.id)) &&
      (westSlots.length === 0 ||
        (Boolean(getCachedPath(westSlots[0].id, p.id)) && Boolean(getCachedPath(p.id, westSlots[0].id)))),
  );
  const eastTurnPlats = eastAll.filter(
    (p) =>
      Boolean(getCachedPath(prevOutBeforeEast.id, p.id)) &&
      Boolean(getCachedPath(p.id, nextInAfterEast.id)) &&
      (eastSlots.length === 0 ||
        (Boolean(getCachedPath(eastSlots[0].id, p.id)) && Boolean(getCachedPath(p.id, eastSlots[0].id)))),
  );
  const usableWestPlats = westTurnPlats.length > 0 ? westTurnPlats : [pickMainPlatform(westGroup, "outbound")!];
  const usableEastPlats = eastTurnPlats.length > 0 ? eastTurnPlats : [pickMainPlatform(eastGroup, "inbound")!];

  // 物理所要時間キャッシュ
  const legSecCache = new Map<string, number>();
  const getLegSec = (fromId: string, toId: string, cls: TrainClass): number => {
    const k = `${fromId}>${toId}:${cls}`;
    const hit = legSecCache.get(k);
    if (hit !== undefined) return hit;
    const p = getCachedPath(fromId, toId);
    const sec =
      p && p.length > 0
        ? computePhysicsLegTravelSec(p, cls, true, true, 12 * 3600)
        : 150;
    legSecCache.set(k, sec);
    return sec;
  };

  const timeline = createResourceTimeline();
  type BookingItem = {
    kind: "plat" | "edge" | "xing";
    key: string;
    start: number;
    end: number;
    dir?: "forward" | "backward";
    trainsetId?: string;
  };

  const evalUrbanBooking = (
    stops: TrainStop[],
    legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>>,
    shiftSec: number,
    trainsetId: string,
    prevArrSec?: number,
    tailLayoverSec = 0,
  ): { ok: boolean; bookings: BookingItem[] } => {
    const bookings: BookingItem[] = [];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (!s.pass) {
        const gId = getNodeGroupId(graph, s.nodeId);
        const key = `${gId}:${s.platform}`;
        const st =
          i === 0 && prevArrSec !== undefined
            ? Math.min(s.arrivalSec + shiftSec, prevArrSec)
            : s.arrivalSec + shiftSec;
        const en =
          i === stops.length - 1
            ? s.departureSec + shiftSec + tailLayoverSec
            : s.departureSec + shiftSec;
        if (hasIntervalConflict(timeline.platforms.get(key), st, en, 30, undefined, trainsetId)) {
          return { ok: false, bookings: [] };
        }
        bookings.push({ kind: "plat", key, start: st, end: en, trainsetId });
      }
      if (i < legPaths.length) {
        const p = legPaths[i];
        const tStart = stops[i].departureSec + shiftSec;
        const tEnd = stops[i + 1].arrivalSec + shiftSec;
        const totalLen = Math.max(1, p.reduce((sum, st) => sum + Math.max(1, st.edge.lengthM), 0));
        let acc = 0;
        for (const step of p) {
          const frac0 = acc / totalLen;
          acc += Math.max(1, step.edge.lengthM);
          const frac1 = acc / totalLen;
          const eSt = tStart + (tEnd - tStart) * frac0;
          const eEn = tStart + (tEnd - tStart) * frac1;
          const dir: "forward" | "backward" = step.reversed ? "backward" : "forward";
          if (
            step.edge.tracks === 1 &&
            step.edge.edgeRole !== "platform" &&
            step.edge.edgeRole !== "stabling"
          ) {
            if (
              hasIntervalConflict(timeline.edges.get(step.edge.id), eSt, eEn, 45, {
                dir,
                tracks: 1,
                sameDirBufferSec: 30,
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
              if (hasIntervalConflict(timeline.crossings.get(x.crossingKey), xt - 22, xt + 22, 30)) {
                return { ok: false, bookings: [] };
              }
              bookings.push({ kind: "xing", key: x.crossingKey, start: xt - 22, end: xt + 22 });
            }
          }
        }
      }
    }
    return { ok: true, bookings };
  };

  const commitUrbanBookings = (bookings: BookingItem[]) => {
    for (const b of bookings) {
      if (b.kind === "plat") pushInterval(timeline.platforms, b.key, { start: b.start, end: b.end, trainsetId: b.trainsetId });
      else if (b.kind === "edge") pushInterval(timeline.edges, b.key, { start: b.start, end: b.end, dir: b.dir });
      else pushInterval(timeline.crossings, b.key, { start: b.start, end: b.end });
    }
  };

  const buildUrbanLeg = (args: {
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
    prevArrSec?: number;
    tailLayoverSec?: number;
    maxShiftSteps?: number;
    shiftStepSec?: number;
    dryRun?: boolean;
  }): { leg: TrainSchedule; bookings: BookingItem[]; shiftSec: number } | null => {
    const { seqNodes } = args;
    if (seqNodes.length < 2) return null;
    const legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>> = [];
    const baseStops: TrainStop[] = [];
    let cur = args.departSec;
    for (let i = 0; i < seqNodes.length; i++) {
      const nd = seqNodes[i];
      const isEnd = i === 0 || i === seqNodes.length - 1;
      if (i > 0) {
        const p = getCachedPath(seqNodes[i - 1].id, nd.id);
        if (!p || p.length === 0) return null;
        legPaths.push(p);
        cur += getLegSec(seqNodes[i - 1].id, nd.id, args.trainClass);
      }
      const arr = cur;
      const dwell = args.isDeadhead ? (isEnd ? 20 : 0) : isEnd ? 30 : 28;
      const dep = arr + dwell;
      cur = dep;
      baseStops.push({
        nodeId: nd.id,
        arrivalSec: arr,
        departureSec: dep,
        pass: false,
        platform: nd.platformNumber ?? 1,
      });
    }

    const maxSteps = args.maxShiftSteps ?? 10;
    const stepSec = args.shiftStepSec ?? 45;
    for (let stIdx = 0; stIdx <= maxSteps; stIdx++) {
      const shift = stIdx * stepSec;
      const lastArr = baseStops[baseStops.length - 1].arrivalSec + shift;
      if (lastArr > endSec - 60) return null;
      const check = evalUrbanBooking(
        baseStops,
        legPaths,
        shift,
        args.trainsetId,
        args.prevArrSec,
        args.tailLayoverSec ?? 0,
      );
      if (!check.ok) continue;
      const shiftedStops = baseStops.map((s) => ({
        ...s,
        arrivalSec: s.arrivalSec + shift,
        departureSec: s.departureSec + shift,
      }));
      const leg: TrainSchedule = {
        id: args.id,
        number: args.number,
        name: args.name,
        trainClass: args.trainClass,
        direction: args.direction,
        cars: args.cars,
        capacity: args.isDeadhead ? 0 : args.cars * 145,
        trainsetId: args.trainsetId,
        dutyNumber: args.dutyNumber,
        dutyOrder: args.dutyOrder,
        originDepotNodeId: args.originDepotNodeId,
        returnDepotNodeId: args.returnDepotNodeId,
        isDeadhead: args.isDeadhead,
        stops: shiftedStops,
      };
      if (!args.dryRun) {
        commitUrbanBookings(check.bookings);
      }
      return { leg, bookings: check.bookings, shiftSec: shift };
    }
    return null;
  };

  interface FleetUnit {
    setId: string;
    dutyNumber: string;
    home: "west" | "east";
    slotNode: TrackNode;
    state: "in_depot" | "at_west" | "at_east" | "returned";
    readySec: number;
    currentNode: TrackNode | null;
    order: number;
    depotCycle: number;
    trips: TrainSchedule[];
  }

  const fleet: FleetUnit[] = [];
  let setSeq = 1;
  // 大都市圏の途中中線折返し駅（2面3線）が存在し車庫スロットに余裕がある場合は、通常区間普通用に各端 1 スロットを確保
  const urbanMidTurnbacks: Array<{ idx: number; group: (typeof mainGroups)[number]; midNode: TrackNode }> = [];
  for (let gi = 2; gi <= mainGroups.length - 3; gi++) {
    const members = getGroupNodes(mainGroups[gi]).filter((m) => !dedicatedBranchPlatIds.has(m.id));
    if (members.length === 3) {
      urbanMidTurnbacks.push({ idx: gi, group: mainGroups[gi], midNode: members[1] });
    }
  }
  const reservedMidWestSlot =
    urbanMidTurnbacks.length >= 1 && westSlots.length >= 10 ? westSlots[westSlots.length - 1] : null;
  const reservedMidEastSlot =
    urbanMidTurnbacks.length >= 2 && eastSlots.length >= 10 ? eastSlots[eastSlots.length - 1] : null;
  for (const slot of westSlots) {
    if (reservedMidWestSlot && slot.id === reservedMidWestSlot.id) continue;
    const id = `F${String(setSeq).padStart(2, "0")}`;
    fleet.push({
      setId: id,
      dutyNumber: `${String(setSeq).padStart(2, "0")}運用`,
      home: "west",
      slotNode: slot,
      state: "in_depot",
      readySec: 0,
      currentNode: null,
      order: 1,
      depotCycle: 1,
      trips: [],
    });
    setSeq++;
  }
  for (const slot of eastSlots) {
    if (reservedMidEastSlot && slot.id === reservedMidEastSlot.id) continue;
    const id = `F${String(setSeq).padStart(2, "0")}`;
    fleet.push({
      setId: id,
      dutyNumber: `${String(setSeq).padStart(2, "0")}運用`,
      home: "east",
      slotNode: slot,
      state: "in_depot",
      readySec: 0,
      currentNode: null,
      order: 1,
      depotCycle: 1,
      trips: [],
    });
    setSeq++;
  }

  // 発車イベント列を 05:00〜22:15 の範囲で生成（日中 8〜10 分、ラッシュ 5〜6 分間隔）
  const daytimeHw = Math.max(360, Math.round((options?.daytimeHeadwayMin ?? 8) * 60));
  const rushHw = Math.max(300, Math.round((options?.rushHeadwayMin ?? 6) * 60));
  interface DispatchEvent {
    timeSec: number;
    dir: "outbound" | "inbound";
    headwaySec: number;
  }
  const events: DispatchEvent[] = [];
  for (let t = 5 * 3600; t <= 22 * 3600 + 15 * 60; ) {
    const h = t / 3600;
    const isRush = (h >= 7 && h < 9.5) || (h >= 17 && h < 20);
    const hw = isRush ? rushHw : h >= 9.5 && h < 17 ? daytimeHw : 1080;
    events.push({ timeSec: t, dir: "outbound", headwaySec: hw });
    events.push({ timeSec: t + Math.round(hw * 0.5), dir: "inbound", headwaySec: hw });
    t += hw;
  }
  events.sort((a, b) => a.timeSec - b.timeSec);

  let outNumSeq = 1;
  let inNumSeq = 1;
  let dhNumSeq = 1;
  let westPlatRot = 0;
  let eastPlatRot = 0;

  // 指定番線に unit 到着後（readySec 以降）に他編成の予約が入っている最初時刻を返す
  const getNextOtherBookingOnPlatform = (node: TrackNode, afterSec: number, selfSetId: string): number => {
    const key = `${getNodeGroupId(graph, node.id)}:${node.platformNumber ?? 1}`;
    const list = timeline.platforms.get(key);
    if (!list) return Number.POSITIVE_INFINITY;
    let earliest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < list.length; i++) {
      const iv = list[i];
      if (iv.trainsetId === selfSetId) continue;
      if (iv.start >= afterSec - 10 && iv.start < earliest) {
        earliest = iv.start;
      }
    }
    return earliest;
  };

  // 日中閑散期等でホームに余剰待機する自車庫側編成を途中入庫し、ホーム詰まり・再出庫不能を防ぐ
  const tryMiddayReturnToDepot = (unit: FleetUnit): boolean => {
    if (!unit.currentNode) return false;
    const atHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (!atHome) return false;
    const dhInRes = buildUrbanLeg({
      id: `tr-${unit.setId}-dhin-${unit.depotCycle}`,
      number: `回${800 + dhNumSeq * 2 + (unit.home === "west" ? 0 : 1)}M`,
      name: `${(unit.home === "west" ? westGroup : eastGroup).name}→${(unit.home === "west" ? westDepot : eastDepot)?.name ?? "車庫"} 入庫回送`,
      trainClass: "deadhead",
      direction: unit.home === "west" ? "inbound" : "outbound",
      seqNodes: [unit.currentNode, unit.slotNode],
      departSec: unit.readySec + 90,
      cars: 6,
      trainsetId: unit.setId,
      dutyNumber: unit.dutyNumber,
      dutyOrder: unit.order,
      originDepotNodeId: unit.slotNode.id,
      returnDepotNodeId: unit.slotNode.id,
      isDeadhead: true,
      prevArrSec: unit.readySec,
      maxShiftSteps: 12,
      shiftStepSec: 30,
    });
    if (!dhInRes) return false;
    dhNumSeq++;
    unit.trips.push(dhInRes.leg);
    unit.order++;
    unit.state = "in_depot";
    unit.currentNode = null;
    unit.readySec = dhInRes.leg.stops[dhInRes.leg.stops.length - 1].arrivalSec + 300;
    unit.depotCycle++;
    return true;
  };

  const pickBestEndPlatform = (
    cands: TrackNode[],
    rotIdx: number,
    builder: (endPlat: TrackNode) => ReturnType<typeof buildUrbanLeg>,
  ): { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null => {
    let best: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
    for (let k = 0; k < cands.length; k++) {
      const plat = cands[(rotIdx + k) % cands.length];
      const trial = builder(plat);
      if (!trial) continue;
      if (!best || trial.shiftSec < best.res.shiftSec) {
        best = { res: trial, plat };
        if (trial.shiftSec === 0) break;
      }
    }
    return best;
  };

  for (const ev of events) {
    const isOut = ev.dir === "outbound";
    const neededState = isOut ? "at_west" : "at_east";
    const homeSide: "west" | "east" = isOut ? "west" : "east";
    const startPlats = isOut ? usableWestPlats : usableEastPlats;
    const endPlats = isOut ? usableEastPlats : usableWestPlats;

    // 0) すでにホーム上で長時間余剰待機している自車庫側編成があれば途中入庫してホームを解放する
    const allReadyHere = fleet
      .filter((u) => u.state === neededState && u.readySec <= ev.timeSec - 210 && u.currentNode)
      .sort((a, b) => a.readySec - b.readySec);
    if (allReadyHere.length >= Math.max(2, startPlats.length)) {
      for (const surplus of allReadyHere) {
        if (surplus.home !== homeSide) continue;
        const nextOther = getNextOtherBookingOnPlatform(surplus.currentNode!, surplus.readySec, surplus.setId);
        if (ev.timeSec - surplus.readySec >= 420 || nextOther <= ev.timeSec + 180) {
          tryMiddayReturnToDepot(surplus);
        }
      }
    }

    // 1) 待機中編成を優先度順（他編成の次到着が迫っている編成 → 待機時間が長い編成）で全候補試行し、1編成詰まりによるデッドロックを防止
    const readyCandidates = fleet
      .filter((u) => u.state === neededState && u.readySec <= ev.timeSec - 210 && u.currentNode)
      .map((u) => ({
        unit: u,
        nextOther: getNextOtherBookingOnPlatform(u.currentNode!, u.readySec, u.setId),
      }))
      .sort((a, b) => {
        const aUrgent = a.nextOther <= ev.timeSec + 600 ? 0 : 1;
        const bUrgent = b.nextOther <= ev.timeSec + 600 ? 0 : 1;
        if (aUrgent !== bUrgent) return aUrgent - bUrgent;
        return a.unit.readySec - b.unit.readySec;
      });

    let dispatched = false;
    const tryDispatchUnit = (candidate: FleetUnit, targetDepSec: number): boolean => {
      const startNode = candidate.currentNode!;
      const minTurnSec = candidate.trips.length === 1 ? 120 : 210;
      const departTarget = Math.max(targetDepSec, candidate.readySec + minTurnSec);
      const nextOther = getNextOtherBookingOnPlatform(startNode, candidate.readySec, candidate.setId);
      // すでに同一ホームへ後続他編成が割り当て済みの時刻を超過している場合は、割り込み前時刻で発車を試みる
      const effectiveDep =
        departTarget >= nextOther - 60 && candidate.readySec + minTurnSec < nextOther - 60
          ? candidate.readySec + minTurnSec
          : departTarget;
      const endRot = isOut ? eastPlatRot : westPlatRot;
      const layoverReserve = Math.max(300, Math.min(600, Math.round(ev.headwaySec * 0.9)));
      const picked = pickBestEndPlatform(endPlats, endRot, (endPlat) =>
        buildUrbanLeg({
          id: `tr-${candidate.setId}-${isOut ? "o" : "i"}-${candidate.order}`,
          number: isOut ? `${1000 + outNumSeq * 2 - 1}M` : `${1000 + inNumSeq * 2}M`,
          name: `普通 ${isOut ? "下り" : "上り"}（${candidate.dutyNumber}）`,
          trainClass: "local",
          direction: ev.dir,
          seqNodes: isOut ? [startNode, ...midOutNodes, endPlat] : [startNode, ...midInNodes, endPlat],
          departSec: effectiveDep,
          cars: 6,
          trainsetId: candidate.setId,
          dutyNumber: candidate.dutyNumber,
          dutyOrder: candidate.order,
          originDepotNodeId: candidate.slotNode.id,
          returnDepotNodeId: candidate.slotNode.id,
          prevArrSec: candidate.readySec,
          tailLayoverSec: layoverReserve,
          maxShiftSteps: 12,
          shiftStepSec: 45,
          dryRun: true,
        }),
      );
      if (!picked) return false;
      if (isOut) eastPlatRot++;
      else westPlatRot++;
      commitUrbanBookings(picked.res.bookings);
      if (isOut) outNumSeq++;
      else inNumSeq++;
      candidate.trips.push(picked.res.leg);
      candidate.order++;
      candidate.state = isOut ? "at_east" : "at_west";
      candidate.currentNode = picked.plat;
      candidate.readySec = picked.res.leg.stops[picked.res.leg.stops.length - 1].arrivalSec;
      return true;
    };

    for (const item of readyCandidates) {
      if (tryDispatchUnit(item.unit, ev.timeSec)) {
        dispatched = true;
        break;
      }
      // 発車不能かつ自車庫側なら即座に途中入庫を試みてホームを開放
      if (item.unit.home === homeSide && item.nextOther <= ev.timeSec + 60) {
        tryMiddayReturnToDepot(item.unit);
      }
    }

    // 2) 待機中編成で発車できなければ、車庫待機中（再出庫含む）の新規編成を出庫回送して充当
    if (!dispatched) {
      const freshCandidates = fleet
        .filter((u) => u.state === "in_depot" && u.home === homeSide && u.readySec <= ev.timeSec - 240)
        .sort((a, b) => a.trips.length - b.trips.length);
      for (const fresh of freshCandidates) {
        const rot = isOut ? westPlatRot++ : eastPlatRot++;
        let pulledOut = false;
        for (let k = 0; k < startPlats.length; k++) {
          const startPlat = startPlats[(rot + k) % startPlats.length];
          const dhRunSec = getLegSec(fresh.slotNode.id, startPlat.id, "deadhead");
          const dhDep = Math.max(TIMETABLE_MIN_SEC, fresh.readySec, ev.timeSec - dhRunSec - 180);
          const dhRes = buildUrbanLeg({
            id: `tr-${fresh.setId}-dhout-${fresh.depotCycle}`,
            number: `回${800 + dhNumSeq * 2 + (isOut ? 1 : 0)}M`,
            name: `${(isOut ? westDepot : eastDepot)?.name ?? "車庫"}→${(isOut ? westGroup : eastGroup).name} 出庫回送`,
            trainClass: "deadhead",
            direction: ev.dir,
            seqNodes: [fresh.slotNode, startPlat],
            departSec: dhDep,
            cars: 6,
            trainsetId: fresh.setId,
            dutyNumber: fresh.dutyNumber,
            dutyOrder: fresh.order,
            originDepotNodeId: fresh.slotNode.id,
            returnDepotNodeId: fresh.slotNode.id,
            isDeadhead: true,
            tailLayoverSec: 210,
            maxShiftSteps: 10,
            shiftStepSec: 30,
          });
          if (dhRes) {
            dhNumSeq++;
            fresh.trips.push(dhRes.leg);
            fresh.order++;
            fresh.state = neededState;
            fresh.currentNode = startPlat;
            fresh.readySec = dhRes.leg.stops[dhRes.leg.stops.length - 1].arrivalSec;
            pulledOut = true;
            break;
          }
        }
        if (pulledOut && tryDispatchUnit(fresh, ev.timeSec)) {
          dispatched = true;
          break;
        }
      }
    }
  }

  // 3) 終電後の帰庫処理: 相手側ターミナルにいる編成はホーム側へ1本戻してから全編成を入庫回送
  const activeUnits = fleet
    .filter((u) => u.state !== "in_depot" && u.state !== "returned" && u.currentNode)
    .sort((a, b) => a.readySec - b.readySec);
  for (const unit of activeUnits) {
    if (!unit.currentNode) continue;
    const atHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (!atHome) {
      const returnIsOut = unit.home === "east";
      const targetPlats = returnIsOut ? usableEastPlats : usableWestPlats;
      const rot = returnIsOut ? eastPlatRot++ : westPlatRot++;
      const backPicked = pickBestEndPlatform(targetPlats, rot, (endPlat) =>
        buildUrbanLeg({
          id: `tr-${unit.setId}-ret-${unit.order}`,
          number: returnIsOut ? `${1000 + outNumSeq * 2 - 1}M` : `${1000 + inNumSeq * 2}M`,
          name: `普通 ${returnIsOut ? "下り" : "上り"}（${unit.dutyNumber}）`,
          trainClass: "local",
          direction: returnIsOut ? "outbound" : "inbound",
          seqNodes: returnIsOut
            ? [unit.currentNode!, ...midOutNodes, endPlat]
            : [unit.currentNode!, ...midInNodes, endPlat],
          departSec: unit.readySec + 240,
          cars: 6,
          trainsetId: unit.setId,
          dutyNumber: unit.dutyNumber,
          dutyOrder: unit.order,
          originDepotNodeId: unit.slotNode.id,
          returnDepotNodeId: unit.slotNode.id,
          prevArrSec: unit.readySec,
          tailLayoverSec: 120,
          maxShiftSteps: 40,
          shiftStepSec: 45,
          dryRun: true,
        }),
      );
      if (backPicked) {
        commitUrbanBookings(backPicked.res.bookings);
        if (returnIsOut) outNumSeq++;
        else inNumSeq++;
        unit.trips.push(backPicked.res.leg);
        unit.order++;
        unit.state = unit.home === "west" ? "at_west" : "at_east";
        unit.currentNode = backPicked.plat;
        unit.readySec = backPicked.res.leg.stops[backPicked.res.leg.stops.length - 1].arrivalSec;
      }
    }

    const nowAtHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (nowAtHome && unit.currentNode) {
      const dhInRes = buildUrbanLeg({
        id: `tr-${unit.setId}-dhin-${unit.depotCycle}`,
        number: `回${800 + dhNumSeq * 2 + (unit.home === "west" ? 0 : 1)}M`,
        name: `${(unit.home === "west" ? westGroup : eastGroup).name}→${(unit.home === "west" ? westDepot : eastDepot)?.name ?? "車庫"} 入庫回送`,
        trainClass: "deadhead",
        direction: unit.home === "west" ? "inbound" : "outbound",
        seqNodes: [unit.currentNode, unit.slotNode],
        departSec: unit.readySec + 90,
        cars: 6,
        trainsetId: unit.setId,
        dutyNumber: unit.dutyNumber,
        dutyOrder: unit.order,
        originDepotNodeId: unit.slotNode.id,
        returnDepotNodeId: unit.slotNode.id,
        isDeadhead: true,
        prevArrSec: unit.readySec,
        maxShiftSteps: 40,
        shiftStepSec: 45,
      });
      if (dhInRes) {
        dhNumSeq++;
        unit.trips.push(dhInRes.leg);
        unit.order++;
        unit.state = "returned";
      }
    }
  }

  const trains: TrainSchedule[] = [];
  for (const unit of fleet) {
    // 完全に出庫→帰庫（または営業完了）した編成を登録
    if (unit.trips.length >= 2) {
      for (const tr of unit.trips) trains.push(tr);
    }
  }

  // 3.5) 大都市圏の途中中線折返し駅（2面3線）を通常運行でも活用する区間普通シャトル
  const unusedWestSlots = [
    ...(reservedMidWestSlot ? [reservedMidWestSlot] : []),
    ...fleet.filter((u) => u.home === "west" && u.trips.length === 0).map((u) => u.slotNode),
  ];
  const unusedEastSlots = [
    ...(reservedMidEastSlot ? [reservedMidEastSlot] : []),
    ...fleet.filter((u) => u.home === "east" && u.trips.length === 0).map((u) => u.slotNode),
  ];
  for (let mIdx = 0; mIdx < Math.min(2, urbanMidTurnbacks.length); mIdx++) {
    const tb = urbanMidTurnbacks[mIdx];
    const fromWest = mIdx === 0;
    const slotNode = fromWest ? unusedWestSlots.shift() : unusedEastSlots.shift();
    const termGroup = fromWest ? westGroup : eastGroup;
    const termPlats = fromWest ? usableWestPlats : usableEastPlats;
    const homeDepot = fromWest ? westDepot : eastDepot;
    if (!slotNode || termPlats.length === 0 || !homeDepot) continue;

    const midSetId = `FM${mIdx + 1}`;
    const midDutyNumber = `区${mIdx + 1}運用`;

    const seqToMid = (startPlat: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [startPlat];
      if (fromWest) {
        for (let i = 1; i < tb.idx; i++) {
          const p = pickMainPlatform(mainGroups[i], "outbound");
          if (p) seq.push(p);
        }
      } else {
        for (let i = mainGroups.length - 2; i > tb.idx; i--) {
          const p = pickMainPlatform(mainGroups[i], "inbound");
          if (p) seq.push(p);
        }
      }
      seq.push(tb.midNode);
      return seq;
    };
    const seqFromMid = (endPlat: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [tb.midNode];
      if (fromWest) {
        for (let i = tb.idx - 1; i >= 1; i--) {
          const p = pickMainPlatform(mainGroups[i], "inbound");
          if (p) seq.push(p);
        }
      } else {
        for (let i = tb.idx + 1; i < mainGroups.length - 1; i++) {
          const p = pickMainPlatform(mainGroups[i], "outbound");
          if (p) seq.push(p);
        }
      }
      seq.push(endPlat);
      return seq;
    };

    let order = 1;
    const midTrips: TrainSchedule[] = [];
    let dhPicked: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
    for (let pi = 0; pi < termPlats.length; pi++) {
      const candPlat = termPlats[(mIdx + pi) % termPlats.length];
      const trial = buildUrbanLeg({
        id: `tr-${midSetId}-dhout`,
        number: `回${880 + mIdx * 10 + (fromWest ? 1 : 2)}M`,
        name: `${homeDepot.name}→${termGroup.name} 出庫回送`,
        trainClass: "deadhead",
        direction: fromWest ? "outbound" : "inbound",
        seqNodes: [slotNode, candPlat],
        departSec: 6 * 3600 + 25 * 60 + mIdx * 18 * 60,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        tailLayoverSec: 180,
        maxShiftSteps: 24,
        shiftStepSec: 45,
        dryRun: true,
      });
      if (trial) {
        dhPicked = { res: trial, plat: candPlat };
        break;
      }
    }
    if (!dhPicked) continue;
    commitUrbanBookings(dhPicked.res.bookings);
    order++;
    midTrips.push(dhPicked.res.leg);
    let curPlat = dhPicked.plat;
    let prevArr = dhPicked.res.leg.stops[dhPicked.res.leg.stops.length - 1].arrivalSec;
    let completed = 0;

    // ターミナルホームを長時間塞がないよう、短い折返し時分（3〜4分）で連続往復する
    const maxCycles = 4;
    for (let cy = 0; cy < maxCycles; cy++) {
      const goDep = prevArr + 180;
      if (goDep > 20 * 3600) break;
      const goRes = buildUrbanLeg({
        id: `tr-${midSetId}-go-${cy + 1}`,
        number: `${4100 + mIdx * 100 + cy * 4 + (fromWest ? 1 : 2)}M`,
        name: `区間普通 ${termGroup.name}→${tb.group.name}（中線折返し）`,
        trainClass: "local",
        direction: fromWest ? "outbound" : "inbound",
        seqNodes: seqToMid(curPlat),
        departSec: goDep,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        prevArrSec: prevArr,
        tailLayoverSec: 240,
        maxShiftSteps: 20,
        shiftStepSec: 45,
        dryRun: true,
      });
      if (!goRes) break;
      const goArr = goRes.leg.stops[goRes.leg.stops.length - 1].arrivalSec;

      let retPicked: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
      for (let pi = 0; pi < termPlats.length; pi++) {
        const candPlat = termPlats[(cy + pi) % termPlats.length];
        const trial = buildUrbanLeg({
          id: `tr-${midSetId}-ret-${cy + 1}`,
          number: `${4100 + mIdx * 100 + cy * 4 + (fromWest ? 2 : 1)}M`,
          name: `区間普通 ${tb.group.name}→${termGroup.name}（中線始発）`,
          trainClass: "local",
          direction: fromWest ? "inbound" : "outbound",
          seqNodes: seqFromMid(candPlat),
          departSec: goArr + 210,
          cars: 6,
          trainsetId: midSetId,
          dutyNumber: midDutyNumber,
          dutyOrder: order + 1,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          prevArrSec: goArr,
          tailLayoverSec: 240,
          maxShiftSteps: 20,
          shiftStepSec: 45,
          dryRun: true,
        });
        if (trial) {
          retPicked = { res: trial, plat: candPlat };
          break;
        }
      }
      if (!retPicked) break;
      commitUrbanBookings(goRes.bookings);
      commitUrbanBookings(retPicked.res.bookings);
      order += 2;
      midTrips.push(goRes.leg);
      midTrips.push(retPicked.res.leg);
      prevArr = retPicked.res.leg.stops[retPicked.res.leg.stops.length - 1].arrivalSec;
      curPlat = retPicked.plat;
      completed++;
    }

    if (completed > 0) {
      const dhIn = buildUrbanLeg({
        id: `tr-${midSetId}-dhin`,
        number: `回${880 + mIdx * 10 + (fromWest ? 2 : 1)}M`,
        name: `${termGroup.name}→${homeDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: fromWest ? "inbound" : "outbound",
        seqNodes: [curPlat, slotNode],
        departSec: prevArr + 120,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrSec: prevArr,
        maxShiftSteps: 24,
        shiftStepSec: 45,
      });
      if (dhIn) {
        midTrips.push(dhIn.leg);
        for (const tr of midTrips) trains.push(tr);
      }
    }
  }

  // 4) 支線シャトル（複数駅支線チェーンをすべてカバー）
  const branchChains = detectBranchChains(graph, mainGroups, branchGroups, getCachedPath);
  let brIdx = 1;
  for (const chain of branchChains) {
    const { hubGroup, hubPort, chainGroups, chainNodes } = chain;
    const endGroup = chainGroups[chainGroups.length - 1];
    const inSeq = [...chainNodes].reverse().concat([hubPort]);
    const outSeq = [hubPort, ...chainNodes];
    const setId = `FB${brIdx}`;
    const dutyNumber = `支${brIdx}運用`;
    let order = 1;
    let cursorSec = 5 * 3600 + 20 * 60;
    let tripIdx = 1;
    while (cursorSec <= 23 * 3600 + 15 * 60) {
      const inRes = buildUrbanLeg({
        id: `tr-${setId}-in-${tripIdx}`,
        number: `${5000 + brIdx * 200 + tripIdx * 2}M`,
        name: `支線普通（${endGroup.name}→${hubGroup.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: inSeq,
        departSec: cursorSec,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order,
        tailLayoverSec: 220,
        maxShiftSteps: 6,
        shiftStepSec: 45,
      });
      if (!inRes) break;
      order++;
      trains.push(inRes.leg);
      const inArr = inRes.leg.stops[inRes.leg.stops.length - 1].arrivalSec;

      const outRes = buildUrbanLeg({
        id: `tr-${setId}-out-${tripIdx}`,
        number: `${5000 + brIdx * 200 + tripIdx * 2 - 1}M`,
        name: `支線普通（${hubGroup.name}→${endGroup.name}）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: outSeq,
        departSec: inArr + 210,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order,
        prevArrSec: inArr,
        maxShiftSteps: 6,
        shiftStepSec: 45,
      });
      if (!outRes) break;
      order++;
      trains.push(outRes.leg);
      const outArr = outRes.leg.stops[outRes.leg.stops.length - 1].arrivalSec;
      cursorSec = Math.max(outArr + 240, cursorSec + 1800);
      tripIdx++;
    }
    brIdx++;
  }

  // 列車番号の一意化
  const usedNum = new Set<string>();
  trains.forEach((tr, idx) => {
    let num = tr.number;
    if (usedNum.has(num)) {
      const prefix = tr.isDeadhead ? "回" : "";
      const base = tr.isDeadhead ? 8000 : 2000;
      num = `${prefix}${base + idx * 2 + (tr.direction === "outbound" ? 1 : 2)}M`;
    }
    usedNum.add(num);
    tr.number = num;
  });

  // 残存する致命競合があれば運用連鎖シフトで完全解消
  for (let iter = 0; iter < 30; iter++) {
    const fatals = detectNetworkConflicts(graph, { startSec: TIMETABLE_MIN_SEC, endSec, trains }).filter(
      (c) => c.severity === "fatal" && c.trainIds.length >= 2,
    );
    if (fatals.length === 0) break;
    const cf = fatals[0];
    const tA = trains.find((t) => t.id === cf.trainIds[0]);
    const tB = trains.find((t) => t.id === cf.trainIds[1]);
    if (!tA || !tB) break;
    const victim = (tB.stops[0]?.departureSec ?? 0) >= (tA.stops[0]?.departureSec ?? 0) ? tB : tA;
    const victimOrder = victim.dutyOrder ?? 0;
    const shiftSetId = victim.trainsetId;
    for (const tr of trains) {
      if (
        tr.id === victim.id ||
        (shiftSetId && tr.trainsetId === shiftSetId && (tr.dutyOrder ?? 0) >= victimOrder)
      ) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + 60,
          departureSec: s.departureSec + 60,
        }));
      }
    }
  }

  trains.sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
  const startSec = Math.max(TIMETABLE_MIN_SEC, (trains[0]?.stops[0]?.departureSec ?? 5 * 3600) - 120);
  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}
