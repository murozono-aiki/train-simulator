import { getIncidentAffectedEdgeIds } from "./control";
import type {
  ManualDriveMode,
  ManualOperationScope,
  SimulationState,
  TrackGraph,
  TrainRuntimeState,
} from "./types";
import { appendLog, getSimGraphIndex } from "./simHelpers";
import { chooseManualNextEdge, reconcileTrainLegPathsAfterEdit } from "./simRouting";

export function getTrainEffectiveManualMode(
  tr: Pick<TrainRuntimeState, "manualDriveMode" | "manualMode" | "manualSignalOverride">,
): ManualDriveMode {
  if (tr.manualDriveMode === "non_block" || tr.manualSignalOverride) return "non_block";
  if (tr.manualDriveMode === "manual_route" || tr.manualMode) return "manual_route";
  return "auto";
}

export function formatManualScopeLabel(
  scope?: ManualOperationScope,
  untilSec?: number,
  nowSec?: number,
): string {
  if (scope === "next_station") return "次駅着まで";
  if (scope === "until_turnback") return "次折返まで";
  if (scope === "timed") {
    if (untilSec !== undefined && nowSec !== undefined) {
      return `残${Math.max(0, Math.ceil(untilSec - nowSec))}秒`;
    }
    return "時限指定";
  }
  return "列車全体";
}

export interface TrainManualHazardOverlay {
  mode: ManualDriveMode;
  plannedEdgeIds: string[];
  cautionEdgeIds: string[];
  occupiedHazardEdges: Array<{ edgeId: string; occupantNumbers: string[]; suspended?: boolean }>;
  aheadOccupied: boolean;
}

/**
 * 手動進路・無閉塞運転中の列車について、予定進路・徐行注意区間・前方在線／不通危険区間を算出する。
 */
export function computeTrainManualHazardOverlay(
  sim: SimulationState,
  graph: TrackGraph,
  trainId: string,
): TrainManualHazardOverlay | null {
  const train = sim.trains.find((t) => t.trainId === trainId);
  if (!train || train.cancelled || train.status === "returned" || !train.edgeId) return null;
  const mode = getTrainEffectiveManualMode(train);
  if (mode === "auto") return null;

  const { edgeById } = getSimGraphIndex(graph);
  const plannedEdgeIds: string[] = [];
  const seen = new Set<string>();
  const pushEdge = (eid: string) => {
    if (!seen.has(eid)) {
      seen.add(eid);
      plannedEdgeIds.push(eid);
    }
  };

  pushEdge(train.edgeId);
  if (train.manualMode) {
    let curE = edgeById.get(train.edgeId);
    let curRev = train.edgeReversed;
    for (let step = 0; step < 5 && curE; step++) {
      const next = chooseManualNextEdge(
        graph,
        curE,
        curRev,
        sim.manualSwitchOverrides,
        step === 0 ? train.traveledEdges : undefined,
        Boolean(train.manualReverse),
      );
      if (!next || seen.has(next.edge.id)) break;
      pushEdge(next.edge.id);
      curE = next.edge;
      curRev = next.reversed;
    }
  } else {
    const leg = train.legPaths?.[train.currentStopIndex] ?? [];
    const legIdx = train.currentLegStepIndex ?? 0;
    let accumM = 0;
    for (let i = legIdx + 1; i < leg.length && plannedEdgeIds.length < 8; i++) {
      const eid = leg[i].edgeId;
      pushEdge(eid);
      accumM += edgeById.get(eid)?.lengthM ?? 0;
      if (accumM >= 2200) break;
    }
    if (accumM < 1400 && train.legPaths) {
      for (
        let sIdx = train.currentStopIndex + 1;
        sIdx < train.effectiveStops.length - 1 && plannedEdgeIds.length < 8 && accumM < 2200;
        sIdx++
      ) {
        const nextLeg = train.legPaths[sIdx];
        if (!nextLeg) break;
        for (const st of nextLeg) {
          pushEdge(st.edgeId);
          accumM += edgeById.get(st.edgeId)?.lengthM ?? 0;
          if (plannedEdgeIds.length >= 8 || accumM >= 2200) break;
        }
      }
    }
  }

  const cautionEdgeIds: string[] = [];
  if (mode === "non_block") {
    let cautionM = 0;
    for (const eid of plannedEdgeIds) {
      cautionEdgeIds.push(eid);
      cautionM += edgeById.get(eid)?.lengthM ?? 0;
      if (cautionEdgeIds.length >= 3 || cautionM >= 1200) break;
    }
  }

  const suspendedEdgeSet = new Set<string>();
  for (const inc of sim.incidents) {
    if (!inc.resolved && inc.type === "LINE_SUSPENSION" && (inc.slowLimitKmh ?? 0) === 0) {
      for (const eid of getIncidentAffectedEdgeIds(inc)) suspendedEdgeSet.add(eid);
    }
  }

  const occupantsByEdge = new Map<string, string[]>();
  for (const other of sim.trains) {
    if (
      other.trainId === train.trainId ||
      other.cancelled ||
      other.status === "scheduled" ||
      other.status === "returned" ||
      !other.edgeId
    ) {
      continue;
    }
    // 同一エッジ上の場合は進行方向前方にいる他列車のみ危険対象とする
    if (other.edgeId === train.edgeId) {
      const delta = !train.edgeReversed
        ? other.distanceOnEdgeM - train.distanceOnEdgeM
        : train.distanceOnEdgeM - other.distanceOnEdgeM;
      if (delta <= 0) continue;
    }
    const list = occupantsByEdge.get(other.edgeId) ?? [];
    list.push(other.number);
    occupantsByEdge.set(other.edgeId, list);
  }

  const occupiedHazardEdges: TrainManualHazardOverlay["occupiedHazardEdges"] = [];
  for (const eid of plannedEdgeIds) {
    const occ = occupantsByEdge.get(eid) ?? [];
    const susp = suspendedEdgeSet.has(eid);
    if (occ.length > 0 || susp) {
      occupiedHazardEdges.push({ edgeId: eid, occupantNumbers: occ, suspended: susp });
    }
  }

  return {
    mode,
    plannedEdgeIds,
    cautionEdgeIds,
    occupiedHazardEdges,
    aheadOccupied: occupiedHazardEdges.length > 0,
  };
}

export function revertTrainManualModeToAuto(
  train: TrainRuntimeState,
  graph: TrackGraph,
  state: SimulationState,
  reason: string,
  isAutoRevert: boolean,
): boolean {
  const prevMode = getTrainEffectiveManualMode(train);
  if (prevMode === "auto") return false;

  if (train.manualMode) {
    if (train.manualReverse) {
      // 退行中はワープ防止のため自由操縦を維持しつつ、無閉塞のみ安全停止で解除
      train.manualSignalOverride = false;
      train.manualDriveMode = "manual_route";
      train.manualOverrideUntilSec = undefined;
      train.manualCommand = "stop";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} は退行中のため無閉塞のみ解除し安全停止しました（理由: ${reason}）。`,
      );
      return false;
    }
    const rec = reconcileTrainLegPathsAfterEdit(train, graph);
    if (!rec.ok) {
      train.manualSignalOverride = false;
      train.manualDriveMode = "manual_route";
      train.manualOverrideUntilSec = undefined;
      train.manualCommand = "stop";
      state.logs = appendLog(
        state.logs,
        state.timeSec,
        "warn",
        `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} は自動経路へ復帰できないため無閉塞のみ解除し停止しました（${rec.reason}）。`,
      );
      return false;
    }
    train.legPaths = rec.legPaths;
    train.currentLegStepIndex = rec.currentLegStepIndex;
    train.manualMode = false;
    train.manualCommand = undefined;
    if (train.status === "stopped" && train.edgeId) {
      train.status = "running";
    }
  }

  train.manualDriveMode = "auto";
  train.manualSignalOverride = false;
  train.manualScope = undefined;
  train.manualOverrideUntilSec = undefined;
  train.manualOverrideReason = undefined;
  train.autoOvertakeBypassUntilSec = undefined;
  train.limitReason = isAutoRevert ? `自動復帰（${reason}）` : "自動運転復帰";

  state.logs = appendLog(
    state.logs,
    state.timeSec,
    "ok",
    `${isAutoRevert ? "[自動復帰]" : "[指令]"} 列車 ${train.number} を AUTO（既定）へ復帰しました（${reason}）。`,
  );
  return true;
}

