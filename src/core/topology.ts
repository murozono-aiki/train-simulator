import type {
  Crossover,
  NetworkConflict,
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
    if (allowFaultOverride && requestedDirection !== "straight") {
      return {
        allowed: true,
        speedLimitKmh: 25,
        reason: "信号・ポイント故障のため手信号代用・徐行（25km/h）で通過",
        requiresManualPilot: true,
      };
    }
    if (allowFaultOverride && requestedDirection === "straight") {
      return {
        allowed: true,
        speedLimitKmh: 25,
        reason: "ポイント不転換のため定位確認のうえ徐行（25km/h）で通過",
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

  // 両渡り・片渡り共通：交差進路または本線直通との同時使用を禁止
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
 * 2ノード間の最短軌道経路を探索する（BFS/Dijkstra）。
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
 * ダイヤと線路網から競合・デッドロック・曲率半径逸脱を検出する。
 * - 単線行き違い不能（同時刻・逆方向の単線区間進入）
 * - 番線競合（同一駅・同一番線の占有重複）
 * - 閉塞循環（逆方向列車が隣接単線区間で互いに待ち合う循環構造）
 * - 曲率半径基準下回り（最小半径 R < 160m の警告）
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

  // 2) 駅番線占有の重複検出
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

  // 3) 単線区間の逆方向同時進入（行き違い不能）
  const singleEdges = new Set(graph.edges.filter((e) => e.tracks === 1).map((e) => e.id));
  for (let i = 0; i < edgeTraversals.length; i++) {
    for (let j = i + 1; j < edgeTraversals.length; j++) {
      const a = edgeTraversals[i];
      const b = edgeTraversals[j];
      if (!singleEdges.has(a.edgeId) || a.edgeId !== b.edgeId) continue;
      if (a.trainId === b.trainId) continue;
      if (a.fromNodeId !== b.toNodeId) continue; // 逆方向のみチェック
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

  // 4) 閉塞循環（待避設備のない単線ノードを跨ぐ相互待機）
  const waitGraph = new Map<string, Set<string>>();
  for (const conflict of conflicts) {
    if (conflict.kind === "single_track_collision" && conflict.trainIds.length === 2) {
      const [tA, tB] = conflict.trainIds;
      const sA = waitGraph.get(tA) ?? new Set<string>();
      sA.add(tB);
      waitGraph.set(tA, sA);
    }
  }

  // 2列車以上が複数単線区間で逆方向衝突を起こす場合、閉塞循環リスクとして報告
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
