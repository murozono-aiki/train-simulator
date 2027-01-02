import { formatManualScopeLabel, getTrainEffectiveManualMode } from "../../core/simulation";
import { analyzeStationReachability, computeRoutePathWithWaypoints } from "../../core/topology";
import type { ManualDriveMode, RouteWaypoint, SimulationState, Timetable, TrackGraph } from "../../core/types";
import type { ManualTrainSummary, TimetableSubTab } from "../views/viewHost";

export function summarizeManualTrains(sim: SimulationState | null): ManualTrainSummary {
  if (!sim) return { manualTrains: [], manualRouteCount: 0, nonBlockCount: 0, total: 0 };
  const manualTrains: SimulationState["trains"] = [];
  let manualRouteCount = 0;
  let nonBlockCount = 0;
  for (const t of sim.trains) {
    if (t.cancelled || t.status === "returned") continue;
    const mode = getTrainEffectiveManualMode(t);
    if (mode === "non_block") {
      nonBlockCount++;
      manualTrains.push(t);
    } else if (mode === "manual_route") {
      manualRouteCount++;
      manualTrains.push(t);
    }
  }
  return { manualTrains, manualRouteCount, nonBlockCount, total: manualTrains.length };
}

export function formatTrainModeBadge(
  tr: SimulationState["trains"][number],
  nowSec: number,
): { mode: ManualDriveMode; text: string; cls: string } {
  const mode = getTrainEffectiveManualMode(tr);
  if (mode === "non_block") {
    return {
      mode,
      text: `無閉塞 25k・${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`,
      cls: "danger",
    };
  }
  if (tr.manualReverse) return { mode, text: "退行 25k", cls: "warn" };
  if (mode === "manual_route") {
    return {
      mode,
      text: `手動進路・${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`,
      cls: "warn",
    };
  }
  return { mode: "auto", text: "AUTO", cls: "ok" };
}

export function computeSelectedHighlight(params: {
  trackGraph: TrackGraph;
  timetable: Timetable;
  selectedTrainId: string | null;
  isTimetableVisible: boolean;
  timetableSubTab: TimetableSubTab;
  reachOriginGroupId: string | null;
  reachOriginNodeId: string;
  reachTargetGroupId: string | null;
}): { edgeIds: string[]; waypoints: RouteWaypoint[] } {
  if (params.isTimetableVisible && params.timetableSubTab === "reachability" && params.reachOriginGroupId) {
    const report = analyzeStationReachability(
      params.trackGraph,
      params.reachOriginNodeId ? { originNodeId: params.reachOriginNodeId } : undefined,
    );
    const row = report.matrix[params.reachOriginGroupId];
    if (row) {
      if (params.reachTargetGroupId && row[params.reachTargetGroupId]?.sampleEdgeIds.length > 0) {
        return { edgeIds: row[params.reachTargetGroupId].sampleEdgeIds, waypoints: [] };
      }
      const edgeSet = new Set<string>();
      for (const entry of Object.values(row)) {
        if (entry.status === "reachable") {
          for (const eid of entry.sampleEdgeIds) edgeSet.add(eid);
        }
      }
      return { edgeIds: Array.from(edgeSet), waypoints: [] };
    }
  }
  const tr = params.timetable.trains.find((t) => t.id === params.selectedTrainId);
  if (!tr || tr.stops.length < 2) return { edgeIds: [], waypoints: [] };
  const edgeIds: string[] = [];
  for (let i = 0; i < tr.stops.length - 1; i++) {
    const a = tr.stops[i];
    const b = tr.stops[i + 1];
    const wps = a.viaWaypoints ?? (i === 0 && tr.stops.length === 2 ? tr.waypoints : undefined);
    const path = computeRoutePathWithWaypoints(params.trackGraph, a.nodeId, b.nodeId, wps ?? []);
    if (path) for (const s of path) edgeIds.push(s.edge.id);
  }
  return { edgeIds, waypoints: tr.waypoints ?? [] };
}
