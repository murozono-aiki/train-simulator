import { curvatureAt, refreshEdgeGeometry } from "./bezier";
import type {
  Crossover,
  NetworkConflict,
  Point2D,
  StationLayout,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TurnoutNumber,
} from "./types";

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

export interface RoutePathEdge {
  edge: TrackEdge;
  reversed: boolean;
  fromNodeId: string;
  toNodeId: string;
}

/**
 * 2ノード間の最短軌道経路を探索する（Dijkstra）。
 */
export function computeRoutePath(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
): RoutePathEdge[] | null {
  if (fromNodeId === toNodeId) return [];

  const dist = new Map<string, number>();
  const prev = new Map<string, { nodeId: string; step: RoutePathEdge }>();
  const visited = new Set<string>();
  dist.set(fromNodeId, 0);

  while (true) {
    let curId: string | null = null;
    let curDist = Number.POSITIVE_INFINITY;
    for (const [id, d] of dist.entries()) {
      if (!visited.has(id) && d < curDist) {
        curDist = d;
        curId = id;
      }
    }
    if (curId === null) break;
    if (curId === toNodeId) break;
    visited.add(curId);

    for (const edge of graph.edges) {
      let nextId: string | null = null;
      let reversed = false;
      if (edge.fromNodeId === curId) {
        nextId = edge.toNodeId;
        reversed = false;
      } else if (edge.toNodeId === curId) {
        nextId = edge.fromNodeId;
        reversed = true;
      }
      if (!nextId || visited.has(nextId)) continue;
      const alt = curDist + Math.max(1, edge.lengthM);
      if (alt < (dist.get(nextId) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextId, alt);
        prev.set(nextId, {
          nodeId: curId,
          step: { edge, reversed, fromNodeId: curId, toNodeId: nextId },
        });
      }
    }
  }

  if (!prev.has(toNodeId)) return null;
  const path: RoutePathEdge[] = [];
  let cursor = toNodeId;
  while (cursor !== fromNodeId) {
    const entry = prev.get(cursor);
    if (!entry) break;
    path.push(entry.step);
    cursor = entry.nodeId;
  }
  return path.reverse();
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
    // エッジが逆向きになる場合は基準方向に揃えて平均
    const dx = isStart ? tan.x : tan.x;
    const dy = isStart ? tan.y : tan.y;
    if (sx * dx + sy * dy < 0 && incident.length > 1) {
      sx -= dx;
      sy -= dy;
    } else {
      sx += dx;
      sy += dy;
    }
  }
  if (Math.hypot(sx, sy) < 1e-6) return 0;
  let angle = Math.atan2(sy, sx);
  // 文字やホームが逆さまにならないよう [-PI/2, PI/2] に正規化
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

  const edgeA: TrackEdge = refreshEdgeGeometry({
    ...edge,
    id: `${edge.id}-a`,
    toNodeId: insertedNode.id,
    p0: edge.p0,
    p1: p01,
    p2: p012,
    p3: mid,
  });

  const edgeB: TrackEdge = refreshEdgeGeometry({
    ...edge,
    id: `${edge.id}-b`,
    fromNodeId: insertedNode.id,
    p0: mid,
    p1: p123,
    p2: p23,
    p3: edge.p3,
  });

  return {
    ...graph,
    nodes: [...graph.nodes, insertedNode],
    edges: [...graph.edges.filter((e) => e.id !== edgeId), edgeA, edgeB],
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

/**
 * ダイヤと線路網から競合・デッドロック・曲率半径逸脱・車庫容量超過を検出する。
 */
export function detectNetworkConflicts(
  graph: TrackGraph,
  timetable: Timetable,
  minAllowedRadiusM = 160,
): NetworkConflict[] {
  const conflicts: NetworkConflict[] = [];
  let seq = 1;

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

  // 2) 車庫留置容量チェック
  const depotAssigned = new Map<string, Set<string>>();
  for (const tr of timetable.trains) {
    if (tr.isSpare) continue;
    const key = tr.trainsetId ?? tr.id;
    if (tr.originDepotNodeId) {
      const s = depotAssigned.get(tr.originDepotNodeId) ?? new Set<string>();
      s.add(key);
      depotAssigned.set(tr.originDepotNodeId, s);
    }
    if (tr.returnDepotNodeId) {
      const s = depotAssigned.get(tr.returnDepotNodeId) ?? new Set<string>();
      s.add(key);
      depotAssigned.set(tr.returnDepotNodeId, s);
    }
  }
  for (const depot of graph.nodes.filter((n) => n.kind === "depot")) {
    const cap = depot.stablingCapacity ?? 4;
    const count = depotAssigned.get(depot.id)?.size ?? 0;
    if (count > cap) {
      conflicts.push({
        id: `cf-depot-${seq++}`,
        severity: "warning",
        kind: "depot_capacity",
        message: `車庫「${depot.name}」の割当編成数（${count}編成）が留置容量（${cap}編成）を超過しています。留置線拡張または他車庫への回送を設定してください。`,
        nodeIds: [depot.id],
        edgeIds: [],
        trainIds: [],
      });
    }
  }

  // 3) 駅番線占有の重複検出
  const stationOccupancies = new Map<
    string,
    Array<{ trainId: string; trainNumber: string; platform: number; start: number; end: number }>
  >();

  const edgeTraversals: EdgeTraversal[] = [];

  for (const train of timetable.trains) {
    if (train.isSpare) continue;
    for (let i = 0; i < train.stops.length; i++) {
      const stop = train.stops[i];
      if (!stop.pass) {
        const list = stationOccupancies.get(stop.nodeId) ?? [];
        list.push({
          trainId: train.id,
          trainNumber: train.number,
          platform: stop.platform,
          start: stop.arrivalSec,
          end: stop.departureSec,
        });
        stationOccupancies.set(stop.nodeId, list);
      }

      if (i < train.stops.length - 1) {
        const nextStop = train.stops[i + 1];
        const link = getEdgeBetween(graph, stop.nodeId, nextStop.nodeId);
        if (link) {
          edgeTraversals.push({
            trainId: train.id,
            trainNumber: train.number,
            direction: train.direction,
            edgeId: link.edge.id,
            startSec: stop.departureSec,
            endSec: nextStop.arrivalSec,
            fromNodeId: stop.nodeId,
            toNodeId: nextStop.nodeId,
          });
        }
      }
    }
  }

  for (const [nodeId, list] of stationOccupancies.entries()) {
    const node = getNodeById(graph, nodeId);
    const nodeName = node?.name ?? nodeId;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.platform === b.platform && a.start < b.end && b.start < a.end) {
          conflicts.push({
            id: `cf-plat-${seq++}`,
            severity: "fatal",
            kind: "platform_conflict",
            message: `${nodeName} ${a.platform}番線で列車 ${a.trainNumber} と ${b.trainNumber} の停車時刻が重複しています。`,
            nodeIds: [nodeId],
            edgeIds: [],
            trainIds: [a.trainId, b.trainId],
          });
        }
      }
    }
  }

  // 4) 単線区間の逆方向同時進入（複線・複々線は衝突なし）
  const singleEdges = new Set(graph.edges.filter((e) => e.tracks === 1).map((e) => e.id));
  for (let i = 0; i < edgeTraversals.length; i++) {
    for (let j = i + 1; j < edgeTraversals.length; j++) {
      const a = edgeTraversals[i];
      const b = edgeTraversals[j];
      if (!singleEdges.has(a.edgeId) || a.edgeId !== b.edgeId) continue;
      if (a.trainId === b.trainId) continue;
      if (a.fromNodeId !== b.toNodeId) continue;
      if (a.startSec < b.endSec && b.startSec < a.endSec) {
        const edge = graph.edges.find((e) => e.id === a.edgeId)!;
        const fromName = getNodeById(graph, edge.fromNodeId)?.name ?? edge.fromNodeId;
        const toName = getNodeById(graph, edge.toNodeId)?.name ?? edge.toNodeId;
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

  return conflicts;
}
