import { serializeTnetJson } from "../../core/tnet";
import type { DemandMap, Timetable, TnetDocument, TrackGraph } from "../../core/types";
import { parseStoredBaselineSnapshot, type BaselineSnapshot } from "../state/appLifecycle";
import { parseUiPrefs, type PersistedUiPrefs } from "../state/workspaceState";

const DRAFT_STORAGE_KEY = "sujimia_local_draft_v4";
const UI_PREFS_STORAGE_KEY = "sujimia_ui_prefs_v1";
const TT_BASELINE_STORAGE_KEY = "sujimia_tt_baseline_v1";

export function buildTnetDocument(
  name: string,
  demandMap: DemandMap,
  trackGraph: TrackGraph,
  timetable: Timetable,
): TnetDocument {
  return {
    format: "tnet",
    version: 1,
    savedAt: new Date().toISOString(),
    name: name.trim() || demandMap.name,
    demandMap,
    trackGraph,
    timetable,
  };
}

export function loadLocalDraftFromStorage(): {
  demandMap: DemandMap;
  trackGraph: TrackGraph;
  timetable: Timetable;
} | null {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw) as Partial<TnetDocument>;
    if (obj.format === "tnet" && obj.version === 1 && obj.demandMap && obj.trackGraph && obj.timetable) {
      return {
        demandMap: obj.demandMap,
        trackGraph: obj.trackGraph,
        timetable: obj.timetable,
      };
    }
  } catch {
    // 破損下書きは無視
  }
  return null;
}

export function saveLocalDraftToStorage(doc: TnetDocument): void {
  try {
    localStorage.setItem(DRAFT_STORAGE_KEY, serializeTnetJson(doc));
  } catch {
    // 容量超過時は無視
  }
}

export function loadUiPrefsFromStorage(defaults: PersistedUiPrefs): PersistedUiPrefs {
  try {
    return parseUiPrefs(localStorage.getItem(UI_PREFS_STORAGE_KEY), defaults);
  } catch {
    return defaults;
  }
}

export function saveUiPrefsToStorage(payload: PersistedUiPrefs): void {
  try {
    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // localStorage 無効環境では無視
  }
}

export function loadBaselineFromStorage(demandMap: DemandMap, trackGraph: TrackGraph): BaselineSnapshot | null {
  try {
    return parseStoredBaselineSnapshot(localStorage.getItem(TT_BASELINE_STORAGE_KEY), demandMap, trackGraph);
  } catch {
    return null;
  }
}

export function saveBaselineToStorage(snapshot: BaselineSnapshot | null): void {
  try {
    if (!snapshot) localStorage.removeItem(TT_BASELINE_STORAGE_KEY);
    else localStorage.setItem(TT_BASELINE_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // 容量超過時はメモリ保持のみ
  }
}
