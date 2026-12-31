import type { SimulationState, Timetable, TrackGraph, TrainSchedule } from "./types";

export interface CrewConfig {
  enabled: boolean;
  reliefStationGroupIds: string[];
  maxContinuousDriveMin: number;
  minRestMin: number;
}

export interface CrewAssignment {
  trainId: string;
  trainNumber: string;
  depSec: number;
  arrSec: number;
  fromGroupId: string;
  toGroupId: string;
  driveMin: number;
}

export interface CrewRoster {
  crewId: string;
  label: string;
  assignments: CrewAssignment[];
  totalDriveMin: number;
}

export interface CrewWarning {
  crewId: string;
  trainId: string;
  kind: "continuous_limit" | "relief_late";
  message: string;
}

/**
 * 簡易乗務員運用（行路）を自動編成する（既定 OFF・警告専用）。
 */
export function buildCrewRosters(
  graph: TrackGraph,
  timetable: Timetable,
  config: CrewConfig,
): CrewRoster[] {
  if (!config.enabled) return [];
  const nodeGroup = new Map<string, string>();
  for (const n of graph.nodes) {
    nodeGroup.set(n.id, n.stationGroupId ?? n.depotGroupId ?? n.id);
  }

  const ordered = timetable.trains
    .filter((t) => !t.isSpare && t.stops.length >= 2)
    .sort((a, b) => a.stops[0].departureSec - b.stops[0].departureSec);

  const rosters: CrewRoster[] = [];
  const restSec = Math.max(5, config.minRestMin) * 60;
  const maxDrive = Math.max(20, config.maxContinuousDriveMin);

  const assignTrain = (tr: TrainSchedule) => {
    const dep = tr.stops[0].departureSec;
    const arr = tr.stops[tr.stops.length - 1].arrivalSec;
    const driveMin = Math.max(1, Math.round((arr - dep) / 60));
    const fromG = nodeGroup.get(tr.stops[0].nodeId) ?? tr.stops[0].nodeId;
    const toG = nodeGroup.get(tr.stops[tr.stops.length - 1].nodeId) ?? tr.stops[tr.stops.length - 1].nodeId;

    const item: CrewAssignment = {
      trainId: tr.id,
      trainNumber: tr.number,
      depSec: dep,
      arrSec: arr,
      fromGroupId: fromG,
      toGroupId: toG,
      driveMin,
    };

    const candidate = rosters.find((r) => {
      const last = r.assignments[r.assignments.length - 1];
      if (!last) return false;
      if (last.arrSec + restSec > dep) return false;
      if (r.totalDriveMin + driveMin > maxDrive * 2) return false;
      if (last.toGroupId === fromG) return true;
      return config.reliefStationGroupIds.includes(fromG);
    });

    if (candidate) {
      candidate.assignments.push(item);
      candidate.totalDriveMin += driveMin;
    } else {
      const idx = rosters.length + 1;
      rosters.push({
        crewId: `crew-${String(idx).padStart(2, "0")}`,
        label: `行路${String(idx).padStart(2, "0")}`,
        assignments: [item],
        totalDriveMin: driveMin,
      });
    }
  };

  for (const tr of ordered) assignTrain(tr);
  return rosters;
}

/**
 * 運行中の遅延に基づき、乗務員交代間に合わず・連続乗務上限超過の警告を返す（抑止はしない）。
 */
export function evaluateCrewWarnings(
  sim: SimulationState,
  rosters: CrewRoster[],
  config: CrewConfig,
): CrewWarning[] {
  if (!config.enabled) return [];
  const rtById = new Map(sim.trains.map((t) => [t.trainId, t]));
  const warnings: CrewWarning[] = [];
  const minRestSec = Math.max(5, config.minRestMin) * 60;

  for (const r of rosters) {
    let contMin = 0;
    for (let i = 0; i < r.assignments.length; i++) {
      const a = r.assignments[i];
      const rt = rtById.get(a.trainId);
      const delay = rt && !rt.cancelled ? rt.delaySec : 0;
      contMin += a.driveMin + Math.round(delay / 60);
      if (contMin > config.maxContinuousDriveMin) {
        warnings.push({
          crewId: r.crewId,
          trainId: a.trainId,
          kind: "continuous_limit",
          message: `${r.label}: ${a.trainNumber} 付近で連続乗務が上限 ${config.maxContinuousDriveMin}分 を超過見込（約${contMin}分）`,
        });
      }
      if (i < r.assignments.length - 1) {
        const nxt = r.assignments[i + 1];
        const gapSec = nxt.depSec - (a.arrSec + delay);
        if (gapSec < minRestSec) {
          warnings.push({
            crewId: r.crewId,
            trainId: nxt.trainId,
            kind: "relief_late",
            message: `${r.label}: ${a.trainNumber} の遅延により次乗務 ${nxt.trainNumber} の休憩/交代時間が不足（${Math.round(gapSec / 60)}分）`,
          });
        } else {
          contMin = 0;
        }
      }
    }
  }
  return warnings;
}
