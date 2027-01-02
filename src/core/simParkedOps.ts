import { getCachedArcLengthTable, sampleByDistance } from "./bezier";
import { computeTrainLengthM } from "./control";
import {
  computeDynamicBoardingDwellSec,
  computePhysicsLegTravelSec,
  getTimeOfDayDemandFactor,
} from "./scheduleModel";
import {
  appendLog,
  DEPOT_BUMPER_MARGIN_M,
  getSimGraphIndex,
} from "./simHelpers";
import {
  computePlatformStopProgressM,
  resolveTrainLegPaths,
} from "./simRouting";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getNodeById,
  getNodeGroupId,
} from "./topology";
import type {
  ParkedTrainset,
  SimulationState,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrainClass,
  TrainRuntimeState,
  TrainSchedule,
  TrainStop,
  TurnbackAssignmentOption,
} from "./types";

export interface ParkedConsistDetail {
  trainsetId: string;
  label: string;
  dutyNumber?: string;
  cars: number;
  trainClass: TrainClass;
  nodeId: string;
  locationLabel: string;
  kind: "turnback_wait" | "depot_stabled" | "unassigned_spare";
  kindLabel: string;
  previousTrainNumber?: string;
  nextTrainId?: string;
  nextTrainNumber?: string;
  nextDepartureSec?: number;
  parked: ParkedTrainset;
}

/**
 * 現在非稼働で駅ホームまたは車庫に留置・待機中の全編成（列車番号なし・折返し待機・車庫留置）を
 * 運行整理 UI 向けのメタデータ付き一覧として返す。
 */
export function getParkedConsistDetails(
  sim: SimulationState,
  graph: TrackGraph,
): ParkedConsistDetail[] {
  const parked = sim.parkedTrainsets ?? [];
  if (parked.length === 0) return [];

  const tsById = new Map((sim.timetable.trainsets ?? []).map((ts) => [ts.id, ts]));
  const trainsBySet = new Map<string, TrainRuntimeState[]>();
  for (const tr of sim.trains) {
    const key = tr.trainsetId ?? tr.trainId;
    const list = trainsBySet.get(key);
    if (list) list.push(tr);
    else trainsBySet.set(key, [tr]);
  }

  return parked.map((p) => {
    const spec = tsById.get(p.trainsetId);
    const list = (trainsBySet.get(p.trainsetId) ?? []).sort(
      (a, b) => (a.effectiveStops[0]?.departureSec ?? 0) - (b.effectiveStops[0]?.departureSec ?? 0),
    );
    const finished = list
      .filter((t) => t.status === "returned")
      .sort(
        (a, b) =>
          (a.arrivedAtSec ?? a.effectiveStops[a.effectiveStops.length - 1]?.arrivalSec ?? 0) -
          (b.arrivedAtSec ?? b.effectiveStops[b.effectiveStops.length - 1]?.arrivalSec ?? 0),
      );
    const lastDone = finished[finished.length - 1];
    const nextSched = list.find((t) => !t.cancelled && t.status === "scheduled");
    const dutyNumber = spec?.dutyNumber ?? lastDone?.dutyNumber ?? nextSched?.dutyNumber;
    const locationLabel = formatNodeDisplayName(graph, p.nodeId);

    let kind: ParkedConsistDetail["kind"];
    let kindLabel: string;
    if (list.length === 0 || (!lastDone && !nextSched)) {
      kind = "unassigned_spare";
      kindLabel = p.depotGroupId ? "未割当（車庫留置）" : "未割当（駅待機）";
    } else if (!p.depotGroupId) {
      kind = "turnback_wait";
      kindLabel = nextSched ? "折返し待機中" : "駅ホーム待機（次運用なし）";
    } else {
      kind = "depot_stabled";
      kindLabel = nextSched ? "車庫留置（出庫前）" : "車庫留置（入庫済）";
    }

    const baseName = dutyNumber ? `[${dutyNumber}]` : spec?.name ?? p.trainsetId;
    const label = `${baseName}（${p.cars}両・${locationLabel}）`;

    return {
      trainsetId: p.trainsetId,
      label,
      dutyNumber,
      cars: p.cars,
      trainClass: p.trainClass,
      nodeId: p.nodeId,
      locationLabel,
      kind,
      kindLabel,
      previousTrainNumber: lastDone?.number,
      nextTrainId: nextSched?.trainId,
      nextTrainNumber: nextSched?.number,
      nextDepartureSec: nextSched?.effectiveStops[0]?.departureSec,
      parked: p,
    };
  });
}

/**
 * 手動運転中の列車が現在在線している駅ホームまたは車庫留置線の物理ノードを解決する。
 * 前進・退行を問わず、駅ホームまたは留置線上に停車していれば客扱い・運用割当の起点ノードを返す。
 */
export function resolveManualTrainStationOrDepotNode(
  graph: TrackGraph,
  train: TrainRuntimeState,
): { node: TrackNode; edge: TrackEdge; isStationPlatform: boolean } | null {
  if (!train.edgeId) return null;
  const { edgeById, nodeById } = getSimGraphIndex(graph);
  const edge = edgeById.get(train.edgeId);
  if (!edge) return null;

  if (edge.edgeRole === "platform") {
    const candA = nodeById.get(edge.fromNodeId);
    const candB = nodeById.get(edge.toNodeId);
    if (candA?.kind === "station") return { node: candA, edge, isStationPlatform: true };
    if (candB?.kind === "station") return { node: candB, edge, isStationPlatform: true };
    if (edge.stationGroupId && edge.platformNumber !== undefined) {
      const nd = graph.nodes.find(
        (n) =>
          n.kind === "station" &&
          n.stationGroupId === edge.stationGroupId &&
          n.platformNumber === edge.platformNumber,
      );
      if (nd) return { node: nd, edge, isStationPlatform: true };
    }
  }

  if (edge.edgeRole === "stabling") {
    const candA = nodeById.get(edge.fromNodeId);
    const candB = nodeById.get(edge.toNodeId);
    if (candB?.kind === "depot") return { node: candB, edge, isStationPlatform: false };
    if (candA?.kind === "depot") return { node: candA, edge, isStationPlatform: false };
    if (edge.depotGroupId && edge.stablingSlot !== undefined) {
      const nd = graph.nodes.find(
        (n) =>
          n.kind === "depot" &&
          n.depotGroupId === edge.depotGroupId &&
          n.stablingSlot === edge.stablingSlot,
      );
      if (nd) return { node: nd, edge, isStationPlatform: false };
    }
  }

  return null;
}

/**
 * 待機・留置中の編成（列車番号なし・折返し待機・車庫留置）を、現在の物理位置のまま
 * 1mm もワープさせずに手動運転状態へ起動し、入換・出庫・手動走行・客扱い・運用割当を可能にする。
 */
export function startManualForParkedTrainset(
  state: SimulationState,
  graph: TrackGraph,
  trainsetId: string,
): { ok: boolean; trainId?: string; message: string } {
  const detail = getParkedConsistDetails(state, graph).find((d) => d.trainsetId === trainsetId);
  if (!detail) {
    return { ok: false, message: "指定した待機・留置編成が見つかりません（すでに走行中の可能性があります）。" };
  }
  const p = detail.parked;
  const node = getNodeById(graph, p.nodeId);
  if (!node) {
    return { ok: false, message: "編成の留置位置ノードが見つかりません。" };
  }

  const { edgeById } = getSimGraphIndex(graph);
  const trainLenM = computeTrainLengthM(p.cars);

  let edgeId: string | null = null;
  let edgeReversed = false;
  let distanceOnEdgeM = 0;
  let traveledEdges: Array<{ edgeId: string; reversed: boolean; lengthM: number }> = [];

  // 1) 車庫留置スロット: 車止め手前 30m 基準で出庫方向（toNode=bumper → fromNode=lead）へ配置
  if (p.depotGroupId && p.stablingSlot !== undefined) {
    const stabEdge = graph.edges.find(
      (e) =>
        e.depotGroupId === p.depotGroupId &&
        e.edgeRole === "stabling" &&
        e.stablingSlot === p.stablingSlot,
    );
    if (stabEdge) {
      const bumperAtTo = stabEdge.toNodeId === p.nodeId;
      edgeId = stabEdge.id;
      edgeReversed = bumperAtTo;
      const headProg = Math.min(stabEdge.lengthM - 10, DEPOT_BUMPER_MARGIN_M + trainLenM);
      distanceOnEdgeM = edgeReversed ? stabEdge.lengthM - headProg : headProg;
    }
  }

  // 2) 駅ホーム待機: 前列車到着位置があれば厳密継承、なければ facingSign 側のホーム半エッジ先端へ配置
  if (!edgeId && node.kind === "station") {
    const lastDone = state.trains
      .filter((t) => (t.trainsetId ?? t.trainId) === trainsetId && t.status === "returned")
      .sort(
        (a, b) =>
          (a.arrivedAtSec ?? a.effectiveStops[a.effectiveStops.length - 1]?.arrivalSec ?? 0) -
          (b.arrivedAtSec ?? b.effectiveStops[b.effectiveStops.length - 1]?.arrivalSec ?? 0),
      )
      .pop();

    const platEdges = graph.edges.filter(
      (e) =>
        e.edgeRole === "platform" &&
        e.stationGroupId === node.stationGroupId &&
        e.platformNumber === node.platformNumber &&
        (e.fromNodeId === node.id || e.toNodeId === node.id),
    );

    if (
      lastDone?.arrivedPlatformEdgeId &&
      lastDone.arrivedPlatformReversed !== undefined &&
      lastDone.arrivedPlatformProgM !== undefined
    ) {
      const arrEdge = edgeById.get(lastDone.arrivedPlatformEdgeId);
      if (arrEdge) {
        const oppEdge = platEdges.find((e) => e.id !== arrEdge.id);
        const shouldFlip =
          p.facingSign !== undefined &&
          p.arrivedEndSign !== undefined &&
          p.facingSign !== p.arrivedEndSign;
        if (shouldFlip && oppEdge) {
          const oppReversed = oppEdge.toNodeId === node.id;
          const newHeadProgOnOpp = trainLenM - lastDone.arrivedPlatformProgM;
          if (newHeadProgOnOpp >= 0) {
            const clampedProg = Math.min(Math.max(0, oppEdge.lengthM - 1), newHeadProgOnOpp);
            edgeId = oppEdge.id;
            edgeReversed = oppReversed;
            distanceOnEdgeM = oppReversed ? oppEdge.lengthM - clampedProg : clampedProg;
            traveledEdges = [
              { edgeId: arrEdge.id, reversed: !lastDone.arrivedPlatformReversed, lengthM: arrEdge.lengthM },
            ];
          } else {
            const headProgRev = Math.max(
              0,
              Math.min(arrEdge.lengthM - 1, arrEdge.lengthM + newHeadProgOnOpp),
            );
            edgeId = arrEdge.id;
            edgeReversed = !lastDone.arrivedPlatformReversed;
            distanceOnEdgeM = edgeReversed ? arrEdge.lengthM - headProgRev : headProgRev;
          }
        } else {
          edgeId = arrEdge.id;
          edgeReversed = lastDone.arrivedPlatformReversed;
          distanceOnEdgeM = edgeReversed
            ? arrEdge.lengthM - lastDone.arrivedPlatformProgM
            : lastDone.arrivedPlatformProgM;
          if (oppEdge) {
            traveledEdges = [
              { edgeId: oppEdge.id, reversed: oppEdge.fromNodeId === node.id, lengthM: oppEdge.lengthM },
            ];
          }
        }
      }
    }

    if (!edgeId && platEdges.length > 0) {
      const desiredSign = p.facingSign ?? 1;
      const picked =
        platEdges.find((e) => {
          const otherId = e.fromNodeId === node.id ? e.toNodeId : e.fromNodeId;
          const otherNd = getNodeById(graph, otherId);
          if (!otherNd) return false;
          const dx = otherNd.position.x - node.position.x;
          return desiredSign > 0 ? dx >= 0 : dx < 0;
        }) ?? platEdges[0];
      const reversed = picked.toNodeId === node.id;
      const headProg = computePlatformStopProgressM(graph, picked, reversed);
      edgeId = picked.id;
      edgeReversed = reversed;
      distanceOnEdgeM = reversed ? picked.lengthM - headProg : headProg;
      const opp = platEdges.find((e) => e.id !== picked.id);
      if (opp) {
        traveledEdges = [{ edgeId: opp.id, reversed: opp.fromNodeId === node.id, lengthM: opp.lengthM }];
      }
    }
  }

  // 3) 汎用フォールバック（接続エッジ先頭）
  if (!edgeId) {
    const anyEdge = graph.edges.find((e) => e.fromNodeId === node.id || e.toNodeId === node.id);
    if (!anyEdge) {
      return { ok: false, message: `${detail.locationLabel} に接続する線路がありません。` };
    }
    edgeId = anyEdge.id;
    edgeReversed = anyEdge.toNodeId === node.id;
    distanceOnEdgeM = edgeReversed ? anyEdge.lengthM : 0;
  }

  const edge = edgeById.get(edgeId)!;
  const lut = getCachedArcLengthTable(edge);
  const samp = sampleByDistance(lut, distanceOnEdgeM);
  const headingRad = Math.atan2(
    edgeReversed ? -samp.tangent.y : samp.tangent.y,
    edgeReversed ? -samp.tangent.x : samp.tangent.x,
  );

  const seq = state.trains.length + 1;
  const newTrainId = `tr-manual-${seq}-${Math.round(state.timeSec)}`;
  const tagName = detail.dutyNumber ?? trainsetId;
  const number = `手動(${tagName})`;
  const nowSec = Math.round(state.timeSec);
  const direction: "outbound" | "inbound" = Math.cos(headingRad) >= 0 ? "outbound" : "inbound";

  const manualStop: TrainStop = {
    nodeId: node.id,
    arrivalSec: nowSec,
    departureSec: nowSec,
    pass: false,
    platform: node.platformNumber ?? node.stablingSlot ?? 1,
  };

  const newRuntime: TrainRuntimeState = {
    trainId: newTrainId,
    number,
    trainClass: p.trainClass,
    direction,
    cars: p.cars,
    trainsetId,
    dutyNumber: detail.dutyNumber,
    isDeadhead: p.trainClass === "deadhead",
    isUnassignedConsist: true,
    status: "stopped",
    edgeId,
    edgeReversed,
    edgeT: samp.t,
    distanceOnEdgeM,
    km: node.km,
    speedKmh: 0,
    targetSpeedKmh: 0,
    delaySec: 0,
    currentStopIndex: 0,
    arrivedAtSec: nowSec,
    dwellRemainingSec: 0,
    pacingActive: false,
    heldByUser: false,
    faulted: false,
    cancelled: false,
    effectiveStops: [manualStop],
    actualTrail: [{ timeSec: nowSec, km: node.km, nodeId: node.id }],
    signalLimitKmh: 0,
    limitReason: `手動待機（${detail.locationLabel}・発車/客扱い/運用割当可）`,
    position: { ...samp.point },
    headingRad,
    passengers: 0,
    legPaths: [],
    currentLegStepIndex: 0,
    traveledEdges,
    passedSignalSinceStation: false,
    manualMode: true,
    manualDriveMode: "manual_route",
    manualScope: "train",
    manualCommand: "stop",
    manualAutoDockNextStation: true,
    manualDoorState: "closed",
    manualArrivedNodeId: node.id,
    arrivedPlatformEdgeId: edge.edgeRole === "platform" ? edge.id : undefined,
    arrivedPlatformReversed: edge.edgeRole === "platform" ? edgeReversed : undefined,
    arrivedPlatformProgM:
      edge.edgeRole === "platform"
        ? edgeReversed
          ? edge.lengthM - distanceOnEdgeM
          : distanceOnEdgeM
        : undefined,
  };

  state.trains.push(newRuntime);
  state.logs = appendLog(
    state.logs,
    state.timeSec,
    "ok",
    `[指令] 待機・留置編成「${detail.label}」を手動運転状態（${number}）で起動しました。手動発車・客扱い・運用割当が可能です。`,
  );
  return { ok: true, trainId: newTrainId, message: `${detail.label} を手動運転状態で起動しました。` };
}

/**
 * 待機・留置中の編成（駅折返し待機・車庫留置・未割当予備編成）へ直接、
 * 既存運用の引継ぎまたは新規臨時列車（営業/回送）を割り当てる。
 */
export function assignParkedTrainsetDuty(
  state: SimulationState,
  graph: TrackGraph,
  trainsetId: string,
  assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }>,
): { ok: boolean; trainId?: string; message: string } {
  const detail = getParkedConsistDetails(state, graph).find((d) => d.trainsetId === trainsetId);
  if (!detail) {
    return { ok: false, message: "指定した待機・留置編成が見つかりません。" };
  }
  const anchorNode = getNodeById(graph, detail.nodeId);
  if (!anchorNode) {
    return { ok: false, message: "編成の現在位置ノードが特定できません。" };
  }
  const anchorGroupId = getNodeGroupId(graph, anchorNode.id);
  const anchorPlat = anchorNode.platformNumber ?? anchorNode.stablingSlot ?? 1;

  // 同編成の直前帰着列車（ワープ防止の物理引継ぎ用）
  const lastDone = state.trains
    .filter((t) => (t.trainsetId ?? t.trainId) === trainsetId && t.status === "returned")
    .sort(
      (a, b) =>
        (a.arrivedAtSec ?? a.effectiveStops[a.effectiveStops.length - 1]?.arrivalSec ?? 0) -
        (b.arrivedAtSec ?? b.effectiveStops[b.effectiveStops.length - 1]?.arrivalSec ?? 0),
    )
    .pop();

  if (assignment.mode === "takeover") {
    const target = state.trains.find((t) => t.trainId === assignment.targetTrainId);
    if (!target || target.cancelled || target.status !== "scheduled") {
      return { ok: false, message: "引き継ぎ対象の未発車列車が見つかりません。" };
    }
    const stopIdx = target.effectiveStops.findIndex(
      (s, idx) => idx < target.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === anchorGroupId,
    );
    if (stopIdx < 0) {
      return {
        ok: false,
        message: `列車 ${target.number} は「${anchorNode.name}」を通らないため引き継げません。`,
      };
    }

    const slicedStops = target.effectiveStops.slice(stopIdx).map((s) => ({ ...s }));
    const origPlat = slicedStops[0].platform;
    if (assignment.overrideDeparturePlatform !== false) {
      slicedStops[0].nodeId = anchorNode.id;
      slicedStops[0].platform = anchorPlat;
      slicedStops[0].pass = false;
    }
    const nextStop = slicedStops[1];
    if (!nextStop) {
      return { ok: false, message: "割当先の次駅が存在しません。" };
    }
    const routeCheck = computeRoutePathWithWaypoints(graph, anchorNode.id, nextStop.nodeId, [], {
      allowSwitchback: false,
    });
    if (!routeCheck || routeCheck.length === 0) {
      return {
        ok: false,
        message: `${formatNodeDisplayName(graph, anchorNode.id)} から ${formatNodeDisplayName(graph, nextStop.nodeId)} への開通経路がありません（ワープ防止）。`,
      };
    }
    const nextLegPaths = resolveTrainLegPaths(graph, slicedStops);
    if (nextLegPaths.some((lp) => lp.length === 0)) {
      return { ok: false, message: "引継ぎ後の停車駅間に開通経路がありません。" };
    }

    if (target.previousTrainId) {
      const oldPrev = state.trains.find((t) => t.trainId === target.previousTrainId);
      if (oldPrev && oldPrev.nextTrainId === target.trainId) oldPrev.nextTrainId = undefined;
    }

    target.effectiveStops = slicedStops;
    target.legPaths = nextLegPaths;
    target.currentStopIndex = 0;
    target.currentLegStepIndex = 0;
    target.previousTrainId = lastDone?.trainId;
    target.trainsetId = trainsetId;
    target.dutyNumber = detail.dutyNumber;
    target.cars = detail.cars;
    target.awaitingTrainset = false;
    target.heldByUser = false;
    target.position = { ...anchorNode.position };
    target.km = anchorNode.km;
    if (lastDone) lastDone.nextTrainId = target.trainId;
    propagateTrainsetDownstreamChain(state, target, trainsetId, detail.dutyNumber, detail.cars);

    const platNote = origPlat !== anchorPlat ? `（番線 ${origPlat}→${anchorPlat}番へ変更）` : "";
    const msg = `留置編成運用割当: ${detail.label} へ ${target.number} を充当しました${platNote}。`;
    state.logs = appendLog(state.logs, state.timeSec, "ok", msg);
    return { ok: true, trainId: target.trainId, message: msg };
  }

  // mode === "create_new"
  const destNode = getNodeById(graph, assignment.destinationNodeId);
  if (!destNode) {
    return { ok: false, message: "行先の駅・車庫が見つかりません。" };
  }
  const fullPath = computeRoutePathWithWaypoints(graph, anchorNode.id, destNode.id, [], {
    allowSwitchback: false,
  });
  if (!fullPath || fullPath.length === 0) {
    return {
      ok: false,
      message: `${formatNodeDisplayName(graph, anchorNode.id)} から ${formatNodeDisplayName(graph, destNode.id)} への開通経路がありません（ワープ防止）。`,
    };
  }

  const seqNodes: TrackNode[] = [anchorNode];
  const seenGroups = new Set<string>([anchorGroupId]);
  for (const step of fullPath) {
    const nd = getNodeById(graph, step.toNodeId);
    if (!nd || (nd.kind !== "station" && nd.kind !== "depot")) continue;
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
    return { ok: false, message: "停車駅が不足しています。" };
  }

  const cls: TrainClass =
    assignment.trainClass ?? (anchorNode.kind === "depot" ? "deadhead" : "local");
  const direction: "outbound" | "inbound" = destNode.km >= anchorNode.km ? "outbound" : "inbound";
  const baseDep = Math.max(Math.round(assignment.departureSec), Math.round(state.timeSec + 10));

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
        return { ok: false, message: "途中駅間の経路が接続できません。" };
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
      platform: nd.platformNumber ?? nd.stablingSlot ?? 1,
      turnback: i === seqNodes.length - 1,
    });
  }

  const legPaths = resolveTrainLegPaths(graph, stops);
  if (legPaths.some((lp) => lp.length === 0)) {
    return { ok: false, message: "新規列車の物理経路生成に失敗しました。" };
  }

  const extraSeq = state.trains.length + 1;
  const newTrainId = `tr-consist-${extraSeq}-${Math.round(state.timeSec)}`;
  const newNumber = assignment.number?.trim() || `${cls === "deadhead" ? "回" : "臨"}${900 + extraSeq}M`;

  const newRuntime: TrainRuntimeState = {
    trainId: newTrainId,
    number: newNumber,
    trainClass: cls,
    direction,
    cars: detail.cars,
    trainsetId,
    dutyNumber: detail.dutyNumber,
    isDeadhead: cls === "deadhead",
    originDepotNodeId: anchorNode.kind === "depot" ? anchorNode.id : undefined,
    returnDepotNodeId: destNode.kind === "depot" ? destNode.id : undefined,
    status: "scheduled",
    edgeId: null,
    edgeReversed: false,
    edgeT: 0,
    distanceOnEdgeM: 0,
    km: anchorNode.km,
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
    limitReason: "臨時発車待機",
    position: { ...anchorNode.position },
    headingRad: anchorNode.orientationRad ?? (direction === "outbound" ? 0 : Math.PI),
    passengers: cls === "deadhead" ? 0 : Math.round(detail.cars * 145 * 0.45),
    legPaths,
    currentLegStepIndex: 0,
    traveledEdges: [],
    passedSignalSinceStation: false,
    previousTrainId: lastDone?.trainId,
  };

  const newSched: TrainSchedule = {
    id: newTrainId,
    number: newNumber,
    name: `臨時運用（${anchorNode.name}→${destNode.name}）`,
    trainClass: cls,
    direction,
    cars: detail.cars,
    capacity: cls === "deadhead" ? 0 : detail.cars * 145,
    trainsetId,
    dutyNumber: detail.dutyNumber,
    isDeadhead: cls === "deadhead",
    stops: stops.map((s) => ({ ...s })),
  };

  if (lastDone) lastDone.nextTrainId = newTrainId;
  state.trains.push(newRuntime);
  state.timetable = {
    ...state.timetable,
    trains: [...state.timetable.trains, newSched],
  };

  const msg = `臨時運用作成: ${detail.label} へ ${newNumber}（${formatNodeDisplayName(graph, anchorNode.id)} → ${formatNodeDisplayName(graph, destNode.id)}）を割当しました。`;
  state.logs = appendLog(state.logs, state.timeSec, "ok", msg);
  return { ok: true, trainId: newTrainId, message: msg };
}

/**
 * 手動運転中に駅ホームへ停車している列車で客扱い（ドア開・乗降・ドア閉）を行う。
 */
export function handleManualPassengerService(
  state: SimulationState,
  graph: TrackGraph,
  trainId: string,
  action: "open" | "close",
): { ok: boolean; message: string } {
  const tr = state.trains.find((t) => t.trainId === trainId);
  if (!tr || tr.cancelled || tr.status === "returned" || !tr.manualMode) {
    return { ok: false, message: "手動運転中の列車のみ客扱い操作が可能です。" };
  }

  if (action === "close") {
    if (tr.manualDoorState !== "open") {
      return { ok: true, message: `列車 ${tr.number} のドアはすでに閉まっています。` };
    }
    tr.manualDoorState = "closed";
    tr.manualDoorCloseAtSec = undefined;
    tr.dwellRemainingSec = 0;
    tr.limitReason = "手動停止中（客扱い完了・発車可）";
    const msg = `[指令] 手動列車 ${tr.number} のドアを閉扉しました（発車可能）。`;
    state.logs = appendLog(state.logs, state.timeSec, "ok", msg);
    return { ok: true, message: msg };
  }

  // action === "open"
  if (tr.speedKmh > 0.5) {
    return { ok: false, message: "走行中は客扱いできません。駅ホーム上で停止してから実行してください。" };
  }
  const loc = resolveManualTrainStationOrDepotNode(graph, tr);
  if (!loc || !loc.isStationPlatform) {
    return { ok: false, message: "駅ホーム上ではないため客扱いできません。駅ホームへ移動して停止してください。" };
  }

  const stNode = loc.node;
  const gId = stNode.stationGroupId ?? stNode.id;
  const prevDepSec = state.lastStationDepartureSec?.[`${gId}:${tr.direction}`];
  const hasSurge = state.incidents.some(
    (inc) => !inc.resolved && inc.type === "PASSENGER_SURGE" && inc.targetNodeId === stNode.id,
  );
  const dyn = computeDynamicBoardingDwellSec({
    timeSec: state.timeSec,
    direction: tr.direction,
    isMajorStation: (stNode.platformCount ?? 1) >= 2 || Boolean(stNode.hasPassingSiding),
    prevDepartureSec: prevDepSec,
    hasSurgeIncident: hasSurge,
    jitterSeed: (tr.trainId.length * 31 + Math.floor(state.timeSec / 30)) | 0,
  });

  const demand = getTimeOfDayDemandFactor(state.timeSec, tr.direction, (stNode.platformCount ?? 1) >= 2);
  const hwMult = dyn.headwayRatio > 1 ? Math.min(1.8, dyn.headwayRatio) : 1;
  const capFactor = Math.max(0.5, 4 / Math.max(1, tr.cars));
  const congPct = Math.max(15, Math.min(220, Math.round(demand * 68 * hwMult * capFactor)));

  tr.manualCommand = "stop";
  tr.status = "stopped";
  tr.speedKmh = 0;
  tr.manualDoorState = "open";
  tr.manualDoorCloseAtSec = state.timeSec + dyn.minDwellSec;
  tr.dwellRemainingSec = dyn.minDwellSec;
  tr.manualArrivedNodeId = stNode.id;
  tr.manualLastServedNodeId = stNode.id;
  tr.congestionPct = congPct;
  tr.passengers = Math.round(tr.cars * 145 * (congPct / 100));
  tr.arrivedAtSec = state.timeSec;
  tr.arrivedPlatformEdgeId = loc.edge.id;
  tr.arrivedPlatformReversed = tr.edgeReversed;
  tr.arrivedPlatformProgM = tr.edgeReversed
    ? loc.edge.lengthM - tr.distanceOnEdgeM
    : tr.distanceOnEdgeM;
  tr.limitReason = `手動客扱い中（${formatNodeDisplayName(graph, stNode.id)}・乗降${dyn.minDwellSec}秒）`;

  state.lastStationDepartureSec![`${gId}:${tr.direction}`] = state.timeSec;
  const lastPt = tr.actualTrail[tr.actualTrail.length - 1];
  if (!lastPt || lastPt.nodeId !== stNode.id || state.timeSec - lastPt.timeSec >= 10) {
    tr.actualTrail = [...tr.actualTrail, { timeSec: state.timeSec, km: stNode.km, nodeId: stNode.id }];
  }

  const msg = `[指令] 手動列車 ${tr.number} が「${formatNodeDisplayName(graph, stNode.id)}」で客扱い（ドア開・約${dyn.minDwellSec}秒 / 乗車率${congPct}%）を開始しました。`;
  state.logs = appendLog(state.logs, state.timeSec, "ok", msg);
  return { ok: true, message: msg };
}

/**
 * 山切り・運用振替時に旧次列車以降の未発車チェーンから編成IDを完全に切り離し、
 * 無編成ワープや別駅での幽霊出庫（元編成の消滅）を防止する。
 */
export function detachDownstreamScheduledChain(
  state: SimulationState,
  fromTrain: TrainRuntimeState,
  excludeTrainId?: string,
): void {
  const oldSetId = fromTrain.trainsetId;
  let curId = fromTrain.nextTrainId;
  const visited = new Set<string>([fromTrain.trainId]);
  if (fromTrain.nextTrainId && fromTrain.nextTrainId !== excludeTrainId) {
    fromTrain.nextTrainId = undefined;
  }
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    if (curId === excludeTrainId) break;
    const t = state.trains.find((x) => x.trainId === curId);
    if (!t) break;
    const nextId = t.nextTrainId;
    if (t.status === "scheduled" && !t.cancelled && (!oldSetId || t.trainsetId === oldSetId)) {
      t.previousTrainId = undefined;
      t.trainsetId = undefined;
      t.awaitingTrainset = true;
      t.heldByUser = true;
      t.limitReason = "充当編成振替済（手配待ち）";
    }
    curId = nextId;
  }
}

/**
 * 既存運用の引き継ぎ先列車以降に連結している未発車チェーンへ新しい編成IDを引き継ぎ、
 * 旧編成（例: 2番線入線待機中の別編成）が後から乗っ取られて消滅・ワープするのを防ぐ。
 */
export function propagateTrainsetDownstreamChain(
  state: SimulationState,
  rootTrain: TrainRuntimeState,
  trainsetId: string | undefined,
  dutyNumber: string | undefined,
  cars: number,
): void {
  let curId = rootTrain.nextTrainId;
  const visited = new Set<string>([rootTrain.trainId]);
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const t = state.trains.find((x) => x.trainId === curId);
    if (!t || t.cancelled || t.status !== "scheduled") break;
    t.trainsetId = trainsetId;
    t.dutyNumber = dutyNumber;
    t.cars = cars;
    t.awaitingTrainset = false;
    curId = t.nextTrainId;
  }
}

/**
 * 駅ホームまたは車庫留置線で停車中の手動列車を留置・待機状態へ戻す（手動終了）。
 */
export function parkManualTrain(
  state: SimulationState,
  graph: TrackGraph,
  trainId: string,
): { ok: boolean; message: string } {
  const tr = state.trains.find((t) => t.trainId === trainId);
  if (!tr || tr.cancelled || tr.status === "returned" || !tr.manualMode) {
    return { ok: false, message: "手動運転中の列車のみ留置へ戻せます。" };
  }
  if (tr.speedKmh > 0.5) {
    return { ok: false, message: "走行中は留置へ戻せません。駅ホームまたは車庫留置線で停止してください。" };
  }
  const loc = resolveManualTrainStationOrDepotNode(graph, tr);
  if (!loc) {
    return { ok: false, message: "駅ホームまたは車庫留置線上で停止してから留置へ戻してください。" };
  }
  const nd = loc.node;
  const nowSec = Math.round(state.timeSec);
  if (loc.isStationPlatform) {
    tr.arrivedPlatformEdgeId = loc.edge.id;
    tr.arrivedPlatformReversed = tr.edgeReversed;
    tr.arrivedPlatformProgM = tr.edgeReversed
      ? loc.edge.lengthM - tr.distanceOnEdgeM
      : tr.distanceOnEdgeM;
  } else {
    tr.arrivedPlatformEdgeId = undefined;
    tr.arrivedPlatformReversed = undefined;
    tr.arrivedPlatformProgM = undefined;
  }
  const endStop: TrainStop = {
    nodeId: nd.id,
    arrivalSec: nowSec,
    departureSec: nowSec,
    pass: false,
    platform: nd.platformNumber ?? nd.stablingSlot ?? 1,
    turnback: true,
  };
  tr.effectiveStops = tr.effectiveStops.length > 0
    ? [...tr.effectiveStops.slice(0, Math.max(1, tr.currentStopIndex + 1)), endStop]
    : [endStop];
  tr.direction = Math.cos(tr.headingRad) >= 0 ? "outbound" : "inbound";
  tr.status = "returned";
  tr.speedKmh = 0;
  tr.edgeId = null;
  tr.arrivedAtSec = nowSec;
  tr.manualMode = false;
  tr.manualReverse = false;
  tr.manualCommand = undefined;
  tr.manualDoorState = "closed";
  tr.manualDoorCloseAtSec = undefined;
  tr.manualDriveMode = "auto";
  tr.manualSignalOverride = false;
  tr.limitReason = `留置完了（${formatNodeDisplayName(graph, nd.id)}）`;

  const msg = `[指令] 列車 ${tr.number} を「${formatNodeDisplayName(graph, nd.id)}」で留置・待機状態へ戻しました。`;
  state.logs = appendLog(state.logs, state.timeSec, "ok", msg);
  return { ok: true, message: msg };
}
