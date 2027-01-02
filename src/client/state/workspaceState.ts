import type { MapLabelSettings, SelectTargetFilter } from "../canvas/mapCanvas";

export type PanelView = "diagram" | "timetable" | "dispatch" | "track";
export type WorkspaceView = "map" | PanelView;
export type LayoutMode = "horizontal" | "vertical" | "single";
export type FpsMode = "auto" | 60 | 30;
export type WorkflowPreset = "track" | "timetable" | "dispatch";

export const ALL_WORKSPACE_VIEWS: readonly WorkspaceView[] = [
  "map",
  "diagram",
  "timetable",
  "dispatch",
  "track",
] as const;

export const ALL_PANEL_VIEWS: readonly PanelView[] = [
  "diagram",
  "timetable",
  "dispatch",
  "track",
] as const;

export const VIEW_TITLES: Record<WorkspaceView, string> = {
  map: "路線マップ",
  diagram: "スジ図",
  timetable: "時刻表・運用",
  dispatch: "運行整理",
  track: "配線・設備",
};

export interface WorkspaceLayoutState {
  primaryView: WorkspaceView;
  secondaryView: WorkspaceView;
  layoutMode: LayoutMode;
  bottomCollapsed: boolean;
  bottomPanePct: number;
  mobileTab: WorkspaceView;
}

export interface PersistedUiPrefs {
  layoutMode: LayoutMode;
  secondaryPanePct: number;
  primaryView: WorkspaceView;
  secondaryView: WorkspaceView;
  showDemand: boolean;
  showSignals: boolean;
  showCurvatureGuides: boolean;
  showBlockMarkers: boolean;
  labelSettings: MapLabelSettings;
  selectFilter: SelectTargetFilter;
  fpsMode: FpsMode;
  speedMultiplier: number;
}

export function createDefaultWorkspaceLayout(): WorkspaceLayoutState {
  return {
    primaryView: "map",
    secondaryView: "diagram",
    layoutMode: "horizontal",
    bottomCollapsed: false,
    bottomPanePct: 44,
    mobileTab: "map",
  };
}

export function isWorkspaceView(v: unknown): v is WorkspaceView {
  return typeof v === "string" && (ALL_WORKSPACE_VIEWS as readonly string[]).includes(v);
}

export function isPanelView(v: WorkspaceView): v is PanelView {
  return v !== "map";
}

export function setPrimaryViewState(
  state: WorkspaceLayoutState,
  view: WorkspaceView,
): WorkspaceLayoutState {
  if (view === state.primaryView) return state;
  const nextSecondary = view === state.secondaryView ? state.primaryView : state.secondaryView;
  return {
    ...state,
    primaryView: view,
    secondaryView: nextSecondary,
  };
}

export function setSecondaryViewState(
  state: WorkspaceLayoutState,
  view: WorkspaceView,
): WorkspaceLayoutState {
  const nextPrimary = view === state.primaryView ? state.secondaryView : state.primaryView;
  return {
    ...state,
    primaryView: nextPrimary,
    secondaryView: view,
    bottomCollapsed: false,
  };
}

export function swapPanesState(state: WorkspaceLayoutState): WorkspaceLayoutState {
  return {
    ...state,
    primaryView: state.secondaryView,
    secondaryView: state.primaryView,
  };
}

export function setLayoutModeState(
  state: WorkspaceLayoutState,
  mode: LayoutMode,
): WorkspaceLayoutState {
  return {
    ...state,
    layoutMode: mode,
    bottomCollapsed: mode !== "single" ? false : state.bottomCollapsed,
  };
}

export function applyWorkflowPresetState(
  state: WorkspaceLayoutState,
  preset: WorkflowPreset,
): WorkspaceLayoutState {
  const pair: [WorkspaceView, WorkspaceView] =
    preset === "track"
      ? ["map", "track"]
      : preset === "timetable"
        ? ["diagram", "timetable"]
        : ["map", "dispatch"];
  return {
    ...state,
    primaryView: pair[0],
    secondaryView: pair[1],
    layoutMode: state.layoutMode === "single" ? "horizontal" : state.layoutMode,
    bottomCollapsed: false,
  };
}

/**
 * 指定ビューが現在描画対象かどうか（ポップアウト中・モバイル幅・1画面・折りたたみ考慮）。
 */
export function isWorkspaceViewVisible(
  state: WorkspaceLayoutState,
  view: WorkspaceView,
  opts: { isPoppedOut: boolean; isMobileViewport: boolean },
): boolean {
  if (opts.isPoppedOut) return true;
  if (opts.isMobileViewport) return state.mobileTab === view;
  if (state.primaryView === view) return true;
  if (state.layoutMode === "single" || state.bottomCollapsed) return false;
  return state.secondaryView === view;
}

export function parseUiPrefs(
  raw: string | null,
  defaults: PersistedUiPrefs,
): PersistedUiPrefs {
  if (!raw) return defaults;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const out: PersistedUiPrefs = {
      ...defaults,
      labelSettings: { ...defaults.labelSettings },
    };

    if (p.layoutMode === "horizontal" || p.layoutMode === "vertical" || p.layoutMode === "single") {
      out.layoutMode = p.layoutMode;
    }
    if (typeof p.secondaryPanePct === "number" && Number.isFinite(p.secondaryPanePct)) {
      out.secondaryPanePct = Math.max(16, Math.min(84, Math.round(p.secondaryPanePct)));
    }
    if (isWorkspaceView(p.primaryView)) {
      out.primaryView = p.primaryView;
    }
    if (isWorkspaceView(p.secondaryView)) {
      out.secondaryView = p.secondaryView;
    }
    if (out.primaryView === out.secondaryView) {
      out.secondaryView = out.primaryView === "map" ? "diagram" : "map";
    }
    if (typeof p.showDemand === "boolean") out.showDemand = p.showDemand;
    if (typeof p.showSignals === "boolean") out.showSignals = p.showSignals;
    if (typeof p.showCurvatureGuides === "boolean") out.showCurvatureGuides = p.showCurvatureGuides;
    if (typeof p.showBlockMarkers === "boolean") out.showBlockMarkers = p.showBlockMarkers;

    if (p.labelSettings && typeof p.labelSettings === "object") {
      const ls = p.labelSettings as Record<string, unknown>;
      const validMode = (v: unknown): "always" | "selected" | undefined =>
        v === "always" || v === "selected" ? v : undefined;
      out.labelSettings = {
        station: validMode(ls.station) ?? out.labelSettings.station,
        train: validMode(ls.train) ?? out.labelSettings.train,
        signal: validMode(ls.signal) ?? out.labelSettings.signal,
        track: validMode(ls.track) ?? out.labelSettings.track,
      };
    }

    if (
      p.selectFilter === "all" ||
      p.selectFilter === "non-track" ||
      p.selectFilter === "track" ||
      p.selectFilter === "station" ||
      p.selectFilter === "signal" ||
      p.selectFilter === "train"
    ) {
      out.selectFilter = p.selectFilter;
    }
    if (p.fpsMode === "auto" || p.fpsMode === 60 || p.fpsMode === 30) {
      out.fpsMode = p.fpsMode;
    }
    if (typeof p.speedMultiplier === "number" && [1, 5, 15, 30, 60, 120].includes(p.speedMultiplier)) {
      out.speedMultiplier = p.speedMultiplier;
    }
    return out;
  } catch {
    return defaults;
  }
}
