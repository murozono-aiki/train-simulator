import { curvatureAt, getCachedArcLengthTable, sampleByDistance } from "./bezier";
import { computeTrainLengthM, getEdgeAllowedDirections } from "./control";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getEdgeBetween,
  getNodeById,
  getNodeGroupId,
  getStationDisplayGroups,
} from "./topology";
import type {
  Point2D,
  RouteWaypoint,
  SimulationState,
  TrackEdge,
  TrackGraph,
  TrackSignal,
  TrainClass,
  TrainRuntimeState,
  TrainStop,
} from "./types";
import { PLATFORM_STOP_MARGIN_M } from "./simHelpers";

export function getEdgeExitNodeId(edge: TrackEdge, reversed: boolean): string {
  return reversed ? edge.fromNodeId : edge.toNodeId;
}

export function getEdgeEntryNodeId(edge: TrackEdge, reversed: boolean): string {
  return reversed ? edge.toNodeId : edge.fromNodeId;
}

/**
 * 列車が prevEdge から nextEdge へワープせずに物理連続遷移できるか検証する。
 */
export function isPhysicallyConnectedTransition(
  prevEdge: TrackEdge,
  prevReversed: boolean,
  nextEdge: TrackEdge,
  nextReversed: boolean,
): boolean {
  if (prevEdge.id === nextEdge.id) return false;
  return getEdgeExitNodeId(prevEdge, prevReversed) === getEdgeEntryNodeId(nextEdge, nextReversed);
}

function edgeUnitTangentAtNode(edge: TrackEdge, nodeId: string, incoming: boolean): Point2D {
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

/**
 * 現在走行中のエッジ (curEdge, curReversed) の進行方向そのままから、
 * 逆走・急折返し・ワープを一切起こさずに targetNodeId へ到達する前方連続経路を探索する。
 */
export function findForwardContinuationPath(
  graph: TrackGraph,
  curEdge: TrackEdge,
  curReversed: boolean,
  targetNodeId: string,
  stopAtTarget: boolean,
): LegStep[] | null {
  const curEntry = getEdgeEntryNodeId(curEdge, curReversed);
  const curExit = getEdgeExitNodeId(curEdge, curReversed);
  const firstStep: LegStep = {
    edgeId: curEdge.id,
    reversed: curReversed,
    fromNodeId: curEntry,
    toNodeId: curExit,
  };

  // すでに目標ホームの進行側半エッジ上に在線中
  if (curEntry === targetNodeId && curEdge.edgeRole === "platform") {
    if (stopAtTarget) {
      return [
        {
          ...firstStep,
          stopAtProgressM: computePlatformStopProgressM(graph, curEdge, curReversed),
        },
      ];
    }
    return [firstStep];
  }

  // 現在エッジの終端がそのまま目標ノード
  if (curExit === targetNodeId) {
    const steps: LegStep[] = [firstStep];
    if (stopAtTarget) {
      const cont = findPlatformContinuation(graph, targetNodeId, curEdge.id);
      if (cont) {
        steps.push({
          edgeId: cont.edge.id,
          reversed: cont.reversed,
          fromNodeId: targetNodeId,
          toNodeId: cont.toNodeId,
          stopAtProgressM: cont.stopAtProgressM,
        });
      }
    }
    return steps;
  }

  const edgesByNode = new Map<string, TrackEdge[]>();
  const allowedDirByEdge = new Map<string, { forward: boolean; backward: boolean }>();
  const signalsByEdge = new Map<string, TrackSignal[]>();
  for (const s of graph.signals ?? []) {
    const l = signalsByEdge.get(s.edgeId);
    if (l) l.push(s);
    else signalsByEdge.set(s.edgeId, [s]);
  }
  for (const e of graph.edges) {
    const fl = edgesByNode.get(e.fromNodeId);
    if (fl) fl.push(e);
    else edgesByNode.set(e.fromNodeId, [e]);
    const tl = edgesByNode.get(e.toNodeId);
    if (tl) tl.push(e);
    else edgesByNode.set(e.toNodeId, [e]);
    allowedDirByEdge.set(e.id, getEdgeAllowedDirections(e, signalsByEdge.get(e.id)));
  }

  type StateKey = string; // `${nodeId}|${prevEdgeId}`
  const startKey: StateKey = `${curExit}|${curEdge.id}`;
  const dist = new Map<StateKey, number>([[startKey, 0]]);
  const prevMap = new Map<StateKey, { prevKey: StateKey; step: LegStep }>();
  const queue: Array<{ key: StateKey; nodeId: string; prevEdge: TrackEdge; cost: number }> = [
    { key: startKey, nodeId: curExit, prevEdge: curEdge, cost: 0 },
  ];
  const visited = new Set<StateKey>();
  let foundKey: StateKey | null = null;

  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost);
    const cur = queue.shift()!;
    if (visited.has(cur.key)) continue;
    visited.add(cur.key);

    if (cur.nodeId === targetNodeId) {
      foundKey = cur.key;
      break;
    }

    const inTan = edgeUnitTangentAtNode(cur.prevEdge, cur.nodeId, true);
    const inc = edgesByNode.get(cur.nodeId) ?? [];
    for (const ne of inc) {
      if (ne.id === cur.prevEdge.id) continue;
      const canFwd = ne.fromNodeId === cur.nodeId;
      const canBwd = ne.toNodeId === cur.nodeId;
      if (!canFwd && !canBwd) continue;
      const reversed = !canFwd;
      const al = allowedDirByEdge.get(ne.id) ?? { forward: true, backward: true };
      if (reversed ? !al.backward : !al.forward) continue;
      const outTan = edgeUnitTangentAtNode(ne, cur.nodeId, false);
      if (inTan.x * outTan.x + inTan.y * outTan.y < -0.15) continue;

      const nextNodeId = reversed ? ne.fromNodeId : ne.toNodeId;
      const nextKey: StateKey = `${nextNodeId}|${ne.id}`;
      const nextCost = cur.cost + Math.max(1, ne.lengthM);
      if (nextCost < (dist.get(nextKey) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextKey, nextCost);
        prevMap.set(nextKey, {
          prevKey: cur.key,
          step: {
            edgeId: ne.id,
            reversed,
            fromNodeId: cur.nodeId,
            toNodeId: nextNodeId,
          },
        });
        queue.push({ key: nextKey, nodeId: nextNodeId, prevEdge: ne, cost: nextCost });
      }
    }
  }

  if (!foundKey) return null;
  const tailSteps: LegStep[] = [];
  let cursor: StateKey | undefined = foundKey;
  while (cursor && cursor !== startKey) {
    const rec = prevMap.get(cursor);
    if (!rec) break;
    tailSteps.push(rec.step);
    cursor = rec.prevKey;
  }
  tailSteps.reverse();

  const steps: LegStep[] = [firstStep, ...tailSteps];
  if (stopAtTarget && steps.length > 0) {
    const last = steps[steps.length - 1];
    const cont = findPlatformContinuation(graph, targetNodeId, last.edgeId);
    if (cont) {
      steps.push({
        edgeId: cont.edge.id,
        reversed: cont.reversed,
        fromNodeId: targetNodeId,
        toNodeId: cont.toNodeId,
        stopAtProgressM: cont.stopAtProgressM,
      });
    }
  }
  return steps;
}

/**
 * 運行中に effectiveStops を編集した際、現在走行中のエッジ・進行方向を維持したまま
 * ワープ・急逆走なしで新経路へ安全に接続できるか検証・再構築する。
 */
export function reconcileTrainLegPathsAfterEdit(
  train: TrainRuntimeState,
  graph: TrackGraph,
): { ok: true; legPaths: LegStep[][]; currentLegStepIndex: number } | { ok: false; reason: string } {
  const newLegPaths = resolveTrainLegPaths(graph, train.effectiveStops);
  for (let i = 0; i < newLegPaths.length; i++) {
    if (newLegPaths[i].length === 0) {
      return { ok: false, reason: "変更後の停車駅間に開通経路が存在しません。" };
    }
  }

  if (
    train.cancelled ||
    train.status === "scheduled" ||
    train.status === "returned" ||
    !train.edgeId
  ) {
    return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
  }

  const curEdge = graph.edges.find((e) => e.id === train.edgeId);
  if (!curEdge) {
    return { ok: false, reason: "現在在線エッジが見つかりません。" };
  }

  if (train.status === "stopped") {
    return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
  }

  // 走行中・抑止中・故障中: 現在の (edgeId, edgeReversed) から次停車駅への物理連続経路を必須検証
  const nextStopIdx = train.currentStopIndex + 1;
  const nextStop = train.effectiveStops[nextStopIdx];
  if (!nextStop) {
    return { ok: false, reason: "現在走行区間の前方駅が失われるため変更できません（ワープ防止）。" };
  }

  const activeLeg = findForwardContinuationPath(
    graph,
    curEdge,
    train.edgeReversed,
    nextStop.nodeId,
    !nextStop.pass,
  );
  if (!activeLeg || activeLeg.length === 0) {
    return {
      ok: false,
      reason: "現在の走行位置・進行方向から指定駅/番線への分岐を通過済みのため変更できません（ワープ防止）。",
    };
  }

  // すでに目標ホームの停止目標を通過していないかチェック
  if (activeLeg.length === 1 && activeLeg[0].stopAtProgressM !== undefined) {
    const curProg = train.edgeReversed
      ? curEdge.lengthM - train.distanceOnEdgeM
      : train.distanceOnEdgeM;
    if (curProg > activeLeg[0].stopAtProgressM + 10) {
      return { ok: false, reason: "すでに停止目標位置を通過しているため停車・山切りできません。" };
    }
  }

  newLegPaths[train.currentStopIndex] = activeLeg;
  return { ok: true, legPaths: newLegPaths, currentLegStepIndex: 0 };
}

/**
 * 停止中の列車を 1mm もワープさせず、編成後尾の物理位置へ運転台（先頭）を切り替える（エンド交換）。
 */
export function reverseTrainInPlace(
  train: TrainRuntimeState,
  graph: TrackGraph,
): { ok: true } | { ok: false; reason: string } {
  if (!train.edgeId) return { ok: false, reason: "線路上へ出庫していない列車は方向転換できません。" };
  if (train.speedKmh > 0.5) return { ok: false, reason: "走行中は進行方向を変更できません。先に停止させてください。" };

  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  const curEdge = edgeById.get(train.edgeId);
  if (!curEdge) return { ok: false, reason: "在線エッジが見つかりません。" };

  const trainLenM = computeTrainLengthM(train.cars);
  const headProg = train.edgeReversed
    ? curEdge.lengthM - train.distanceOnEdgeM
    : train.distanceOnEdgeM;

  // 編成全長が現在エッジ内に収まっている場合
  if (headProg >= trainLenM) {
    const tailProg = Math.max(0, headProg - trainLenM);
    const newReversed = !train.edgeReversed;
    // tailProg は旧進行方向での原点側からの距離なので、距離座標 (0..lengthM) 自体は共通
    const tailDistM = train.edgeReversed ? curEdge.lengthM - tailProg : tailProg;
    train.edgeId = curEdge.id;
    train.edgeReversed = newReversed;
    train.distanceOnEdgeM = Math.max(0, Math.min(curEdge.lengthM, tailDistM));
    train.traveledEdges = [];
  } else {
    // 編成後尾が traveledEdges に跨がっている場合、そのまま正確に後尾エッジへ先頭を移す
    let rem = trainLenM - headProg;
    const prevList = train.traveledEdges ?? [];
    let tailEdge: TrackEdge = curEdge;
    let tailOrigReversed = train.edgeReversed;
    let tailDistFromOrigExitM = headProg;
    const betweenFromOldHead: Array<{ edgeId: string; reversed: boolean; lengthM: number }> = [
      { edgeId: curEdge.id, reversed: !train.edgeReversed, lengthM: curEdge.lengthM },
    ];
    let foundOnPrev = false;

    for (let i = 0; i < prevList.length; i++) {
      const pe = edgeById.get(prevList[i].edgeId);
      if (!pe) break;
      if (rem <= pe.lengthM) {
        tailEdge = pe;
        tailOrigReversed = prevList[i].reversed;
        tailDistFromOrigExitM = rem;
        foundOnPrev = true;
        break;
      }
      betweenFromOldHead.push({
        edgeId: pe.id,
        reversed: !prevList[i].reversed,
        lengthM: pe.lengthM,
      });
      rem -= pe.lengthM;
    }

    if (foundOnPrev) {
      const newReversed = !tailOrigReversed;
      const tailDistM = tailOrigReversed
        ? Math.min(tailEdge.lengthM, tailDistFromOrigExitM)
        : Math.max(0, tailEdge.lengthM - tailDistFromOrigExitM);
      train.edgeId = tailEdge.id;
      train.edgeReversed = newReversed;
      train.distanceOnEdgeM = Math.max(0, Math.min(tailEdge.lengthM, tailDistM));
      // 新先頭のすぐ後ろから旧先頭方向へ並ぶように反転
      train.traveledEdges = betweenFromOldHead.reverse().slice(0, 6);
    } else {
      // 履歴が足りない場合（出庫直後等）はエッジ端へクランプして反転（同一エッジ内・ワープなし）
      const newReversed = !train.edgeReversed;
      train.edgeId = curEdge.id;
      train.edgeReversed = newReversed;
      train.distanceOnEdgeM = train.edgeReversed ? curEdge.lengthM : 0;
      train.traveledEdges = [];
    }
  }

  const nextEdge = edgeById.get(train.edgeId);
  if (nextEdge) {
    const lut = getCachedArcLengthTable(nextEdge);
    const samp = sampleByDistance(lut, train.distanceOnEdgeM);
    train.edgeT = samp.t;
    train.position = samp.point;
    train.headingRad = Math.atan2(
      train.edgeReversed ? -samp.tangent.y : samp.tangent.y,
      train.edgeReversed ? -samp.tangent.x : samp.tangent.x,
    );
  }
  return { ok: true };
}

/**
 * 分岐ノード（次数3以上）に接続する全エッジ選択肢を返す（手動分岐器操作UI用）。
 */
export function getSwitchBranchOptions(
  graph: TrackGraph,
  nodeId: string,
): Array<{ edgeId: string; label: string; targetNodeId: string }> {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = graph.edges.filter((e) => e.fromNodeId === nodeId || e.toNodeId === nodeId);
  if (edges.length < 3) return [];
  return edges.map((e) => {
    const otherId = e.fromNodeId === nodeId ? e.toNodeId : e.fromNodeId;
    const other = nodeById.get(otherId);
    const roleLabel =
      e.edgeRole === "crossover"
        ? "渡り線"
        : e.edgeRole === "turnout"
          ? "分岐"
          : e.edgeRole === "platform"
            ? `${e.platformNumber ?? 1}番線`
            : e.edgeRole === "depot_lead"
              ? "入出庫線"
              : "本線";
    const destLabel = other ? formatNodeDisplayName(graph, other.id) : otherId;
    return {
      edgeId: e.id,
      targetNodeId: otherId,
      label: `${roleLabel} → ${destLabel}`,
    };
  });
}

/**
 * 分岐ノード上に列車が在線・占有しているか判定（転換鎖錠インターロック）。
 */
export function findTrainOccupyingSwitchNode(
  graph: TrackGraph,
  trains: TrainRuntimeState[],
  nodeId: string,
): TrainRuntimeState | null {
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  for (const tr of trains) {
    if (tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) continue;
    const edge = edgeById.get(tr.edgeId);
    if (!edge) continue;
    const trainLenM = computeTrainLengthM(tr.cars);
    const headProg = tr.edgeReversed ? edge.lengthM - tr.distanceOnEdgeM : tr.distanceOnEdgeM;
    const tailProg = Math.max(0, headProg - trainLenM);
    const minD = tr.edgeReversed ? edge.lengthM - headProg : tailProg;
    const maxD = tr.edgeReversed ? edge.lengthM - tailProg : headProg;

    if (edge.fromNodeId === nodeId && minD <= 35) return tr;
    if (edge.toNodeId === nodeId && maxD >= edge.lengthM - 35) return tr;

    let rem = trainLenM - headProg;
    if (rem > 0 && tr.traveledEdges) {
      for (const prev of tr.traveledEdges) {
        if (rem <= 0) break;
        const pe = edgeById.get(prev.edgeId);
        if (!pe) break;
        const occLen = Math.min(pe.lengthM, rem);
        const pMin = prev.reversed ? 0 : pe.lengthM - occLen;
        const pMax = prev.reversed ? occLen : pe.lengthM;
        if (pe.fromNodeId === nodeId && pMin <= 35) return tr;
        if (pe.toNodeId === nodeId && pMax >= pe.lengthM - 35) return tr;
        rem -= occLen;
      }
    }
  }
  return null;
}

/**
 * 手動運転時に現在エッジの出口ノードから次に進む物理連続エッジを選ぶ。
 */
export function chooseManualNextEdge(
  graph: TrackGraph,
  curEdge: TrackEdge,
  curReversed: boolean,
  manualSwitchOverrides?: Record<string, string>,
  traveledEdges?: Array<{ edgeId: string; reversed: boolean; lengthM: number }>,
  isReversing = false,
): { edge: TrackEdge; reversed: boolean } | null {
  const exitNodeId = getEdgeExitNodeId(curEdge, curReversed);
  const inTan = edgeUnitTangentAtNode(curEdge, exitNodeId, true);
  const smoothCands: Array<{ edge: TrackEdge; reversed: boolean; dot: number }> = [];

  for (const ne of graph.edges) {
    if (ne.id === curEdge.id) continue;
    if (ne.fromNodeId !== exitNodeId && ne.toNodeId !== exitNodeId) continue;
    const reversed = ne.toNodeId === exitNodeId;
    const outTan = edgeUnitTangentAtNode(ne, exitNodeId, false);
    const dot = inTan.x * outTan.x + inTan.y * outTan.y;
    if (dot < -0.15) continue;
    smoothCands.push({ edge: ne, reversed, dot });
  }
  if (smoothCands.length === 0) return null;

  // 1) 指令の手動分岐器指定があれば最優先
  const manualTargetEdgeId = manualSwitchOverrides?.[exitNodeId];
  if (manualTargetEdgeId) {
    const picked = smoothCands.find((c) => c.edge.id === manualTargetEdgeId);
    if (picked) return { edge: picked.edge, reversed: picked.reversed };
  }

  // 2) 退行時はホームまたは直近通過エッジを優先して前駅へ自然に戻す
  if (isReversing) {
    const platCand = smoothCands.find((c) => c.edge.edgeRole === "platform");
    if (platCand) return { edge: platCand.edge, reversed: platCand.reversed };
    if (traveledEdges && traveledEdges.length > 0) {
      const prevIds = new Set(traveledEdges.map((te) => te.edgeId));
      const histCand = smoothCands.find((c) => prevIds.has(c.edge.id));
      if (histCand) return { edge: histCand.edge, reversed: histCand.reversed };
    }
  }

  // 3) それ以外は最も直線的な開通方向
  smoothCands.sort((a, b) => b.dot - a.dot);
  return { edge: smoothCands[0].edge, reversed: smoothCands[0].reversed };
}

export interface TurnbackTakeoverCandidate {
  trainId: string;
  number: string;
  trainClass: TrainClass;
  direction: "outbound" | "inbound";
  departureSec: number;
  originalPlatform: number;
  willChangePlatform: boolean;
  fromStopIndex: number;
  destinationName: string;
  originalTrainsetId?: string;
  originalDutyNumber?: string;
}

/**
 * 指定駅または車庫（arrivalPlatformNodeId）で折返し・出庫する際に引き継ぎ可能な既存未発車列車候補を返す。
 * trainId が空文字（未割当・留置編成）の場合もそのまま候補を抽出できる。
 */
export function getTurnbackTakeoverCandidates(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
  arrivalPlatformNodeId: string,
  anchorStationGroupId?: string,
): TurnbackTakeoverCandidate[] {
  const srcTr = trainId ? sim.trains.find((t) => t.trainId === trainId) : undefined;
  const arrNode = getNodeById(graph, arrivalPlatformNodeId);
  if (!arrNode) return [];
  const isStopMarkerAnchor = arrNode.kind === "stop_marker";
  const arrGroupId =
    isStopMarkerAnchor && anchorStationGroupId
      ? anchorStationGroupId
      : getNodeGroupId(graph, arrivalPlatformNodeId);
  const arrPlat = arrNode.platformNumber ?? arrNode.stablingSlot ?? 1;
  const isDepotAnchor = arrNode.kind === "depot";
  const groupStations = isStopMarkerAnchor
    ? graph.nodes.filter((n) => n.kind === "station" && getNodeGroupId(graph, n.id) === arrGroupId)
    : [];
  const out: TurnbackTakeoverCandidate[] = [];

  for (const cand of sim.trains) {
    if (cand.trainId === trainId || cand.cancelled || cand.status !== "scheduled") continue;
    if (cand.isDeadhead && !isDepotAnchor) continue;
    const stopIdx = cand.effectiveStops.findIndex(
      (s, idx) => idx < cand.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === arrGroupId,
    );
    if (stopIdx < 0) continue;
    const st = cand.effectiveStops[stopIdx];
    const nextStop = cand.effectiveStops[stopIdx + 1];
    if (!nextStop) continue;
    let willChangePlatform = st.nodeId !== arrivalPlatformNodeId || st.platform !== arrPlat;
    if (isStopMarkerAnchor) {
      // 停止位置目標からは、対象駅の番線へ渡り線経由で入線し次駅へ出発できる列車を候補に含める
      const orderedPlats = [
        ...groupStations.filter((n) => n.id === st.nodeId),
        ...groupStations.filter((n) => n.id !== st.nodeId),
      ];
      let matchedPlat = null;
      for (const pn of orderedPlats) {
        const toPlat = computeRoutePathWithWaypoints(graph, arrivalPlatformNodeId, pn.id, [], {
          allowSwitchback: false,
        });
        if (!toPlat || toPlat.length === 0) continue;
        const toNext = computeRoutePathWithWaypoints(graph, pn.id, nextStop.nodeId, [], {
          allowSwitchback: false,
        });
        if (toNext && toNext.length > 0) {
          matchedPlat = pn;
          break;
        }
      }
      if (!matchedPlat) continue;
      willChangePlatform =
        matchedPlat.id !== st.nodeId || (matchedPlat.platformNumber ?? 1) !== st.platform;
    } else {
      // 到着番線/留置線から次駅へ物理到達できる列車のみ候補に含める（ワープ防止）
      const routeCheck = computeRoutePathWithWaypoints(graph, arrivalPlatformNodeId, nextStop.nodeId, [], {
        allowSwitchback: false,
      });
      if (!routeCheck || routeCheck.length === 0) continue;
    }
    const destStop = cand.effectiveStops[cand.effectiveStops.length - 1];
    const destNode = getNodeById(graph, destStop.nodeId);
    out.push({
      trainId: cand.trainId,
      number: cand.number,
      trainClass: cand.trainClass,
      direction: cand.direction,
      departureSec: st.departureSec,
      originalPlatform: st.platform,
      willChangePlatform,
      fromStopIndex: stopIdx,
      destinationName: destNode?.name ?? destStop.nodeId,
      originalTrainsetId: cand.trainsetId,
      originalDutyNumber: cand.dutyNumber,
    });
  }

  out.sort((a, b) => {
    if (srcTr) {
      const aOpp = a.direction !== srcTr.direction ? 0 : 1;
      const bOpp = b.direction !== srcTr.direction ? 0 : 1;
      if (aOpp !== bOpp) return aOpp - bOpp;
    }
    return a.departureSec - b.departureSec;
  });
  return out;
}

/**
 * 指定の物理ホームノードから新規折返し列車で到達可能な終着駅候補を返す。
 * `preferReverseFromDirection` を指定すると、折返し元列車の逆方向（戻る方面）の駅を先頭に並べる。
 */
export function getTurnbackDestinationCandidates(
  graph: TrackGraph,
  fromNodeId: string,
  preferReverseFromDirection?: "outbound" | "inbound",
  excludeGroupId?: string,
): Array<{ groupId: string; name: string; nodeId: string; km: number; isReverseDirection: boolean }> {
  const fromNode = getNodeById(graph, fromNodeId);
  const fromGroupId = getNodeGroupId(graph, fromNodeId);
  const fromKm = fromNode?.km ?? 0;
  const groups = getStationDisplayGroups(graph).filter(
    (g) => g.kind === "station" && g.id !== fromGroupId && g.id !== excludeGroupId,
  );
  const out: Array<{ groupId: string; name: string; nodeId: string; km: number; isReverseDirection: boolean }> = [];
  for (const g of groups) {
    let bestNodeId: string | null = null;
    for (const nid of g.nodeIds) {
      const p = computeRoutePathWithWaypoints(graph, fromNodeId, nid, [], { allowSwitchback: false });
      if (p && p.length > 0) {
        bestNodeId = nid;
        break;
      }
    }
    if (bestNodeId) {
      const isReverseDirection =
        preferReverseFromDirection === "outbound"
          ? g.km < fromKm - 0.01
          : preferReverseFromDirection === "inbound"
            ? g.km > fromKm + 0.01
            : true;
      out.push({ groupId: g.id, name: g.name, nodeId: bestNodeId, km: g.km, isReverseDirection });
    }
  }
  if (preferReverseFromDirection) {
    out.sort((a, b) => {
      if (a.isReverseDirection !== b.isReverseDirection) return a.isReverseDirection ? -1 : 1;
      // 折返し方面では始発端に近い（距離が長い）駅を優先し、次に近い駅を並べる
      const da = Math.abs(a.km - fromKm);
      const db = Math.abs(b.km - fromKm);
      return db - da;
    });
  }
  return out;
}

/**
 * 物理ホームエッジ上での停止目標進行距離 [m] を算出する。
 * 前方に出発信号機等がある場合は、信号位置の確実に手前（18m）で停止できるようクランプする。
 */
export function computePlatformStopProgressM(
  graph: TrackGraph,
  edge: TrackEdge,
  reversed: boolean,
): number {
  let stopProg = Math.max(0, edge.lengthM - PLATFORM_STOP_MARGIN_M);
  const signals = graph.signals;
  if (signals && signals.length > 0) {
    const matchDir: "forward" | "backward" = reversed ? "backward" : "forward";
    for (const s of signals) {
      if (s.edgeId !== edge.id || s.direction !== matchDir) continue;
      const sigProg = reversed ? edge.lengthM - s.t * edge.lengthM : s.t * edge.lengthM;
      if (sigProg >= 40) {
        stopProg = Math.min(stopProg, Math.max(20, sigProg - 18));
      }
    }
  }
  return stopProg;
}

export type LegStep = {
  edgeId: string;
  reversed: boolean;
  fromNodeId: string;
  toNodeId: string;
  stopAtProgressM?: number;
};

/**
 * 物理1線ホーム（epw / epe）で停車する際、中央ノード（p_k）で止まらずに
 * 進行方向側のホーム端（e_k / w_k の 28m 手前）まで延伸して全車両をホーム内に収める。
 */
export function findPlatformContinuation(
  graph: TrackGraph,
  stopNodeId: string,
  incomingEdgeId: string,
): { edge: TrackEdge; reversed: boolean; toNodeId: string; stopAtProgressM: number } | null {
  const stopNode = graph.nodes.find((n) => n.id === stopNodeId);
  if (!stopNode || stopNode.kind !== "station") return null;
  const inEdge = graph.edges.find((e) => e.id === incomingEdgeId);
  if (!inEdge || inEdge.edgeRole !== "platform") return null;

  const pair = graph.edges.find(
    (e) =>
      e.id !== inEdge.id &&
      e.edgeRole === "platform" &&
      e.stationGroupId === inEdge.stationGroupId &&
      e.platformNumber === inEdge.platformNumber &&
      (e.fromNodeId === stopNodeId || e.toNodeId === stopNodeId),
  );
  if (!pair) return null;

  const reversed = pair.toNodeId === stopNodeId;
  const toNodeId = reversed ? pair.fromNodeId : pair.toNodeId;
  return {
    edge: pair,
    reversed,
    toNodeId,
    stopAtProgressM: computePlatformStopProgressM(graph, pair, reversed),
  };
}

export function resolveTrainLegPaths(
  graph: TrackGraph,
  stops: TrainStop[],
  trainWaypoints?: RouteWaypoint[],
): LegStep[][] {
  const legs: LegStep[][] = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const wps = a.viaWaypoints ?? (i === 0 && stops.length === 2 ? trainWaypoints : undefined);
    const path = computeRoutePathWithWaypoints(graph, a.nodeId, b.nodeId, wps ?? []);
    let steps: LegStep[];
    if (path && path.length > 0) {
      steps = path.map((s) => ({
        edgeId: s.edge.id,
        reversed: s.reversed,
        fromNodeId: s.fromNodeId,
        toNodeId: s.toNodeId,
      }));
    } else {
      const fallback = getEdgeBetween(graph, a.nodeId, b.nodeId);
      if (fallback) {
        steps = [
          {
            edgeId: fallback.edge.id,
            reversed: fallback.reversed,
            fromNodeId: a.nodeId,
            toNodeId: b.nodeId,
          },
        ];
      } else {
        steps = [];
      }
    }

    // 停車駅（!b.pass）で物理ホームエッジを使う場合、ホーム進行方向先端まで停車目標を延伸する
    if (steps.length > 0 && !b.pass) {
      const last = steps[steps.length - 1];
      const cont = findPlatformContinuation(graph, b.nodeId, last.edgeId);
      if (cont) {
        steps.push({
          edgeId: cont.edge.id,
          reversed: cont.reversed,
          fromNodeId: b.nodeId,
          toNodeId: cont.toNodeId,
          stopAtProgressM: cont.stopAtProgressM,
        });
      }
    }

    legs.push(steps);
  }
  return legs;
}

