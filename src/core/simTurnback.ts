import { computePhysicsLegTravelSec } from "./scheduleModel";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getNodeById,
  getNodeGroupId,
} from "./topology";
import type {
  SimulationState,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainRuntimeState,
  TrainSchedule,
  TrainStop,
  TurnbackAssignmentOption,
} from "./types";
import { resolveTrainLegPaths } from "./simRouting";
import {
  detachDownstreamScheduledChain,
  propagateTrainsetDownstreamChain,
  resolveManualTrainStationOrDepotNode,
} from "./simParkedOps";

/**
 * 山切り・折返し・退行帰着した列車に対し、既存運用の引き継ぎ（出発番線変更対応）
 * または新規折返し列車の作成・割当をワープゼロの物理検証付きで適用する。
 */
export function applyTurnbackAssignment(
  state: SimulationState,
  graph: TrackGraph,
  tr: TrainRuntimeState,
  assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }>,
): { ok: boolean; message: string } {
  const liveManualLoc =
    tr.manualMode && tr.speedKmh <= 0.5 ? resolveManualTrainStationOrDepotNode(graph, tr) : null;
  const arrNodeId =
    liveManualLoc?.node.id ??
    tr.manualArrivedNodeId ??
    tr.shortTurnNodeId ??
    tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId;
  const arrNode = arrNodeId ? getNodeById(graph, arrNodeId) : undefined;
  if (!arrNodeId || !arrNode) {
    return { ok: false, message: "折返し先の物理ホームまたは留置線が特定できません。" };
  }
  const arrGroupId = getNodeGroupId(graph, arrNodeId);
  const arrPlat = arrNode.platformNumber ?? arrNode.stablingSlot ?? 1;

  // 退行帰着または手動停車中の列車へ直接割当する場合、現在ホーム/留置位置をそのまま終着記録して無ワープ引継ぎ可能にする
  if (
    tr.status === "stopped" &&
    tr.edgeId &&
    (liveManualLoc !== null ||
      tr.manualArrivedNodeId === arrNodeId ||
      tr.effectiveStops[tr.currentStopIndex]?.nodeId === arrNodeId)
  ) {
    const curEdge = graph.edges.find((e) => e.id === tr.edgeId);
    if (curEdge && (curEdge.edgeRole === "platform" || arrNode.kind === "stop_marker")) {
      const arrProg = tr.edgeReversed
        ? curEdge.lengthM - tr.distanceOnEdgeM
        : tr.distanceOnEdgeM;
      tr.arrivedPlatformEdgeId = curEdge.id;
      tr.arrivedPlatformReversed = tr.edgeReversed;
      tr.arrivedPlatformProgM = arrProg;
    } else {
      tr.arrivedPlatformEdgeId = undefined;
      tr.arrivedPlatformReversed = undefined;
      tr.arrivedPlatformProgM = undefined;
    }
    tr.effectiveStops = tr.effectiveStops.slice(0, Math.max(1, tr.currentStopIndex + 1));
    if (tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId !== arrNodeId) {
      tr.effectiveStops.push({
        nodeId: arrNodeId,
        arrivalSec: Math.round(state.timeSec),
        departureSec: Math.round(state.timeSec),
        pass: false,
        platform: arrPlat,
        turnback: true,
      });
    }
    tr.shortTurnNodeId = arrNodeId;
    tr.status = "returned";
    tr.speedKmh = 0;
    tr.edgeId = null;
    tr.manualMode = false;
    tr.manualReverse = false;
    tr.manualCommand = undefined;
    tr.manualDoorState = "closed";
    tr.manualDoorCloseAtSec = undefined;
    tr.manualDriveMode = "auto";
    tr.manualSignalOverride = false;
    tr.arrivedAtSec = tr.arrivedAtSec ?? state.timeSec;
  }

  // 元々紐付いていた旧次列車チェーンを切り離し、無編成ワープ・幽霊出庫（元編成の消滅）を完全に防ぐ
  const detachOldNextTrain = (newNextTrainId: string) => {
    detachDownstreamScheduledChain(state, tr, newNextTrainId);
  };

  if (assignment.mode === "takeover") {
    const target = state.trains.find((t) => t.trainId === assignment.targetTrainId);
    if (!target || target.cancelled || target.status !== "scheduled") {
      return { ok: false, message: "引き継ぎ対象の未発車列車が見つかりません。" };
    }
    const isStopMarkerAnchor = arrNode.kind === "stop_marker";
    const markerRefStop = isStopMarkerAnchor ? tr.effectiveStops[tr.effectiveStops.length - 2] : undefined;
    const matchGroupId =
      isStopMarkerAnchor && markerRefStop ? getNodeGroupId(graph, markerRefStop.nodeId) : arrGroupId;

    const stopIdx = target.effectiveStops.findIndex(
      (s, idx) => idx < target.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === matchGroupId,
    );
    if (stopIdx < 0) {
      return {
        ok: false,
        message: `列車 ${target.number} は「${arrNode.name}」付近を通らないため引き継げません。`,
      };
    }

    const slicedStops = target.effectiveStops.slice(stopIdx).map((s) => ({ ...s }));
    const overridePlat = assignment.overrideDeparturePlatform !== false;
    const origPlat = slicedStops[0].platform;

    if (isStopMarkerAnchor) {
      // 停止目標からの引継: 停止目標 → 対象駅ホーム（物理到達可能な番線）→ 次駅 の入換区間を先頭に付与
      const nextStop = slicedStops[1];
      if (!nextStop) {
        return { ok: false, message: "折返し先の次駅が存在しません。" };
      }
      const stationNodes = graph.nodes.filter(
        (n) => n.kind === "station" && getNodeGroupId(graph, n.id) === matchGroupId,
      );
      const preferredOrder = [
        ...stationNodes.filter((n) => n.id === slicedStops[0].nodeId),
        ...stationNodes.filter((n) => n.id !== slicedStops[0].nodeId),
      ];
      const reachablePlat = preferredOrder.find((n) => {
        const p1 = computeRoutePathWithWaypoints(graph, arrNodeId, n.id, [], { allowSwitchback: false });
        if (!p1 || p1.length === 0) return false;
        const p2 = computeRoutePathWithWaypoints(graph, n.id, nextStop.nodeId, [], { allowSwitchback: false });
        return Boolean(p2 && p2.length > 0);
      });
      if (!reachablePlat) {
        return {
          ok: false,
          message: `停止目標「${arrNode.name}」から折返し先への開通経路がありません（ワープ防止）。`,
        };
      }
      slicedStops[0].nodeId = reachablePlat.id;
      slicedStops[0].platform = reachablePlat.platformNumber ?? 1;
      slicedStops[0].pass = false;
      const shuntDepSec = Math.max(
        Math.round(state.timeSec),
        Math.min(slicedStops[0].departureSec - 45, slicedStops[0].arrivalSec - 30),
      );
      slicedStops.unshift({
        nodeId: arrNodeId,
        arrivalSec: shuntDepSec,
        departureSec: shuntDepSec,
        pass: false,
        platform: 1,
      });
    } else {
      if (overridePlat) {
        slicedStops[0].nodeId = arrNodeId;
        slicedStops[0].platform = arrPlat;
        slicedStops[0].pass = false;
      }

      const startNodeId = slicedStops[0].nodeId;
      if (startNodeId !== arrNodeId) {
        return {
          ok: false,
          message: `出発番線（${formatNodeDisplayName(graph, startNodeId)}）が到着番線（${formatNodeDisplayName(graph, arrNodeId)}）と一致しません（ワープ防止）。`,
        };
      }

      const nextStop = slicedStops[1];
      if (!nextStop) {
        return { ok: false, message: "折返し先の次駅が存在しません。" };
      }
      const checkPath = computeRoutePathWithWaypoints(graph, arrNodeId, nextStop.nodeId, [], {
        allowSwitchback: false,
      });
      if (!checkPath || checkPath.length === 0) {
        return {
          ok: false,
          message: `${formatNodeDisplayName(graph, arrNodeId)} から ${formatNodeDisplayName(graph, nextStop.nodeId)} への開通経路がありません（ワープ防止）。`,
        };
      }
    }

    const nextLegPaths = resolveTrainLegPaths(graph, slicedStops);
    if (nextLegPaths.some((lp) => lp.length === 0)) {
      return { ok: false, message: "引き継ぎ後の停車駅間に開通経路がありません。" };
    }

    // ターゲット列車の旧前列車リンクを解除
    if (target.previousTrainId && target.previousTrainId !== tr.trainId) {
      const oldPrev = state.trains.find((t) => t.trainId === target.previousTrainId);
      if (oldPrev && oldPrev.nextTrainId === target.trainId) {
        oldPrev.nextTrainId = undefined;
      }
    }

    detachOldNextTrain(target.trainId);

    target.effectiveStops = slicedStops;
    target.legPaths = nextLegPaths;
    target.currentStopIndex = 0;
    target.currentLegStepIndex = 0;
    target.previousTrainId = tr.trainId;
    target.trainsetId = tr.trainsetId;
    target.dutyNumber = tr.dutyNumber;
    target.cars = tr.cars;
    target.awaitingTrainset = false;
    target.heldByUser = false;
    target.position = { ...arrNode.position };
    target.km = arrNode.km;
    tr.nextTrainId = target.trainId;
    propagateTrainsetDownstreamChain(state, target, tr.trainsetId, tr.dutyNumber, tr.cars);

    const platNote = !isStopMarkerAnchor && origPlat !== arrPlat ? `（出発番線 ${origPlat}→${arrPlat}番線へ変更）` : "";
    return {
      ok: true,
      message: `運用振替: ${tr.number} 折返し編成へ ${target.number}（${formatNodeDisplayName(graph, arrNodeId)}発）を割当しました${platNote}。`,
    };
  }

  // mode === "create_new": 新規折返し列車を物理経路から自動生成して割当
  const destNode = getNodeById(graph, assignment.destinationNodeId);
  if (!destNode) {
    return { ok: false, message: "折返し先の終着駅が見つかりません。" };
  }
  const fullPath = computeRoutePathWithWaypoints(graph, arrNodeId, destNode.id, [], {
    allowSwitchback: false,
  });
  if (!fullPath || fullPath.length === 0) {
    return {
      ok: false,
      message: `${formatNodeDisplayName(graph, arrNodeId)} から ${formatNodeDisplayName(graph, destNode.id)} への開通経路がありません（ワープ防止）。`,
    };
  }

  // 経路上の全駅ノード（始発・途中駅・終着）を抽出して停車駅列を構築
  const seqNodes: TrackNode[] = [arrNode];
  const seenGroups = new Set<string>([arrGroupId]);
  for (const step of fullPath) {
    const nd = getNodeById(graph, step.toNodeId);
    if (!nd || nd.kind !== "station") continue;
    const gId = getNodeGroupId(graph, nd.id);
    if (seenGroups.has(gId)) continue;
    seenGroups.add(gId);
    seqNodes.push(nd);
  }
  if (seqNodes[seqNodes.length - 1].id !== destNode.id) {
    const destGId = getNodeGroupId(graph, destNode.id);
    if (getNodeGroupId(graph, seqNodes[seqNodes.length - 1].id) === destGId) {
      seqNodes[seqNodes.length - 1] = destNode;
    } else {
      seqNodes.push(destNode);
    }
  }
  if (seqNodes.length < 2) {
    return { ok: false, message: "折返し列車の停車駅が不足しています。" };
  }

  const cls: TrainClass = assignment.trainClass ?? (tr.trainClass === "deadhead" ? "local" : tr.trainClass);
  const direction: "outbound" | "inbound" = destNode.km >= arrNode.km ? "outbound" : "inbound";
  const baseDep = Math.max(
    Math.round(assignment.departureSec),
    Math.round((tr.arrivedAtSec ?? tr.effectiveStops[tr.effectiveStops.length - 1]?.arrivalSec ?? state.timeSec) + 60),
  );

  const stops: TrainStop[] = [];
  let cursor = baseDep;
  for (let i = 0; i < seqNodes.length; i++) {
    const nd = seqNodes[i];
    const isEnd = i === 0 || i === seqNodes.length - 1;
    if (i > 0) {
      const segPath = computeRoutePathWithWaypoints(graph, seqNodes[i - 1].id, nd.id, [], {
        allowSwitchback: false,
      });
      if (!segPath || segPath.length === 0) {
        return { ok: false, message: "折返し経路の途中駅間が接続できません。" };
      }
      cursor += computePhysicsLegTravelSec(segPath, cls, true, true, cursor);
    }
    const arrSec = cursor;
    const dwell = isEnd ? 30 : 25;
    const depSec = i === 0 ? arrSec : arrSec + dwell;
    cursor = depSec;
    stops.push({
      nodeId: nd.id,
      arrivalSec: arrSec,
      departureSec: depSec,
      pass: false,
      platform: nd.platformNumber ?? 1,
      turnback: i === seqNodes.length - 1,
    });
  }

  const legPaths = resolveTrainLegPaths(graph, stops);
  if (legPaths.some((lp) => lp.length === 0)) {
    return { ok: false, message: "新規折返し列車の物理経路生成に失敗しました。" };
  }

  const extraSeq = state.trains.length + 1;
  const newTrainId = `tr-turnback-${extraSeq}-${Math.round(state.timeSec)}`;
  const newNumber = assignment.number?.trim() || `臨${900 + extraSeq}M`;

  detachOldNextTrain(newTrainId);

  const newRuntime: TrainRuntimeState = {
    trainId: newTrainId,
    number: newNumber,
    trainClass: cls,
    direction,
    cars: tr.cars,
    trainsetId: tr.trainsetId,
    dutyNumber: tr.dutyNumber,
    isDeadhead: cls === "deadhead",
    originDepotNodeId: tr.originDepotNodeId,
    returnDepotNodeId: tr.returnDepotNodeId,
    status: "scheduled",
    edgeId: null,
    edgeReversed: false,
    edgeT: 0,
    distanceOnEdgeM: 0,
    km: arrNode.km,
    speedKmh: 0,
    targetSpeedKmh: 0,
    delaySec: 0,
    currentStopIndex: 0,
    dwellRemainingSec: 0,
    pacingActive: false,
    heldByUser: false,
    faulted: false,
    cancelled: false,
    effectiveStops: stops,
    actualTrail: [],
    signalLimitKmh: 0,
    limitReason: "折返し発車待機",
    position: { ...arrNode.position },
    headingRad: arrNode.orientationRad ?? (direction === "outbound" ? 0 : Math.PI),
    passengers: cls === "deadhead" ? 0 : Math.round(tr.cars * 145 * 0.5),
    legPaths,
    currentLegStepIndex: 0,
    traveledEdges: [],
    passedSignalSinceStation: false,
    previousTrainId: tr.trainId,
  };

  const newSched: TrainSchedule = {
    id: newTrainId,
    number: newNumber,
    name: `臨時折返し（${arrNode.name}→${destNode.name}）`,
    trainClass: cls,
    direction,
    cars: tr.cars,
    capacity: cls === "deadhead" ? 0 : tr.cars * 145,
    trainsetId: tr.trainsetId,
    dutyNumber: tr.dutyNumber,
    isDeadhead: cls === "deadhead",
    stops: stops.map((s) => ({ ...s })),
  };

  tr.nextTrainId = newTrainId;
  state.trains.push(newRuntime);
  state.timetable = {
    ...state.timetable,
    trains: [...state.timetable.trains, newSched],
  };

  return {
    ok: true,
    message: `臨時折返し作成: ${newNumber}（${formatNodeDisplayName(graph, arrNodeId)} → ${formatNodeDisplayName(graph, destNode.id)}）を ${tr.number} の次運用へ割当しました。`,
  };
}
