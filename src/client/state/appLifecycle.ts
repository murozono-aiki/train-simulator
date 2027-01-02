import type {
  DemandMap,
  SimulationState,
  Timetable,
  TimetableComparisonMetrics,
  TrackGraph,
} from "../../core/types";

export interface DocumentSnapshot {
  label: string;
  demandMap: DemandMap;
  trackGraph: TrackGraph;
  timetable: Timetable;
  selectedTrainId: string | null;
  selectedTrainsetId: string | null;
}

export interface BaselineSnapshot {
  savedAt: string;
  label: string;
  documentKey: string;
  timetable: Timetable;
  metrics: TimetableComparisonMetrics;
}

export interface SimSnapshotEntry {
  id: string;
  label: string;
  timeSec: number;
  state: SimulationState;
}

const MAX_UNDO_ENTRIES = 30;
const MAX_SIM_SNAPSHOTS = 20;

/**
 * 現在のマップ・路線グラフを識別するキーを生成する。
 * Before/After ダイヤ比較基準案が別マップへ誤適用されることを防ぐ。
 */
export function computeDocumentKey(demandMap: DemandMap, trackGraph: TrackGraph): string {
  const stationIds = trackGraph.nodes
    .filter((n) => n.kind === "station" || n.kind === "depot")
    .map((n) => n.id)
    .sort();
  return `${demandMap.id}::${stationIds.join(",")}`;
}

/**
 * 基準案ダイヤに含まれる全停車駅ノードが現在の TrackGraph に存在するか検証する。
 */
export function isBaselineCompatibleWithGraph(
  baseline: BaselineSnapshot | null,
  demandMap: DemandMap,
  trackGraph: TrackGraph,
): boolean {
  if (!baseline) return false;
  if (baseline.documentKey && baseline.documentKey !== computeDocumentKey(demandMap, trackGraph)) {
    return false;
  }
  const nodeIds = new Set(trackGraph.nodes.map((n) => n.id));
  for (const tr of baseline.timetable.trains) {
    for (const stop of tr.stops) {
      if (!nodeIds.has(stop.nodeId)) return false;
    }
  }
  return true;
}

export function parseStoredBaselineSnapshot(
  raw: string | null,
  demandMap: DemandMap,
  trackGraph: TrackGraph,
): BaselineSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<BaselineSnapshot> | null;
    if (
      !parsed ||
      !parsed.timetable ||
      !Array.isArray(parsed.timetable.trains) ||
      !parsed.metrics ||
      typeof parsed.savedAt !== "string"
    ) {
      return null;
    }
    const candidate: BaselineSnapshot = {
      savedAt: parsed.savedAt,
      label: typeof parsed.label === "string" ? parsed.label : `基準案 (${parsed.savedAt})`,
      documentKey: typeof parsed.documentKey === "string" ? parsed.documentKey : "",
      timetable: parsed.timetable,
      metrics: parsed.metrics,
    };
    if (!isBaselineCompatibleWithGraph(candidate, demandMap, trackGraph)) {
      return null;
    }
    if (!candidate.documentKey) {
      candidate.documentKey = computeDocumentKey(demandMap, trackGraph);
    }
    return candidate;
  } catch {
    return null;
  }
}

export class UndoHistory {
  private undoStack: DocumentSnapshot[] = [];
  private redoStack: DocumentSnapshot[] = [];
  private maxEntries: number;

  constructor(maxEntries = MAX_UNDO_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  public get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public get undoCount(): number {
    return this.undoStack.length;
  }

  public get redoCount(): number {
    return this.redoStack.length;
  }

  public push(current: DocumentSnapshot) {
    this.undoStack.push({
      label: current.label,
      demandMap: structuredClone(current.demandMap),
      trackGraph: structuredClone(current.trackGraph),
      timetable: structuredClone(current.timetable),
      selectedTrainId: current.selectedTrainId,
      selectedTrainsetId: current.selectedTrainsetId,
    });
    if (this.undoStack.length > this.maxEntries) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  public undo(current: Omit<DocumentSnapshot, "label">): DocumentSnapshot | null {
    const snap = this.undoStack.pop();
    if (!snap) return null;
    this.redoStack.push({
      label: snap.label,
      demandMap: structuredClone(current.demandMap),
      trackGraph: structuredClone(current.trackGraph),
      timetable: structuredClone(current.timetable),
      selectedTrainId: current.selectedTrainId,
      selectedTrainsetId: current.selectedTrainsetId,
    });
    return snap;
  }

  public redo(current: Omit<DocumentSnapshot, "label">): DocumentSnapshot | null {
    const snap = this.redoStack.pop();
    if (!snap) return null;
    this.undoStack.push({
      label: snap.label,
      demandMap: structuredClone(current.demandMap),
      trackGraph: structuredClone(current.trackGraph),
      timetable: structuredClone(current.timetable),
      selectedTrainId: current.selectedTrainId,
      selectedTrainsetId: current.selectedTrainsetId,
    });
    return snap;
  }

  public clear() {
    this.undoStack = [];
    this.redoStack = [];
  }
}

export class SimSnapshotHistory {
  private entries: SimSnapshotEntry[] = [];
  private maxEntries: number;

  constructor(maxEntries = MAX_SIM_SNAPSHOTS) {
    this.maxEntries = maxEntries;
  }

  public list(): readonly SimSnapshotEntry[] {
    return this.entries;
  }

  public get length(): number {
    return this.entries.length;
  }

  public capture(id: string, label: string, state: SimulationState) {
    this.entries.push({
      id,
      label,
      timeSec: state.timeSec,
      state: structuredClone(state),
    });
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
  }

  public getCloned(snapshotId: string): { label: string; state: SimulationState } | null {
    const snap = this.entries.find((s) => s.id === snapshotId);
    if (!snap) return null;
    return {
      label: snap.label,
      state: structuredClone(snap.state),
    };
  }

  public clear() {
    this.entries = [];
  }
}
