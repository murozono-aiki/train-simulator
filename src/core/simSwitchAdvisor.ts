import { curvatureAt, getCachedArcLengthTable, sampleByDistance } from "./bezier";
import {
  chooseManualNextEdge,
  findForwardContinuationPath,
  getEdgeExitNodeId,
  type LegStep,
} from "./simRouting";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getNodeGroupId,
  getStationDisplayGroups,
} from "./topology";
import type {
  Point2D,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainRuntimeState,
} from "./types";

export interface UpcomingSwitchBranchOption {
  edgeId: string;
  targetNodeId: string;
  direction: "left" | "straight" | "right";
  directionLabel: string;
  destinationLabel: string;
  label: string;
  isPlanned: boolean;
}

export interface UpcomingSwitchInfo {
  order: number;
  nodeId: string;
  nodeName: string;
  distanceAheadM: number;
  options: UpcomingSwitchBranchOption[];
}

export interface TrainTurnbackStopCandidate {
  stopIndex: number;
  stationGroupId: string;
  stationName: string;
  turnbackNodeId: string;
  turnbackPlatform: number;
  /** 片渡り線＋停止位置目標で反対方向へ折り返す場合の引上げ先停止目標ノードID */
  stopMarkerNodeId?: string;
  stopMarkerName?: string;
  requiresPlatformChange: boolean;
  arrivalSec: number;
  pass: boolean;
  reasonLabel: string;
}

interface GraphReachCache {
  nodeToGroup: Map<string, boolean>;
  nodeToNode: Map<string, boolean>;
  nodeById: Map<string, TrackNode>;
  edgeById: Map<string, TrackEdge>;
  groups: ReturnType<typeof getStationDisplayGroups>;
  groupById: Map<string, ReturnType<typeof getStationDisplayGroups>[number]>;
  nodesByGroupId: Map<string, TrackNode[]>;
  stopMarkers: TrackNode[];
  edgesByNode: Map<string, TrackEdge[]>;
}

const graphReachCacheMap = new WeakMap<TrackGraph, GraphReachCache>();

function getGraphReachCache(graph: TrackGraph): GraphReachCache {
  let cache = graphReachCacheMap.get(graph);
  if (!cache) {
    const nodeById = new Map<string, TrackNode>();
    for (const n of graph.nodes) nodeById.set(n.id, n);
    const edgeById = new Map<string, TrackEdge>();
    for (const e of graph.edges) edgeById.set(e.id, e);
    const groups = getStationDisplayGroups(graph);
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const nodesByGroupId = new Map<string, TrackNode[]>();
    const stopMarkers: TrackNode[] = [];
    for (const n of graph.nodes) {
      if (n.kind === "stop_marker" && n.canTurnback !== false) {
        stopMarkers.push(n);
        continue;
      }
      if (n.kind !== "station" && n.kind !== "depot") continue;
      const gId = getNodeGroupId(graph, n.id);
      const list = nodesByGroupId.get(gId);
      if (list) list.push(n);
      else nodesByGroupId.set(gId, [n]);
    }
    for (const list of nodesByGroupId.values()) {
      list.sort((a, b) => (a.platformNumber ?? a.stablingSlot ?? 0) - (b.platformNumber ?? b.stablingSlot ?? 0));
    }
    cache = {
      nodeToGroup: new Map(),
      nodeToNode: new Map(),
      nodeById,
      edgeById,
      groups,
      groupById,
      nodesByGroupId,
      stopMarkers,
      edgesByNode: buildEdgesByNode(graph),
    };
    graphReachCacheMap.set(graph, cache);
  }
  return cache;
}

function canReachNodeWithoutSwitchback(
  graph: TrackGraph,
  fromNodeId: string,
  toNodeId: string,
): boolean {
  if (fromNodeId === toNodeId) return false;
  const cache = getGraphReachCache(graph);
  const key = `${fromNodeId}=>${toNodeId}`;
  const cached = cache.nodeToNode.get(key);
  if (cached !== undefined) return cached;
  const p = computeRoutePathWithWaypoints(graph, fromNodeId, toNodeId, [], {
    allowSwitchback: false,
  });
  const ok = Boolean(p && p.length > 0);
  cache.nodeToNode.set(key, ok);
  return ok;
}

function canReachGroupWithoutSwitchback(
  graph: TrackGraph,
  fromNodeId: string,
  targetGroupId: string,
  targetNodes: TrackNode[],
): boolean {
  const cache = getGraphReachCache(graph);
  const key = `${fromNodeId}=>G:${targetGroupId}`;
  const cached = cache.nodeToGroup.get(key);
  if (cached !== undefined) return cached;
  let ok = false;
  for (const tn of targetNodes) {
    if (canReachNodeWithoutSwitchback(graph, fromNodeId, tn.id)) {
      ok = true;
      break;
    }
  }
  cache.nodeToGroup.set(key, ok);
  return ok;
}

function unitTangentAtNode(edge: TrackEdge, nodeId: string, incoming: boolean): Point2D {
  if (incoming) {
    if (edge.toNodeId === nodeId) {
      return curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 1).tangent;
    }
    const t0 = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 0).tangent;
    return { x: -t0.x, y: -t0.y };
  }
  if (edge.fromNodeId === nodeId) {
    return curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 0).tangent;
  }
  const t1 = curvatureAt(edge.p0, edge.p1, edge.p2, edge.p3, 1).tangent;
  return { x: -t1.x, y: -t1.y };
}

function samplePointAlongOutgoingEdge(edge: TrackEdge, fromNodeId: string): Point2D {
  const reversed = edge.toNodeId === fromNodeId;
  const lut = getCachedArcLengthTable(edge);
  // S字分岐は入口接線が本線と平行なため、十分先（長さの65%または最大220m）をサンプルして左右を判定する
  const probeDist = Math.min(edge.lengthM, Math.max(edge.lengthM * 0.65, Math.min(edge.lengthM, 220)));
  const distFromP0 = reversed ? Math.max(0, edge.lengthM - probeDist) : probeDist;
  return sampleByDistance(lut, distFromP0).point;
}

function buildEdgesByNode(graph: TrackGraph): Map<string, TrackEdge[]> {
  const map = new Map<string, TrackEdge[]>();
  for (const e of graph.edges) {
    const fl = map.get(e.fromNodeId);
    if (fl) fl.push(e);
    else map.set(e.fromNodeId, [e]);
    const tl = map.get(e.toNodeId);
    if (tl) tl.push(e);
    else map.set(e.toNodeId, [e]);
  }
  return map;
}

/**
 * 分岐先のエッジを前方へ最大数区間たどり、人間に分かりやすい方面・番線ラベルを推定する。
 * 自動生成の英字エッジ ID（e-m-12 等）はラベルに含めない。
 */
function describeBranchDestination(
  graph: TrackGraph,
  startEdge: TrackEdge,
  fromNodeId: string,
  nodeById: Map<string, TrackNode>,
  edgesByNode: Map<string, TrackEdge[]>,
): string {
  const groupNameById = new Map<string, string>();
  for (const g of graph.stationGroups ?? []) groupNameById.set(g.id, g.name);

  if (startEdge.edgeRole === "platform") {
    const gName = startEdge.stationGroupId ? groupNameById.get(startEdge.stationGroupId) : undefined;
    const pNum = startEdge.platformNumber ?? 1;
    return gName ? `${gName} ${pNum}番線` : `${pNum}番線`;
  }
  if (startEdge.edgeRole === "stabling") {
    const gName = startEdge.depotGroupId ? groupNameById.get(startEdge.depotGroupId) : undefined;
    const slot = startEdge.stablingSlot;
    return gName
      ? `${gName}${slot ? ` ${slot}番留置` : " 留置線"}`
      : slot
        ? `留置${slot}番線`
        : "留置線";
  }

  let curEdge = startEdge;
  let curReversed = startEdge.toNodeId === fromNodeId;
  const visitedEdges = new Set<string>([startEdge.id]);
  let foundTargetLabel: string | null = null;
  let isStationPlatformAhead = false;
  let isDepotAhead = startEdge.edgeRole === "depot_lead";

  for (let hop = 0; hop < 8; hop++) {
    const nextNodeId = getEdgeExitNodeId(curEdge, curReversed);
    const nextNode = nodeById.get(nextNodeId);
    if (nextNode) {
      if (nextNode.kind === "station") {
        foundTargetLabel = formatNodeDisplayName(graph, nextNode.id);
        isStationPlatformAhead = true;
        break;
      }
      if (nextNode.kind === "depot") {
        foundTargetLabel = formatNodeDisplayName(graph, nextNode.id);
        isDepotAhead = true;
        break;
      }
      // 駅の番線口ノード（st-6-w2 等）であれば即座に番線がわかる
      if (nextNode.stationGroupId && nextNode.platformNumber !== undefined) {
        const gName = groupNameById.get(nextNode.stationGroupId) ?? nextNode.name;
        foundTargetLabel = `${gName} ${nextNode.platformNumber}番線`;
        isStationPlatformAhead = true;
        break;
      }
      if (nextNode.depotGroupId && nextNode.stablingSlot !== undefined) {
        const gName = groupNameById.get(nextNode.depotGroupId) ?? nextNode.name;
        foundTargetLabel = `${gName} ${nextNode.stablingSlot}番留置`;
        isDepotAhead = true;
        break;
      }
    }

    const inTan = unitTangentAtNode(curEdge, nextNodeId, true);
    const cands = (edgesByNode.get(nextNodeId) ?? [])
      .filter((ne) => !visitedEdges.has(ne.id))
      .map((ne) => {
        const rev = ne.toNodeId === nextNodeId;
        const outTan = unitTangentAtNode(ne, nextNodeId, false);
        return { edge: ne, rev, dot: inTan.x * outTan.x + inTan.y * outTan.y };
      })
      .filter((c) => c.dot >= -0.15)
      .sort((a, b) => b.dot - a.dot);

    if (cands.length === 0) break;
    const best = cands[0];
    visitedEdges.add(best.edge.id);
    curEdge = best.edge;
    curReversed = best.rev;
    if (best.edge.edgeRole === "depot_lead" || best.edge.edgeRole === "stabling") {
      isDepotAhead = true;
    }
    if (best.edge.edgeRole === "platform" && best.edge.stationGroupId) {
      const gName = groupNameById.get(best.edge.stationGroupId);
      const pNum = best.edge.platformNumber ?? 1;
      foundTargetLabel = gName ? `${gName} ${pNum}番線` : `${pNum}番線`;
      isStationPlatformAhead = true;
      break;
    }
  }

  if (startEdge.edgeRole === "crossover") {
    if (foundTargetLabel) {
      return isStationPlatformAhead ? `渡り→${foundTargetLabel}` : `渡り→${foundTargetLabel}方面`;
    }
    return "渡り線";
  }
  if (isDepotAhead || startEdge.edgeRole === "depot_lead") {
    return foundTargetLabel ? `入出庫→${foundTargetLabel}` : "入出庫線";
  }
  if (foundTargetLabel) {
    return isStationPlatformAhead ? foundTargetLabel : `${foundTargetLabel}方面`;
  }

  const otherId = startEdge.fromNodeId === fromNodeId ? startEdge.toNodeId : startEdge.fromNodeId;
  const other = nodeById.get(otherId);
  if (other && other.name) return other.name;
  return startEdge.edgeRole === "turnout" ? "側線" : "本線";
}

/**
 * 列車が進行する現在の進路上で、前方にある対向分岐器（2方向以上へ分岐可能）を通過順に返す。
 * 各分岐選択肢には進行方向から見た「直進 / 左へ / 右へ」と分かりやすい方面名（番線・駅名等）を付与する。
 */
export function getUpcomingSwitchesForTrain(
  graph: TrackGraph,
  train: TrainRuntimeState,
  manualSwitchOverrides?: Record<string, string>,
  maxSwitches = 6,
): UpcomingSwitchInfo[] {
  if (train.cancelled || train.status === "returned") return [];
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edgesByNode = buildEdgesByNode(graph);

  // 1) 現在位置から前方の進行エッジ列を構築
  const forwardSteps: Array<{ edge: TrackEdge; reversed: boolean; plannedNextEdgeId?: string }> = [];

  if (train.manualMode && train.edgeId) {
    let curEdge = edgeById.get(train.edgeId);
    let curRev = train.edgeReversed;
    const seenState = new Set<string>();
    for (let step = 0; step < 30 && curEdge; step++) {
      const stateKey = `${curEdge.id}:${curRev ? 1 : 0}`;
      if (seenState.has(stateKey)) break;
      seenState.add(stateKey);
      const next = chooseManualNextEdge(
        graph,
        curEdge,
        curRev,
        manualSwitchOverrides,
        step === 0 ? train.traveledEdges : undefined,
        Boolean(train.manualReverse),
      );
      forwardSteps.push({
        edge: curEdge,
        reversed: curRev,
        plannedNextEdgeId: next?.edge.id,
      });
      if (!next) break;
      curEdge = next.edge;
      curRev = next.reversed;
    }
  } else if (train.legPaths && train.legPaths.length > 0) {
    const rawSteps: LegStep[] = [];
    if (train.status === "scheduled") {
      for (let sIdx = 0; sIdx < train.legPaths.length && rawSteps.length < 30; sIdx++) {
        for (const st of train.legPaths[sIdx] ?? []) {
          rawSteps.push(st);
          if (rawSteps.length >= 30) break;
        }
      }
    } else {
      const startStop = Math.max(0, train.currentStopIndex);
      const firstLeg = train.legPaths[startStop] ?? [];
      const startStep = Math.max(0, train.currentLegStepIndex ?? 0);
      for (let i = startStep; i < firstLeg.length && rawSteps.length < 30; i++) {
        rawSteps.push(firstLeg[i]);
      }
      for (let sIdx = startStop + 1; sIdx < train.legPaths.length && rawSteps.length < 30; sIdx++) {
        for (const st of train.legPaths[sIdx] ?? []) {
          rawSteps.push(st);
          if (rawSteps.length >= 30) break;
        }
      }
    }
    for (let i = 0; i < rawSteps.length; i++) {
      const e = edgeById.get(rawSteps[i].edgeId);
      if (!e) continue;
      const nextRaw = rawSteps[i + 1];
      forwardSteps.push({
        edge: e,
        reversed: rawSteps[i].reversed,
        plannedNextEdgeId: nextRaw?.edgeId,
      });
    }
  }

  if (forwardSteps.length === 0) return [];

  // 現在エッジ上の残り距離を初期オフセットとする
  let distAccumM = 0;
  if (train.edgeId && forwardSteps[0].edge.id === train.edgeId) {
    const first = forwardSteps[0];
    const prog = first.reversed
      ? first.edge.lengthM - train.distanceOnEdgeM
      : train.distanceOnEdgeM;
    distAccumM = Math.max(0, first.edge.lengthM - prog);
  } else {
    distAccumM = forwardSteps[0].edge.lengthM;
  }

  const results: UpcomingSwitchInfo[] = [];
  const seenSwitchNodes = new Set<string>();

  for (let i = 0; i < forwardSteps.length && results.length < maxSwitches; i++) {
    const step = forwardSteps[i];
    if (i > 0) distAccumM += step.edge.lengthM;

    const exitNodeId = getEdgeExitNodeId(step.edge, step.reversed);
    if (seenSwitchNodes.has(exitNodeId)) continue;
    const exitNode = nodeById.get(exitNodeId);
    if (!exitNode) continue;

    // 進行方向に対して滑らかに進入可能な前方分岐候補のみ抽出
    const inTan = unitTangentAtNode(step.edge, exitNodeId, true);
    const incident = edgesByNode.get(exitNodeId) ?? [];
    const outgoing = incident
      .filter((ne) => ne.id !== step.edge.id)
      .map((ne) => {
        const outTan = unitTangentAtNode(ne, exitNodeId, false);
        const dot = inTan.x * outTan.x + inTan.y * outTan.y;
        const samplePt = samplePointAlongOutgoingEdge(ne, exitNodeId);
        const dx = samplePt.x - exitNode.position.x;
        const dy = samplePt.y - exitNode.position.y;
        const chord = Math.max(1, Math.hypot(dx, dy));
        // Canvas 2D (+x右, +y下) で cross = inTan.x * dy - inTan.y * dx: 負=左、正=右
        const lat = inTan.x * dy - inTan.y * dx;
        const sinAngle = lat / chord;
        return { edge: ne, dot, lat, sinAngle };
      })
      .filter((c) => c.dot >= -0.15);

    if (outgoing.length < 2) continue;
    seenSwitchNodes.add(exitNodeId);

    // 最も直進に近い候補を特定（本線優先で直進判定）
    const straightCand = [...outgoing].sort((a, b) => {
      const aScore = Math.abs(a.sinAngle) - (a.edge.edgeRole === "mainline" ? 0.02 : 0);
      const bScore = Math.abs(b.sinAngle) - (b.edge.edgeRole === "mainline" ? 0.02 : 0);
      return aScore - bScore;
    })[0];

    const hasStraight =
      straightCand &&
      ((Math.abs(straightCand.lat) < 12 && Math.abs(straightCand.sinAngle) < 0.05) ||
        (straightCand.edge.edgeRole === "mainline" && Math.abs(straightCand.sinAngle) < 0.085));

    const classified = outgoing.map((c) => {
      let direction: "left" | "straight" | "right";
      if (hasStraight && c.edge.id === straightCand.edge.id) {
        direction = "straight";
      } else {
        direction = c.lat < 0 ? "left" : "right";
      }
      const destLabel = describeBranchDestination(graph, c.edge, exitNodeId, nodeById, edgesByNode);
      return {
        ...c,
        direction,
        destLabel,
        isPlanned: step.plannedNextEdgeId === c.edge.id,
      };
    });

    // 同側（左が2本、右が2本など）に複数ある場合は外側を「左外」「右外」で区別
    const leftCount = classified.filter((c) => c.direction === "left").length;
    const rightCount = classified.filter((c) => c.direction === "right").length;
    const leftSorted = classified
      .filter((c) => c.direction === "left")
      .sort((a, b) => a.lat - b.lat);
    const rightSorted = classified
      .filter((c) => c.direction === "right")
      .sort((a, b) => b.lat - a.lat);

    const dirRank = (d: "left" | "straight" | "right") => (d === "straight" ? 0 : d === "left" ? 1 : 2);
    classified.sort((a, b) => {
      const dr = dirRank(a.direction) - dirRank(b.direction);
      if (dr !== 0) return dr;
      return Math.abs(a.lat) - Math.abs(b.lat);
    });

    const rawOptions: UpcomingSwitchBranchOption[] = classified.map((c) => {
      let directionLabel = "直進";
      if (c.direction === "left") {
        directionLabel = leftCount > 1 && leftSorted[0]?.edge.id === c.edge.id ? "左外" : "左へ";
      } else if (c.direction === "right") {
        directionLabel = rightCount > 1 && rightSorted[0]?.edge.id === c.edge.id ? "右外" : "右へ";
      }
      const targetNodeId = c.edge.fromNodeId === exitNodeId ? c.edge.toNodeId : c.edge.fromNodeId;
      return {
        edgeId: c.edge.id,
        targetNodeId,
        direction: c.direction,
        directionLabel,
        destinationLabel: c.destLabel,
        label: `${directionLabel}: ${c.destLabel}`,
        isPlanned: c.isPlanned,
      };
    });

    // 万一同一ラベルが重複した場合のみ連番で区別
    const labelCount = new Map<string, number>();
    for (const o of rawOptions) labelCount.set(o.label, (labelCount.get(o.label) ?? 0) + 1);
    const seenLabel = new Map<string, number>();
    const options = rawOptions.map((o) => {
      if ((labelCount.get(o.label) ?? 0) <= 1) return o;
      const n = (seenLabel.get(o.label) ?? 0) + 1;
      seenLabel.set(o.label, n);
      return { ...o, label: `${o.label} (${n})` };
    });

    results.push({
      order: results.length + 1,
      nodeId: exitNodeId,
      nodeName: exitNode.name || formatNodeDisplayName(graph, exitNodeId),
      distanceAheadM: Math.round(distAccumM),
      options,
    });
  }

  return results;
}

/**
 * 列車が現在の進路で前方に通過する信号機を順に返す（不足時は近接信号機で補完）。
 */
export function getUpcomingSignalsForTrain(
  graph: TrackGraph,
  train: TrainRuntimeState,
  manualSwitchOverrides?: Record<string, string>,
  maxSignals = 6,
): TrackSignal[] {
  const allSignals = graph.signals ?? [];
  if (allSignals.length === 0) return [];

  const signalsByEdge = new Map<string, TrackSignal[]>();
  for (const s of allSignals) {
    const list = signalsByEdge.get(s.edgeId);
    if (list) list.push(s);
    else signalsByEdge.set(s.edgeId, [s]);
  }
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));

  const steps: Array<{ edge: TrackEdge; reversed: boolean; minProgM: number }> = [];
  if (!train.cancelled && train.status !== "returned") {
    if (train.manualMode && train.edgeId) {
      let curEdge = edgeById.get(train.edgeId);
      let curRev = train.edgeReversed;
      const seen = new Set<string>();
      for (let i = 0; i < 20 && curEdge; i++) {
        const k = `${curEdge.id}:${curRev ? 1 : 0}`;
        if (seen.has(k)) break;
        seen.add(k);
        const curProg =
          i === 0
            ? curRev
              ? curEdge.lengthM - train.distanceOnEdgeM
              : train.distanceOnEdgeM
            : 0;
        steps.push({ edge: curEdge, reversed: curRev, minProgM: curProg });
        const next = chooseManualNextEdge(
          graph,
          curEdge,
          curRev,
          manualSwitchOverrides,
          i === 0 ? train.traveledEdges : undefined,
          Boolean(train.manualReverse),
        );
        if (!next) break;
        curEdge = next.edge;
        curRev = next.reversed;
      }
    } else if (train.legPaths && train.legPaths.length > 0) {
      const startStop = train.status === "scheduled" ? 0 : Math.max(0, train.currentStopIndex);
      const startStep = train.status === "scheduled" ? 0 : Math.max(0, train.currentLegStepIndex ?? 0);
      let first = true;
      for (let sIdx = startStop; sIdx < train.legPaths.length && steps.length < 20; sIdx++) {
        const leg = train.legPaths[sIdx] ?? [];
        for (let i = first ? startStep : 0; i < leg.length && steps.length < 20; i++) {
          const e = edgeById.get(leg[i].edgeId);
          if (!e) continue;
          const minProg =
            first && train.edgeId === e.id
              ? leg[i].reversed
                ? e.lengthM - train.distanceOnEdgeM
                : train.distanceOnEdgeM
              : 0;
          steps.push({ edge: e, reversed: leg[i].reversed, minProgM: minProg });
          first = false;
        }
        first = false;
      }
    }
  }

  const picked: TrackSignal[] = [];
  const pickedIds = new Set<string>();
  for (const st of steps) {
    const matchDir: "forward" | "backward" = st.reversed ? "backward" : "forward";
    const sigs = (signalsByEdge.get(st.edge.id) ?? [])
      .filter((s) => s.direction === matchDir)
      .map((s) => ({
        sig: s,
        prog: st.reversed ? st.edge.lengthM * (1 - s.t) : st.edge.lengthM * s.t,
      }))
      .filter((x) => x.prog >= st.minProgM - 5)
      .sort((a, b) => a.prog - b.prog);
    for (const x of sigs) {
      if (pickedIds.has(x.sig.id)) continue;
      pickedIds.add(x.sig.id);
      picked.push(x.sig);
      if (picked.length >= maxSignals) return picked;
    }
  }

  if (picked.length === 0) {
    const curPos = train.position;
    return allSignals
      .map((sig) => {
        const e = edgeById.get(sig.edgeId);
        if (!e) return null;
        const dist = Math.hypot((e.p0.x + e.p3.x) * 0.5 - curPos.x, (e.p0.y + e.p3.y) * 0.5 - curPos.y);
        return { sig, dist };
      })
      .filter((x): x is { sig: TrackSignal; dist: number } => x !== null)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, maxSignals)
      .map((x) => x.sig);
  }
  return picked;
}

/**
 * 分岐器手動転換ログ等向けに、指定エッジの人間向け進路名（英字IDなし）を返す。
 */
export function formatManualSwitchTargetLabel(
  graph: TrackGraph,
  nodeId: string,
  targetEdgeId: string,
): string {
  const edge = graph.edges.find((e) => e.id === targetEdgeId);
  if (!edge) return targetEdgeId;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edgesByNode = buildEdgesByNode(graph);
  return describeBranchDestination(graph, edge, nodeId, nodeById, edgesByNode);
}

/**
 * 指定列車が現在の走行位置・進行方向から物理的に進入でき、かつ元来た方面へ
 * ワープ・スイッチバックなしで折り返し出発できる駅・番線候補のみを返す。
 * 2面3線駅では1番線/3番線予定であっても2番線（上下共用中線）で折り返し可能なら自動で2番線を候補提示する。
 */
export function getTrainTurnbackStopCandidates(
  graph: TrackGraph,
  train: TrainRuntimeState,
): TrainTurnbackStopCandidate[] {
  if (train.cancelled || train.status === "returned" || train.effectiveStops.length < 2) {
    return [];
  }

  const minTbIdx =
    train.status === "scheduled"
      ? 1
      : train.status === "stopped"
        ? Math.max(1, train.currentStopIndex)
        : Math.min(train.effectiveStops.length, train.currentStopIndex + 1);

  if (minTbIdx >= train.effectiveStops.length) return [];

  const { nodeById, edgeById, groupById, nodesByGroupId, stopMarkers } = getGraphReachCache(graph);

  const curEdge = train.edgeId ? edgeById.get(train.edgeId) : undefined;
  const curProg =
    curEdge && train.edgeId
      ? train.edgeReversed
        ? curEdge.lengthM - train.distanceOnEdgeM
        : train.distanceOnEdgeM
      : 0;

  const candidates: TrainTurnbackStopCandidate[] = [];

  for (let idx = minTbIdx; idx < train.effectiveStops.length; idx++) {
    const st = train.effectiveStops[idx];
    const schedNode = nodeById.get(st.nodeId);
    if (!schedNode || (schedNode.kind !== "station" && schedNode.kind !== "depot")) continue;
    const groupId = getNodeGroupId(graph, schedNode.id);
    const group = groupById.get(groupId);

    // 逆方向（元来た方面）の基準となる直前の別駅グループを探す
    let prevRefGroupId: string | null = null;
    for (let pIdx = idx - 1; pIdx >= 0; pIdx--) {
      const pg = getNodeGroupId(graph, train.effectiveStops[pIdx].nodeId);
      if (pg !== groupId) {
        prevRefGroupId = pg;
        break;
      }
    }
    if (!prevRefGroupId) continue;
    const prevRefNodes = nodesByGroupId.get(prevRefGroupId) ?? [];
    if (prevRefNodes.length === 0) continue;

    // すでにこの駅に停車中の場合は現在停車番線のみ物理的に折返し可能
    const isStoppedHere = train.status === "stopped" && idx === train.currentStopIndex;
    const groupPlatforms = isStoppedHere
      ? [schedNode]
      : (nodesByGroupId.get(groupId) ?? [schedNode]);

    // 予定番線を最優先で試し、不可なら同一駅の他番線（2面3線の2番線中線など）を探索
    const orderedPlatforms = [
      ...groupPlatforms.filter((n) => n.id === schedNode.id),
      ...groupPlatforms.filter((n) => n.id !== schedNode.id),
    ];

    const isImmediateNextWhileMoving =
      !isStoppedHere &&
      train.status !== "scheduled" &&
      Boolean(curEdge) &&
      idx === train.currentStopIndex + 1;
    const prevStopNodeId = train.effectiveStops[idx - 1]?.nodeId;

    let pickedNode: TrackNode | null = null;
    let pickedStopMarker: TrackNode | null = null;
    for (const candNode of orderedPlatforms) {
      // 配線エディタで明示的に折返し不可と設定された駅は除外
      if (candNode.canTurnback === false) continue;

      // 条件1: 元来た方面へ物理的に出発できるか（スイッチバック無し）
      const canDepartReverse = canReachGroupWithoutSwitchback(
        graph,
        candNode.id,
        prevRefGroupId,
        prevRefNodes,
      );
      if (!canDepartReverse) continue;

      // 条件2: 現在位置／直前停車駅からワープなしで進入できるか
      if (isStoppedHere) {
        pickedNode = candNode;
        break;
      }
      if (isImmediateNextWhileMoving && curEdge) {
        const activeLeg = findForwardContinuationPath(
          graph,
          curEdge,
          train.edgeReversed,
          candNode.id,
          true,
        );
        if (!activeLeg || activeLeg.length === 0) continue;
        if (
          activeLeg.length === 1 &&
          activeLeg[0].stopAtProgressM !== undefined &&
          curProg > activeLeg[0].stopAtProgressM + 10
        ) {
          continue;
        }
        pickedNode = candNode;
        break;
      }
      if (prevStopNodeId && canReachNodeWithoutSwitchback(graph, prevStopNodeId, candNode.id)) {
        pickedNode = candNode;
        break;
      }
    }

    // 直接折返しができない場合、近傍の停止位置目標（stop_marker）へ引き上げて
    // 片渡り線・信号条件を満たしながら元来た方面へ折り返せるかを検証する
    if (!pickedNode && stopMarkers.length > 0) {
      for (const candNode of orderedPlatforms) {
        if (candNode.canTurnback === false) continue;

        let arrTanAtCand: Point2D | null = null;
        if (isStoppedHere) {
          arrTanAtCand = null;
        } else if (isImmediateNextWhileMoving && curEdge) {
          const activeLeg = findForwardContinuationPath(
            graph,
            curEdge,
            train.edgeReversed,
            candNode.id,
            true,
          );
          if (!activeLeg || activeLeg.length === 0) continue;
          if (
            activeLeg.length === 1 &&
            activeLeg[0].stopAtProgressM !== undefined &&
            curProg > activeLeg[0].stopAtProgressM + 10
          ) {
            continue;
          }
          const arrStepToCand = activeLeg.find((s) => s.toNodeId === candNode.id);
          if (arrStepToCand) {
            const arrEdge = edgeById.get(arrStepToCand.edgeId);
            if (arrEdge) arrTanAtCand = unitTangentAtNode(arrEdge, candNode.id, true);
          } else if (activeLeg[0].fromNodeId === candNode.id) {
            const arrEdge = edgeById.get(activeLeg[0].edgeId);
            if (arrEdge) arrTanAtCand = unitTangentAtNode(arrEdge, candNode.id, false);
          }
        } else if (prevStopNodeId) {
          const arrPath = computeRoutePathWithWaypoints(graph, prevStopNodeId, candNode.id, [], {
            allowSwitchback: false,
          });
          if (!arrPath || arrPath.length === 0) continue;
          arrTanAtCand = unitTangentAtNode(arrPath[arrPath.length - 1].edge, candNode.id, true);
        } else {
          continue;
        }

        const nearbyMarkers = stopMarkers
          .map((sm) => ({
            sm,
            dist: Math.hypot(sm.position.x - candNode.position.x, sm.position.y - candNode.position.y),
          }))
          .filter((x) => x.dist <= 3200)
          .sort((a, b) => a.dist - b.dist);

        for (const { sm } of nearbyMarkers) {
          if (isStoppedHere && curEdge) {
            const cont = findForwardContinuationPath(graph, curEdge, train.edgeReversed, sm.id, false);
            if (!cont || cont.length === 0) continue;
          }
          const pullPath = computeRoutePathWithWaypoints(graph, candNode.id, sm.id, [], {
            allowSwitchback: false,
          });
          if (!pullPath || pullPath.length === 0) continue;
          const pullLen = pullPath.reduce((sum, step) => sum + step.edge.lengthM, 0);
          if (pullLen > 3200) continue;

          const crossesOtherStation = pullPath.some((step) => {
            const nd = nodeById.get(step.toNodeId);
            return Boolean(nd && nd.kind === "station" && getNodeGroupId(graph, nd.id) !== groupId);
          });
          if (crossesOtherStation) continue;

          if (arrTanAtCand) {
            const pullOutTan = unitTangentAtNode(pullPath[0].edge, candNode.id, false);
            if (arrTanAtCand.x * pullOutTan.x + arrTanAtCand.y * pullOutTan.y < -0.15) continue;
          }

          const pullInTanAtSm = unitTangentAtNode(pullPath[pullPath.length - 1].edge, sm.id, true);
          let canReturnViaSm = false;
          for (const tn of prevRefNodes) {
            const retPath = computeRoutePathWithWaypoints(graph, sm.id, tn.id, [], {
              allowSwitchback: false,
            });
            if (!retPath || retPath.length === 0) continue;
            const retOutTanAtSm = unitTangentAtNode(retPath[0].edge, sm.id, false);
            if (pullInTanAtSm.x * retOutTanAtSm.x + pullInTanAtSm.y * retOutTanAtSm.y < -0.2) {
              canReturnViaSm = true;
              break;
            }
          }
          if (!canReturnViaSm) continue;

          pickedNode = candNode;
          pickedStopMarker = sm;
          break;
        }
        if (pickedNode) break;
      }
    }

    if (!pickedNode) continue;

    const requiresPlatformChange = pickedNode.id !== schedNode.id;
    const platNum = pickedNode.platformNumber ?? pickedNode.stablingSlot ?? st.platform ?? 1;
    const stationName = group?.name ?? pickedNode.name;
    const reasonLabel = pickedStopMarker
      ? requiresPlatformChange
        ? `${platNum}番→停目折返`
        : `停目折返(${pickedStopMarker.name})`
      : requiresPlatformChange
        ? `${platNum}番線へ進入し折返`
        : idx === train.effectiveStops.length - 1
          ? "終着折返"
          : "折返設備";

    candidates.push({
      stopIndex: idx,
      stationGroupId: groupId,
      stationName,
      turnbackNodeId: pickedNode.id,
      turnbackPlatform: platNum,
      stopMarkerNodeId: pickedStopMarker?.id,
      stopMarkerName: pickedStopMarker?.name,
      requiresPlatformChange,
      arrivalSec: st.arrivalSec,
      pass: Boolean(st.pass),
      reasonLabel,
    });
  }

  return candidates;
}
