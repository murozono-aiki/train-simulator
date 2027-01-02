import {
  curvatureAt,
  findCrossingWithParams,
  offsetCubicBezier,
  orientTangentTowardChord,
  refreshEdgeGeometry,
  vecLength,
  vecNormalize,
} from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import type {
  Crossover,
  NetworkConflict,
  PlatformDeck,
  Point2D,
  RouteWaypoint,
  StationGroup,
  StationLayout,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TurnoutNumber,
} from "./types";

export const TRACK_SPACING_M = 64;
export const STATION_PLATFORM_LEN_M = 480;
export const DEPOT_STABLING_LEN_M = 460;

/**
 * 分岐器番数（#8/#10/#12/#16）に応じた側線制限速度 [km/h]。
 */
export function turnoutSpeedLimitKmh(turnoutNumber: TurnoutNumber): number {
  switch (turnoutNumber) {
    case 8:
      return 35;
    case 10:
      return 45;
    case 12:
      return 55;
    case 16:
      return 70;
  }
}

export function estimateTurnoutNumberForRadius(radiusM: number): TurnoutNumber {
  if (!Number.isFinite(radiusM) || radiusM >= 450) return 16;
  if (radiusM >= 290) return 12;
  if (radiusM >= 195) return 10;
  return 8;
}

export function layoutSpec(layout: StationLayout): {
  platforms: number;
  tracks: number;
  hasPassingSiding: boolean;
  label: string;
} {
  switch (layout) {
    case "1p1t":
      return { platforms: 1, tracks: 1, hasPassingSiding: false, label: "1面1線" };
    case "2p2t":
      return { platforms: 2, tracks: 2, hasPassingSiding: false, label: "2面2線（相対）" };
    case "1p2t":
      return { platforms: 1, tracks: 2, hasPassingSiding: false, label: "1面2線（島式）" };
    case "2p4t":
      return { platforms: 2, tracks: 4, hasPassingSiding: true, label: "2面4線（待避付）" };
    case "3p6t":
      return { platforms: 3, tracks: 6, hasPassingSiding: true, label: "3面6線（主要駅）" };
  }
}

export interface RouteVerificationResult {
  allowed: boolean;
  speedLimitKmh: number;
  reason: string;
  requiresManualPilot?: boolean;
}

export type CrossoverRequestDirection = "straight" | "up-to-down" | "down-to-up";

/**
 * 片渡り・両渡り（シーサスクロッシング）の進路照査・鎖錠判定。
 */
export function verifyCrossoverRoute(
  crossover: Crossover,
  requestedDirection: CrossoverRequestDirection,
  activeRoutes: CrossoverRequestDirection[] = [],
  allowFaultOverride = false,
): RouteVerificationResult {
  if (crossover.faulted) {
    if (allowFaultOverride) {
      return {
        allowed: true,
        speedLimitKmh: 25,
        reason:
          requestedDirection === "straight"
            ? "ポイント不転換のため定位確認のうえ徐行（25km/h）で通過"
            : "信号・ポイント故障のため手信号代用・徐行（25km/h）で通過",
        requiresManualPilot: true,
      };
    }
    return {
      allowed: false,
      speedLimitKmh: 0,
      reason: "ポイント不転換・故障により進路鎖錠不可",
    };
  }

  if (requestedDirection === "straight") {
    const crossingActive = activeRoutes.some((d) => d === "up-to-down" || d === "down-to-up");
    if (crossingActive) {
      return {
        allowed: false,
        speedLimitKmh: 0,
        reason: "渡り線競合進路が使用中のため定位開通不可",
      };
    }
    return {
      allowed: true,
      speedLimitKmh: 130,
      reason: "本線定位開通",
    };
  }

  if (crossover.kind === "single") {
    const allowedDir = crossover.allowedDirection ?? "up-to-down";
    if (requestedDirection !== allowedDir) {
      return {
        allowed: false,
        speedLimitKmh: 0,
        reason: `片渡り線のため逆方向（${requestedDirection}）は進路設定不可`,
      };
    }
  }

  if (activeRoutes.length > 0) {
    return {
      allowed: false,
      speedLimitKmh: 0,
      reason:
        crossover.kind === "scissors"
          ? "両渡り（シーサスクロッシング）で競合進路が鎖錠中のため開通不可"
          : "片渡り線で競合進路が鎖錠中のため開通不可",
    };
  }

  return {
    allowed: true,
    speedLimitKmh: turnoutSpeedLimitKmh(crossover.turnoutNumber),
    reason: `${crossover.kind === "scissors" ? "両渡り" : "片渡り"} #${crossover.turnoutNumber} 分岐開通`,
  };
}

/**
 * 任意の番線数 K（1..12・1単位）およびホーム配置に対する番線 Y 座標とホーム座標を算出する。
 */
export function computeStationTrackOffsets(
  trackCount: number,
  arrangement: "island" | "side" | "none" = "island",
): {
  trackYs: number[];
  platforms: Array<{ y: number; widthM: number; servedPlatforms: number[] }>;
} {
  const k = Math.max(1, Math.min(12, Math.round(trackCount)));
  const sp = TRACK_SPACING_M;
  const trackYs: number[] = [];
  const platforms: Array<{ y: number; widthM: number; servedPlatforms: number[] }> = [];

  if (arrangement === "none") {
    for (let i = 0; i < k; i++) {
      trackYs.push((i - (k - 1) / 2) * sp);
    }
    return { trackYs, platforms };
  }

  if (arrangement === "side") {
    for (let i = 0; i < k; i++) {
      trackYs.push((i - (k - 1) / 2) * sp);
    }
    // 外側単式ホームを上下に配置（3線以上は中間の広い箇所にも補う）
    platforms.push({ y: trackYs[0] - sp * 0.62, widthM: 28, servedPlatforms: [1] });
    if (k >= 2) {
      platforms.push({ y: trackYs[k - 1] + sp * 0.62, widthM: 28, servedPlatforms: [k] });
    }
    return { trackYs, platforms };
  }

  // island: 2線ペアの間に島式ホーム（幅32m）。単線や奇数余りは単式ホームを添える
  const gapNormal = sp;
  const gapIsland = sp + 24;
  let curY = 0;
  for (let i = 0; i < k; i++) {
    trackYs.push(curY);
    if (i < k - 1) {
      const isPairMid = i % 2 === 0;
      curY += isPairMid ? gapIsland : gapNormal;
    }
  }
  const mid = (trackYs[0] + trackYs[k - 1]) / 2;
  for (let i = 0; i < k; i++) trackYs[i] -= mid;

  if (k === 1) {
    platforms.push({ y: trackYs[0] - 40, widthM: 26, servedPlatforms: [1] });
  } else {
    for (let i = 0; i < k; i += 2) {
      if (i + 1 < k) {
        platforms.push({
          y: (trackYs[i] + trackYs[i + 1]) / 2,
          widthM: 32,
          servedPlatforms: [i + 1, i + 2],
        });
      } else {
        platforms.push({
          y: trackYs[i] + 42,
          widthM: 26,
          servedPlatforms: [i + 1],
        });
      }
    }
  }

  return { trackYs, platforms };
}

function localToWorld(origin: Point2D, angleRad: number, lx: number, ly: number): Point2D {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return {
    x: Math.round((origin.x + lx * c - ly * s) * 10) / 10,
    y: Math.round((origin.y + lx * s + ly * c) * 10) / 10,
  };
}

export interface BuildStationResult {
  graph: TrackGraph;
  group: StationGroup;
  westNodes: TrackNode[];
  centerNodes: TrackNode[];
  eastNodes: TrackNode[];
}

/**
 * 物理1線エッジ群・実スロート・実ホームスラブからなる駅トポロジを生成する（番線数は1単位で任意）。
 */
export function buildStationTopology(
  graph: TrackGraph,
  params: {
    id: string;
    name: string;
    position: Point2D;
    orientationRad?: number;
    trackCount: number;
    arrangement?: "island" | "side" | "none";
    km?: number;
    maxSpeedKmh?: number;
    controlSystem?: TrackEdge["controlSystem"];
    platLenM?: number;
  },
): BuildStationResult {
  const k = Math.max(1, Math.min(12, Math.round(params.trackCount)));
  const arrangement = params.arrangement ?? "island";
  const angle = params.orientationRad ?? 0;
  const platLen = params.platLenM ?? STATION_PLATFORM_LEN_M;
  const half = platLen / 2;
  const { trackYs, platforms } = computeStationTrackOffsets(k, arrangement);
  const km = params.km ?? Number((params.position.x / 1000).toFixed(2));
  const maxSpeed = params.maxSpeedKmh ?? 100;
  const control = params.controlSystem ?? "ATS";

  const group: StationGroup = {
    id: params.id,
    name: params.name,
    kind: "station",
    position: { ...params.position },
    orientationRad: angle,
    km,
    trackCount: k,
    platformArrangement: arrangement,
  };

  const westNodes: TrackNode[] = [];
  const centerNodes: TrackNode[] = [];
  const eastNodes: TrackNode[] = [];
  const newEdges: TrackEdge[] = [];

  for (let i = 0; i < k; i++) {
    const pNum = i + 1;
    const ly = trackYs[i];
    const wPos = localToWorld(params.position, angle, -half, ly);
    const cPos = localToWorld(params.position, angle, 0, ly);
    const ePos = localToWorld(params.position, angle, half, ly);

    const wNode: TrackNode = {
      id: `${params.id}-w${pNum}`,
      name: `${params.name}西${pNum}`,
      kind: "junction",
      position: wPos,
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km,
      orientationRad: angle,
      stationGroupId: params.id,
      platformNumber: pNum,
    };
    const cNode: TrackNode = {
      id: `${params.id}-p${pNum}`,
      name: `${params.name}`,
      kind: "station",
      position: cPos,
      tracks: 1,
      hasPassingSiding: k >= 3,
      canTurnback: true,
      km,
      orientationRad: angle,
      platformCount: platforms.length,
      stationGroupId: params.id,
      platformNumber: pNum,
    };
    const eNode: TrackNode = {
      id: `${params.id}-e${pNum}`,
      name: `${params.name}東${pNum}`,
      kind: "junction",
      position: ePos,
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km,
      orientationRad: angle,
      stationGroupId: params.id,
      platformNumber: pNum,
    };

    westNodes.push(wNode);
    centerNodes.push(cNode);
    eastNodes.push(eNode);

    const makeSeg = (id: string, a: TrackNode, b: TrackNode): TrackEdge =>
      refreshEdgeGeometry({
        id,
        fromNodeId: a.id,
        toNodeId: b.id,
        p0: a.position,
        p1: { x: a.position.x + (b.position.x - a.position.x) / 3, y: a.position.y + (b.position.y - a.position.y) / 3 },
        p2: { x: b.position.x - (b.position.x - a.position.x) / 3, y: b.position.y - (b.position.y - a.position.y) / 3 },
        p3: b.position,
        tracks: 1,
        gradePermille: 0,
        controlSystem: control,
        maxSpeedKmh: maxSpeed,
        minCurveRadiusM: Number.POSITIVE_INFINITY,
        lengthM: half,
        blockCount: 1,
        edgeRole: "platform",
        stationGroupId: params.id,
        platformNumber: pNum,
      });

    newEdges.push(makeSeg(`${params.id}-epw${pNum}`, wNode, cNode));
    newEdges.push(makeSeg(`${params.id}-epe${pNum}`, cNode, eNode));
  }

  const newPlatforms: PlatformDeck[] = platforms.map((p, idx) => ({
    id: `${params.id}-plat-${idx + 1}`,
    stationGroupId: params.id,
    servedPlatforms: p.servedPlatforms,
    start: localToWorld(params.position, angle, -half + 12, p.y),
    end: localToWorld(params.position, angle, half - 12, p.y),
    widthM: p.widthM,
  }));

  return {
    group,
    westNodes,
    centerNodes,
    eastNodes,
    graph: {
      ...graph,
      nodes: [...graph.nodes, ...westNodes, ...centerNodes, ...eastNodes],
      edges: [...graph.edges, ...newEdges],
      stationGroups: [...(graph.stationGroups ?? []), group],
      platforms: [...(graph.platforms ?? []), ...newPlatforms],
    },
  };
}

/**
 * 既存駅グループの番線数を 1..12 の範囲で 1 単位増減して配線・ホームを再構成する。
 * 既存スロート外の接続エッジは可能な限り保持し、新設番線は最寄りスロートノードと分岐線で結ぶ。
 */
export function resizeStationTracks(
  graph: TrackGraph,
  stationGroupId: string,
  newTrackCount: number,
  newArrangement?: "island" | "side" | "none",
): TrackGraph {
  const group = graph.stationGroups?.find((g) => g.id === stationGroupId);
  if (!group || group.kind !== "station") {
    // 旧単一ノード駅の場合は tracks を直接更新
    return {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === stationGroupId
          ? {
              ...n,
              tracks: Math.max(1, Math.min(12, Math.round(newTrackCount))),
              hasPassingSiding: newTrackCount >= 3,
            }
          : n,
      ),
    };
  }

  const k = Math.max(1, Math.min(12, Math.round(newTrackCount)));
  const arrangement = newArrangement ?? group.platformArrangement ?? "island";
  const oldCenterNodes = graph.nodes.filter(
    (n) => n.stationGroupId === stationGroupId && n.kind === "station",
  );
  const oldEdgeIds = new Set(
    graph.edges
      .filter((e) => e.stationGroupId === stationGroupId && e.edgeRole === "platform")
      .map((e) => e.id),
  );
  const oldNodeByPlat = new Map<number, { w?: TrackNode; c?: TrackNode; e?: TrackNode }>();
  for (const n of graph.nodes) {
    if (n.stationGroupId !== stationGroupId || !n.platformNumber) continue;
    const rec = oldNodeByPlat.get(n.platformNumber) ?? {};
    if (n.id.includes(`-w${n.platformNumber}`)) rec.w = n;
    else if (n.id.includes(`-e${n.platformNumber}`)) rec.e = n;
    else rec.c = n;
    oldNodeByPlat.set(n.platformNumber, rec);
  }

  const { trackYs, platforms } = computeStationTrackOffsets(k, arrangement);
  const half = STATION_PLATFORM_LEN_M / 2;
  const keptNodes = graph.nodes.filter((n) => n.stationGroupId !== stationGroupId);
  const keptEdges = graph.edges.filter((e) => !oldEdgeIds.has(e.id));
  const keptPlatforms = (graph.platforms ?? []).filter((p) => p.stationGroupId !== stationGroupId);

  const removedNodeIds = new Set<string>();
  for (const [pNum, rec] of oldNodeByPlat.entries()) {
    if (pNum > k) {
      if (rec.w) removedNodeIds.add(rec.w.id);
      if (rec.c) removedNodeIds.add(rec.c.id);
      if (rec.e) removedNodeIds.add(rec.e.id);
    }
  }

  const refEdge = graph.edges.find((e) => e.stationGroupId === stationGroupId && e.edgeRole === "platform");
  const control = refEdge?.controlSystem ?? "ATS";
  const maxSpeed = refEdge?.maxSpeedKmh ?? 100;

  const newStationNodes: TrackNode[] = [];
  const newPlatEdges: TrackEdge[] = [];
  const westMap = new Map<number, TrackNode>();
  const eastMap = new Map<number, TrackNode>();

  for (let i = 0; i < k; i++) {
    const pNum = i + 1;
    const ly = trackYs[i];
    const wPos = localToWorld(group.position, group.orientationRad, -half, ly);
    const cPos = localToWorld(group.position, group.orientationRad, 0, ly);
    const ePos = localToWorld(group.position, group.orientationRad, half, ly);
    const prev = oldNodeByPlat.get(pNum);

    const wNode: TrackNode = prev?.w
      ? { ...prev.w, position: wPos }
      : {
          id: `${stationGroupId}-w${pNum}`,
          name: `${group.name}西${pNum}`,
          kind: "junction",
          position: wPos,
          tracks: 1,
          hasPassingSiding: false,
          canTurnback: false,
          km: group.km,
          orientationRad: group.orientationRad,
          stationGroupId,
          platformNumber: pNum,
        };
    const cNode: TrackNode = prev?.c
      ? { ...prev.c, position: cPos, hasPassingSiding: k >= 3, platformCount: platforms.length }
      : {
          id: `${stationGroupId}-p${pNum}`,
          name: group.name,
          kind: "station",
          position: cPos,
          tracks: 1,
          hasPassingSiding: k >= 3,
          canTurnback: true,
          km: group.km,
          orientationRad: group.orientationRad,
          platformCount: platforms.length,
          stationGroupId,
          platformNumber: pNum,
        };
    const eNode: TrackNode = prev?.e
      ? { ...prev.e, position: ePos }
      : {
          id: `${stationGroupId}-e${pNum}`,
          name: `${group.name}東${pNum}`,
          kind: "junction",
          position: ePos,
          tracks: 1,
          hasPassingSiding: false,
          canTurnback: false,
          km: group.km,
          orientationRad: group.orientationRad,
          stationGroupId,
          platformNumber: pNum,
        };

    westMap.set(pNum, wNode);
    eastMap.set(pNum, eNode);
    newStationNodes.push(wNode, cNode, eNode);

    const mk = (id: string, a: TrackNode, b: TrackNode): TrackEdge =>
      refreshEdgeGeometry({
        id,
        fromNodeId: a.id,
        toNodeId: b.id,
        p0: a.position,
        p1: { x: a.position.x + (b.position.x - a.position.x) / 3, y: a.position.y + (b.position.y - a.position.y) / 3 },
        p2: { x: b.position.x - (b.position.x - a.position.x) / 3, y: b.position.y - (b.position.y - a.position.y) / 3 },
        p3: b.position,
        tracks: 1,
        gradePermille: 0,
        controlSystem: control,
        maxSpeedKmh: maxSpeed,
        minCurveRadiusM: Number.POSITIVE_INFINITY,
        lengthM: half,
        blockCount: 1,
        edgeRole: "platform",
        stationGroupId,
        platformNumber: pNum,
      });

    newPlatEdges.push(mk(`${stationGroupId}-epw${pNum}`, wNode, cNode));
    newPlatEdges.push(mk(`${stationGroupId}-epe${pNum}`, cNode, eNode));
  }

  // 既存外部エッジの端点を更新し、削除番線につながっていたエッジは除外
  const posById = new Map<string, Point2D>();
  for (const n of newStationNodes) posById.set(n.id, n.position);

  const updatedExternalEdges = keptEdges
    .filter((e) => !removedNodeIds.has(e.fromNodeId) && !removedNodeIds.has(e.toNodeId))
    .map((e) => {
      const np0 = posById.get(e.fromNodeId);
      const np3 = posById.get(e.toNodeId);
      if (!np0 && !np3) return e;
      return refreshEdgeGeometry({
        ...e,
        p0: np0 ?? e.p0,
        p3: np3 ?? e.p3,
      });
    });

  // 増設番線を近接番線のスロート端と渡り線・分岐で仮接続し孤立を防ぐ
  if (k > group.trackCount) {
    for (let pNum = group.trackCount + 1; pNum <= k; pNum++) {
      const wNew = westMap.get(pNum);
      const eNew = eastMap.get(pNum);
      const wPrev = westMap.get(Math.max(1, pNum - 1));
      const ePrev = eastMap.get(Math.max(1, pNum - 1));
      if (wNew && wPrev) {
        const extLead = updatedExternalEdges.find((ed) => ed.toNodeId === wPrev.id || ed.fromNodeId === wPrev.id);
        const anchorId = extLead
          ? extLead.toNodeId === wPrev.id
            ? extLead.fromNodeId
            : extLead.toNodeId
          : wPrev.id;
        const anchorNode = [...keptNodes, ...newStationNodes].find((n) => n.id === anchorId);
        if (anchorNode && anchorNode.id !== wNew.id) {
          const dx = wNew.position.x - anchorNode.position.x;
          const dy = wNew.position.y - anchorNode.position.y;
          const solved = makeScurveEdge(
            `${stationGroupId}-trw${pNum}`,
            anchorNode.id,
            wNew.id,
            anchorNode.position,
            wNew.position,
            group.orientationRad,
            "turnout",
            10,
          );
          if (Math.hypot(dx, dy) > 20) updatedExternalEdges.push(solved);
        }
      }
      if (eNew && ePrev) {
        const extLead = updatedExternalEdges.find((ed) => ed.fromNodeId === ePrev.id || ed.toNodeId === ePrev.id);
        const anchorId = extLead
          ? extLead.fromNodeId === ePrev.id
            ? extLead.toNodeId
            : extLead.fromNodeId
          : ePrev.id;
        const anchorNode = [...keptNodes, ...newStationNodes].find((n) => n.id === anchorId);
        if (anchorNode && anchorNode.id !== eNew.id) {
          updatedExternalEdges.push(
            makeScurveEdge(
              `${stationGroupId}-tre${pNum}`,
              eNew.id,
              anchorNode.id,
              eNew.position,
              anchorNode.position,
              group.orientationRad,
              "turnout",
              10,
            ),
          );
        }
      }
    }
  }

  void oldCenterNodes;

  const newPlatforms: PlatformDeck[] = platforms.map((p, idx) => ({
    id: `${stationGroupId}-plat-${idx + 1}`,
    stationGroupId,
    servedPlatforms: p.servedPlatforms,
    start: localToWorld(group.position, group.orientationRad, -half + 12, p.y),
    end: localToWorld(group.position, group.orientationRad, half - 12, p.y),
    widthM: p.widthM,
  }));

  return {
    ...graph,
    nodes: [...keptNodes, ...newStationNodes],
    edges: [...updatedExternalEdges, ...newPlatEdges],
    platforms: [...keptPlatforms, ...newPlatforms],
    stationGroups: (graph.stationGroups ?? []).map((g) =>
      g.id === stationGroupId ? { ...g, trackCount: k, platformArrangement: arrangement } : g,
    ),
  };
}

/**
 * 緩やかな S 字3次ベジェエッジ（スロート分岐器・渡り線用）を生成する。
 */
export function makeScurveEdge(
  id: string,
  fromNodeId: string,
  toNodeId: string,
  p0: Point2D,
  p3: Point2D,
  orientationRad: number,
  edgeRole: TrackEdge["edgeRole"] = "turnout",
  turnoutNumber: TurnoutNumber = 12,
  maxSpeedKmh = 100,
): TrackEdge {
  const chordLen = Math.max(40, Math.hypot(p3.x - p0.x, p3.y - p0.y));
  const c = Math.cos(orientationRad);
  const s = Math.sin(orientationRad);
  const sign = (p3.x - p0.x) * c + (p3.y - p0.y) * s >= 0 ? 1 : -1;
  const h = chordLen * 0.42;
  const p1 = { x: p0.x + c * h * sign, y: p0.y + s * h * sign };
  const p2 = { x: p3.x - c * h * sign, y: p3.y - s * h * sign };
  const tmp = refreshEdgeGeometry({
    id,
    fromNodeId,
    toNodeId,
    p0,
    p1,
    p2,
    p3,
    tracks: 1,
    gradePermille: 0,
    controlSystem: "ATS",
    maxSpeedKmh: edgeRole === "crossover" || edgeRole === "turnout" ? Math.min(maxSpeedKmh, turnoutSpeedLimitKmh(turnoutNumber)) : maxSpeedKmh,
    minCurveRadiusM: 300,
    lengthM: chordLen,
    blockCount: 1,
    edgeRole,
    turnoutNumber,
  });
  return tmp;
}

export interface BuildDepotResult {
  graph: TrackGraph;
  group: StationGroup;
  entryNode: TrackNode;
  stablingNodes: TrackNode[];
}

/**
 * 梯子状分岐・実留置線エッジ・終端車止めノードからなる車庫トポロジを生成する（留置線数は1単位で任意）。
 */
export function buildDepotTopology(
  graph: TrackGraph,
  params: {
    id: string;
    name: string;
    entryPosition: Point2D;
    orientationRad?: number;
    stablingCapacity: number;
    km?: number;
  },
): BuildDepotResult {
  const cap = Math.max(1, Math.min(16, Math.round(params.stablingCapacity)));
  const angle = params.orientationRad ?? 0;
  const km = params.km ?? Number((params.entryPosition.x / 1000).toFixed(2));

  const group: StationGroup = {
    id: params.id,
    name: params.name,
    kind: "depot",
    position: { ...params.entryPosition },
    orientationRad: angle,
    km,
    trackCount: cap,
    stablingCapacity: cap,
    platformArrangement: "none",
  };

  const entryNode: TrackNode = {
    id: `${params.id}-entry`,
    name: `${params.name}入口`,
    kind: "junction",
    position: { ...params.entryPosition },
    tracks: 1,
    hasPassingSiding: false,
    canTurnback: false,
    km,
    orientationRad: angle,
    depotGroupId: params.id,
  };

  const newNodes: TrackNode[] = [entryNode];
  const newEdges: TrackEdge[] = [];
  const newSignals: TrackSignal[] = [];
  const stablingNodes: TrackNode[] = [];

  // 入口ネック（90m）＋双方向入換信号機を自動設置し、梯子分岐の対向進出・出入庫を防護する
  const neckLen = 90;
  const ladderRootPos = localToWorld(params.entryPosition, angle, neckLen, 0);
  const ladderRootNode: TrackNode = {
    id: `${params.id}-ladder`,
    name: `${params.name}分岐元`,
    kind: "junction",
    position: ladderRootPos,
    tracks: 1,
    hasPassingSiding: false,
    canTurnback: false,
    km,
    orientationRad: angle,
    depotGroupId: params.id,
  };
  newNodes.push(ladderRootNode);
  const neckEdgeId = `${params.id}-neck`;
  newEdges.push(
    refreshEdgeGeometry({
      id: neckEdgeId,
      fromNodeId: entryNode.id,
      toNodeId: ladderRootNode.id,
      p0: entryNode.position,
      p1: {
        x: entryNode.position.x + (ladderRootNode.position.x - entryNode.position.x) / 3,
        y: entryNode.position.y + (ladderRootNode.position.y - entryNode.position.y) / 3,
      },
      p2: {
        x: ladderRootNode.position.x - (ladderRootNode.position.x - entryNode.position.x) / 3,
        y: ladderRootNode.position.y - (ladderRootNode.position.y - entryNode.position.y) / 3,
      },
      p3: ladderRootNode.position,
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 35,
      minCurveRadiusM: Number.POSITIVE_INFINITY,
      lengthM: neckLen,
      blockCount: 1,
      edgeRole: "depot_lead",
      depotGroupId: params.id,
    }),
  );
  newSignals.push(
    {
      id: `${params.id}-sig-neck-in`,
      name: `入換(入)`,
      edgeId: neckEdgeId,
      t: 0.5,
      direction: "forward",
      kind: "shunt",
      aspectConfig: createSignalAspectConfig("3-aspect", { speedLimitsKmh: { Y: 25, G: 35 } }),
    },
    {
      id: `${params.id}-sig-neck-out`,
      name: `入換(出)`,
      edgeId: neckEdgeId,
      t: 0.5,
      direction: "backward",
      kind: "shunt",
      aspectConfig: createSignalAspectConfig("3-aspect", { speedLimitsKmh: { Y: 25, G: 35 } }),
    },
  );

  // 梯子分岐（実際の鉄道車両基地と同じ斜めラダー方式: 各段が dx=260m, dy=64m なので全分岐で R > 250m を維持）
  const stepX = 260;
  const stepY = TRACK_SPACING_M;
  let prevSpine: TrackNode = ladderRootNode;
  const stallEndX = neckLen + cap * stepX + DEPOT_STABLING_LEN_M;

  for (let i = 0; i < cap; i++) {
    const slot = i + 1;
    const ly = i * stepY;

    let branchOrigin: TrackNode = ladderRootNode;
    if (i > 0) {
      const spinePos = localToWorld(params.entryPosition, angle, neckLen + i * stepX, ly);
      const spineNode: TrackNode = {
        id: `${params.id}-l${slot}`,
        name: `${params.name}分岐${slot}`,
        kind: "junction",
        position: spinePos,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km,
        orientationRad: angle,
        depotGroupId: params.id,
      };
      newNodes.push(spineNode);
      newEdges.push(
        makeScurveEdge(
          `${params.id}-espine${slot}`,
          prevSpine.id,
          spineNode.id,
          prevSpine.position,
          spineNode.position,
          angle,
          "depot_lead",
          10,
          35,
        ),
      );
      prevSpine = spineNode;
      branchOrigin = spineNode;
    }

    const stallStartX = neckLen + (i + 1) * stepX;
    const stallStartPos = localToWorld(params.entryPosition, angle, stallStartX, ly);
    const stallEndPos = localToWorld(params.entryPosition, angle, stallEndX, ly);

    const leadMidNode: TrackNode = {
      id: `${params.id}-s${slot}-in`,
      name: `${params.name}${slot}番線口`,
      kind: "junction",
      position: stallStartPos,
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km,
      orientationRad: angle,
      depotGroupId: params.id,
      stablingSlot: slot,
    };
    const bumperNode: TrackNode = {
      id: `${params.id}-s${slot}`,
      name: `${params.name}`,
      kind: "depot",
      position: stallEndPos,
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: true,
      km,
      orientationRad: angle,
      stablingCapacity: cap,
      depotGroupId: params.id,
      stablingSlot: slot,
    };

    newNodes.push(leadMidNode, bumperNode);
    stablingNodes.push(bumperNode);

    newEdges.push(
      refreshEdgeGeometry({
        id: `${params.id}-eturn${slot}`,
        fromNodeId: branchOrigin.id,
        toNodeId: leadMidNode.id,
        p0: branchOrigin.position,
        p1: {
          x: branchOrigin.position.x + (leadMidNode.position.x - branchOrigin.position.x) / 3,
          y: branchOrigin.position.y + (leadMidNode.position.y - branchOrigin.position.y) / 3,
        },
        p2: {
          x: leadMidNode.position.x - (leadMidNode.position.x - branchOrigin.position.x) / 3,
          y: leadMidNode.position.y - (leadMidNode.position.y - branchOrigin.position.y) / 3,
        },
        p3: leadMidNode.position,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 35,
        minCurveRadiusM: Number.POSITIVE_INFINITY,
        lengthM: stepX,
        blockCount: 1,
        edgeRole: "depot_lead",
        depotGroupId: params.id,
      }),
    );
    const stabEdgeId = `${params.id}-estab${slot}`;
    newEdges.push(
      refreshEdgeGeometry({
        id: stabEdgeId,
        fromNodeId: leadMidNode.id,
        toNodeId: bumperNode.id,
        p0: leadMidNode.position,
        p1: {
          x: leadMidNode.position.x + (bumperNode.position.x - leadMidNode.position.x) / 3,
          y: leadMidNode.position.y + (bumperNode.position.y - leadMidNode.position.y) / 3,
        },
        p2: {
          x: bumperNode.position.x - (bumperNode.position.x - leadMidNode.position.x) / 3,
          y: bumperNode.position.y - (bumperNode.position.y - leadMidNode.position.y) / 3,
        },
        p3: bumperNode.position,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 25,
        minCurveRadiusM: Number.POSITIVE_INFINITY,
        lengthM: Math.max(DEPOT_STABLING_LEN_M, stallEndX - stallStartX),
        blockCount: 1,
        edgeRole: "stabling",
        depotGroupId: params.id,
        stablingSlot: slot,
      }),
    );

    // 各留置番線口に単方向（出庫向き・背面進入可）の入換信号機を自動設置
    // （入庫時は入口ネックの入換信号機の進路制御下で背面から進入可能）
    newSignals.push({
      id: `${params.id}-sig-s${slot}-out`,
      name: `入換${slot}出`,
      edgeId: stabEdgeId,
      t: 0.08,
      direction: "backward",
      allowBackEntry: true,
      kind: "shunt",
      aspectConfig: createSignalAspectConfig("3-aspect", { speedLimitsKmh: { Y: 20, G: 25 } }),
    });
  }

  return {
    group,
    entryNode,
    stablingNodes,
    graph: {
      ...graph,
      nodes: [...graph.nodes, ...newNodes],
      edges: [...graph.edges, ...newEdges],
      signals: [...(graph.signals ?? []), ...newSignals],
      stationGroups: [...(graph.stationGroups ?? []), group],
    },
  };
}

/**
 * 既存車庫グループの留置線数を 1..16 の範囲で 1 単位増減する。
 */
export function resizeDepotTracks(
  graph: TrackGraph,
  depotGroupId: string,
  newCapacity: number,
): TrackGraph {
  const group = graph.stationGroups?.find((g) => g.id === depotGroupId && g.kind === "depot");
  const cap = Math.max(1, Math.min(16, Math.round(newCapacity)));
  if (!group) {
    return {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === depotGroupId ? { ...n, stablingCapacity: cap, tracks: cap } : n,
      ),
    };
  }

  const entryId = `${depotGroupId}-entry`;
  const externalEdges = graph.edges.filter(
    (e) => e.depotGroupId !== depotGroupId && (e.fromNodeId === entryId || e.toNodeId === entryId),
  );
  const removedEdgeIds = new Set(
    graph.edges.filter((e) => e.depotGroupId === depotGroupId).map((e) => e.id),
  );
  const keptNodes = graph.nodes.filter((n) => n.depotGroupId !== depotGroupId);
  const keptEdges = graph.edges.filter((e) => e.depotGroupId !== depotGroupId);
  const keptSignals = (graph.signals ?? []).filter((s) => !removedEdgeIds.has(s.edgeId));
  const keptGroups = (graph.stationGroups ?? []).filter((g) => g.id !== depotGroupId);

  const rebuilt = buildDepotTopology(
    { ...graph, nodes: keptNodes, edges: keptEdges, signals: keptSignals, stationGroups: keptGroups },
    {
      id: depotGroupId,
      name: group.name,
      entryPosition: group.position,
      orientationRad: group.orientationRad,
      stablingCapacity: cap,
      km: group.km,
    },
  );
  void externalEdges;
  return rebuilt.graph;
}

/**
 * 並設線路バンドル（count = 1..12・1単位）を生成する。
 * 1本で隣接する既存2線路を鋭角・短距離（<= 950m）で接続した場合は自動的に渡り線として認識し、
 * edgeRole="crossover" と推定番数・crossovers 登録を行う。
 */
export function buildParallelTrackBundle(
  graph: TrackGraph,
  params: {
    idPrefix: string;
    startPoint: Point2D;
    startTangent: Point2D;
    endPoint: Point2D;
    endTangent?: Point2D;
    count: number;
    startNodeId?: string;
    endNodeId?: string;
    startIsExistingTrack?: boolean;
    endIsExistingTrack?: boolean;
    controlSystem?: TrackEdge["controlSystem"];
    maxSpeedKmh?: number;
  },
): {
  graph: TrackGraph;
  createdEdgeIds: string[];
  lastNodeIds: string[];
  isAutoCrossover: boolean;
  estimatedTurnout?: TurnoutNumber;
  minRadiusM: number;
  endTangent: Point2D;
} {
  const count = Math.max(1, Math.min(12, Math.round(params.count)));
  const chordVec = { x: params.endPoint.x - params.startPoint.x, y: params.endPoint.y - params.startPoint.y };
  const chordLen = Math.max(1, Math.hypot(chordVec.x, chordVec.y));
  const chordDir = vecNormalize(chordVec);
  // 引き始めに対して引き終わりが逆側にある場合、接線を自動反転させて急カーブを防ぐ
  const t0 =
    vecLength(params.startTangent) > 1e-4
      ? orientTangentTowardChord(params.startTangent, chordVec)
      : chordDir;
  const t1 =
    params.endTangent && vecLength(params.endTangent) > 1e-4
      ? orientTangentTowardChord(params.endTangent, chordVec)
      : (() => {
          const proj = t0.x * chordDir.x + t0.y * chordDir.y;
          const refl = { x: 2 * proj * chordDir.x - t0.x, y: 2 * proj * chordDir.y - t0.y };
          return vecLength(refl) > 1e-4 ? vecNormalize(refl) : chordDir;
        })();

  const baseHandle = chordLen * 0.34;
  const baseP1 = { x: params.startPoint.x + t0.x * baseHandle, y: params.startPoint.y + t0.y * baseHandle };
  const baseP2 = { x: params.endPoint.x - t1.x * baseHandle, y: params.endPoint.y - t1.y * baseHandle };

  // 自動渡り線判定: 1本・両端既存軌道・短距離（<= 950m）・急角度交差でない（|dot| >= 0.45）
  const isAutoCrossover =
    count === 1 &&
    Boolean(params.startIsExistingTrack && params.endIsExistingTrack) &&
    chordLen <= 950 &&
    Math.abs(t0.x * chordDir.x + t0.y * chordDir.y) >= 0.45;

  const newNodes: TrackNode[] = [];
  const newEdges: TrackEdge[] = [];
  const newCrossovers: Crossover[] = [];
  const createdEdgeIds: string[] = [];
  const lastNodeIds: string[] = [];
  let minRadiusOverall = Number.POSITIVE_INFINITY;

  for (let i = 0; i < count; i++) {
    const off = (i - (count - 1) / 2) * TRACK_SPACING_M;
    const offCurve = offsetCubicBezier(params.startPoint, baseP1, baseP2, params.endPoint, off);

    const sId =
      i === 0 && params.startNodeId
        ? params.startNodeId
        : `${params.idPrefix}-ns-${i + 1}`;
    const eId =
      i === 0 && params.endNodeId
        ? params.endNodeId
        : `${params.idPrefix}-ne-${i + 1}`;

    if (!(i === 0 && params.startNodeId)) {
      newNodes.push({
        id: sId,
        name: `分岐`,
        kind: "junction",
        position: offCurve.p0,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: true,
        km: Number((offCurve.p0.x / 1000).toFixed(2)),
      });
    }
    if (!(i === 0 && params.endNodeId)) {
      newNodes.push({
        id: eId,
        name: `分岐`,
        kind: "junction",
        position: offCurve.p3,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: true,
        km: Number((offCurve.p3.x / 1000).toFixed(2)),
      });
    }

    const edgeId = count === 1 ? params.idPrefix : `${params.idPrefix}-${i + 1}`;
    const baseEdge = refreshEdgeGeometry({
      id: edgeId,
      fromNodeId: sId,
      toNodeId: eId,
      p0: offCurve.p0,
      p1: offCurve.p1,
      p2: offCurve.p2,
      p3: offCurve.p3,
      tracks: 1,
      gradePermille: 4,
      controlSystem: params.controlSystem ?? "ATS",
      maxSpeedKmh: params.maxSpeedKmh ?? 105,
      minCurveRadiusM: 300,
      lengthM: chordLen,
      blockCount: 2,
      edgeRole: isAutoCrossover ? "crossover" : "mainline",
    });

    if (isAutoCrossover) {
      const num = estimateTurnoutNumberForRadius(baseEdge.minCurveRadiusM);
      baseEdge.turnoutNumber = num;
      baseEdge.maxSpeedKmh = Math.min(baseEdge.maxSpeedKmh, turnoutSpeedLimitKmh(num));
      newCrossovers.push({
        id: `xo-auto-${edgeId}`,
        nodeId: sId,
        edgeId,
        kind: "single",
        turnoutNumber: num,
      });
    }

    if (baseEdge.minCurveRadiusM < minRadiusOverall) {
      minRadiusOverall = baseEdge.minCurveRadiusM;
    }
    newEdges.push(baseEdge);
    createdEdgeIds.push(edgeId);
    lastNodeIds.push(eId);
  }

  return {
    graph: {
      ...graph,
      nodes: [...graph.nodes, ...newNodes],
      edges: [...graph.edges, ...newEdges],
      crossovers: [...graph.crossovers, ...newCrossovers],
    },
    createdEdgeIds,
    lastNodeIds,
    isAutoCrossover,
    estimatedTurnout: isAutoCrossover ? estimateTurnoutNumberForRadius(minRadiusOverall) : undefined,
    minRadiusM: minRadiusOverall,
    endTangent: { x: params.endPoint.x - baseP2.x, y: params.endPoint.y - baseP2.y },
  };
}

export interface DisplayStationGroup {
  id: string;
  name: string;
  kind: "station" | "depot";
  position: Point2D;
  km: number;
  trackCount: number;
  hasPassingSiding: boolean;
  canTurnback: boolean;
  nodeIds: string[];
  representativeNodeId: string;
  stablingCapacity?: number;
}

/**
 * 新しい StationGroup ベース配線と旧単一ノード配線の双方を統一した駅・車庫一覧として返す。
 */
export function getStationDisplayGroups(graph: TrackGraph): DisplayStationGroup[] {
  const result: DisplayStationGroup[] = [];
  const handledNodeIds = new Set<string>();

  for (const g of graph.stationGroups ?? []) {
    const members = graph.nodes.filter(
      (n) =>
        (g.kind === "station" && n.stationGroupId === g.id && n.kind === "station") ||
        (g.kind === "depot" && n.depotGroupId === g.id && n.kind === "depot"),
    );
    for (const m of members) handledNodeIds.add(m.id);
    if (members.length === 0) continue;
    const rep = members[0];
    result.push({
      id: g.id,
      name: g.name,
      kind: g.kind,
      position: g.position,
      km: g.km,
      trackCount: g.trackCount,
      hasPassingSiding: g.kind === "station" && g.trackCount >= 3,
      canTurnback: true,
      nodeIds: members.map((m) => m.id),
      representativeNodeId: rep.id,
      stablingCapacity: g.stablingCapacity,
    });
  }

  for (const n of graph.nodes) {
    if (handledNodeIds.has(n.id)) continue;
    if (n.kind !== "station" && n.kind !== "depot") continue;
    result.push({
      id: n.id,
      name: n.name,
      kind: n.kind,
      position: n.position,
      km: n.km,
      trackCount: n.tracks,
      hasPassingSiding: n.hasPassingSiding,
      canTurnback: n.canTurnback,
      nodeIds: [n.id],
      representativeNodeId: n.id,
      stablingCapacity: n.stablingCapacity,
    });
  }

  return result.sort((a, b) => a.km - b.km);
}

export function getNodeGroupId(graph: TrackGraph, nodeId: string): string {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return nodeId;
  return node.stationGroupId ?? node.depotGroupId ?? node.id;
}

export function formatNodeDisplayName(graph: TrackGraph, nodeId: string): string {
  const node = getNodeById(graph, nodeId);
  if (!node) return nodeId;
  if (node.stationGroupId && node.platformNumber !== undefined) {
    return `${node.name}(${node.platformNumber}番線)`;
  }
  if (node.depotGroupId && node.stablingSlot !== undefined) {
    return `${node.name}(${node.stablingSlot}番線)`;
  }
  return node.name;
}

export interface RoutePathEdge {
  edge: TrackEdge;
  reversed: boolean;
  fromNodeId: string;
  toNodeId: string;
  /** このステップの開始ノードでスイッチバック（進行方向反転）を行うか */
  switchbackAtStart?: boolean;
}

export interface ComputeRouteOptions {
  excludedEdgeIds?: Set<string>;
  penalizedEdgeIds?: Set<string>;
  ignoreSignals?: boolean;
  /** true の場合、手前信号未設置の対向分岐も通過可能とみなす（到達診断の要因分類用） */
  ignoreUnprotectedTurnouts?: boolean;
  enforceContinuity?: boolean;
  /** true の場合、折返し可能ノードでのスイッチバック（方向転換）をペナルティ付きで許可 */
  allowSwitchback?: boolean;
}

function hasSignalInDirection(
  sigByEdge: Map<string, TrackSignal[]>,
  edgeId: string,
  dir: "forward" | "backward",
): boolean {
  const list = sigByEdge.get(edgeId);
  if (!list || list.length === 0) return false;
  for (let i = 0; i < list.length; i++) {
    if (list[i].direction === dir) return true;
  }
  return false;
}

/**
 * 信号の許可進行方向・分岐の接線連続性・対向分岐手前の信号保護を考慮した有向 Dijkstra 経路探索。
 * 対向分岐（滑らかに分岐する出口が2本以上）は進行方向に信号を通過していないと進入不可。
 * 合流方向（背向、出口が1本以下）は信号なしでも通過可能。
 */
export function computeRoutePath(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
  options: ComputeRouteOptions = {},
): RoutePathEdge[] | null {
  if (fromNodeId === toNodeId) return [];

  const enforceCont = options.enforceContinuity ?? true;
  const checkTurnoutProt = !options.ignoreSignals && !options.ignoreUnprotectedTurnouts && enforceCont;
  const nodeById = new Map<string, TrackNode>();
  for (const n of graph.nodes) nodeById.set(n.id, n);
  const edgeById = new Map<string, TrackEdge>();
  const incident = new Map<string, TrackEdge[]>();
  const sigByEdge = new Map<string, TrackSignal[]>();
  if (graph.signals) {
    for (const s of graph.signals) {
      const list = sigByEdge.get(s.edgeId);
      if (list) list.push(s);
      else sigByEdge.set(s.edgeId, [s]);
    }
  }
  for (const e of graph.edges) {
    edgeById.set(e.id, e);
    const fl = incident.get(e.fromNodeId);
    if (fl) fl.push(e);
    else incident.set(e.fromNodeId, [e]);
    const tl = incident.get(e.toNodeId);
    if (tl) tl.push(e);
    else incident.set(e.toNodeId, [e]);
  }

  // 状態キー: `${nodeId}|${inEdgeId}|${protBit}`
  const startKey = `${fromNodeId}||0`;
  const dist = new Map<string, number>();
  const prev = new Map<string, { prevKey: string; step: RoutePathEdge }>();
  const visited = new Set<string>();
  dist.set(startKey, 0);

  let goalKey: string | null = null;

  while (true) {
    let curKey: string | null = null;
    let curDist = Number.POSITIVE_INFINITY;
    for (const [k, d] of dist.entries()) {
      if (!visited.has(k) && d < curDist) {
        curDist = d;
        curKey = k;
      }
    }
    if (curKey === null) break;
    const sep1 = curKey.indexOf("|");
    const sep2 = curKey.indexOf("|", sep1 + 1);
    const curNodeId = curKey.slice(0, sep1);
    const inEdgeId = curKey.slice(sep1 + 1, sep2);
    const protBit = curKey.slice(sep2 + 1) === "1" ? "1" : "0";
    if (curNodeId === toNodeId) {
      goalKey = curKey;
      break;
    }
    visited.add(curKey);

    let inTangent: Point2D | null = null;
    if (enforceCont && inEdgeId) {
      const inEdge = edgeById.get(inEdgeId);
      if (inEdge) {
        const rev = inEdge.fromNodeId === curNodeId;
        const tan = curvatureAt(inEdge.p0, inEdge.p1, inEdge.p2, inEdge.p3, rev ? 0 : 1).tangent;
        inTangent = rev ? { x: -tan.x, y: -tan.y } : tan;
      }
    }

    const inc = incident.get(curNodeId) ?? [];

    // 対向分岐（分岐方向）の手前信号保護チェック: 滑らかな物理出口が2本以上かつ未保護なら進入不可
    if (checkTurnoutProt && inEdgeId && inTangent && protBit === "0") {
      let smoothOutCount = 0;
      for (let i = 0; i < inc.length; i++) {
        const ce = inc[i];
        if (ce.id === inEdgeId) continue;
        const cRev = ce.toNodeId === curNodeId;
        const oTanRaw = curvatureAt(ce.p0, ce.p1, ce.p2, ce.p3, cRev ? 1 : 0).tangent;
        const oTan = cRev ? { x: -oTanRaw.x, y: -oTanRaw.y } : oTanRaw;
        if (inTangent.x * oTan.x + inTangent.y * oTan.y >= -0.15) {
          smoothOutCount++;
          if (smoothOutCount >= 2) break;
        }
      }
      if (smoothOutCount >= 2) continue;
    }

    const curNode = nodeById.get(curNodeId);
    const canReverseHere = Boolean(
      options.allowSwitchback &&
      curNode &&
      (curNode.canTurnback ||
        curNode.kind === "depot" ||
        curNode.kind === "bumper" ||
        curNode.kind === "stop_marker"),
    );
    const resetAtStation = Boolean(
      inEdgeId &&
        curNode &&
        (curNode.kind === "station" ||
          curNode.kind === "depot" ||
          curNode.kind === "stop_marker" ||
          curNode.canTurnback),
    );

    for (let i = 0; i < inc.length; i++) {
      const edge = inc[i];
      if (options.excludedEdgeIds?.has(edge.id)) continue;
      const allowed = options.ignoreSignals
        ? { forward: true, backward: true }
        : getEdgeAllowedDirections(edge, sigByEdge.get(edge.id));

      let nextId: string | null = null;
      let reversed = false;
      if (edge.fromNodeId === curNodeId && allowed.forward) {
        nextId = edge.toNodeId;
        reversed = false;
      } else if (edge.toNodeId === curNodeId && allowed.backward) {
        nextId = edge.fromNodeId;
        reversed = true;
      }
      if (!nextId) continue;

      let isSwitchback = false;
      if (edge.id === inEdgeId) {
        if (!canReverseHere) continue;
        isSwitchback = true;
      } else if (inTangent) {
        const outTanRaw = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, reversed ? 1 : 0).tangent;
        const outTangent = reversed ? { x: -outTanRaw.x, y: -outTanRaw.y } : outTanRaw;
        if (inTangent.x * outTangent.x + inTangent.y * outTangent.y < -0.15) {
          if (!canReverseHere) continue;
          isSwitchback = true;
        }
      }

      const dir: "forward" | "backward" = reversed ? "backward" : "forward";
      const nextProt = hasSignalInDirection(sigByEdge, edge.id, dir)
        ? "1"
        : resetAtStation || isSwitchback
          ? "0"
          : protBit;
      const nextKey = `${nextId}|${edge.id}|${nextProt}`;
      if (visited.has(nextKey)) continue;
      const penalty = options.penalizedEdgeIds?.has(edge.id) ? 4.0 : 1.0;
      const sbPenalty = isSwitchback ? 2500 : 0;
      const alt = curDist + Math.max(1, edge.lengthM) * penalty + sbPenalty;
      if (alt < (dist.get(nextKey) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextKey, alt);
        prev.set(nextKey, {
          prevKey: curKey,
          step: {
            edge,
            reversed,
            fromNodeId: curNodeId,
            toNodeId: nextId,
            ...(isSwitchback ? { switchbackAtStart: true } : {}),
          },
        });
      }
    }
  }

  if (!goalKey) return null;
  const path: RoutePathEdge[] = [];
  let cursor = goalKey;
  while (cursor !== startKey) {
    const entry = prev.get(cursor);
    if (!entry) break;
    path.push(entry.step);
    cursor = entry.prevKey;
  }
  return path.reverse();
}

function candidateNodesForStationRef(graph: TrackGraph, refId: string): string[] {
  const byGroup = graph.nodes.filter((n) => n.stationGroupId === refId && n.kind === "station");
  if (byGroup.length > 0) return byGroup.map((n) => n.id);
  const byDepot = graph.nodes.filter((n) => n.depotGroupId === refId && n.kind === "depot");
  if (byDepot.length > 0) return byDepot.map((n) => n.id);
  const exact = graph.nodes.find((n) => n.id === refId);
  return exact ? [exact.id] : [];
}

const routePathCache = new WeakMap<TrackGraph, { sig: string; map: Map<string, RoutePathEdge[] | null> }>();

function routeCacheSignature(graph: TrackGraph): string {
  return `${graph.nodes.length}|${graph.edges.length}|${graph.signals?.length ?? 0}`;
}

/**
 * 経由地の指定がない経路探索をグラフ参照単位でキャッシュする（戻り値は読み取り専用として扱うこと）。
 */
function computeRoutePathDirectCached(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
  options: ComputeRouteOptions,
): RoutePathEdge[] | null {
  const cacheable = !options.excludedEdgeIds?.size && !options.penalizedEdgeIds?.size;
  const compute = (): RoutePathEdge[] | null => {
    const direct = computeRoutePath(graph, fromNodeId, toNodeId, options);
    if (direct !== null) return direct;
    if (options.allowSwitchback === undefined) {
      return computeRoutePath(graph, fromNodeId, toNodeId, { ...options, allowSwitchback: true });
    }
    return null;
  };
  if (!cacheable) return compute();

  const sig = routeCacheSignature(graph);
  let entry = routePathCache.get(graph);
  if (!entry || entry.sig !== sig) {
    entry = { sig, map: new Map() };
    routePathCache.set(graph, entry);
  }
  const key = `${fromNodeId}|${toNodeId}|${options.ignoreSignals ? 1 : 0}|${options.ignoreUnprotectedTurnouts ? 1 : 0}|${options.enforceContinuity === false ? 0 : 1}|${options.allowSwitchback === undefined ? "u" : options.allowSwitchback ? "1" : "0"}`;
  if (entry.map.has(key)) return entry.map.get(key) ?? null;
  const res = compute();
  entry.map.set(key, res);
  return res;
}

/**
 * 経由地（駅 / 信号 / ノード / 線路エッジ）を順に通過する一意経路を探索する。
 * 環状線（fromNodeId === toNodeId）でも経由地が1つ以上あれば周回経路を返す。
 */
export function computeRoutePathWithWaypoints(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
  waypoints: RouteWaypoint[] = [],
  options: ComputeRouteOptions = {},
): RoutePathEdge[] | null {
  if (waypoints.length === 0) {
    return computeRoutePathDirectCached(graph, fromNodeId, toNodeId, options);
  }

  let curNodeId = fromNodeId;
  const fullPath: RoutePathEdge[] = [];

  const appendSegment = (seg: RoutePathEdge[]) => {
    if (seg.length === 0) return;
    if (fullPath.length > 0) {
      const prev = fullPath[fullPath.length - 1];
      const next = seg[0];
      let reversedAtJoin = prev.edge.id === next.edge.id && prev.reversed !== next.reversed;
      if (!reversedAtJoin) {
        const inRaw = curvatureAt(prev.edge.p0, prev.edge.p1, prev.edge.p2, prev.edge.p3, prev.reversed ? 0 : 1).tangent;
        const inTan = prev.reversed ? { x: -inRaw.x, y: -inRaw.y } : inRaw;
        const outRaw = curvatureAt(next.edge.p0, next.edge.p1, next.edge.p2, next.edge.p3, next.reversed ? 1 : 0).tangent;
        const outTan = next.reversed ? { x: -outRaw.x, y: -outRaw.y } : outRaw;
        if (inTan.x * outTan.x + inTan.y * outTan.y < -0.15) {
          reversedAtJoin = true;
        }
      }
      if (reversedAtJoin) {
        fullPath.push({ ...next, switchbackAtStart: true }, ...seg.slice(1));
        return;
      }
    }
    fullPath.push(...seg);
  };

  for (const wp of waypoints) {
    if (wp.kind === "signal") {
      const sig = graph.signals?.find((s) => s.id === wp.refId);
      if (!sig) return null;
      const edge = graph.edges.find((e) => e.id === sig.edgeId);
      if (!edge) return null;
      const rev = sig.direction === "backward";
      const enterNodeId = rev ? edge.toNodeId : edge.fromNodeId;
      const exitNodeId = rev ? edge.fromNodeId : edge.toNodeId;
      const seg = computeRoutePath(graph, curNodeId, enterNodeId, options);
      if (seg === null) return null;
      appendSegment([...seg, { edge, reversed: rev, fromNodeId: enterNodeId, toNodeId: exitNodeId }]);
      curNodeId = exitNodeId;
    } else if (wp.kind === "edge") {
      const edge = graph.edges.find((e) => e.id === wp.refId);
      if (!edge) return null;
      const allowed = options.ignoreSignals
        ? { forward: true, backward: true }
        : getEdgeAllowedDirections(edge, graph.signals);

      let bestSeg: RoutePathEdge[] | null = null;
      let bestLen = Number.POSITIVE_INFINITY;

      for (const rev of [false, true]) {
        if (!rev && !allowed.forward) continue;
        if (rev && !allowed.backward) continue;
        const enterNodeId = rev ? edge.toNodeId : edge.fromNodeId;
        const exitNodeId = rev ? edge.fromNodeId : edge.toNodeId;
        const seg = computeRoutePath(graph, curNodeId, enterNodeId, options);
        if (seg !== null) {
          const totalLen = seg.reduce((a, s) => a + s.edge.lengthM, 0);
          if (totalLen < bestLen) {
            bestLen = totalLen;
            bestSeg = [...seg, { edge, reversed: rev, fromNodeId: enterNodeId, toNodeId: exitNodeId }];
          }
        }
      }
      if (!bestSeg) return null;
      appendSegment(bestSeg);
      curNodeId = bestSeg[bestSeg.length - 1].toNodeId;
    } else if (wp.kind === "station") {
      const candidates = candidateNodesForStationRef(graph, wp.refId);
      let bestSeg: RoutePathEdge[] | null = null;
      let bestLen = Number.POSITIVE_INFINITY;
      let pickedNodeId: string | null = null;
      for (const cid of candidates) {
        const seg = computeRoutePath(graph, curNodeId, cid, options);
        if (seg !== null) {
          const len = seg.reduce((a, s) => a + s.edge.lengthM, 0);
          if (len < bestLen) {
            bestLen = len;
            bestSeg = seg;
            pickedNodeId = cid;
          }
        }
      }
      if (!bestSeg || !pickedNodeId) return null;
      appendSegment(bestSeg);
      curNodeId = pickedNodeId;
    } else {
      // node
      const seg = computeRoutePath(graph, curNodeId, wp.refId, options);
      if (seg === null) return null;
      appendSegment(seg);
      curNodeId = wp.refId;
    }
  }

  const tail = computeRoutePath(graph, curNodeId, toNodeId, options);
  if (tail === null) return null;
  appendSegment(tail);
  return fullPath;
}

export interface StationRouteMatch {
  fromNodeId: string;
  toNodeId: string;
  path: RoutePathEdge[];
  distanceM: number;
}

function resolveRouteNodeCandidates(
  graph: TrackGraph,
  refId: string,
  pinned: boolean,
): string[] {
  const exact = graph.nodes.find((n) => n.id === refId);
  if (pinned && exact) return [exact.id];
  const groupId = exact ? getNodeGroupId(graph, exact.id) : refId;
  const groupMembers = candidateNodesForStationRef(graph, groupId);
  const out: string[] = [];
  const seen = new Set<string>();
  if (exact) {
    out.push(exact.id);
    seen.add(exact.id);
  }
  for (const cid of groupMembers) {
    if (!seen.has(cid)) {
      seen.add(cid);
      out.push(cid);
    }
  }
  return out;
}

/**
 * 複数番線駅・車庫の全番線候補から信号方向・接続性を満たす最短経路を探索する。
 * pinFromNode / pinToNode を指定した場合は該当番線ノードに固定する（折返しワープ防止用）。
 */
export function computeBestStationRoute(
  graph: TrackGraph,
  fromRefId: string,
  toRefId: string,
  waypoints: RouteWaypoint[] = [],
  options: ComputeRouteOptions & { pinFromNode?: boolean; pinToNode?: boolean } = {},
): StationRouteMatch | null {
  const fromCandidates = resolveRouteNodeCandidates(graph, fromRefId, Boolean(options.pinFromNode));
  const toCandidates = resolveRouteNodeCandidates(graph, toRefId, Boolean(options.pinToNode));
  const runPass = (passOpts: ComputeRouteOptions): StationRouteMatch | null => {
    let found: StationRouteMatch | null = null;
    for (const fId of fromCandidates) {
      for (const tId of toCandidates) {
        if (fId === tId && waypoints.length === 0) continue;
        const path = computeRoutePathWithWaypoints(graph, fId, tId, waypoints, passOpts);
        if (!path || path.length === 0) continue;
        let distM = 0;
        for (const s of path) {
          distM += Math.max(1, s.edge.lengthM) + (s.switchbackAtStart ? 2500 : 0);
        }
        if (!found || distM < found.distanceM) {
          found = { fromNodeId: fId, toNodeId: tId, path, distanceM: distM };
        }
      }
    }
    return found;
  };

  if (options.allowSwitchback === true) {
    return runPass(options);
  }
  const direct = runPass({ ...options, allowSwitchback: false });
  if (direct || options.allowSwitchback === false) {
    return direct;
  }
  return runPass({ ...options, allowSwitchback: true });
}

export interface ReachableNodeResult {
  distanceM: number;
  edgeIds: string[];
}

export type ReachabilityStatus =
  | "self"
  | "reachable"
  | "blocked_by_unprotected_turnout"
  | "blocked_by_signal"
  | "blocked_by_turnout"
  | "disconnected";

export interface StationReachabilityEntry {
  fromGroupId: string;
  toGroupId: string;
  status: ReachabilityStatus;
  distanceM: number | null;
  bestFromNodeId: string | null;
  bestToNodeId: string | null;
  bestFromPlatform?: number;
  bestToPlatform?: number;
  sampleEdgeIds: string[];
  reasonText: string;
}

export interface StationGraphLink {
  fromGroupId: string;
  toGroupId: string;
  distanceM: number;
  reachable: boolean;
  bidirectional: boolean;
  blockedReason?: "signal" | "turnout" | "unprotected_turnout";
}

export interface NetworkReachabilityReport {
  groups: DisplayStationGroup[];
  matrix: Record<string, Record<string, StationReachabilityEntry>>;
  directLinks: StationGraphLink[];
  blockedDirectLinks: StationGraphLink[];
}

const reachabilityReportCache = new WeakMap<TrackGraph, NetworkReachabilityReport>();

function buildAdjacencyIndex(graph: TrackGraph, ignoreSignals: boolean) {
  const nodeById = new Map<string, TrackNode>();
  for (const n of graph.nodes) nodeById.set(n.id, n);
  const edgeById = new Map<string, TrackEdge>();
  const incident = new Map<string, TrackEdge[]>();
  const allowed = new Map<string, { forward: boolean; backward: boolean }>();
  const sigByEdge = new Map<string, TrackSignal[]>();
  if (graph.signals) {
    for (const s of graph.signals) {
      const list = sigByEdge.get(s.edgeId);
      if (list) list.push(s);
      else sigByEdge.set(s.edgeId, [s]);
    }
  }
  for (const e of graph.edges) {
    edgeById.set(e.id, e);
    const fl = incident.get(e.fromNodeId);
    if (fl) fl.push(e);
    else incident.set(e.fromNodeId, [e]);
    const tl = incident.get(e.toNodeId);
    if (tl) tl.push(e);
    else incident.set(e.toNodeId, [e]);
    allowed.set(
      e.id,
      ignoreSignals ? { forward: true, backward: true } : getEdgeAllowedDirections(e, sigByEdge.get(e.id)),
    );
  }
  return { nodeById, edgeById, incident, allowed, sigByEdge, ignoreSignals };
}

class MinHeap<T> {
  private items: Array<{ key: number; val: T }> = [];
  get size(): number {
    return this.items.length;
  }
  push(key: number, val: T) {
    const arr = this.items;
    arr.push({ key, val });
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p].key <= arr[i].key) break;
      const tmp = arr[p];
      arr[p] = arr[i];
      arr[i] = tmp;
      i = p;
    }
  }
  pop(): { key: number; val: T } | undefined {
    const arr = this.items;
    if (arr.length === 0) return undefined;
    const top = arr[0];
    const last = arr.pop()!;
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const n = arr.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && arr[l].key < arr[smallest].key) smallest = l;
        if (r < n && arr[r].key < arr[smallest].key) smallest = r;
        if (smallest === i) break;
        const tmp = arr[i];
        arr[i] = arr[smallest];
        arr[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

function runReachableDijkstra(
  adj: ReturnType<typeof buildAdjacencyIndex>,
  startNodeId: string,
  options: {
    excludedEdgeIds?: Set<string>;
    penalizedEdgeIds?: Set<string>;
    enforceContinuity: boolean;
    ignoreUnprotectedTurnouts?: boolean;
    stopAtGroupMap?: Map<string, string>;
    originGroupId?: string;
  },
): Map<string, ReachableNodeResult> {
  const checkTurnoutProt =
    !adj.ignoreSignals && !options.ignoreUnprotectedTurnouts && options.enforceContinuity;
  const startKey = `${startNodeId}||0`;
  const dist = new Map<string, number>();
  const prev = new Map<string, { prevKey: string; edgeId: string }>();
  const visited = new Set<string>();
  const bestByNode = new Map<string, { distanceM: number; goalKey: string }>();
  const heap = new MinHeap<string>();

  dist.set(startKey, 0);
  heap.push(0, startKey);

  while (heap.size > 0) {
    const popped = heap.pop()!;
    const curKey = popped.val;
    if (visited.has(curKey)) continue;
    visited.add(curKey);
    const curDist = popped.key;

    const sep1 = curKey.indexOf("|");
    const sep2 = curKey.indexOf("|", sep1 + 1);
    const curNodeId = curKey.slice(0, sep1);
    const inEdgeId = curKey.slice(sep1 + 1, sep2);
    const protBit = curKey.slice(sep2 + 1) === "1" ? "1" : "0";

    if (inEdgeId) {
      if (!bestByNode.has(curNodeId)) {
        bestByNode.set(curNodeId, { distanceM: curDist, goalKey: curKey });
      }
      if (options.stopAtGroupMap && options.originGroupId) {
        const hitGroup = options.stopAtGroupMap.get(curNodeId);
        if (hitGroup && hitGroup !== options.originGroupId) {
          continue; // 隣接駅に到達した枝はそれ以上展開しない（直接接続リンク探索）
        }
      }
    }

    let inTangent: Point2D | null = null;
    if (options.enforceContinuity && inEdgeId) {
      const inEdge = adj.edgeById.get(inEdgeId);
      if (inEdge) {
        const rev = inEdge.fromNodeId === curNodeId;
        const tan = curvatureAt(inEdge.p0, inEdge.p1, inEdge.p2, inEdge.p3, rev ? 0 : 1).tangent;
        inTangent = rev ? { x: -tan.x, y: -tan.y } : tan;
      }
    }

    const inc = adj.incident.get(curNodeId);
    if (!inc) continue;

    // 対向分岐（滑らかな出口2本以上）の手前に信号機がない場合は進入不可
    if (checkTurnoutProt && inEdgeId && inTangent && protBit === "0") {
      let smoothOutCount = 0;
      for (let i = 0; i < inc.length; i++) {
        const ce = inc[i];
        if (ce.id === inEdgeId) continue;
        const cRev = ce.toNodeId === curNodeId;
        const oTanRaw = curvatureAt(ce.p0, ce.p1, ce.p2, ce.p3, cRev ? 1 : 0).tangent;
        const oTan = cRev ? { x: -oTanRaw.x, y: -oTanRaw.y } : oTanRaw;
        if (inTangent.x * oTan.x + inTangent.y * oTan.y >= -0.15) {
          smoothOutCount++;
          if (smoothOutCount >= 2) break;
        }
      }
      if (smoothOutCount >= 2) continue;
    }

    const curNode = adj.nodeById.get(curNodeId);
    const resetAtStation = Boolean(
      inEdgeId && curNode && (curNode.kind === "station" || curNode.kind === "depot"),
    );

    for (let i = 0; i < inc.length; i++) {
      const edge = inc[i];
      if (edge.id === inEdgeId) continue;
      if (options.excludedEdgeIds?.has(edge.id)) continue;
      const al = adj.allowed.get(edge.id)!;
      let nextId: string | null = null;
      let reversed = false;
      if (edge.fromNodeId === curNodeId && al.forward) {
        nextId = edge.toNodeId;
        reversed = false;
      } else if (edge.toNodeId === curNodeId && al.backward) {
        nextId = edge.fromNodeId;
        reversed = true;
      }
      if (!nextId) continue;

      if (inTangent) {
        const outTanRaw = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, reversed ? 1 : 0).tangent;
        const outTangent = reversed ? { x: -outTanRaw.x, y: -outTanRaw.y } : outTanRaw;
        if (inTangent.x * outTangent.x + inTangent.y * outTangent.y < -0.15) {
          continue;
        }
      }

      const dir: "forward" | "backward" = reversed ? "backward" : "forward";
      const nextProt = hasSignalInDirection(adj.sigByEdge, edge.id, dir)
        ? "1"
        : resetAtStation
          ? "0"
          : protBit;
      const nextKey = `${nextId}|${edge.id}|${nextProt}`;
      if (visited.has(nextKey)) continue;
      const penalty = options.penalizedEdgeIds?.has(edge.id) ? 4.0 : 1.0;
      const alt = curDist + Math.max(1, edge.lengthM) * penalty;
      if (alt < (dist.get(nextKey) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextKey, alt);
        prev.set(nextKey, { prevKey: curKey, edgeId: edge.id });
        heap.push(alt, nextKey);
      }
    }
  }

  const out = new Map<string, ReachableNodeResult>();
  for (const [nodeId, best] of bestByNode.entries()) {
    const edgeIds: string[] = [];
    let cursor = best.goalKey;
    while (cursor !== startKey) {
      const p = prev.get(cursor);
      if (!p) break;
      edgeIds.push(p.edgeId);
      cursor = p.prevKey;
    }
    edgeIds.reverse();
    out.set(nodeId, { distanceM: best.distanceM, edgeIds });
  }
  return out;
}

/**
 * 指定始点ノードから単一始点有向 Dijkstra で到達可能な全ノードと最短距離・経路エッジ列を返す。
 */
export function computeReachableNodesFrom(
  graph: TrackGraph,
  startNodeId: string,
  options: ComputeRouteOptions = {},
): Map<string, ReachableNodeResult> {
  const adj = buildAdjacencyIndex(graph, Boolean(options.ignoreSignals));
  return runReachableDijkstra(adj, startNodeId, {
    excludedEdgeIds: options.excludedEdgeIds,
    penalizedEdgeIds: options.penalizedEdgeIds,
    enforceContinuity: options.enforceContinuity ?? true,
  });
}

/**
 * 全駅・全車庫間の到達可否・ブロック要因（信号逆向／分岐逆向／物理未接続）・
 * 直接隣接リンク（双方向／片道／信号逆向ブロック）を解析する。
 */
export function analyzeStationReachability(
  graph: TrackGraph,
  options?: { originNodeId?: string },
): NetworkReachabilityReport {
  const useCache = !options?.originNodeId;
  if (useCache) {
    const cached = reachabilityReportCache.get(graph);
    if (cached) return cached;
  }

  const groups = getStationDisplayGroups(graph);
  const nodeToGroup = new Map<string, string>();
  const nodeById = new Map<string, TrackNode>();
  for (const n of graph.nodes) nodeById.set(n.id, n);
  for (const g of groups) {
    for (const nid of g.nodeIds) nodeToGroup.set(nid, g.id);
  }

  const normalAdj = buildAdjacencyIndex(graph, false);
  let noSigAdj: ReturnType<typeof buildAdjacencyIndex> | null = null;
  const getNoSigAdj = () => {
    if (!noSigAdj) noSigAdj = buildAdjacencyIndex(graph, true);
    return noSigAdj;
  };

  const matrix: Record<string, Record<string, StationReachabilityEntry>> = {};

  for (const fromGroup of groups) {
    matrix[fromGroup.id] = {};
    const startNodes =
      options?.originNodeId && fromGroup.nodeIds.includes(options.originNodeId)
        ? [options.originNodeId]
        : fromGroup.nodeIds;

    const bestNormal = new Map<
      string,
      { distanceM: number; fromNodeId: string; toNodeId: string; edgeIds: string[] }
    >();
    for (const sn of startNodes) {
      const reached = runReachableDijkstra(normalAdj, sn, { enforceContinuity: true });
      for (const [toNodeId, res] of reached.entries()) {
        const toGid = nodeToGroup.get(toNodeId);
        if (!toGid || toGid === fromGroup.id) continue;
        const prev = bestNormal.get(toGid);
        if (!prev || res.distanceM < prev.distanceM) {
          bestNormal.set(toGid, {
            distanceM: res.distanceM,
            fromNodeId: sn,
            toNodeId,
            edgeIds: res.edgeIds,
          });
        }
      }
    }

    const unreachableGroups = groups.filter((g) => g.id !== fromGroup.id && !bestNormal.has(g.id));
    const bestIgnoreUnprot = new Map<string, { distanceM: number; fromNodeId: string; toNodeId: string; edgeIds: string[] }>();
    const bestNoSig = new Map<string, { distanceM: number; fromNodeId: string; toNodeId: string; edgeIds: string[] }>();
    const bestNoCont = new Map<string, { distanceM: number; fromNodeId: string; toNodeId: string; edgeIds: string[] }>();

    if (unreachableGroups.length > 0) {
      for (const sn of startNodes) {
        const reached = runReachableDijkstra(normalAdj, sn, {
          enforceContinuity: true,
          ignoreUnprotectedTurnouts: true,
        });
        for (const [toNodeId, res] of reached.entries()) {
          const toGid = nodeToGroup.get(toNodeId);
          if (!toGid || toGid === fromGroup.id || bestNormal.has(toGid)) continue;
          const prev = bestIgnoreUnprot.get(toGid);
          if (!prev || res.distanceM < prev.distanceM) {
            bestIgnoreUnprot.set(toGid, { distanceM: res.distanceM, fromNodeId: sn, toNodeId, edgeIds: res.edgeIds });
          }
        }
      }

      const stillAfterUnprot = unreachableGroups.filter((g) => !bestIgnoreUnprot.has(g.id));
      if (stillAfterUnprot.length > 0) {
        const nsAdj = getNoSigAdj();
        for (const sn of startNodes) {
          const reached = runReachableDijkstra(nsAdj, sn, { enforceContinuity: true });
          for (const [toNodeId, res] of reached.entries()) {
            const toGid = nodeToGroup.get(toNodeId);
            if (!toGid || toGid === fromGroup.id || bestNormal.has(toGid) || bestIgnoreUnprot.has(toGid)) continue;
            const prev = bestNoSig.get(toGid);
            if (!prev || res.distanceM < prev.distanceM) {
              bestNoSig.set(toGid, { distanceM: res.distanceM, fromNodeId: sn, toNodeId, edgeIds: res.edgeIds });
            }
          }
        }
        const stillUnreach = stillAfterUnprot.filter((g) => !bestNoSig.has(g.id));
        if (stillUnreach.length > 0) {
          for (const sn of startNodes) {
            const reached = runReachableDijkstra(nsAdj, sn, { enforceContinuity: false });
            for (const [toNodeId, res] of reached.entries()) {
              const toGid = nodeToGroup.get(toNodeId);
              if (
                !toGid ||
                toGid === fromGroup.id ||
                bestNormal.has(toGid) ||
                bestIgnoreUnprot.has(toGid) ||
                bestNoSig.has(toGid)
              ) {
                continue;
              }
              const prev = bestNoCont.get(toGid);
              if (!prev || res.distanceM < prev.distanceM) {
                bestNoCont.set(toGid, { distanceM: res.distanceM, fromNodeId: sn, toNodeId, edgeIds: res.edgeIds });
              }
            }
          }
        }
      }
    }

    for (const toGroup of groups) {
      if (toGroup.id === fromGroup.id) {
        const rep = startNodes[0] ?? fromGroup.representativeNodeId;
        matrix[fromGroup.id][toGroup.id] = {
          fromGroupId: fromGroup.id,
          toGroupId: toGroup.id,
          status: "self",
          distanceM: 0,
          bestFromNodeId: rep,
          bestToNodeId: rep,
          sampleEdgeIds: [],
          reasonText: "出発地点（同一駅・車庫）",
        };
        continue;
      }

      const norm = bestNormal.get(toGroup.id);
      if (norm) {
        const fn = nodeById.get(norm.fromNodeId);
        const tn = nodeById.get(norm.toNodeId);
        matrix[fromGroup.id][toGroup.id] = {
          fromGroupId: fromGroup.id,
          toGroupId: toGroup.id,
          status: "reachable",
          distanceM: norm.distanceM,
          bestFromNodeId: norm.fromNodeId,
          bestToNodeId: norm.toNodeId,
          bestFromPlatform: fn?.platformNumber ?? fn?.stablingSlot,
          bestToPlatform: tn?.platformNumber ?? tn?.stablingSlot,
          sampleEdgeIds: norm.edgeIds,
          reasonText: "到達可能（信号・分岐連続）",
        };
        continue;
      }

      const unprot = bestIgnoreUnprot.get(toGroup.id);
      if (unprot) {
        matrix[fromGroup.id][toGroup.id] = {
          fromGroupId: fromGroup.id,
          toGroupId: toGroup.id,
          status: "blocked_by_unprotected_turnout",
          distanceM: unprot.distanceM,
          bestFromNodeId: unprot.fromNodeId,
          bestToNodeId: unprot.toNodeId,
          sampleEdgeIds: unprot.edgeIds,
          reasonText: "対向分岐（分岐方向）の手前に信号機が未設置のため進入不可。分岐手前に場内・入換信号機を設置してください",
        };
        continue;
      }

      const ns = bestNoSig.get(toGroup.id);
      if (ns) {
        matrix[fromGroup.id][toGroup.id] = {
          fromGroupId: fromGroup.id,
          toGroupId: toGroup.id,
          status: "blocked_by_signal",
          distanceM: ns.distanceM,
          bestFromNodeId: ns.fromNodeId,
          bestToNodeId: ns.toNodeId,
          sampleEdgeIds: ns.edgeIds,
          reasonText: "線路は接続しているが信号の向き（一方通行）で進入不可",
        };
        continue;
      }

      const nc = bestNoCont.get(toGroup.id);
      if (nc) {
        matrix[fromGroup.id][toGroup.id] = {
          fromGroupId: fromGroup.id,
          toGroupId: toGroup.id,
          status: "blocked_by_turnout",
          distanceM: nc.distanceM,
          bestFromNodeId: nc.fromNodeId,
          bestToNodeId: nc.toNodeId,
          sampleEdgeIds: nc.edgeIds,
          reasonText: "線路は接続しているが分岐器の向き（鋭角折返し禁止）で直通不可。渡り線または折返しが必要",
        };
        continue;
      }

      matrix[fromGroup.id][toGroup.id] = {
        fromGroupId: fromGroup.id,
        toGroupId: toGroup.id,
        status: "disconnected",
        distanceM: null,
        bestFromNodeId: null,
        bestToNodeId: null,
        sampleEdgeIds: [],
        reasonText: "物理的に線路が未接続",
      };
    }
  }

  // 直接隣接リンク（他の駅/車庫を通らずに到達できるペア）
  const collectDirectLinks = (adj: ReturnType<typeof buildAdjacencyIndex>, ignoreUnprotectedTurnouts = false) => {
    const map = new Map<string, Map<string, number>>();
    for (const fg of groups) {
      const inner = new Map<string, number>();
      const startNodes =
        options?.originNodeId && fg.nodeIds.includes(options.originNodeId)
          ? [options.originNodeId]
          : fg.nodeIds;
      for (const sn of startNodes) {
        const reached = runReachableDijkstra(adj, sn, {
          enforceContinuity: true,
          ignoreUnprotectedTurnouts,
          stopAtGroupMap: nodeToGroup,
          originGroupId: fg.id,
        });
        for (const [toNodeId, res] of reached.entries()) {
          const tg = nodeToGroup.get(toNodeId);
          if (!tg || tg === fg.id) continue;
          const prev = inner.get(tg);
          if (prev === undefined || res.distanceM < prev) inner.set(tg, res.distanceM);
        }
      }
      map.set(fg.id, inner);
    }
    return map;
  };

  const normDirect = collectDirectLinks(normalAdj, false);
  const directLinks: StationGraphLink[] = [];
  for (const [fg, targets] of normDirect.entries()) {
    for (const [tg, distM] of targets.entries()) {
      const bidirectional = Boolean(normDirect.get(tg)?.has(fg));
      directLinks.push({
        fromGroupId: fg,
        toGroupId: tg,
        distanceM: distM,
        reachable: true,
        bidirectional,
      });
    }
  }

  const unprotDirect = collectDirectLinks(normalAdj, true);
  const noSigDirect = collectDirectLinks(getNoSigAdj(), true);
  const blockedDirectLinks: StationGraphLink[] = [];
  const blockedSeen = new Set<string>();
  for (const [fg, targets] of unprotDirect.entries()) {
    for (const [tg, distM] of targets.entries()) {
      if (normDirect.get(fg)?.has(tg)) continue;
      blockedSeen.add(`${fg}|${tg}`);
      blockedDirectLinks.push({
        fromGroupId: fg,
        toGroupId: tg,
        distanceM: distM,
        reachable: false,
        bidirectional: false,
        blockedReason: "unprotected_turnout",
      });
    }
  }
  for (const [fg, targets] of noSigDirect.entries()) {
    for (const [tg, distM] of targets.entries()) {
      if (normDirect.get(fg)?.has(tg) || blockedSeen.has(`${fg}|${tg}`)) continue;
      blockedDirectLinks.push({
        fromGroupId: fg,
        toGroupId: tg,
        distanceM: distM,
        reachable: false,
        bidirectional: false,
        blockedReason: "signal",
      });
    }
  }

  const report: NetworkReachabilityReport = {
    groups,
    matrix,
    directLinks,
    blockedDirectLinks,
  };
  if (useCache) {
    reachabilityReportCache.set(graph, report);
  }
  return report;
}

export interface RouteAmbiguityResult {
  ambiguous: boolean;
  primaryPath: RoutePathEdge[] | null;
  alternativePath: RoutePathEdge[] | null;
  message: string;
}

/**
 * 支線・環状線・複々線等で、経由地が未指定のため複数経路が存在するかを検出する。
 */
export function detectRouteAmbiguity(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
  waypoints: RouteWaypoint[] = [],
): RouteAmbiguityResult {
  const primary = computeRoutePathWithWaypoints(graph, fromNodeId, toNodeId, waypoints);
  if (!primary) {
    return {
      ambiguous: false,
      primaryPath: null,
      alternativePath: null,
      message: "到達可能な経路が見つかりません（線路接続または信号の向きを確認）。",
    };
  }
  if (primary.length === 0) {
    return {
      ambiguous: false,
      primaryPath: primary,
      alternativePath: null,
      message: "環状線・同一駅発着のため、経由地を指定してください。",
    };
  }

  const primaryLen = primary.reduce((a, s) => a + s.edge.lengthM, 0);
  const pinnedEdgeIds = new Set<string>();
  for (const wp of waypoints) {
    if (wp.kind === "edge") pinnedEdgeIds.add(wp.refId);
    if (wp.kind === "signal") {
      const sig = graph.signals?.find((s) => s.id === wp.refId);
      if (sig) pinnedEdgeIds.add(sig.edgeId);
    }
  }

  // 主経路のうち本線/分岐エッジ（未固定）を1本ずつ除外して別ルートが存在するか探索
  const testEdges = primary
    .filter((s) => !pinnedEdgeIds.has(s.edge.id))
    .map((s) => s.edge.id);
  const primarySet = new Set(primary.map((s) => s.edge.id));

  for (const exId of testEdges.slice(0, 10)) {
    const alt = computeRoutePathWithWaypoints(graph, fromNodeId, toNodeId, waypoints, {
      excludedEdgeIds: new Set([exId]),
    });
    if (!alt || alt.length === 0) continue;
    const altLen = alt.reduce((a, s) => a + s.edge.lengthM, 0);
    // 同じ駅内の別番線回避のみは除外し、異なる区間エッジを通る場合を曖昧と判定
    const diffMainEdges = alt.filter(
      (s) => !primarySet.has(s.edge.id) && (s.edge.edgeRole === "mainline" || s.edge.edgeRole === undefined),
    );
    if (diffMainEdges.length > 0 && altLen <= Math.max(primaryLen * 3.5, primaryLen + 5000)) {
      return {
        ambiguous: true,
        primaryPath: primary,
        alternativePath: alt,
        message: "複数の経路候補があります（支線・環状線等）。経由地（駅・信号・線路地点）を指定すると経路を一意に固定できます。",
      };
    }
  }

  return {
    ambiguous: false,
    primaryPath: primary,
    alternativePath: null,
    message: "経路は一意に定まっています。",
  };
}

export function getNodeById(graph: TrackGraph, id: string): TrackNode | undefined {
  return graph.nodes.find((n) => n.id === id);
}

export function getEdgeBetween(
  graph: TrackGraph,
  aNodeId: string,
  bNodeId: string,
): { edge: TrackEdge; reversed: boolean } | null {
  for (const edge of graph.edges) {
    if (edge.fromNodeId === aNodeId && edge.toNodeId === bNodeId) {
      return { edge, reversed: false };
    }
    if (edge.toNodeId === aNodeId && edge.fromNodeId === bNodeId) {
      return { edge, reversed: true };
    }
  }
  return null;
}

/**
 * 接続エッジの接線ベクトルから駅・車庫の自然な向き（rad）を算出する。
 */
export function computeNodeOrientation(graph: TrackGraph, nodeId: string): number {
  const existing = getNodeById(graph, nodeId);
  const incident = graph.edges.filter((e) => e.fromNodeId === nodeId || e.toNodeId === nodeId);
  if (incident.length === 0) {
    return existing?.orientationRad ?? 0;
  }
  let sx = 0;
  let sy = 0;
  for (const e of incident) {
    const isStart = e.fromNodeId === nodeId;
    const t = isStart ? 0 : 1;
    const tan = curvatureAt(e.p0, e.p1, e.p2, e.p3, t).tangent;
    if (sx * tan.x + sy * tan.y < 0 && incident.length > 1) {
      sx -= tan.x;
      sy -= tan.y;
    } else {
      sx += tan.x;
      sy += tan.y;
    }
  }
  if (Math.hypot(sx, sy) < 1e-6) return 0;
  let angle = Math.atan2(sy, sx);
  if (angle > Math.PI / 2) angle -= Math.PI;
  if (angle < -Math.PI / 2) angle += Math.PI;
  return angle;
}

function lerpPt(a: Point2D, b: Point2D, t: number): Point2D {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/**
 * De Casteljau 分割により既存3次ベジェエッジをパラメータ t で2本に厳密分割し、
 * 新ノード（駅または分岐）を挿入する。曲線形状は一切変化しない。
 */
export function splitEdgeAtPoint(
  graph: TrackGraph,
  edgeId: string,
  tRaw: number,
  newNode: TrackNode,
): TrackGraph {
  const edge = graph.edges.find((e) => e.id === edgeId);
  if (!edge) return graph;

  const t = Math.max(0.08, Math.min(0.92, tRaw));
  const p01 = lerpPt(edge.p0, edge.p1, t);
  const p12 = lerpPt(edge.p1, edge.p2, t);
  const p23 = lerpPt(edge.p2, edge.p3, t);
  const p012 = lerpPt(p01, p12, t);
  const p123 = lerpPt(p12, p23, t);
  const mid = lerpPt(p012, p123, t);

  const tan = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, t).tangent;
  let angle = Math.atan2(tan.y, tan.x);
  if (angle > Math.PI / 2) angle -= Math.PI;
  if (angle < -Math.PI / 2) angle += Math.PI;

  const fromNode = getNodeById(graph, edge.fromNodeId);
  const toNode = getNodeById(graph, edge.toNodeId);

  const insertedNode: TrackNode = {
    ...newNode,
    position: mid,
    orientationRad: angle,
    km:
      fromNode && toNode
        ? Number((fromNode.km + (toNode.km - fromNode.km) * t).toFixed(2))
        : newNode.km,
  };

  const existingEdgeIds = new Set(graph.edges.map((e) => e.id));
  let idA = `${edge.id}-a`;
  let idB = `${edge.id}-b`;
  for (let n = 1; existingEdgeIds.has(idA) || existingEdgeIds.has(idB); n++) {
    idA = `${edge.id}-s${n}a`;
    idB = `${edge.id}-s${n}b`;
  }

  const edgeA: TrackEdge = refreshEdgeGeometry({
    ...edge,
    id: idA,
    toNodeId: insertedNode.id,
    p0: edge.p0,
    p1: p01,
    p2: p012,
    p3: mid,
  });

  const edgeB: TrackEdge = refreshEdgeGeometry({
    ...edge,
    id: idB,
    fromNodeId: insertedNode.id,
    p0: mid,
    p1: p123,
    p2: p23,
    p3: edge.p3,
  });

  // 既存信号が分割前エッジ上にあれば位置を再マップ
  const remappedSignals = (graph.signals ?? []).map((s) => {
    if (s.edgeId !== edgeId) return s;
    if (s.t <= t) {
      return { ...s, edgeId: edgeA.id, t: Math.max(0.05, Math.min(0.95, s.t / t)) };
    }
    return { ...s, edgeId: edgeB.id, t: Math.max(0.05, Math.min(0.95, (s.t - t) / (1 - t))) };
  });

  return {
    ...graph,
    nodes: [...graph.nodes, insertedNode],
    edges: [...graph.edges.filter((e) => e.id !== edgeId), edgeA, edgeB],
    signals: graph.signals ? remappedSignals : undefined,
  };
}

/**
 * 線路エッジ上の指定位置に「停止位置目標（先頭車両の停止位置のみを示すノード）」を設置する。
 * 信号機と同様に線路上をクリックして追加し、入換・スイッチバック・引上線の停止点として使う。
 */
export function placeStopMarkerOnEdge(
  graph: TrackGraph,
  edgeId: string,
  t: number,
  options?: { name?: string; canTurnback?: boolean },
): { graph: TrackGraph; node: TrackNode } | null {
  const edge = graph.edges.find((e) => e.id === edgeId);
  if (!edge) return null;
  const existingMarkers = graph.nodes.filter((n) => n.kind === "stop_marker");
  let seq = existingMarkers.length + 1;
  const ids = new Set(graph.nodes.map((n) => n.id));
  while (ids.has(`sm-${seq}`)) seq++;
  const node: TrackNode = {
    id: `sm-${seq}`,
    name: options?.name?.trim() || `停目${seq}`,
    kind: "stop_marker",
    position: { x: 0, y: 0 },
    tracks: 1,
    hasPassingSiding: false,
    canTurnback: options?.canTurnback ?? true,
    km: 0,
  };
  const next = splitEdgeAtPoint(graph, edgeId, t, node);
  const placed = next.nodes.find((n) => n.id === node.id);
  if (!placed) return null;
  return { graph: next, node: placed };
}

/**
 * 停止位置目標ノードを削除し、分割されていた前後の線路を 1 本のエッジへ復元する。
 */
export function deleteStopMarkerNode(graph: TrackGraph, nodeId: string): TrackGraph {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node || node.kind !== "stop_marker") return graph;
  const incident = graph.edges.filter((e) => e.fromNodeId === nodeId || e.toNodeId === nodeId);
  const remainingNodes = graph.nodes.filter((n) => n.id !== nodeId);

  let e1: TrackEdge | undefined;
  let e2: TrackEdge | undefined;
  if (incident.length === 2) {
    const a = incident[0];
    const b = incident[1];
    if (a.toNodeId === nodeId && b.fromNodeId === nodeId) {
      e1 = a;
      e2 = b;
    } else if (b.toNodeId === nodeId && a.fromNodeId === nodeId) {
      e1 = b;
      e2 = a;
    }
  }

  if (!e1 || !e2) {
    const incidentIds = new Set(incident.map((e) => e.id));
    return {
      ...graph,
      nodes: remainingNodes,
      edges: graph.edges.filter((e) => !incidentIds.has(e.id)),
      signals: graph.signals?.filter((s) => !incidentIds.has(s.edgeId)),
    };
  }

  const total = Math.max(1, e1.lengthM + e2.lengthM);
  const tSplit = Math.max(0.05, Math.min(0.95, e1.lengthM / total));
  const p0 = e1.p0;
  const p3 = e2.p3;
  const p1 = { x: p0.x + (e1.p1.x - p0.x) / tSplit, y: p0.y + (e1.p1.y - p0.y) / tSplit };
  const p2 = { x: p3.x + (e2.p2.x - p3.x) / (1 - tSplit), y: p3.y + (e2.p2.y - p3.y) / (1 - tSplit) };
  const baseId = e1.id.replace(/-(s\d+)?a$/, "");
  const usedIds = new Set(graph.edges.map((e) => e.id));
  usedIds.delete(e1.id);
  usedIds.delete(e2.id);
  let mergedId = baseId;
  for (let n = 1; usedIds.has(mergedId); n++) mergedId = `${baseId}-m${n}`;

  const merged: TrackEdge = refreshEdgeGeometry({
    ...e1,
    id: mergedId,
    fromNodeId: e1.fromNodeId,
    toNodeId: e2.toNodeId,
    p0,
    p1,
    p2,
    p3,
  });
  const signals = graph.signals?.map((s) => {
    if (s.edgeId === e1!.id) return { ...s, edgeId: mergedId, t: Math.max(0.05, Math.min(0.95, s.t * tSplit)) };
    if (s.edgeId === e2!.id) {
      return { ...s, edgeId: mergedId, t: Math.max(0.05, Math.min(0.95, tSplit + s.t * (1 - tSplit))) };
    }
    return s;
  });
  return {
    ...graph,
    nodes: remainingNodes,
    edges: [...graph.edges.filter((e) => e.id !== e1!.id && e.id !== e2!.id), merged],
    signals,
  };
}

interface EdgeTraversal {
  trainId: string;
  trainNumber: string;
  direction: "outbound" | "inbound";
  edgeId: string;
  startSec: number;
  endSec: number;
  fromNodeId: string;
  toNodeId: string;
}

const crossingPairsCache = new WeakMap<
  TrackGraph,
  Array<{ edgeA: string; edgeB: string; tA: number; tB: number }>
>();

function getCachedCrossingPairs(
  graph: TrackGraph,
): Array<{ edgeA: string; edgeB: string; tA: number; tB: number }> {
  const hit = crossingPairsCache.get(graph);
  if (hit) return hit;
  const pairs: Array<{ edgeA: string; edgeB: string; tA: number; tB: number }> = [];
  for (let i = 0; i < graph.edges.length; i++) {
    for (let j = i + 1; j < graph.edges.length; j++) {
      const x = findCrossingWithParams(graph.edges[i], graph.edges[j]);
      if (x) {
        pairs.push({
          edgeA: graph.edges[i].id,
          edgeB: graph.edges[j].id,
          tA: x.tA,
          tB: x.tB,
        });
      }
    }
  }
  crossingPairsCache.set(graph, pairs);
  return pairs;
}

const conflictPathCacheByGraph = new WeakMap<
  TrackGraph,
  Map<string, ReturnType<typeof computeRoutePathWithWaypoints>>
>();
const conflictAmbigCacheByGraph = new WeakMap<
  TrackGraph,
  Map<string, ReturnType<typeof detectRouteAmbiguity>>
>();

/**
 * ダイヤと線路網から競合・デッドロック・曲率半径逸脱・車庫容量超過・到達不能・複数経路を検出する。
 */
export function detectNetworkConflicts(
  graph: TrackGraph,
  timetable: Timetable,
  minAllowedRadiusM = 160,
): NetworkConflict[] {
  const conflicts: NetworkConflict[] = [];
  let seq = 1;
  const displayGroups = getStationDisplayGroups(graph);
  const displayGroupById = new Map(displayGroups.map((g) => [g.id, g]));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edgeByIdMap = new Map(graph.edges.map((e) => [e.id, e]));

  let legPathCache = conflictPathCacheByGraph.get(graph);
  if (!legPathCache) {
    legPathCache = new Map();
    conflictPathCacheByGraph.set(graph, legPathCache);
  }
  let ambigCache = conflictAmbigCacheByGraph.get(graph);
  if (!ambigCache) {
    ambigCache = new Map();
    conflictAmbigCacheByGraph.set(graph, ambigCache);
  }

  // 1) 曲率半径逸脱警告
  for (const edge of graph.edges) {
    if (Number.isFinite(edge.minCurveRadiusM) && edge.minCurveRadiusM < minAllowedRadiusM) {
      conflicts.push({
        id: `cf-curve-${seq++}`,
        severity: "warning",
        kind: "curve_radius",
        message: `区間 ${edge.id} の最小曲率半径 R=${Math.round(edge.minCurveRadiusM)}m が基準 R=${minAllowedRadiusM}m を下回っています。`,
        nodeIds: [edge.fromNodeId, edge.toNodeId],
        edgeIds: [edge.id],
        trainIds: [],
      });
    }
  }

  // 2) 車庫留置容量チェック（depotGroupId 単位で集約）
  const depotAssigned = new Map<string, Set<string>>();
  for (const tr of timetable.trains) {
    if (tr.isSpare) continue;
    const key = tr.trainsetId ?? tr.id;
    if (tr.originDepotNodeId) {
      const gId = getNodeGroupId(graph, tr.originDepotNodeId);
      const s = depotAssigned.get(gId) ?? new Set<string>();
      s.add(key);
      depotAssigned.set(gId, s);
    }
    if (tr.returnDepotNodeId) {
      const gId = getNodeGroupId(graph, tr.returnDepotNodeId);
      const s = depotAssigned.get(gId) ?? new Set<string>();
      s.add(key);
      depotAssigned.set(gId, s);
    }
  }
  const depotGroups = displayGroups.filter((g) => g.kind === "depot");
  for (const depot of depotGroups) {
    const cap = depot.stablingCapacity ?? depot.trackCount ?? 4;
    const count = depotAssigned.get(depot.id)?.size ?? 0;
    if (count > cap) {
      conflicts.push({
        id: `cf-depot-${seq++}`,
        severity: "warning",
        kind: "depot_capacity",
        message: `車庫「${depot.name}」の割当編成数（${count}編成）が留置容量（${cap}編成）を超過しています。留置線拡張または他車庫への回送を設定してください。`,
        nodeIds: depot.nodeIds,
        edgeIds: [],
        trainIds: [],
      });
    }
  }

  // 3) 駅番線占有の重複検出（stationGroupId + platformNumber で集約）
  const stationOccupancies = new Map<
    string,
    Array<{ trainId: string; trainNumber: string; platform: number; start: number; end: number }>
  >();

  const edgeTraversals: EdgeTraversal[] = [];

  for (const train of timetable.trains) {
    if (train.isSpare) continue;
    for (let i = 0; i < train.stops.length; i++) {
      const stop = train.stops[i];
      const groupId = getNodeGroupId(graph, stop.nodeId);
      if (!stop.pass) {
        const list = stationOccupancies.get(groupId) ?? [];
        list.push({
          trainId: train.id,
          trainNumber: train.number,
          platform: stop.platform,
          start: stop.arrivalSec,
          end: stop.departureSec,
        });
        stationOccupancies.set(groupId, list);
      }

      if (i < train.stops.length - 1) {
        const nextStop = train.stops[i + 1];
        const wps = stop.viaWaypoints ?? (i === 0 ? train.waypoints : undefined);
        let path: ReturnType<typeof computeRoutePathWithWaypoints>;
        if (!wps || wps.length === 0) {
          const pk = `${stop.nodeId}>${nextStop.nodeId}`;
          if (legPathCache.has(pk)) {
            path = legPathCache.get(pk)!;
          } else {
            path = computeRoutePathWithWaypoints(graph, stop.nodeId, nextStop.nodeId, []);
            legPathCache.set(pk, path);
          }
        } else {
          path = computeRoutePathWithWaypoints(graph, stop.nodeId, nextStop.nodeId, wps);
        }
        if (!path || (stop.nodeId !== nextStop.nodeId && path.length === 0)) {
          conflicts.push({
            id: `cf-unreach-${seq++}`,
            severity: "fatal",
            kind: "route_unreachable",
            message: `列車 ${train.number} の ${formatNodeDisplayName(graph, stop.nodeId)}→${formatNodeDisplayName(graph, nextStop.nodeId)} 区間が未接続または信号方向違反で到達不能です。`,
            nodeIds: [stop.nodeId, nextStop.nodeId],
            edgeIds: [],
            trainIds: [train.id],
          });
        } else {
          const totalLen = Math.max(1, path.reduce((a, s) => a + s.edge.lengthM, 0));
          let curSec = stop.departureSec;
          const totalSec = Math.max(1, nextStop.arrivalSec - stop.departureSec);
          for (const step of path) {
            const segSec = (step.edge.lengthM / totalLen) * totalSec;
            edgeTraversals.push({
              trainId: train.id,
              trainNumber: train.number,
              direction: train.direction,
              edgeId: step.edge.id,
              startSec: curSec,
              endSec: curSec + segSec,
              fromNodeId: step.fromNodeId,
              toNodeId: step.toNodeId,
            });
            curSec += segSec;
          }
        }
      }
    }

    // 複数経路（支線・環状線等）の曖昧チェック（先頭〜末尾の代表区間・グラフ単位キャッシュ）
    if (train.stops.length >= 2 && (!train.waypoints || train.waypoints.length === 0)) {
      const s0 = train.stops[0];
      const sLast = train.stops[train.stops.length - 1];
      const ak = `${s0.nodeId}>${sLast.nodeId}`;
      let amb = ambigCache.get(ak);
      if (!amb) {
        amb = detectRouteAmbiguity(graph, s0.nodeId, sLast.nodeId, []);
        ambigCache.set(ak, amb);
      }
      if (amb.ambiguous) {
        conflicts.push({
          id: `cf-ambig-${seq++}`,
          severity: "warning",
          kind: "route_ambiguous",
          message: `列車 ${train.number}: ${amb.message}`,
          nodeIds: [s0.nodeId, sLast.nodeId],
          edgeIds: [],
          trainIds: [train.id],
        });
      }
    }
  }

  for (const [groupId, list] of stationOccupancies.entries()) {
    const group = displayGroupById.get(groupId);
    const nodeName = group?.name ?? nodeById.get(groupId)?.name ?? groupId;
    // 番線ごとにバケット化し開始時刻順スイープラインで O(K log K) 判定
    const byPlat = new Map<number, typeof list>();
    for (const item of list) {
      const pl = byPlat.get(item.platform);
      if (pl) pl.push(item);
      else byPlat.set(item.platform, [item]);
    }
    for (const pl of byPlat.values()) {
      if (pl.length < 2) continue;
      pl.sort((a, b) => a.start - b.start);
      for (let i = 0; i < pl.length; i++) {
        const a = pl[i];
        for (let j = i + 1; j < pl.length; j++) {
          const b = pl[j];
          if (b.start >= a.end) break;
          conflicts.push({
            id: `cf-plat-${seq++}`,
            severity: "fatal",
            kind: "platform_conflict",
            message: `${nodeName} ${a.platform}番線で列車 ${a.trainNumber} と ${b.trainNumber} の停車時刻が重複しています。`,
            nodeIds: group?.nodeIds ?? [groupId],
            edgeIds: [],
            trainIds: [a.trainId, b.trainId],
          });
        }
      }
    }
  }

  // 4) 単線区間の逆方向同時進入（エッジ別バケット＋スイープライン O(M log M)）
  const travByEdge = new Map<string, EdgeTraversal[]>();
  for (const trv of edgeTraversals) {
    const list = travByEdge.get(trv.edgeId);
    if (list) list.push(trv);
    else travByEdge.set(trv.edgeId, [trv]);
  }
  for (const [edgeId, list] of travByEdge.entries()) {
    const edge = edgeByIdMap.get(edgeId);
    if (!edge || edge.tracks !== 1 || list.length < 2) continue;
    list.sort((a, b) => a.startSec - b.startSec);
    const fromName = nodeById.get(edge.fromNodeId)?.name ?? edge.fromNodeId;
    const toName = nodeById.get(edge.toNodeId)?.name ?? edge.toNodeId;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (b.startSec >= a.endSec) break;
        if (a.trainId === b.trainId) continue;
        if (a.fromNodeId !== b.toNodeId) continue;
        conflicts.push({
          id: `cf-single-${seq++}`,
          severity: "fatal",
          kind: "single_track_collision",
          message: `単線区間 ${fromName}〜${toName} で逆方向列車 ${a.trainNumber}・${b.trainNumber} が同時進入しています（行き違い不能）。`,
          nodeIds: [edge.fromNodeId, edge.toNodeId],
          edgeIds: [edge.id],
          trainIds: [a.trainId, b.trainId],
        });
      }
    }
  }

  // 4b) 平面交差（両渡り・ダイヤモンドクロッシング）での同時刻帯通過チェック（交差キャッシュ＋2ポインタ O(N log N)）
  const crossingPairs = getCachedCrossingPairs(graph);
  if (crossingPairs.length > 0) {
    for (const cp of crossingPairs) {
      const listA = travByEdge.get(cp.edgeA);
      const listB = travByEdge.get(cp.edgeB);
      if (!listA || !listB) continue;
      const eA = edgeByIdMap.get(cp.edgeA)!;
      const eB = edgeByIdMap.get(cp.edgeB)!;
      const timesA = listA
        .map((a) => ({
          trv: a,
          t: a.startSec + (a.endSec - a.startSec) * (a.fromNodeId === eA.fromNodeId ? cp.tA : 1 - cp.tA),
        }))
        .sort((x, y) => x.t - y.t);
      const timesB = listB
        .map((b) => ({
          trv: b,
          t: b.startSec + (b.endSec - b.startSec) * (b.fromNodeId === eB.fromNodeId ? cp.tB : 1 - cp.tB),
        }))
        .sort((x, y) => x.t - y.t);
      let jStart = 0;
      for (let i = 0; i < timesA.length; i++) {
        const a = timesA[i];
        while (jStart < timesB.length && timesB[jStart].t < a.t - 20) jStart++;
        for (let j = jStart; j < timesB.length; j++) {
          const b = timesB[j];
          if (b.t > a.t + 20) break;
          if (a.trv.trainId === b.trv.trainId) continue;
          conflicts.push({
            id: `cf-xing-${seq++}`,
            severity: "fatal",
            kind: "crossing_collision",
            message: `平面交差（${cp.edgeA}×${cp.edgeB}）で列車 ${a.trv.trainNumber}・${b.trv.trainNumber} が同時刻に交差通過しています。`,
            nodeIds: [],
            edgeIds: [cp.edgeA, cp.edgeB],
            trainIds: [a.trv.trainId, b.trv.trainId],
          });
        }
      }
    }
  }

  // 5) 閉塞循環
  const multiEdgePair = new Map<string, Set<string>>();
  for (const conflict of conflicts) {
    if (conflict.kind === "single_track_collision" && conflict.trainIds.length === 2) {
      const key = [...conflict.trainIds].sort().join("|");
      const edges = multiEdgePair.get(key) ?? new Set<string>();
      for (const eId of conflict.edgeIds) edges.add(eId);
      multiEdgePair.set(key, edges);
    }
  }
  for (const [key, edges] of multiEdgePair.entries()) {
    if (edges.size >= 2) {
      conflicts.push({
        id: `cf-deadlock-${seq++}`,
        severity: "fatal",
        kind: "circular_deadlock",
        message: `複数単線区間にわたる閉塞循環デッドロックの恐れがあります（対象列車: ${key.replace("|", ", ")}）。`,
        nodeIds: [],
        edgeIds: [...edges],
        trainIds: key.split("|"),
      });
    }
  }

  // 6) 車両運用・留置整合チェック（trainsetId が設定されている非予備列車のみ対象）
  const tripsByTrainset = new Map<string, Timetable["trains"]>();
  for (const tr of timetable.trains) {
    if (tr.isSpare || !tr.trainsetId || tr.stops.length < 2) continue;
    const list = tripsByTrainset.get(tr.trainsetId) ?? [];
    list.push(tr);
    tripsByTrainset.set(tr.trainsetId, list);
  }

  const startSlotOwners = new Map<string, string[]>();
  const startCountByGroup = new Map<string, number>();
  const endCountByGroup = new Map<string, number>();

  for (const [setId, list] of tripsByTrainset.entries()) {
    const ordered = [...list].sort((a, b) => a.stops[0].departureSec - b.stops[0].departureSec);
    const firstTrip = ordered[0];
    const lastTrip = ordered[ordered.length - 1];
    const startNodeId = firstTrip.stops[0].nodeId;
    const endNodeId = lastTrip.stops[lastTrip.stops.length - 1].nodeId;
    const startNode = getNodeById(graph, startNodeId);

    // 同一留置スロットからの重複出庫チェック
    if (startNode && startNode.kind === "depot" && startNode.stablingSlot !== undefined) {
      const owners = startSlotOwners.get(startNode.id) ?? [];
      owners.push(setId);
      startSlotOwners.set(startNode.id, owners);
    }

    const sg = getNodeGroupId(graph, startNodeId);
    const eg = getNodeGroupId(graph, endNodeId);
    startCountByGroup.set(sg, (startCountByGroup.get(sg) ?? 0) + 1);
    endCountByGroup.set(eg, (endCountByGroup.get(eg) ?? 0) + 1);

    // 連続運用のワープ / 時刻重複チェック
    for (let i = 0; i < ordered.length - 1; i++) {
      const cur = ordered[i];
      const next = ordered[i + 1];
      const curEnd = cur.stops[cur.stops.length - 1];
      const nextStart = next.stops[0];
      const curEndGroup = getNodeGroupId(graph, curEnd.nodeId);
      const nextStartGroup = getNodeGroupId(graph, nextStart.nodeId);
      if (curEndGroup !== nextStartGroup) {
        conflicts.push({
          id: `cf-warp-pos-${seq++}`,
          severity: "warning",
          kind: "trainset_warp",
          message: `編成 ${setId} の列車 ${cur.number} 終着（${formatNodeDisplayName(graph, curEnd.nodeId)}）と次列車 ${next.number} 始発（${formatNodeDisplayName(graph, nextStart.nodeId)}）が一致せずワープが発生します。`,
          nodeIds: [curEnd.nodeId, nextStart.nodeId],
          edgeIds: [],
          trainIds: [cur.id, next.id],
        });
      } else if (curEnd.nodeId !== nextStart.nodeId) {
        conflicts.push({
          id: `cf-warp-plat-${seq++}`,
          severity: "warning",
          kind: "trainset_warp",
          message: `編成 ${setId} の列車 ${cur.number} 到着番線（${formatNodeDisplayName(graph, curEnd.nodeId)}）と次列車 ${next.number} 出発番線（${formatNodeDisplayName(graph, nextStart.nodeId)}）が一致していません（ワープ防止のため番線一致が必要です）。`,
          nodeIds: [curEnd.nodeId, nextStart.nodeId],
          edgeIds: [],
          trainIds: [cur.id, next.id],
        });
      }
      if (nextStart.departureSec < curEnd.arrivalSec) {
        conflicts.push({
          id: `cf-warp-time-${seq++}`,
          severity: "warning",
          kind: "trainset_warp",
          message: `編成 ${setId} の列車 ${cur.number} 到着時刻より前に次列車 ${next.number} が発車しています（${formatNodeDisplayName(graph, curEnd.nodeId)}）。`,
          nodeIds: [curEnd.nodeId],
          edgeIds: [],
          trainIds: [cur.id, next.id],
        });
      }
    }
  }

  // 空き独立編成（担当列車0本）の所属留置スロット重複も検出
  if (timetable.trainsets) {
    for (const ts of timetable.trainsets) {
      if (ts.assignedTrainIds.length > 0 || !ts.homeNodeId) continue;
      const hn = getNodeById(graph, ts.homeNodeId);
      if (hn && hn.kind === "depot" && hn.stablingSlot !== undefined) {
        const owners = startSlotOwners.get(hn.id) ?? [];
        if (!owners.includes(ts.id)) {
          owners.push(ts.id);
          startSlotOwners.set(hn.id, owners);
        }
      }
    }
  }

  for (const [nodeId, owners] of startSlotOwners.entries()) {
    if (owners.length > 1) {
      const node = getNodeById(graph, nodeId);
      conflicts.push({
        id: `cf-slot-${seq++}`,
        severity: "warning",
        kind: "depot_slot_overlap",
        message: `車庫留置線「${node?.name ?? nodeId}（${node?.stablingSlot}番線）」に複数編成（${owners.join(", ")}）が重複配置されています。「時刻表・運用」→「車両編成・割当」で留置番線を変更するか、重複自動解消を実行してください。`,
        nodeIds: [nodeId],
        edgeIds: [],
        trainIds: [],
      });
    }
  }

  const allGroups = new Set([...startCountByGroup.keys(), ...endCountByGroup.keys()]);
  for (const gId of allGroups) {
    const sCnt = startCountByGroup.get(gId) ?? 0;
    const eCnt = endCountByGroup.get(gId) ?? 0;
    if (sCnt !== eCnt) {
      const gName = getStationDisplayGroups(graph).find((g) => g.id === gId)?.name ?? gId;
      conflicts.push({
        id: `cf-bal-${seq++}`,
        severity: "warning",
        kind: "fleet_balance_mismatch",
        message: `「${gName}」の運行開始時編成数（${sCnt}編成）と終了時編成数（${eCnt}編成）が一致していません。`,
        nodeIds: [gId],
        edgeIds: [],
        trainIds: [],
      });
    }
  }

  return conflicts;
}

/**
 * 駅または車庫グループの名称を、配線・信号・位置を再構築せずに安全に更新する。
 */
export function renameStationOrDepot(
  graph: TrackGraph,
  groupId: string,
  newName: string,
): TrackGraph {
  const trimmed = newName.trim();
  if (!trimmed) return graph;

  const hasGroup = graph.stationGroups?.some((g) => g.id === groupId);
  const hasNode = graph.nodes.some(
    (n) => n.stationGroupId === groupId || n.depotGroupId === groupId || n.id === groupId,
  );
  if (!hasGroup && !hasNode) return graph;

  return {
    ...graph,
    stationGroups: graph.stationGroups?.map((sg) =>
      sg.id === groupId ? { ...sg, name: trimmed } : sg,
    ),
    nodes: graph.nodes.map((n) => {
      if (n.stationGroupId === groupId) {
        if (n.kind === "station") return { ...n, name: trimmed };
        if (n.id.includes("-w")) return { ...n, name: `${trimmed}西${n.platformNumber ?? ""}` };
        if (n.id.includes("-e")) return { ...n, name: `${trimmed}東${n.platformNumber ?? ""}` };
        return n;
      }
      if (n.depotGroupId === groupId) {
        if (n.kind === "depot") return { ...n, name: trimmed };
        if (n.id === `${groupId}-entry`) return { ...n, name: `${trimmed}入口` };
        if (n.id === `${groupId}-ladder`) return { ...n, name: `${trimmed}分岐元` };
        if (n.id.includes("-l")) {
          const suffix = n.id.slice(n.id.lastIndexOf("-l") + 2);
          return { ...n, name: `${trimmed}分岐${suffix}` };
        }
        if (n.id.endsWith("-in")) {
          return { ...n, name: `${trimmed}${n.stablingSlot ?? ""}番線口` };
        }
        return n;
      }
      if (n.id === groupId) {
        return { ...n, name: trimmed };
      }
      return n;
    }),
  };
}

/**
 * 駅または車庫グループ全体（所属ノード・線路・ホーム・信号・分岐器・接続外部エッジ）を一括削除する。
 */
export function deleteStationOrDepotGroup(
  graph: TrackGraph,
  groupId: string,
): { graph: TrackGraph; removedName: string; kind: "station" | "depot" } | null {
  const groupMeta = graph.stationGroups?.find((g) => g.id === groupId);
  const fallbackNode = graph.nodes.find((n) => n.id === groupId);
  if (!groupMeta && !fallbackNode) return null;

  const removedName = groupMeta?.name ?? fallbackNode?.name ?? groupId;
  const kind: "station" | "depot" =
    groupMeta?.kind ?? (fallbackNode?.kind === "depot" ? "depot" : "station");

  const removedNodeIds = new Set<string>();
  for (const n of graph.nodes) {
    if (n.stationGroupId === groupId || n.depotGroupId === groupId || n.id === groupId) {
      removedNodeIds.add(n.id);
    }
  }

  const removedEdgeIds = new Set<string>();
  for (const e of graph.edges) {
    if (
      e.stationGroupId === groupId ||
      e.depotGroupId === groupId ||
      removedNodeIds.has(e.fromNodeId) ||
      removedNodeIds.has(e.toNodeId)
    ) {
      removedEdgeIds.add(e.id);
    }
  }

  return {
    removedName,
    kind,
    graph: {
      ...graph,
      nodes: graph.nodes.filter((n) => !removedNodeIds.has(n.id)),
      edges: graph.edges.filter((e) => !removedEdgeIds.has(e.id)),
      signals: (graph.signals ?? []).filter((s) => !removedEdgeIds.has(s.edgeId)),
      crossovers: graph.crossovers.filter(
        (x) => !removedNodeIds.has(x.nodeId) && (!x.edgeId || !removedEdgeIds.has(x.edgeId)),
      ),
      platforms: (graph.platforms ?? []).filter((p) => p.stationGroupId !== groupId),
      stationGroups: (graph.stationGroups ?? []).filter((g) => g.id !== groupId),
    },
  };
}
