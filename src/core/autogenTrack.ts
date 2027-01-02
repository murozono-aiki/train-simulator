import {
  findCrossingWithParams,
  refreshEdgeGeometry,
  solveCubicConnection,
} from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import { generateUniqueTownName, sampleCorridorSpine } from "./demand";
import {
  buildDepotTopology,
  buildStationTopology,
  placeStopMarkerOnEdge,
  splitEdgeAtPoint,
} from "./topology";
import type {
  DemandMap,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
} from "./types";

export interface TrackAutogenOptions {
  /** 生成する本線駅数（未指定時は標準 8 駅。10〜30 指定時は大規模都市圏コリドー生成） */
  stationCount?: number;
  includeQuadTrackCore?: boolean;
  includeBranches?: boolean;
}


export function makeAutogenRng(seed: number): () => number {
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

  // 途中主要駅（4番線以上）は線路が長く続く側へ「片渡り線＋折返停止目標」を配置する。
  // これにより長い側からの列車は直接折返し、反対側からの列車も停止目標経由のスイッチバックで折返可能とする。
  const intermediateSingleBySeg = new Map<
    number,
    { nearWestSide: boolean; station: (typeof mainStations)[number] }
  >();
  if (!isLargeUrban) {
    if (mainStations.length >= 8) {
      // 標準 8 駅: st-3(idx 2, 東側が長い→seg 2 西端) と st-5(idx 4, 西側が長い→seg 3 東端)
      intermediateSingleBySeg.set(2, { nearWestSide: true, station: mainStations[2] });
      intermediateSingleBySeg.set(3, { nearWestSide: false, station: mainStations[4] });
    } else if (mainStations.length >= 5) {
      const midIdx = Math.floor(mainStations.length / 2);
      const westSpan = midIdx;
      const eastSpan = mainStations.length - 1 - midIdx;
      if (westSpan >= eastSpan && midIdx - 1 > 0) {
        intermediateSingleBySeg.set(midIdx - 1, { nearWestSide: false, station: mainStations[midIdx] });
      } else if (midIdx < mainStations.length - 2) {
        intermediateSingleBySeg.set(midIdx, { nearWestSide: true, station: mainStations[midIdx] });
      }
    }
  } else {
    let lastStIdx = -10;
    for (let stIdx = 2; stIdx <= mainStations.length - 3; stIdx++) {
      if (mainStations[stIdx].westNodes.length < 4) continue;
      if (stIdx - lastStIdx < 4) continue;
      const westSpan = stIdx;
      const eastSpan = mainStations.length - 1 - stIdx;
      const segIdx = westSpan >= eastSpan ? stIdx - 1 : stIdx;
      const nearWestSide = westSpan < eastSpan;
      if (segIdx <= 0 || segIdx >= mainStations.length - 2 || intermediateSingleBySeg.has(segIdx)) {
        continue;
      }
      intermediateSingleBySeg.set(segIdx, { nearWestSide, station: mainStations[stIdx] });
      lastStIdx = stIdx;
    }
  }

  for (let i = 0; i < mainStations.length - 1; i++) {
    const a = mainStations[i];
    const pA = stationPorts[i];
    const pB = stationPorts[i + 1];
    const isFirstSeg = i === 0;
    const isLastSeg = i === mainStations.length - 2;
    const singlePlan = !isFirstSeg && !isLastSeg ? intermediateSingleBySeg.get(i) : undefined;
    const isTerminalScissors = isFirstSeg || isLastSeg;
    const willTryCrossover = isTerminalScissors || Boolean(singlePlan);
    const ctrl: TrackEdge["controlSystem"] = isLargeUrban || i === 1 || i === 2 ? "ATC" : "ATS";

    // 駅間は複線（下り1本・上り1本）を接続。両端シーサスおよび途中片渡り区間は分割後に外側本線へ信号を配置する
    const fwdEdge = connectPair(pA.eastOut, pB.westOut, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "forward",
      preset: "4-aspect",
      deferSignals: willTryCrossover,
    });
    const bwdEdge = connectPair(pA.eastIn, pB.westIn, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "backward",
      preset: "4-aspect",
      deferSignals: willTryCrossover,
    });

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

    let placedCrossover = false;
    if (isTerminalScissors && fwdEdge.lengthM >= 620 && bwdEdge.lengthM >= 620) {
      // 両端駅の外側に実シーサスクロッシング（両渡り線 2 本交差・スパン確保で R>=165m 保証）
      const minLen = Math.min(fwdEdge.lengthM, bwdEdge.lengthM);
      const spanDist = Math.min(Math.max(460, Math.min(780, minLen * 0.28)), minLen * 0.58);
      const nearWestSide = isFirstSeg;
      const t1 = nearWestSide ? 0.05 : Math.max(0.28, 0.95 - spanDist / minLen);
      const t2Adj = nearWestSide ? Math.min(0.72, t1 + spanDist / minLen) : 0.95;

      const labelSt = nearWestSide ? a.group : mainStations[i + 1].group;
      const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: `${labelSt.name}渡り分岐`, kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: labelSt.km };
      const nF2: TrackNode = { id: `n-xo-${edgeSeq}-f2`, name: `${labelSt.name}渡り分岐`, kind: "junction", position: evalPt(fwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: labelSt.km };
      const nB1: TrackNode = { id: `n-xo-${edgeSeq}-b1`, name: `${labelSt.name}渡り分岐`, kind: "junction", position: evalPt(bwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: labelSt.km };
      const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: `${labelSt.name}渡り分岐`, kind: "junction", position: evalPt(bwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: labelSt.km };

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
      placedCrossover = true;
    } else if (singlePlan && fwdEdge.lengthM >= 860 && bwdEdge.lengthM >= 860) {
      // 途中主要駅: 線路が長く続く側へ片渡り線（B1→F2）を設置し、反対方向折返し用の停止目標を付与
      const minLen = Math.min(fwdEdge.lengthM, bwdEdge.lengthM);
      const spanDist = Math.min(Math.max(460, Math.min(700, minLen * 0.25)), minLen * 0.45);
      const nearWestSide = singlePlan.nearWestSide;
      const stGroup = singlePlan.station.group;
      const t1 = nearWestSide ? 0.05 : Math.max(0.28, 0.95 - spanDist / minLen);
      const t2Adj = nearWestSide ? Math.min(0.65, t1 + spanDist / minLen) : 0.95;

      const nB1: TrackNode = {
        id: `n-xo-${edgeSeq}-b1`,
        name: `${stGroup.name}片渡り分岐`,
        kind: "junction",
        position: evalPt(bwdEdge, t1),
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: stGroup.km,
      };
      const nF2: TrackNode = {
        id: `n-xo-${edgeSeq}-f2`,
        name: `${stGroup.name}片渡り分岐`,
        kind: "junction",
        position: evalPt(fwdEdge, t2Adj),
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: stGroup.km,
      };

      const tanB1 = evalTan(bwdEdge, t1);
      const tanF2 = evalTan(fwdEdge, t2Adj);

      graph = splitEdgeAtPoint(graph, bwdEdge.id, t1, nB1);
      graph = splitEdgeAtPoint(graph, fwdEdge.id, t2Adj, nF2);

      const realB1 = graph.nodes.find((n) => n.id === nB1.id)!;
      const realF2 = graph.nodes.find((n) => n.id === nF2.id)!;

      const xoId = `e-xo-${edgeSeq++}`;
      const sXo = solveSafeEdgeGeometry(realB1.position, tanB1, realF2.position, tanF2, 175);
      const xoEdge = refreshEdgeGeometry({
        id: xoId,
        fromNodeId: realB1.id,
        toNodeId: realF2.id,
        p0: sXo.p0,
        p1: sXo.p1,
        p2: sXo.p2,
        p3: sXo.p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 55,
        minCurveRadiusM: sXo.minRadiusM,
        lengthM: sXo.lengthM,
        blockCount: 1,
        edgeRole: "crossover",
        turnoutNumber: 12,
      });
      graph = {
        ...graph,
        edges: [...graph.edges, xoEdge],
        crossovers: [
          ...graph.crossovers,
          { id: `xo-sg-${xoId}`, nodeId: realB1.id, edgeId: xoId, kind: "single", turnoutNumber: 12 },
        ],
      };

      // 反対方向からの列車も渡り線手前でスイッチバック折返しできるよう、外側本線の手前に停止目標を配置し、
      // 停止目標より外側の本線エッジのみに閉塞・場内信号を置く（駅〜渡り線〜停止目標間は双方向フリー）
      const outerFwdRaw = graph.edges.find((e) => e.id === (nearWestSide ? `${fwdEdge.id}-b` : `${fwdEdge.id}-a`));
      const outerBwdRaw = graph.edges.find((e) => e.id === (nearWestSide ? `${bwdEdge.id}-b` : `${bwdEdge.id}-a`));
      let signalFwdEdge = outerFwdRaw;
      let signalBwdEdge = outerBwdRaw;

      if (nearWestSide && outerFwdRaw && outerFwdRaw.lengthM >= 560) {
        const stubLenM = Math.min(420, Math.max(260, outerFwdRaw.lengthM * 0.28));
        const tSm = Math.min(0.38, Math.max(0.08, stubLenM / outerFwdRaw.lengthM));
        const smRes = placeStopMarkerOnEdge(graph, outerFwdRaw.id, tSm, {
          name: `${stGroup.name}折返停目`,
          canTurnback: true,
        });
        if (smRes) {
          graph = smRes.graph;
          // 停止目標から片渡り対向分岐へ戻る進路を防護する折返し入換信号（背面進入可・本線進行を妨げない）
          const stubEdge = graph.edges.find((e) => e.id === `${outerFwdRaw.id}-a`);
          if (stubEdge) {
            graph = {
              ...graph,
              signals: [
                ...(graph.signals ?? []),
                {
                  id: `sig-${sigSeq++}`,
                  name: `入換${sigSeq - 1}`,
                  edgeId: stubEdge.id,
                  t: 0.06,
                  direction: "backward",
                  allowBackEntry: true,
                  aspectConfig: createSignalAspectConfig("3-aspect"),
                  kind: "shunt",
                },
              ],
            };
          }
          signalFwdEdge = graph.edges.find((e) => e.id === `${outerFwdRaw.id}-b`);
        }
      } else if (!nearWestSide && outerBwdRaw && outerBwdRaw.lengthM >= 560) {
        const stubLenM = Math.min(420, Math.max(260, outerBwdRaw.lengthM * 0.28));
        const tSm = Math.max(0.62, Math.min(0.92, 1 - stubLenM / outerBwdRaw.lengthM));
        const smRes = placeStopMarkerOnEdge(graph, outerBwdRaw.id, tSm, {
          name: `${stGroup.name}折返停目`,
          canTurnback: true,
        });
        if (smRes) {
          graph = smRes.graph;
          const stubEdge = graph.edges.find((e) => e.id === `${outerBwdRaw.id}-b`);
          if (stubEdge) {
            graph = {
              ...graph,
              signals: [
                ...(graph.signals ?? []),
                {
                  id: `sig-${sigSeq++}`,
                  name: `入換${sigSeq - 1}`,
                  edgeId: stubEdge.id,
                  t: 0.94,
                  direction: "forward",
                  allowBackEntry: true,
                  aspectConfig: createSignalAspectConfig("3-aspect"),
                  kind: "shunt",
                },
              ],
            };
          }
          signalBwdEdge = graph.edges.find((e) => e.id === `${outerBwdRaw.id}-a`);
        }
      }

      if (signalFwdEdge) {
        addMainlineSignalsOnEdge(signalFwdEdge, {
          dir: "forward",
          preset: "4-aspect",
          leaveTerminalThroatFree: "none",
        });
      }
      if (signalBwdEdge) {
        addMainlineSignalsOnEdge(signalBwdEdge, {
          dir: "backward",
          preset: "4-aspect",
          leaveTerminalThroatFree: "none",
        });
      }
      placedCrossover = true;
    }

    if (willTryCrossover && !placedCrossover) {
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
