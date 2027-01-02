import { buildBlockOccupancies, computeSignalAspects } from "./control";
import { computePhysicsLegTravelSec } from "./scheduleModel";
import {
  computeRoutePathWithWaypoints,
  formatNodeDisplayName,
  getNodeById,
  getNodeGroupId,
} from "./topology";
import type {
  DispatchAction,
  Incident,
  IncidentType,
  ManualOperationScope,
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
import {
  appendLog,
  computeDepotsState,
  computeFastKpis,
  computeParkedTrainsets,
  MANUAL_REVERSE_SPEED_LIMIT_KMH,
  MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH,
  nextRand,
} from "./simHelpers";
import {
  formatManualScopeLabel,
  getTrainEffectiveManualMode,
  revertTrainManualModeToAuto,
} from "./simManual";
import {
  findForwardContinuationPath,
  findTrainOccupyingSwitchNode,
  reconcileTrainLegPathsAfterEdit,
  resolveTrainLegPaths,
  reverseTrainInPlace,
} from "./simRouting";
import { formatManualSwitchTargetLabel } from "./simSwitchAdvisor";
import {
  assignParkedTrainsetDuty,
  handleManualPassengerService,
  parkManualTrain,
  resolveManualTrainStationOrDepotNode,
  startManualForParkedTrainset,
} from "./simParkedOps";

const INCIDENT_TYPES: IncidentType[] = [
  "PASSENGER_SURGE",
  "VEHICLE_FAULT",
  "EMERGENCY_STOP",
  "SIGNAL_POINT_FAULT",
  "LINE_SUSPENSION",
];

/**
 * 5種類の支障事象をランダム（または種別指定）に発生させる。
 */
export function triggerRandomIncident(
  prev: SimulationState,
  graph: TrackGraph,
  forcedType?: IncidentType,
  seedOverride?: number,
): SimulationState {
  const state: SimulationState = {
    ...prev,
    incidents: [...prev.incidents],
    trains: prev.trains.map((t) => ({ ...t })),
    logs: prev.logs,
    incidentSeed: seedOverride !== undefined ? (seedOverride >>> 0) : prev.incidentSeed,
    rngState: seedOverride !== undefined ? (seedOverride >>> 0) : prev.rngState,
  };

  let pick: IncidentType;
  if (forcedType) {
    pick = forcedType;
  } else {
    const r = nextRand(state);
    state.rngState = r.nextState;
    pick = INCIDENT_TYPES[Math.floor(r.value * INCIDENT_TYPES.length)];
  }

  const stations = graph.nodes.filter((n) => n.kind === "station");
  const runningEdges = graph.edges.filter((e) => e.edgeRole !== "stabling" && e.edgeRole !== "depot_lead");
  const activeTrains = state.trains.filter(
    (t) => !t.cancelled && t.status !== "returned" && t.status !== "scheduled",
  );
  const candidateTrain =
    activeTrains[0] ?? state.trains.find((t) => !t.cancelled && t.status !== "returned");

  const rTarget = nextRand(state);
  state.rngState = rTarget.nextState;
  const targetStation =
    stations[Math.floor(rTarget.value * Math.max(1, stations.length))] ?? graph.nodes[0];
  const targetEdge =
    runningEdges[Math.floor(rTarget.value * Math.max(1, runningEdges.length))] ?? graph.edges[0];
  const targetCrossover = graph.crossovers[0];

  const id = `inc-${state.nextIncidentSeq++}`;
  let incident: Incident;

  switch (pick) {
    case "PASSENGER_SURGE":
      incident = {
        id,
        type: pick,
        title: `旅客集中（${targetStation?.name ?? "主要駅"}）`,
        description: `${targetStation?.name ?? "主要駅"}で乗降遅延が発生。最低停車時分を60秒へ延長中（約8分で緩和）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 480,
        resolved: false,
        targetNodeId: targetStation?.id,
      };
      break;
    case "VEHICLE_FAULT":
      incident = {
        id,
        type: pick,
        title: `車両故障（列車 ${candidateTrain?.number ?? "-"}）`,
        description: `列車 ${candidateTrain?.number ?? "-"} が車両故障で抑止中。約10分で応急復旧し運転再開可能（車両差替で即時復旧・全運休も可）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 600,
        resolved: false,
        targetTrainId: candidateTrain?.trainId,
      };
      if (candidateTrain) {
        candidateTrain.faulted = true;
        candidateTrain.status = "faulted";
        candidateTrain.speedKmh = 0;
      }
      break;
    case "EMERGENCY_STOP": {
      const confirmWaitSec = 180;
      incident = {
        id,
        type: pick,
        title: "非常停止ボタン（防護無線）",
        description:
          "防護無線発報により区間一斉停止中。現場の安全確認（約3分間）が完了すると「安全確認・抑止解除」で運行再開できます。",
        startedAtSec: state.timeSec,
        confirmAvailableAtSec: state.timeSec + confirmWaitSec,
        estimatedClearAtSec: state.timeSec + 86400,
        resolved: false,
        requiresManualConfirm: true,
      };
      break;
    }
    case "SIGNAL_POINT_FAULT":
      incident = {
        id,
        type: pick,
        title: `信号・ポイント不転換（${targetEdge?.id ?? "本線"}）`,
        description: `区間 ${targetEdge?.id ?? "本線"} で進路鎖錠故障。手信号代用・徐行 25km/h 規制（約12分で復旧見込）。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + 720,
        resolved: false,
        targetEdgeId: targetEdge?.id,
        targetCrossoverId: targetCrossover?.id,
        slowLimitKmh: 25,
      };
      break;
    case "LINE_SUSPENSION": {
      const mainlinePool = graph.edges.filter(
        (e) => e.edgeRole === "mainline" || e.edgeRole === "crossover",
      );
      const zoneEdge =
        mainlinePool.length > 0
          ? mainlinePool[Math.floor(rTarget.value * mainlinePool.length)]
          : targetEdge;
      const evalBez = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        return {
          x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
          y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
        };
      };
      const center = zoneEdge ? evalBez(zoneEdge, 0.5) : { x: 21000, y: 13125 };
      const rRad = nextRand(state);
      state.rngState = rRad.nextState;
      const radiusM = 2800 + Math.round(rRad.value * 1400);
      const rDur = nextRand(state);
      state.rngState = rDur.nextState;
      const durationHours = 12 + Math.floor(rDur.value * 13); // 12〜24時間（半日〜1日）

      const affectedSet = new Set<string>();
      for (const e of graph.edges) {
        const samples = [e.p0, evalBez(e, 0.25), evalBez(e, 0.5), evalBez(e, 0.75), e.p3];
        if (samples.some((pt) => Math.hypot(pt.x - center.x, pt.y - center.y) <= radiusM)) {
          affectedSet.add(e.id);
        }
      }
      if (zoneEdge) affectedSet.add(zoneEdge.id);
      const affectedEdgeIds = Array.from(affectedSet);

      incident = {
        id,
        type: pick,
        title: `強風規制・線区不通（半径${(radiusM / 1000).toFixed(1)}km・${affectedEdgeIds.length}線）`,
        description: `強風のため指定範囲内の全${affectedEdgeIds.length}線路が通行止め。天候回復まで約${durationHours}時間（半日〜1日）運行再開不可のため、手前駅での山切り（途中折返し）または運休で整理してください。`,
        startedAtSec: state.timeSec,
        estimatedClearAtSec: state.timeSec + durationHours * 3600,
        resolved: false,
        targetEdgeId: zoneEdge?.id,
        affectedEdgeIds,
        affectedZone: { center, radiusM, label: "強風規制エリア" },
        slowLimitKmh: 0,
      };
      break;
    }
  }

  state.incidents.push(incident);
  state.phase2Complete = false;
  state.phase2Reason = null;
  state.recoveryHoldSec = 0;
  state.logs = appendLog(state.logs, state.timeSec, "warn", `支障発生: ${incident.title}`);
  state.kpi = computeFastKpis(state);
  return state;
}

/**
 * 山切り・折返し・退行帰着した列車に対し、既存運用の引き継ぎ（出発番線変更対応）
 * または新規折返し列車の作成・割当をワープゼロの物理検証付きで適用する。
 */
function applyTurnbackAssignment(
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
    if (curEdge && curEdge.edgeRole === "platform") {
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

  // 元々紐付いていた旧次列車が他駅出発なら、無編成ワープを防ぐため抑止・手配待ちへ切り離す
  const detachOldNextTrain = (newNextTrainId: string) => {
    if (!tr.nextTrainId || tr.nextTrainId === newNextTrainId) return;
    const oldNext = state.trains.find((t) => t.trainId === tr.nextTrainId);
    if (oldNext && oldNext.status === "scheduled" && !oldNext.cancelled) {
      oldNext.previousTrainId = undefined;
      oldNext.heldByUser = true;
      oldNext.limitReason = "充当編成振替済（手配待ち）";
    }
  };

  if (assignment.mode === "takeover") {
    const target = state.trains.find((t) => t.trainId === assignment.targetTrainId);
    if (!target || target.cancelled || target.status !== "scheduled") {
      return { ok: false, message: "引き継ぎ対象の未発車列車が見つかりません。" };
    }
    const stopIdx = target.effectiveStops.findIndex(
      (s, idx) => idx < target.effectiveStops.length - 1 && getNodeGroupId(graph, s.nodeId) === arrGroupId,
    );
    if (stopIdx < 0) {
      return {
        ok: false,
        message: `列車 ${target.number} は「${arrNode.name}」を通らないため引き継げません。`,
      };
    }

    const slicedStops = target.effectiveStops.slice(stopIdx).map((s) => ({ ...s }));
    const overridePlat = assignment.overrideDeparturePlatform !== false;
    const origPlat = slicedStops[0].platform;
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
    target.heldByUser = false;
    target.position = { ...arrNode.position };
    target.km = arrNode.km;
    tr.nextTrainId = target.trainId;

    const platNote = origPlat !== arrPlat ? `（出発番線 ${origPlat}→${arrPlat}番線へ変更）` : "";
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

/**
 * 運行整理コマンドを純粋関数で適用する。
 */
export function applyDispatchAction(
  prev: SimulationState,
  graph: TrackGraph,
  action: DispatchAction,
): SimulationState {
  const state: SimulationState = {
    ...prev,
    lastStationDepartureSec: { ...(prev.lastStationDepartureSec ?? {}) },
    manualSignalOverrides: prev.manualSignalOverrides ? { ...prev.manualSignalOverrides } : undefined,
    manualSwitchOverrides: prev.manualSwitchOverrides ? { ...prev.manualSwitchOverrides } : undefined,
    trains: prev.trains.map((t) => ({
      ...t,
      effectiveStops: t.effectiveStops.map((s) => ({ ...s })),
      traveledEdges: t.traveledEdges ? [...t.traveledEdges] : [],
    })),
    incidents: prev.incidents.map((i) => ({ ...i })),
    logs: prev.logs,
  };

  switch (action.type) {
    case "HOLD_TRAIN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr && !tr.cancelled && tr.status !== "returned") {
        tr.heldByUser = true;
        tr.status = "held";
        tr.speedKmh = 0;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number} を抑止しました${action.reason ? `（${action.reason}）` : ""}。`,
        );
      }
      break;
    }

    case "RELEASE_HOLD": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr && !tr.cancelled && tr.status !== "returned") {
        tr.heldByUser = false;
        tr.autoOvertakeBypassUntilSec = state.timeSec + 600;
        if (!tr.faulted && tr.status === "held") {
          tr.status = tr.edgeId ? "running" : "scheduled";
        }
        state.logs = appendLog(state.logs, state.timeSec, "ok", `列車 ${tr.number} の抑止を解除。`);
      }
      break;
    }

    case "HOLD_AT_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "returned") break;
      const stop = tr.effectiveStops[action.stopIndex];
      if (!stop) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", "指定した抑止駅が見つかりません。");
        break;
      }
      if (action.stopIndex < tr.currentStopIndex) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number}: 指定駅はすでに通過・発車済みです。`,
        );
        break;
      }
      if (action.stopIndex === tr.currentStopIndex && tr.status === "stopped") {
        tr.heldByUser = true;
        tr.status = "held";
        tr.speedKmh = 0;
        tr.limitReason = "指定駅抑止中";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `列車 ${tr.number} を現在停車中の「${formatNodeDisplayName(graph, stop.nodeId)}」で抑止しました。`,
        );
        break;
      }
      const prevPass = stop.pass;
      const prevDep = stop.departureSec;
      stop.holdOnArrival = true;
      if (stop.pass) {
        stop.pass = false;
        stop.departureSec = Math.max(stop.departureSec, stop.arrivalSec + 30);
      }
      const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
      if (!rec.ok) {
        stop.holdOnArrival = false;
        stop.pass = prevPass;
        stop.departureSec = prevDep;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `指定駅抑止不可: ${rec.reason}`);
        break;
      }
      tr.legPaths = rec.legPaths;
      tr.currentLegStepIndex = rec.currentLegStepIndex;
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `列車 ${tr.number} に「${formatNodeDisplayName(graph, stop.nodeId)}」での到着抑止を予約しました。`,
      );
      break;
    }

    case "CANCEL_HOLD_AT_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const stop = tr?.effectiveStops[action.stopIndex];
      if (tr && stop && stop.holdOnArrival) {
        stop.holdOnArrival = false;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `列車 ${tr.number} の「${formatNodeDisplayName(graph, stop.nodeId)}」抑止予約を解除しました。`,
        );
      }
      break;
    }

    case "CHANGE_PASSING_STATION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = getNodeById(graph, action.stationNodeId);
      if (tr && st && st.hasPassingSiding) {
        const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
        const backupStops = tr.effectiveStops.map((s) => ({ ...s }));
        tr.effectiveStops = tr.effectiveStops.map((s, idx) => {
          if (idx <= tr.currentStopIndex) return s;
          const sn = getNodeById(graph, s.nodeId);
          const sg = sn?.stationGroupId ?? sn?.depotGroupId ?? s.nodeId;
          if (sg === targetGroupId) {
            return {
              ...s,
              pass: false,
              overtakeWait: true,
              departureSec: Math.max(s.departureSec, s.arrivalSec + 120),
            };
          }
          return { ...s, overtakeWait: false };
        });
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          tr.effectiveStops = backupStops;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `待避変更不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `列車 ${tr.number} の待避駅を「${st.name}」へ変更。`,
        );
      }
      break;
    }

    case "REORDER_TRAINS": {
      const lead = state.trains.find((t) => t.trainId === action.leadTrainId);
      const yieldTr = state.trains.find((t) => t.trainId === action.yieldTrainId);
      if (lead && yieldTr) {
        lead.heldByUser = false;
        lead.autoOvertakeBypassUntilSec = state.timeSec + 600;
        if (lead.status === "held" && !lead.faulted) lead.status = "running";
        yieldTr.heldByUser = true;
        yieldTr.status = "held";
        yieldTr.speedKmh = 0;
        const stName = getNodeById(graph, action.stationNodeId)?.name ?? "指定駅";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `${stName}で運行順序変更: ${lead.number} を先発、${yieldTr.number} を後発待避。`,
        );
      }
      break;
    }

    case "SHORT_TURN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = getNodeById(graph, action.turnbackNodeId);
      if (!tr || !st || tr.cancelled || tr.status === "returned") break;

      const targetGroupId = st.stationGroupId ?? st.depotGroupId ?? st.id;
      const minAllowedIdx =
        tr.status === "scheduled"
          ? 1
          : tr.status === "stopped"
            ? Math.max(1, tr.currentStopIndex)
            : Math.max(1, tr.currentStopIndex + 1);

      let idx =
        action.stopIndex !== undefined &&
        action.stopIndex >= minAllowedIdx &&
        action.stopIndex < tr.effectiveStops.length
          ? action.stopIndex
          : -1;
      if (idx < 0) {
        idx = tr.effectiveStops.findIndex((s, i) => {
          if (i < minAllowedIdx) return false;
          const sn = getNodeById(graph, s.nodeId);
          return (sn?.stationGroupId ?? sn?.depotGroupId ?? s.nodeId) === targetGroupId;
        });
      }
      if (idx < minAllowedIdx) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `山切り不可: 列車 ${tr.number} は「${st.name}」をすでに通過・発車済み、または経路上にありません（逆走・ワープ防止）。`,
        );
        break;
      }

      const backupStops = tr.effectiveStops.map((s) => ({ ...s }));
      const nextStops = tr.effectiveStops.slice(0, idx + 1).map((s, i, arr) => ({
        ...s,
        pass: i === arr.length - 1 ? false : s.pass,
        turnback: i === arr.length - 1,
      }));
      // 具体的な物理番線ノードが指定され、かつ同駅グループ内ならその番線へ変更も検証する
      if (
        st.kind === "station" &&
        st.platformNumber !== undefined &&
        nextStops[idx].nodeId !== st.id &&
        getNodeGroupId(graph, nextStops[idx].nodeId) === targetGroupId &&
        !(tr.status === "stopped" && idx === tr.currentStopIndex)
      ) {
        nextStops[idx].nodeId = st.id;
        nextStops[idx].platform = st.platformNumber;
      }

      tr.effectiveStops = nextStops;
      const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
      if (!rec.ok) {
        tr.effectiveStops = backupStops;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `山切り不可: ${rec.reason}`);
        break;
      }
      tr.legPaths = rec.legPaths;
      tr.currentLegStepIndex = rec.currentLegStepIndex;
      tr.shortTurnNodeId = tr.effectiveStops[idx].nodeId;
      tr.delaySec = Math.max(0, tr.delaySec - 60);

      // 現在すでにその駅に停車中の場合は即座に終着扱いとして無ワープ引継ぎ可能にする
      if (tr.status === "stopped" && idx === tr.currentStopIndex) {
        const curEdge = tr.edgeId ? graph.edges.find((e) => e.id === tr.edgeId) : undefined;
        if (curEdge && curEdge.edgeRole === "platform") {
          const arrProg = tr.edgeReversed
            ? curEdge.lengthM - tr.distanceOnEdgeM
            : tr.distanceOnEdgeM;
          tr.arrivedPlatformEdgeId = curEdge.id;
          tr.arrivedPlatformReversed = tr.edgeReversed;
          tr.arrivedPlatformProgM = arrProg;
        }
        tr.status = "returned";
        tr.speedKmh = 0;
        tr.edgeId = null;
        tr.arrivedAtSec = tr.arrivedAtSec ?? state.timeSec;
      }

      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `列車 ${tr.number} を「${formatNodeDisplayName(graph, tr.shortTurnNodeId)}」で山切り（途中折返し）に設定。`,
      );

      if (action.assignment && action.assignment.mode !== "none") {
        const asgn = applyTurnbackAssignment(state, graph, tr, action.assignment);
        state.logs = appendLog(state.logs, state.timeSec, asgn.ok ? "ok" : "warn", asgn.message);
      }
      break;
    }

    case "ASSIGN_TURNBACK_DUTY": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled) break;
      const asgn = applyTurnbackAssignment(state, graph, tr, action.assignment);
      state.logs = appendLog(state.logs, state.timeSec, asgn.ok ? "ok" : "warn", asgn.message);
      break;
    }

    case "CANCEL_TRAIN": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr) {
        tr.cancelled = true;
        tr.status = "cancelled";
        tr.speedKmh = 0;
        tr.edgeId = null;
        tr.faulted = false;
        tr.manualMode = false;
        tr.manualReverse = false;
        tr.manualCommand = undefined;
        tr.manualDriveMode = "auto";
        tr.manualSignalOverride = false;
        tr.manualScope = undefined;
        tr.manualOverrideUntilSec = undefined;
        tr.manualOverrideReason = undefined;
        tr.autoOvertakeBypassUntilSec = undefined;
        for (const inc of state.incidents) {
          if (inc.targetTrainId === tr.trainId && !inc.resolved) {
            inc.resolved = true;
          }
        }
        state.logs = appendLog(state.logs, state.timeSec, "warn", `列車 ${tr.number} を運休・入庫手配。`);
      }
      break;
    }

    case "SWAP_VEHICLE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (tr) {
        tr.faulted = false;
        tr.heldByUser = false;
        if (tr.status === "faulted" || tr.status === "held") {
          tr.status = tr.edgeId ? "running" : "scheduled";
        }
        for (const inc of state.incidents) {
          if (inc.type === "VEHICLE_FAULT" && inc.targetTrainId === tr.trainId && !inc.resolved) {
            inc.resolved = true;
          }
        }
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `列車 ${tr.number} へ予備編成を差し替え（回送手配済）し運転再開可能にしました。`,
        );
      }
      break;
    }

    case "CONFIRM_SAFETY_CLEAR": {
      let clearedCount = 0;
      let waitingRemainSec = 0;
      for (const inc of state.incidents) {
        if (!inc.resolved && inc.type === "EMERGENCY_STOP") {
          if (!action.incidentId || inc.id === action.incidentId) {
            if (inc.confirmAvailableAtSec !== undefined && state.timeSec < inc.confirmAvailableAtSec) {
              waitingRemainSec = Math.max(
                waitingRemainSec,
                Math.ceil(inc.confirmAvailableAtSec - state.timeSec),
              );
              continue;
            }
            inc.resolved = true;
            clearedCount++;
          }
        }
      }
      if (clearedCount > 0) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "ok",
          `安全確認を完了し、防護無線・非常停止抑止を解除しました（${clearedCount}件）。`,
        );
      } else if (waitingRemainSec > 0) {
        const m = Math.floor(waitingRemainSec / 60);
        const s = waitingRemainSec % 60;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `残り ${m}分${s}秒 の現場安全確認が完了するまで運行を再開できません。`,
        );
      }
      break;
    }

    case "EXTRA_STOP": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (tr && !tr.cancelled && tr.status !== "returned" && st && st.pass && action.stopIndex > tr.currentStopIndex) {
        const prevDep = st.departureSec;
        st.pass = false;
        st.departureSec = Math.max(st.arrivalSec + (action.dwellSec ?? 35), st.departureSec);
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          st.pass = true;
          st.departureSec = prevDep;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `臨時停車不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "info", `臨時停車指令: ${tr.number} を「${nm}」に停車。`);
      }
      break;
    }

    case "SKIP_STOP": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (
        tr &&
        !tr.cancelled &&
        tr.status !== "returned" &&
        st &&
        !st.pass &&
        !st.switchback &&
        action.stopIndex > tr.currentStopIndex &&
        action.stopIndex < tr.effectiveStops.length - 1
      ) {
        const prevDep = st.departureSec;
        st.pass = true;
        st.departureSec = st.arrivalSec;
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          st.pass = false;
          st.departureSec = prevDep;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `臨時通過不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "info", `臨時通過指令: ${tr.number} が「${nm}」を通過。`);
      }
      break;
    }

    case "DELAY_DEPARTURE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      const st = tr?.effectiveStops[action.stopIndex];
      if (tr && st && action.delaySec > 0) {
        const d = Math.min(3600, Math.round(action.delaySec));
        st.departureSec += d;
        for (let i = action.stopIndex + 1; i < tr.effectiveStops.length; i++) {
          tr.effectiveStops[i].arrivalSec += d;
          tr.effectiveStops[i].departureSec += d;
        }
        const nm = getNodeById(graph, st.nodeId)?.name ?? st.nodeId;
        state.logs = appendLog(state.logs, state.timeSec, "warn", `延発指令: ${tr.number} 「${nm}」発を +${Math.round(d / 60)}分 繰下げ。`);
      }
      break;
    }

    case "CHANGE_PLATFORM_LIVE": {
      const check = canChangePlatformLive(state, graph, action.trainId, action.stopIndex, action.platform);
      if (!check.ok) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", `番線変更不可: ${check.reason ?? "条件未達"}`);
        break;
      }
      const tr = state.trains.find((t) => t.trainId === action.trainId)!;
      const curStop = tr.effectiveStops[action.stopIndex];
      const curNode = getNodeById(graph, curStop.nodeId);
      const gId = curNode?.stationGroupId ?? curNode?.depotGroupId ?? curStop.nodeId;
      const targetNode = graph.nodes.find(
        (n) => (n.stationGroupId === gId || n.depotGroupId === gId) && (n.platformNumber === action.platform || n.stablingSlot === action.platform),
      );
      if (targetNode) {
        const prevNodeId = curStop.nodeId;
        const prevPlat = curStop.platform;
        curStop.nodeId = targetNode.id;
        curStop.platform = action.platform;
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          curStop.nodeId = prevNodeId;
          curStop.platform = prevPlat;
          state.logs = appendLog(state.logs, state.timeSec, "warn", `番線変更不可: ${rec.reason}`);
          break;
        }
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        state.logs = appendLog(state.logs, state.timeSec, "info", `番線変更: ${tr.number} を ${targetNode.name} ${action.platform}番線 へ変更。`);
      }
      break;
    }

    case "SET_TRAIN_MANUAL_DRIVE_MODE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "returned") {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          "[指令] 終了・運休済みの列車は運転モードを変更できません。",
        );
        break;
      }
      if (action.mode === "auto") {
        revertTrainManualModeToAuto(tr, graph, state, action.reason ?? "手動解除", false);
        break;
      }
      if (action.mode === "manual_route") {
        const scope: ManualOperationScope = action.scope ?? "until_turnback";
        tr.manualDriveMode = "manual_route";
        tr.manualSignalOverride = false;
        tr.manualScope = scope;
        if (scope === "timed") {
          const dur = Math.max(15, Math.min(1800, Math.round(action.durationSec ?? 180)));
          tr.manualOverrideUntilSec = state.timeSec + dur;
        } else {
          tr.manualOverrideUntilSec = undefined;
        }
        tr.manualOverrideReason = action.reason;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `[指令] 列車 ${tr.number} を 手動進路 へ切替（スコープ: ${formatManualScopeLabel(scope, tr.manualOverrideUntilSec, state.timeSec)}${action.reason ? ` / ${action.reason}` : ""}）。`,
        );
        break;
      }
      // action.mode === "non_block"
      if (!action.confirmed) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `[指令拒否] 列車 ${tr.number} の無閉塞運転には「閉塞信号無視・衝突リスクあり」の確認が必要です。`,
        );
        break;
      }
      if (tr.speedKmh > MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH + 0.5) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `[指令拒否] 列車 ${tr.number} は走行速度 ${Math.round(tr.speedKmh)}km/h のため無閉塞運転へ切替不可（25km/h以下または停車中のみ可）。`,
        );
        break;
      }
      const scope: ManualOperationScope = action.scope ?? "timed";
      tr.manualDriveMode = "non_block";
      tr.manualSignalOverride = true;
      tr.manualScope = scope;
      if (scope === "timed") {
        const dur = Math.max(15, Math.min(1800, Math.round(action.durationSec ?? 180)));
        tr.manualOverrideUntilSec = state.timeSec + dur;
      } else {
        tr.manualOverrideUntilSec = undefined;
      }
      tr.manualOverrideReason = action.reason ?? "閉塞支障・手動誘導";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `[指令] 列車 ${tr.number} を 無閉塞運転（${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h上限）へ切替（スコープ: ${formatManualScopeLabel(scope, tr.manualOverrideUntilSec, state.timeSec)} / 閉塞信号無視・衝突注意）。`,
      );
      break;
    }

    case "CLEAR_ALL_NON_BLOCK": {
      let cleared = 0;
      for (const tr of state.trains) {
        if (tr.cancelled || tr.status === "returned") continue;
        if (getTrainEffectiveManualMode(tr) !== "non_block") continue;
        if (tr.manualMode) {
          tr.manualSignalOverride = false;
          tr.manualDriveMode = "manual_route";
          tr.manualOverrideUntilSec = undefined;
        } else {
          tr.manualDriveMode = "auto";
          tr.manualSignalOverride = false;
          tr.manualScope = undefined;
          tr.manualOverrideUntilSec = undefined;
          tr.manualOverrideReason = undefined;
          tr.autoOvertakeBypassUntilSec = undefined;
          tr.limitReason = "無閉塞一括解除";
        }
        cleared++;
      }
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        cleared > 0 ? "ok" : "info",
        cleared > 0
          ? `[指令] 無閉塞運転を一括解除しました（${cleared}本）。`
          : "[指令] 無閉塞運転中の列車はありません。",
      );
      break;
    }

    case "REVERT_ALL_MANUAL_TO_AUTO": {
      let reverted = 0;
      let keptReversing = 0;
      for (const tr of state.trains) {
        if (tr.cancelled || tr.status === "returned") continue;
        if (getTrainEffectiveManualMode(tr) === "auto") continue;
        const ok = revertTrainManualModeToAuto(tr, graph, state, "全自動復帰", false);
        if (ok) reverted++;
        else keptReversing++;
      }
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        keptReversing > 0 ? "warn" : "ok",
        `[指令] 全自動復帰を実行しました（復帰 ${reverted}本${keptReversing > 0 ? ` / 退行・経路未接続で停止維持 ${keptReversing}本` : ""}）。`,
      );
      break;
    }

    case "TOGGLE_MANUAL_MODE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", "在線中（出庫済み）の列車のみ手動運転モードへ切替できます。");
        break;
      }
      if (action.enabled) {
        tr.manualMode = true;
        tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
        tr.manualScope = tr.manualScope ?? "train";
        tr.manualCommand = "stop";
        tr.heldByUser = false;
        tr.limitReason = "手動運転モード（停止・指示待ち）";
        state.logs = appendLog(state.logs, state.timeSec, "info", `[指令] 列車 ${tr.number} を手動特殊運転モードへ切替しました。`);
      } else {
        if (tr.manualReverse) {
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "warn",
            `列車 ${tr.number} は退行向きのまま自動復帰できません。進行方向を元に戻すか、駅帰着後に折返し運用を割当してください。`,
          );
          break;
        }
        const rec = reconcileTrainLegPathsAfterEdit(tr, graph);
        if (!rec.ok) {
          state.logs = appendLog(
            state.logs,
            state.timeSec,
            "warn",
            `自動運転復帰不可: ${rec.reason}（駅へ戻して折返し割当してください）`,
          );
          break;
        }
        tr.manualMode = false;
        tr.manualCommand = undefined;
        tr.manualSignalOverride = false;
        tr.manualDriveMode = "auto";
        tr.manualScope = undefined;
        tr.manualOverrideUntilSec = undefined;
        tr.manualOverrideReason = undefined;
        tr.autoOvertakeBypassUntilSec = undefined;
        tr.legPaths = rec.legPaths;
        tr.currentLegStepIndex = rec.currentLegStepIndex;
        tr.status = "running";
        tr.limitReason = "自動運転復帰";
        state.logs = appendLog(state.logs, state.timeSec, "ok", `[指令] 列車 ${tr.number} を自動運転モードへ復帰しました。`);
      }
      break;
    }

    case "MANUAL_REVERSE_DIRECTION": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned") break;
      const rev = reverseTrainInPlace(tr, graph);
      if (!rev.ok) {
        state.logs = appendLog(state.logs, state.timeSec, "warn", `進行方向反転不可: ${rev.reason}`);
        break;
      }
      tr.manualMode = true;
      tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
      tr.manualScope = tr.manualScope ?? "train";
      tr.manualReverse = !tr.manualReverse;
      tr.manualCommand = "stop";
      tr.heldByUser = false;
      tr.status = "stopped";
      tr.speedKmh = 0;
      tr.limitReason = tr.manualReverse
        ? `退行方向へ反転完了（手動発車待ち・自動${MANUAL_REVERSE_SPEED_LIMIT_KMH}k制限）`
        : "順方向へ反転完了（手動発車待ち）";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `[指令] 列車 ${tr.number} の進行方向を${tr.manualReverse ? `退行（逆走・自動${MANUAL_REVERSE_SPEED_LIMIT_KMH}km/h制限）` : "順方向"}へ反転しました（エンド交換・ワープなし）。`,
      );
      break;
    }

    case "MANUAL_DRIVE_COMMAND": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned" || !tr.edgeId) break;
      if (action.command === "proceed" && tr.manualDoorState === "open") {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `発車不可: 列車 ${tr.number} は客扱い中（ドア開）のため発車できません。先にドア閉を実行するか客扱い完了を待ってください。`,
        );
        break;
      }
      tr.manualMode = true;
      tr.manualDriveMode = tr.manualSignalOverride ? "non_block" : "manual_route";
      tr.manualCommand = action.command;
      tr.heldByUser = false;
      if (action.command === "proceed" && !tr.faulted) {
        tr.status = "running";
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `[指令] 列車 ${tr.number} に手動発車（${tr.manualReverse ? `退行 ${MANUAL_REVERSE_SPEED_LIMIT_KMH}km/h制限` : tr.manualSignalOverride ? `無閉塞 ${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h制限` : "手動運転"}）を指令しました。`,
        );
      } else {
        tr.limitReason = "手動停止指令";
        state.logs = appendLog(state.logs, state.timeSec, "info", `[指令] 列車 ${tr.number} に手動停止を指令しました。`);
      }
      break;
    }

    case "TOGGLE_MANUAL_AUTO_DOCK": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "returned") break;
      tr.manualAutoDockNextStation = action.enabled;
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "info",
        `[指令] 列車 ${tr.number} の「次駅ホーム自動停車」を ${action.enabled ? "ON" : "OFF"} にしました。`,
      );
      break;
    }

    case "MANUAL_PASSENGER_SERVICE": {
      const res = handleManualPassengerService(state, graph, action.trainId, action.action);
      if (!res.ok) state.logs = appendLog(state.logs, state.timeSec, "warn", res.message);
      break;
    }

    case "PARK_MANUAL_TRAIN": {
      const res = parkManualTrain(state, graph, action.trainId);
      if (!res.ok) state.logs = appendLog(state.logs, state.timeSec, "warn", res.message);
      break;
    }

    case "START_MANUAL_FOR_PARKED_TRAINSET": {
      const res = startManualForParkedTrainset(state, graph, action.trainsetId);
      if (!res.ok) state.logs = appendLog(state.logs, state.timeSec, "warn", res.message);
      break;
    }

    case "ASSIGN_PARKED_TRAINSET_DUTY": {
      const res = assignParkedTrainsetDuty(state, graph, action.trainsetId, action.assignment);
      if (!res.ok) state.logs = appendLog(state.logs, state.timeSec, "warn", res.message);
      break;
    }

    case "TOGGLE_SIGNAL_OVERRIDE": {
      const tr = state.trains.find((t) => t.trainId === action.trainId);
      if (!tr || tr.cancelled || tr.status === "scheduled" || tr.status === "returned") break;
      tr.manualMode = true;
      tr.manualSignalOverride = action.enabled;
      tr.manualDriveMode = action.enabled ? "non_block" : "manual_route";
      tr.manualScope = tr.manualScope ?? "train";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        action.enabled ? "warn" : "ok",
        action.enabled
          ? `[指令] 列車 ${tr.number} に信号無視（無閉塞運転・自動${MANUAL_SIGNAL_OVERRIDE_SPEED_LIMIT_KMH}km/h制限）を許可しました。`
          : `[指令] 列車 ${tr.number} の信号無視許可を解除しました。`,
      );
      break;
    }

    case "SET_MANUAL_SIGNAL": {
      const sig = graph.signals?.find((s) => s.id === action.signalId);
      if (!sig) break;
      const nextMap = { ...(state.manualSignalOverrides ?? {}) };
      if (action.mode === "auto") {
        delete nextMap[sig.id];
        state.logs = appendLog(state.logs, state.timeSec, "ok", `信号機「${sig.name}」を自動連動へ戻しました。`);
      } else {
        nextMap[sig.id] = action.mode;
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          action.mode === "R" ? "warn" : "info",
          `信号機「${sig.name}」を手動現示（${action.mode}）へ切替しました。`,
        );
      }
      state.manualSignalOverrides = Object.keys(nextMap).length > 0 ? nextMap : undefined;
      break;
    }

    case "SET_MANUAL_SWITCH": {
      const nd = getNodeById(graph, action.nodeId);
      if (!nd) break;
      const occupant = findTrainOccupyingSwitchNode(graph, state.trains, nd.id);
      if (occupant) {
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "warn",
          `分岐器転換不可: 列車 ${occupant.number} が分岐器「${nd.name}」上に在線中のため鎖錠されています。`,
        );
        break;
      }
      const nextMap = { ...(state.manualSwitchOverrides ?? {}) };
      if (!action.targetEdgeId) {
        delete nextMap[nd.id];
        state.logs = appendLog(state.logs, state.timeSec, "ok", `分岐器「${nd.name}」を自動進路制御へ戻しました。`);
      } else {
        const edgeExists = graph.edges.some(
          (e) => e.id === action.targetEdgeId && (e.fromNodeId === nd.id || e.toNodeId === nd.id),
        );
        if (!edgeExists) break;
        nextMap[nd.id] = action.targetEdgeId;
        const targetLabel = formatManualSwitchTargetLabel(graph, nd.id, action.targetEdgeId);
        state.logs = appendLog(
          state.logs,
          state.timeSec,
          "info",
          `分岐器「${nd.name}」を手動で進路「${targetLabel}」へ転換・鎖錠しました。`,
        );
      }
      state.manualSwitchOverrides = Object.keys(nextMap).length > 0 ? nextMap : undefined;
      break;
    }
  }

  state.blocks = buildBlockOccupancies(graph.edges, state.trains);
  state.parkedTrainsets = computeParkedTrainsets(graph, state.trains, state.timetable);
  state.depots = computeDepotsState(graph, state.parkedTrainsets);
  state.signalAspects = computeSignalAspects(
    graph,
    state.trains,
    state.incidents,
    state.parkedTrainsets,
    undefined,
    state.manualSignalOverrides,
  );
  state.kpi = computeFastKpis(state);

  if (state.incidents.length > 0 && !state.phase2Complete) {
    const allSettled = state.trains.every((t) => t.cancelled || t.status === "returned");
    if (allSettled) {
      state.phase2Complete = true;
      state.phase2Reason = "all_returned";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "ok",
        "全列車の運行終了・車庫帰着により運行整理フェーズを完了しました。",
      );
    }
  }

  return state;
}

/**
 * 運行中の駅前番線変更が可能か判定し、不可の場合は理由を返す。
 */
export function canChangePlatformLive(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
  stopIndex: number,
  platform: number,
): { ok: boolean; reason?: string } {
  const tr = sim.trains.find((t) => t.trainId === trainId);
  if (!tr) return { ok: false, reason: "対象列車が存在しません。" };
  if (tr.cancelled || tr.status === "returned") return { ok: false, reason: "終了・運休済みの列車です。" };
  const stop = tr.effectiveStops[stopIndex];
  if (!stop) return { ok: false, reason: "指定の停車駅が存在しません。" };
  if (stopIndex < tr.currentStopIndex) return { ok: false, reason: "すでに通過・発車済みの駅です。" };
  if (stopIndex === tr.currentStopIndex && tr.status === "stopped") {
    return { ok: false, reason: "すでにホームへ入線・停車中です。" };
  }
  const curNode = getNodeById(graph, stop.nodeId);
  const gId = curNode?.stationGroupId ?? curNode?.depotGroupId ?? stop.nodeId;
  const targetNode = graph.nodes.find(
    (n) => (n.stationGroupId === gId || n.depotGroupId === gId) && (n.platformNumber === platform || n.stablingSlot === platform),
  );
  if (!targetNode) return { ok: false, reason: `${platform}番線が存在しません。` };
  if (stopIndex > 0) {
    const prevNodeId = tr.effectiveStops[stopIndex - 1].nodeId;
    const p = computeRoutePathWithWaypoints(graph, prevNodeId, targetNode.id, []);
    if (!p || p.length === 0) return { ok: false, reason: `直前駅から ${platform}番線 への開通経路がありません。` };
  }
  // 走行中で次駅（stopIndex === currentStopIndex + 1）を変更する場合は、現在エッジから分岐通過済みでないか検証
  if (
    tr.edgeId &&
    (tr.status === "running" || tr.status === "held" || tr.status === "faulted") &&
    stopIndex === tr.currentStopIndex + 1
  ) {
    const curEdge = graph.edges.find((e) => e.id === tr.edgeId);
    if (curEdge) {
      const fwd = findForwardContinuationPath(graph, curEdge, tr.edgeReversed, targetNode.id, !stop.pass);
      if (!fwd || fwd.length === 0) {
        return { ok: false, reason: `すでに ${platform}番線 への分岐を通過済みです（ワープ防止）。` };
      }
    }
  }
  return { ok: true };
}

