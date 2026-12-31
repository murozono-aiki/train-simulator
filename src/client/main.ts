import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../core/autogen";
import {
  DEFAULT_MIN_ALLOWED_RADIUS_M,
  evaluateEdgeCurvatureCorrection,
  refreshEdgeGeometry,
  type SnapTarget,
} from "../core/bezier";
import { createSignalAspectConfig, isSignalBackEntryAllowed } from "../core/control";
import { buildCrewRosters, evaluateCrewWarnings } from "../core/crew";
import {
  addOrUpdateDemandNucleus,
  applyTerrainBrush,
  createBlankDemandMap,
  generateProceduralDemandMap,
  removeDemandNucleus,
} from "../core/demand";
import { exportOudiaText, parseOudiaText } from "../core/oudia";
import {
  applyDispatchAction,
  canChangePlatformLive,
  computeOperationReport,
  createInitialSimulationState,
  fastForwardSimulationTo,
  formatManualScopeLabel,
  getSwitchBranchOptions,
  getTrainEffectiveManualMode,
  getTurnbackDestinationCandidates,
  getTurnbackTakeoverCandidates,
  stepSimulation,
  triggerRandomIncident,
} from "../core/simulation";
import {
  addMissingDepotDeadhead,
  alignTrainsetTurnbackPlatforms,
  appendDutyTrip,
  applyClassPresetsToTrains,
  applyConnectionProposal,
  applyOvertakeProposal,
  applyPatternToTimetable,
  assignTrainToTrainset,
  auditTimetableWarnings,
  autoFillTrainFromStop,
  autoResolveDepotSlotOverlaps,
  buildStationTimetable,
  changeTrainStopPlatform,
  computeTimetableComparisonMetrics,
  computeTrainLegMargins,
  createCustomTrainSchedule,
  createTrainset,
  deletePatternGroup,
  deleteTrainsBatch,
  deleteTrainset,
  detectOvertakeAndConnectionCandidates,
  duplicateTrainsWithInterval,
  ensureClassPresets,
  ensureTrainsets,
  evaluateTimetableKpis,
  exportStationTimetableCsv,
  fadePatternGroupBoundaries,
  findAvailableDepotSlot,
  generatePatternPreviewTrains,
  getTrainsetDuties,
  getUnassignedTrains,
  reorderTrainInDuty,
  replacePatternGroupClass,
  resolveUncertainPlatforms,
  shiftTrainsBatch,
  suggestTrainNumber,
  thinPatternGroup,
  updateClassStationRule,
  updateTrainIdentity,
  updateTrainsetSpec,
  updateTrainStopTimes,
  updateTrainWaypoints,
} from "../core/timetable";
import { parseTnet, serializeTnetBinary, serializeTnetJson } from "../core/tnet";
import {
  analyzeStationReachability,
  buildDepotTopology,
  buildParallelTrackBundle,
  buildStationTopology,
  computeBestStationRoute,
  computeNodeOrientation,
  computeRoutePathWithWaypoints,
  deleteStationOrDepotGroup,
  deleteStopMarkerNode,
  detectRouteAmbiguity,
  formatNodeDisplayName,
  getNodeGroupId,
  getStationDisplayGroups,
  makeScurveEdge,
  placeStopMarkerOnEdge,
  renameStationOrDepot,
  resizeDepotTracks,
  resizeStationTracks,
  splitEdgeAtPoint,
} from "../core/topology";
import type {
  ControlSystem,
  DemandMap,
  DispatchAction,
  EdgeRole,
  IncidentType,
  ManualDriveMode,
  ManualOperationScope,
  OvertakeConnectionCandidate,
  PatternTimetableRule,
  Point2D,
  RouteWaypoint,
  SignalAspectCode,
  SignalAspectPreset,
  SimulationState,
  Timetable,
  TimetableComparisonMetrics,
  TnetDocument,
  TrackGraph,
  TrackSignal,
  TrainClass,
  TrainSchedule,
  TrainStop,
  TurnbackAssignmentOption,
  TurnoutNumber,
} from "../core/types";
import { api, type AuthCredentialMeta, type AuthUser } from "./api";
import {
  extractDiagramLines,
  renderDiagramDragGhostHtml,
  renderDiagramDynamicLayerHtml,
  renderDiagramSvg,
} from "./canvas/diagramSvg";
import { renderBoxDutySvg } from "./canvas/boxDutySvg";
import { renderReachabilitySvg } from "./canvas/reachabilitySvg";
import {
  MapCanvasRenderer,
  type BuildTrackEvent,
  type CanvasTool,
  type MapLabelSettings,
  type SelectTargetFilter,
} from "./canvas/mapCanvas";
import { openAuthModal } from "./components/authModal";
import { openCloudModal } from "./components/cloudModal";
import {
  controlLabel,
  escapeHtml,
  formatClock,
  formatHm,
  formatHmsInput,
  incidentTypeLabel,
  signalAspectLabel,
  statusLabel,
  trackCountLabel,
  trainClassColor,
  trainClassLabel,
  tryParseTimeToSec,
  waypointKindLabel,
} from "./format";
import { PopoutManager } from "./popoutManager";
import "./styles/main.css";

const DRAFT_STORAGE_KEY = "sujimia_local_draft_v4";
const UI_PREFS_STORAGE_KEY = "sujimia_ui_prefs_v1";
const TT_BASELINE_STORAGE_KEY = "sujimia_tt_baseline_v1";

type BottomTab = "diagram" | "timetable" | "dispatch" | "track";
type WorkspaceView = "map" | "diagram" | "timetable" | "dispatch" | "track";
type LayoutMode = "horizontal" | "vertical" | "single";
type FpsMode = "auto" | 60 | 30;
type MobileTab = WorkspaceView;

class SujimiaApp {
  private root: HTMLElement;

  private demandMap: DemandMap;
  private trackGraph: TrackGraph;
  private timetable: Timetable;
  private simState: SimulationState | null = null;

  private tool: CanvasTool = "select";
  private selectFilter: SelectTargetFilter = "all";
  private labelSettings: MapLabelSettings = {
    station: "always",
    train: "always",
    signal: "always",
    track: "always",
  };
  private buildTrackCount = 2;
  private buildStationTrackCount = 2;
  private buildStationArrangement: "island" | "side" | "none" = "island";
  private buildDepotCapacity = 4;
  private buildSignalDirection: "forward" | "backward" | "both" = "forward";
  private buildSignalPreset: SignalAspectPreset = "3-aspect";
  private buildSignalBackEntry = false;

  private selectedEdgeId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedSignalId: string | null = null;
  private selectedStationGroupId: string | null = null;
  private selectedTrainId: string | null = null;

  private showDemand = true;
  private showCurvatureGuides = true;
  private showBlockMarkers = true;
  private showSignals = true;

  private bottomTab: BottomTab = "diagram";
  private primaryView: WorkspaceView = "map";
  private secondaryView: WorkspaceView = "diagram";
  private layoutMode: LayoutMode = "horizontal";
  private timetableSubTab:
    | "trains"
    | "classes"
    | "duties"
    | "pattern"
    | "station-tt"
    | "box-duty"
    | "reachability" = "trains";
  private selectedPresetClass: TrainClass = "rapid";
  private selectedBatchTrainIds = new Set<string>();
  private copiedTrainIds: string[] = [];
  private batchShiftMin = "5";
  private batchDupIntervalMin = "10";
  private batchDupCount = "2";
  private showDiagnosticsPanel = false;
  private patternDraft: PatternTimetableRule = {
    id: "pat-day-local",
    name: "日中普通パターン",
    trainClass: "local",
    startNodeId: "",
    endNodeId: "",
    firstDepSec: 10 * 3600,
    lastDepSec: 15 * 3600,
    headwaySec: 600,
    roundTrip: true,
    turnbackDwellSec: 240,
  };
  private patternPreviewTrains: TrainSchedule[] = [];
  private patternPreviewMeta: { requiredFleetCount: number; warnings: string[] } | null = null;
  private stationTtGroupId: string | null = null;
  private stationTtDir: "both" | "outbound" | "inbound" = "both";
  private stationTtIncludeDh = false;
  private boxSelectedTrainId: string | null = null;
  private pendingFocusSelector: string | null = null;
  private diagramLineMode = "all";
  private diagramTimePreset: "all" | "early" | "am" | "day" | "pm" | "late" = "all";
  private diagramSnapMode: "30s" | "60s" | "physics" = "60s";
  private diagramShowOvertakes = true;
  private diagramShowMarginAlerts = true;
  private selectedOvertakeCandId: string | null = null;
  private lastOvertakeCandidates: OvertakeConnectionCandidate[] = [];
  private suppressNextDiagramClick = false;
  private autoFillPlatformPolicy: "free-first" | "keep-fixed" = "free-first";
  private autoFillPreserveManual = true;
  private autoFillAutoPairTurnback = false;
  private baselineSnapshot: {
    savedAt: string;
    label: string;
    timetable: Timetable;
    metrics: TimetableComparisonMetrics;
  } | null = null;
  private selectedTrainsetId: string | null = null;
  private mobileTab: MobileTab = "map";
  private bottomCollapsed = false;
  private bottomPanePct = 44;
  private cascadeTimeEdit = true;
  private shortcutsModalOpen = false;
  private mapSetupModalOpen = false;
  private reportModalOpen = false;

  // Phase 4: マルチディスプレイ別窓ポータル管理
  private popoutManager = new PopoutManager();
  private popoutPlaceholders = new Map<WorkspaceView, HTMLElement>();

  // Phase 5: 需要・地形カスタム編集状態
  private demandEditMode: "add-nucleus" | "remove-nucleus" | "river" | "hill" = "add-nucleus";
  private demandNucleusKind: "cbd" | "city" | "suburb" | "port" | "resort" = "suburb";
  private demandNucleusName = "新都心";

  // Phase 6: 運行整理・スナップショット・乗務員モード
  private incidentSeedInput = "";
  private crewModeEnabled = false;
  private simSnapshots: Array<{ id: string; label: string; timeSec: number; state: SimulationState }> = [];
  private dispatchHoldStopIdx: number | null = null;
  private dispatchTurnbackStopIdx: number | null = null;
  private dispatchTurnbackMode: "none" | "takeover" | "create_new" = "none";
  private dispatchTurnbackTakeoverId = "";
  private dispatchTurnbackDestNodeId = "";
  private dispatchTurnbackDepHm = "";
  private dispatchTurnbackClass: TrainClass = "local";
  private dispatchStopModIdx: number | null = null;
  private dispatchManualScope: ManualOperationScope = "until_turnback";
  private dispatchManualDurationSec = 180;
  private dispatchNonBlockConfirmTrainId: string | null = null;
  private lastAutoRevertLogKey = "";
  private dispatchStructuralKey = "";
  private lastSnapshotMinute = -1;
  private lastActionSnapshotWallMs = 0;
  private jumpTimeInput = "07:30";

  // タブごとの DOM 維持・差分再描画管理
  private dirtyPanels: Record<BottomTab, boolean> = {
    diagram: true,
    timetable: true,
    dispatch: true,
    track: true,
  };

  // Undo / Redo スナップショット履歴（最大30件）
  private undoStack: Array<{
    label: string;
    demandMap: DemandMap;
    trackGraph: TrackGraph;
    timetable: Timetable;
    selectedTrainId: string | null;
    selectedTrainsetId: string | null;
  }> = [];
  private redoStack: Array<{
    label: string;
    demandMap: DemandMap;
    trackGraph: TrackGraph;
    timetable: Timetable;
    selectedTrainId: string | null;
    selectedTrainsetId: string | null;
  }> = [];

  // 入力下書き（タブ切替・再描画で絶対に入力を消さない）
  private customTrainDraft: {
    trainClass: TrainClass;
    startNodeId: string;
    endNodeId: string;
    depText: string;
    trainsetId: string;
    initialWaypointRaw: string;
  } = {
    trainClass: "local",
    startNodeId: "",
    endNodeId: "",
    depText: "07:45:00",
    trainsetId: "",
    initialWaypointRaw: "",
  };
  private trainIdentityDraftById = new Map<string, { number: string; trainsetId: string }>();
  private selectedAddWpValue = "";
  private newTrainsetDraft: { dutyNumber: string; cars: number; homeNodeId: string } = {
    dutyNumber: "",
    cars: 4,
    homeNodeId: "",
  };
  private dutyEditDraftById = new Map<string, { dutyNumber: string; cars: string; homeNodeId: string }>();
  private dutyAppendDraft: {
    assignTrainId: string;
    nextDestNodeId: string;
    nextClass: TrainClass;
    dwellMin: string;
  } = {
    assignTrainId: "",
    nextDestNodeId: "",
    nextClass: "local",
    dwellMin: "4",
  };
  private edgeDraftById = new Map<
    string,
    {
      tracks: string;
      edgeRole: EdgeRole;
      controlSystem: ControlSystem;
      maxSpeedKmh: string;
      turnoutNumber: string;
      tempSlowLimitKmh: string;
      p1x: string;
      p1y: string;
      p2x: string;
      p2y: string;
    }
  >();
  private groupDraftById = new Map<
    string,
    { name: string; tracks: string; arrangement: "island" | "side" | "none" }
  >();
  private signalDraftById = new Map<
    string,
    {
      name: string;
      t: string;
      direction: "forward" | "backward";
      allowBackEntry: boolean;
      preset: SignalAspectPreset;
      enYY: boolean;
      enY: boolean;
      enYG: boolean;
      spdYY: string;
      spdY: string;
      spdYG: string;
      spdG: string;
    }
  >();

  // 到達経路図（接続診断）ビュー状態
  private reachOriginGroupId: string | null = null;
  private reachOriginNodeId = "";
  private reachTargetGroupId: string | null = null;
  private reachShowMatrix = true;

  private playing = false;
  private speedMultiplier = 15;
  private fpsMode: FpsMode = "auto";
  private effectiveFps: 60 | 30 | 20 | 15 = 60;
  private emaFrameWorkMs = 4;
  private fpsOverStreak = 0;
  private fpsUnderStreak = 0;
  private rafId: number | null = null;
  private lastFrameTs = 0;
  private lastDiagramRedrawTs = 0;
  private lastDispatchRedrawTs = 0;

  // 解析・ハイライトキャッシュ（再生中に毎フレーム Dijkstra や全セクタ集計を実行しない）
  private cachedHighlight: { edgeIds: string[]; waypoints: RouteWaypoint[] } = { edgeIds: [], waypoints: [] };
  private cachedEval: ReturnType<typeof evaluateTimetableKpis> | null = null;
  private cachedDiagnostics: ReturnType<typeof auditTimetableWarnings> | null = null;
  private cachedDuties: ReturnType<typeof getTrainsetDuties> | null = null;
  private trainListChunkRaf: number | null = null;

  private bannerMsg = "";
  private bannerKind: "ok" | "warn" | "danger" | "info" = "info";
  private selectedIncidentChoice: "RANDOM" | IncidentType = "RANDOM";

  private currentUser: AuthUser | null = null;
  private currentCreds: AuthCredentialMeta[] = [];

  private canvasRenderer: MapCanvasRenderer | null = null;
  private seqCounter = 100;

  constructor(root: HTMLElement) {
    this.root = root;

    this.demandMap = generateProceduralDemandMap(20261230);
    this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
    this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
    this.selectDefaults();

    this.restoreLocalDraft();
    this.restoreUiPrefs();
    this.restoreBaselineSnapshot();
    this.invalidateAnalysisCache();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);

    this.mountShell();
    this.initCanvas();
    this.syncWorkspaceLayout();
    this.syncToolControlsFromState();
    this.renderAll();
    void this.bootstrapAuth();
  }

  private selectDefaults() {
    this.selectedEdgeId =
      this.trackGraph.edges.find((e) => e.edgeRole === "mainline")?.id ??
      this.trackGraph.edges[0]?.id ??
      null;
    const groups = getStationDisplayGroups(this.trackGraph);
    const firstSt = groups.find((g) => g.kind === "station") ?? groups[0];
    const lastSt = [...groups].reverse().find((g) => g.kind === "station") ?? groups[groups.length - 1];
    this.selectedStationGroupId = firstSt?.id ?? null;
    this.selectedNodeId = firstSt?.representativeNodeId ?? this.trackGraph.nodes[0]?.id ?? null;
    this.selectedSignalId = this.trackGraph.signals?.[0]?.id ?? null;
    this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
    this.selectedTrainsetId = this.timetable.trains[0]?.trainsetId ?? null;
    this.reachOriginGroupId = firstSt?.id ?? null;
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = null;
    if (firstSt && !this.customTrainDraft.startNodeId) {
      this.customTrainDraft.startNodeId = firstSt.representativeNodeId;
    }
    if (lastSt && !this.customTrainDraft.endNodeId) {
      this.customTrainDraft.endNodeId = lastSt.representativeNodeId;
    }
    const firstDepot = groups.find((g) => g.kind === "depot");
    if (firstDepot && !this.newTrainsetDraft.homeNodeId) {
      this.newTrainsetDraft.homeNodeId = firstDepot.representativeNodeId;
    }
  }

  private resetUiDraftsForNewDocument() {
    this.trainIdentityDraftById.clear();
    this.dutyEditDraftById.clear();
    this.edgeDraftById.clear();
    this.groupDraftById.clear();
    this.signalDraftById.clear();
    this.selectedAddWpValue = "";
    this.patternPreviewTrains = [];
    this.patternPreviewMeta = null;
    this.selectedBatchTrainIds.clear();
    this.copiedTrainIds = [];
    this.boxSelectedTrainId = null;
    const groups = getStationDisplayGroups(this.trackGraph);
    const firstSt = groups.find((g) => g.kind === "station") ?? groups[0];
    const lastSt = [...groups].reverse().find((g) => g.kind === "station") ?? groups[groups.length - 1];
    const firstDepot = groups.find((g) => g.kind === "depot");
    this.customTrainDraft = {
      trainClass: "local",
      startNodeId: firstSt?.representativeNodeId ?? "",
      endNodeId: lastSt?.representativeNodeId ?? "",
      depText: "07:45:00",
      trainsetId: "",
      initialWaypointRaw: "",
    };
    this.newTrainsetDraft = {
      dutyNumber: "",
      cars: 4,
      homeNodeId: firstDepot?.representativeNodeId ?? firstSt?.representativeNodeId ?? "",
    };
    this.dutyAppendDraft = {
      assignTrainId: "",
      nextDestNodeId: lastSt?.representativeNodeId ?? firstSt?.representativeNodeId ?? "",
      nextClass: "local",
      dwellMin: "4",
    };
    this.reachOriginGroupId = firstSt?.id ?? null;
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = null;
  }

  private markPanelsDirty(tabs?: BottomTab[]) {
    const targets: BottomTab[] = tabs ?? ["diagram", "timetable", "dispatch", "track"];
    for (const t of targets) {
      this.dirtyPanels[t] = true;
    }
  }

  private saveUiPrefs() {
    try {
      const payload = {
        layoutMode: this.layoutMode,
        secondaryPanePct: this.bottomPanePct,
        primaryView: this.primaryView,
        secondaryView: this.secondaryView,
        showDemand: this.showDemand,
        showSignals: this.showSignals,
        showCurvatureGuides: this.showCurvatureGuides,
        showBlockMarkers: this.showBlockMarkers,
        labelSettings: this.labelSettings,
        selectFilter: this.selectFilter,
        fpsMode: this.fpsMode,
        speedMultiplier: this.speedMultiplier,
      };
      localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // localStorage 無効環境では無視
    }
  }

  private restoreUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw) as Record<string, unknown>;
      if (p.layoutMode === "horizontal" || p.layoutMode === "vertical" || p.layoutMode === "single") {
        this.layoutMode = p.layoutMode;
      }
      if (typeof p.secondaryPanePct === "number" && Number.isFinite(p.secondaryPanePct)) {
        this.bottomPanePct = Math.max(16, Math.min(84, Math.round(p.secondaryPanePct)));
      }
      const validViews: WorkspaceView[] = ["map", "diagram", "timetable", "dispatch", "track"];
      if (typeof p.primaryView === "string" && validViews.includes(p.primaryView as WorkspaceView)) {
        this.primaryView = p.primaryView as WorkspaceView;
      }
      if (typeof p.secondaryView === "string" && validViews.includes(p.secondaryView as WorkspaceView)) {
        this.secondaryView = p.secondaryView as WorkspaceView;
      }
      if (this.primaryView === this.secondaryView) {
        this.secondaryView = this.primaryView === "map" ? "diagram" : "map";
      }
      if (this.secondaryView !== "map") {
        this.bottomTab = this.secondaryView;
      }
      if (typeof p.showDemand === "boolean") this.showDemand = p.showDemand;
      if (typeof p.showSignals === "boolean") this.showSignals = p.showSignals;
      if (typeof p.showCurvatureGuides === "boolean") this.showCurvatureGuides = p.showCurvatureGuides;
      if (typeof p.showBlockMarkers === "boolean") this.showBlockMarkers = p.showBlockMarkers;
      if (p.labelSettings && typeof p.labelSettings === "object") {
        const ls = p.labelSettings as Record<string, unknown>;
        const validMode = (v: unknown): "always" | "selected" | undefined =>
          v === "always" || v === "selected" ? v : undefined;
        this.labelSettings = {
          station: validMode(ls.station) ?? this.labelSettings.station,
          train: validMode(ls.train) ?? this.labelSettings.train,
          signal: validMode(ls.signal) ?? this.labelSettings.signal,
          track: validMode(ls.track) ?? this.labelSettings.track,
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
        this.selectFilter = p.selectFilter;
      }
      if (p.fpsMode === "auto" || p.fpsMode === 60 || p.fpsMode === 30) {
        this.fpsMode = p.fpsMode;
        this.effectiveFps = p.fpsMode === "auto" ? 60 : p.fpsMode;
      }
      if (
        typeof p.speedMultiplier === "number" &&
        [1, 5, 15, 30, 60, 120].includes(p.speedMultiplier)
      ) {
        this.speedMultiplier = p.speedMultiplier;
      }
    } catch {
      // 不正値時は既定値を使用
    }
  }

  private saveBaselineSnapshotToStorage() {
    try {
      if (!this.baselineSnapshot) {
        localStorage.removeItem(TT_BASELINE_STORAGE_KEY);
      } else {
        localStorage.setItem(TT_BASELINE_STORAGE_KEY, JSON.stringify(this.baselineSnapshot));
      }
    } catch {
      // 容量超過・無効環境ではメモリ保持のみ
    }
  }

  private restoreBaselineSnapshot() {
    try {
      const raw = localStorage.getItem(TT_BASELINE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as typeof this.baselineSnapshot;
      if (parsed && parsed.timetable && Array.isArray(parsed.timetable.trains) && parsed.metrics) {
        this.baselineSnapshot = parsed;
      }
    } catch {
      // 無視
    }
  }

  private viewElements = new Map<WorkspaceView, HTMLElement>();

  private getViewEl(view: WorkspaceView): HTMLElement | null {
    const cached = this.viewElements.get(view);
    if (cached) return cached;
    const found =
      view === "map"
        ? (this.root.querySelector("#view-map") as HTMLElement | null)
        : (this.root.querySelector(`#panel-${view}`) as HTMLElement | null);
    if (found) this.viewElements.set(view, found);
    return found;
  }

  private isViewVisible(view: WorkspaceView): boolean {
    if (this.popoutManager.isPoppedOut(view)) return true;
    if (window.innerWidth < 960) {
      return this.mobileTab === view;
    }
    if (this.primaryView === view) return true;
    if (this.layoutMode === "single" || this.bottomCollapsed) return false;
    return this.secondaryView === view;
  }

  private fpsButtonLabel(): string {
    return this.fpsMode === "auto" ? `自動:${this.effectiveFps}` : `${this.fpsMode}fps`;
  }

  private syncToolControlsFromState() {
    const d = this.root.querySelector("#chk-demand") as HTMLInputElement | null;
    if (d) d.checked = this.showDemand;
    const s = this.root.querySelector("#chk-signals") as HTMLInputElement | null;
    if (s) s.checked = this.showSignals;
    const g = this.root.querySelector("#chk-guides") as HTMLInputElement | null;
    if (g) g.checked = this.showCurvatureGuides;
    const b = this.root.querySelector("#chk-blocks") as HTMLInputElement | null;
    if (b) b.checked = this.showBlockMarkers;
    const sf = this.root.querySelector("#sel-select-filter") as HTMLSelectElement | null;
    if (sf) sf.value = this.selectFilter;
    const labelPrefixes: Record<keyof MapLabelSettings, { short: string; full: string }> = {
      station: { short: "駅名", full: "駅名・地名" },
      train: { short: "列車", full: "列車情報" },
      signal: { short: "信号", full: "信号現示文字" },
      track: { short: "線路", full: "線路・曲線情報" },
    };
    this.root.querySelectorAll<HTMLButtonElement>("[data-label-key]").forEach((btn) => {
      const key = btn.dataset.labelKey as keyof MapLabelSettings;
      const meta = labelPrefixes[key];
      const isAlways = this.labelSettings[key] === "always";
      btn.textContent = `${meta.short}:${isAlways ? "表示" : "選択時"}`;
      btn.classList.toggle("active", isAlways);
      btn.setAttribute("aria-pressed", String(isAlways));
      btn.title = `${meta.full}の表示切替（クリックで「${isAlways ? "選択時のみ" : "表示"}」へ）`;
    });
  }

  private applyPaneBasis() {
    const bp = this.root.querySelector("#bottom-pane") as HTMLElement | null;
    const mp = this.root.querySelector("#map-pane") as HTMLElement | null;
    const expandBtn = this.root.querySelector("#btn-expand-bottom") as HTMLButtonElement | null;
    const toggleBtn = this.root.querySelector("#btn-toggle-bottom") as HTMLButtonElement | null;
    if (bp && mp) {
      if (this.layoutMode === "single" || this.bottomCollapsed) {
        bp.style.flexBasis = "";
        mp.style.flexBasis = this.layoutMode === "single" ? "100%" : "100%";
      } else {
        bp.style.flexBasis = `${this.bottomPanePct}%`;
        mp.style.flexBasis = `${100 - this.bottomPanePct}%`;
      }
    }
    if (expandBtn) {
      const threshold = this.layoutMode === "horizontal" ? 56 : 60;
      expandBtn.textContent = this.bottomPanePct >= threshold ? "標準" : "拡大";
    }
    if (toggleBtn) {
      toggleBtn.textContent = this.bottomCollapsed ? "展開" : "折りたたむ";
    }
  }

  private syncWorkspaceLayout() {
    const ws = this.root.querySelector(".workspace") as HTMLElement | null;
    const resizer = this.root.querySelector("#pane-resizer") as HTMLElement | null;
    const primarySlot = this.root.querySelector("#primary-slot") as HTMLElement | null;
    const secondarySlot = this.root.querySelector("#bottom-body") as HTMLElement | null;
    const parking = this.root.querySelector("#view-parking") as HTMLElement | null;
    if (ws) {
      ws.classList.toggle("layout-horizontal", this.layoutMode === "horizontal");
      ws.classList.toggle("layout-vertical", this.layoutMode === "vertical");
      ws.classList.toggle("layout-single", this.layoutMode === "single");
    }
    if (resizer) {
      resizer.setAttribute("aria-orientation", this.layoutMode === "horizontal" ? "vertical" : "horizontal");
    }

    const allViews: WorkspaceView[] = ["map", "diagram", "timetable", "dispatch", "track"];
    if (primarySlot && secondarySlot && parking) {
      for (const v of allViews) {
        if (this.popoutManager.isPoppedOut(v)) {
          const ph = this.ensurePopoutPlaceholder(v);
          if (v === this.primaryView) primarySlot.appendChild(ph);
          else if (v === this.secondaryView) secondarySlot.appendChild(ph);
          else parking.appendChild(ph);
          continue;
        }
        const ph = this.popoutPlaceholders.get(v);
        if (ph && ph.parentNode) ph.parentNode.removeChild(ph);
        const el = this.getViewEl(v);
        if (!el) continue;
        el.classList.remove("hidden");
        if (v === this.primaryView) {
          primarySlot.appendChild(el);
        } else if (v === this.secondaryView) {
          secondarySlot.appendChild(el);
        } else {
          parking.appendChild(el);
        }
      }
    }

    this.root.querySelectorAll<HTMLButtonElement>("[data-primary-view]").forEach((btn) => {
      const isAct = btn.dataset.primaryView === this.primaryView;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-pressed", String(isAct));
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.bottomTab === this.secondaryView);
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-layout-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.layoutMode === this.layoutMode);
    });

    if (this.secondaryView !== "map") {
      this.bottomTab = this.secondaryView;
    }
    this.applyPaneBasis();
  }

  private setPrimaryView(view: WorkspaceView) {
    if (view === this.primaryView) return;
    if (view === this.secondaryView) {
      this.secondaryView = this.primaryView;
    }
    this.primaryView = view;
    if (this.secondaryView !== "map") this.bottomTab = this.secondaryView;
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  private setSecondaryView(view: WorkspaceView) {
    if (view === this.primaryView) {
      this.primaryView = this.secondaryView;
    }
    this.secondaryView = view;
    if (view !== "map") this.bottomTab = view;
    this.setBottomCollapsed(false);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  private swapPanes() {
    const tmp = this.primaryView;
    this.primaryView = this.secondaryView;
    this.secondaryView = tmp;
    if (this.secondaryView !== "map") this.bottomTab = this.secondaryView;
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  private setLayoutMode(mode: LayoutMode) {
    this.layoutMode = mode;
    if (mode !== "single") this.bottomCollapsed = false;
    const bp = this.root.querySelector("#bottom-pane") as HTMLElement | null;
    bp?.classList.toggle("collapsed", this.bottomCollapsed);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  private applyWorkflowPreset(preset: "track" | "timetable" | "dispatch") {
    if (preset === "track") {
      this.primaryView = "map";
      this.secondaryView = "track";
    } else if (preset === "timetable") {
      this.primaryView = "diagram";
      this.secondaryView = "timetable";
    } else {
      this.primaryView = "map";
      this.secondaryView = "dispatch";
    }
    this.bottomTab = this.secondaryView as BottomTab;
    if (this.layoutMode === "single") this.layoutMode = "horizontal";
    this.setBottomCollapsed(false);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  private deferredRenderTokens = new Map<BottomTab, { cancel: () => void }>();

  private scheduleAfterPaint(v: BottomTab, cb: () => void) {
    const prev = this.deferredRenderTokens.get(v);
    if (prev) {
      prev.cancel();
      this.deferredRenderTokens.delete(v);
    }
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        this.deferredRenderTokens.delete(v);
        cb();
      });
    });
    this.deferredRenderTokens.set(v, {
      cancel: () => {
        cancelled = true;
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      },
    });
  }

  private renderSinglePanel(v: BottomTab) {
    if (v === "diagram") this.renderDiagramPane();
    else if (v === "timetable") this.renderTimetablePane();
    else if (v === "dispatch") this.renderDispatchPane();
    else this.renderTrackEditorPane();
    this.dirtyPanels[v] = false;
  }

  private renderVisibleViews(force = false, allowDefer = false) {
    if (this.isViewVisible("map")) {
      this.renderCanvas();
    }
    const heavy = allowDefer && this.timetable.trains.length >= 25;
    for (const v of ["diagram", "timetable", "dispatch", "track"] as BottomTab[]) {
      if (!this.isViewVisible(v)) continue;
      if (!force && !this.dirtyPanels[v]) continue;
      const prev = this.deferredRenderTokens.get(v);
      if (prev) {
        prev.cancel();
        this.deferredRenderTokens.delete(v);
      }
      if (heavy && (v === "diagram" || v === "timetable" || v === "dispatch")) {
        const panel = this.getPanelEl(v);
        if (panel) {
          panel.innerHTML = `<div class="panel-section" style="padding:24px;text-align:center;color:var(--ink-muted)">読み込み中…（${this.timetable.trains.length}本を描画しています）</div>`;
        }
        this.scheduleAfterPaint(v, () => {
          if (!this.isViewVisible(v)) return;
          this.renderSinglePanel(v);
        });
      } else {
        this.renderSinglePanel(v);
      }
    }
  }

  private toggleShortcutsModal(open?: boolean) {
    this.shortcutsModalOpen = open ?? !this.shortcutsModalOpen;
    const modal = this.root.querySelector("#shortcuts-modal") as HTMLElement | null;
    if (!modal) return;
    modal.classList.toggle("hidden", !this.shortcutsModalOpen);
  }

  private getViewTitle(view: WorkspaceView): string {
    const labels: Record<WorkspaceView, string> = {
      map: "路線マップ",
      diagram: "スジ図",
      timetable: "時刻表・運用",
      dispatch: "運行整理",
      track: "配線・設備",
    };
    return labels[view];
  }

  private ensurePopoutPlaceholder(view: WorkspaceView): HTMLElement {
    let ph = this.popoutPlaceholders.get(view);
    if (!ph) {
      ph = document.createElement("div");
      ph.className = "popout-placeholder";
      ph.innerHTML = `
        <div class="popout-placeholder-box">
          <strong>${escapeHtml(this.getViewTitle(view))}</strong> は別ウィンドウで表示中です。
          <div class="btn-row" style="justify-content:center;margin-top:8px">
            <button type="button" data-popout-focus="${view}">前面へ</button>
            <button type="button" class="primary" data-popout-restore="${view}">戻す</button>
          </div>
        </div>
      `;
      ph.querySelector(`[data-popout-focus="${view}"]`)?.addEventListener("click", () => {
        this.popoutManager.focusPopout(view);
      });
      ph.querySelector(`[data-popout-restore="${view}"]`)?.addEventListener("click", () => {
        this.popoutManager.closePopout(view);
      });
      this.popoutPlaceholders.set(view, ph);
    }
    return ph;
  }

  private async openPopoutForView(view: WorkspaceView, mode: "popup" | "pip" = "popup") {
    const el = this.getViewEl(view);
    if (!el) return;
    if (this.popoutManager.isPoppedOut(view)) {
      this.popoutManager.focusPopout(view);
      return;
    }
    const res = await this.popoutManager.openPopout(
      view,
      this.getViewTitle(view),
      el,
      () => {
        const parking = this.root.querySelector("#view-parking") as HTMLElement | null;
        if (parking && !el.isConnected) parking.appendChild(el);
        this.syncWorkspaceLayout();
        this.markPanelsDirty(view === "map" ? undefined : [view]);
        this.renderVisibleViews(true);
      },
      mode,
      () => {
        if (view === "map") this.renderCanvas();
        else if (view === "diagram") this.renderDiagramPane();
      },
    );
    if (!res.ok) {
      this.setBanner(res.error ?? "別ウィンドウを開けませんでした。", "warn");
      return;
    }
    this.syncWorkspaceLayout();
    if (view === "map") this.renderCanvas();
    else {
      this.markPanelsDirty([view]);
      this.renderVisibleViews();
    }
    this.setBanner(
      `${this.getViewTitle(view)}を${res.modeUsed === "pip" ? "常時手前(PiP)" : "別ウィンドウ"}で開きました。`,
      "ok",
    );
  }

  private captureSimSnapshot(label: string) {
    if (!this.simState) return;
    const min = Math.floor(this.simState.timeSec / 60);
    const id = `snap-${Date.now().toString(36)}-${this.seqCounter++}`;
    this.simSnapshots.push({
      id,
      label: `${formatHm(this.simState.timeSec)} ${label}`,
      timeSec: this.simState.timeSec,
      state: structuredClone(this.simState),
    });
    if (this.simSnapshots.length > 20) {
      this.simSnapshots.shift();
    }
    this.lastSnapshotMinute = min;
  }

  private rewindToSnapshot(snapshotId: string) {
    const snap = this.simSnapshots.find((s) => s.id === snapshotId);
    if (!snap) return;
    this.playing = false;
    this.simState = structuredClone(snap.state);
    this.markPanelsDirty(["dispatch", "diagram"]);
    this.renderAll();
    this.setBanner(`スナップショット「${snap.label}」へ巻き戻しました。`, "ok");
  }

  private toggleMapSetupModal(open?: boolean) {
    this.mapSetupModalOpen = open ?? !this.mapSetupModalOpen;
    const modal = this.root.querySelector("#map-setup-modal") as HTMLElement | null;
    if (!modal) return;
    modal.classList.toggle("hidden", !this.mapSetupModalOpen);
  }

  private toggleReportModal(open?: boolean) {
    this.reportModalOpen = open ?? !this.reportModalOpen;
    const modal = this.root.querySelector("#report-modal") as HTMLElement | null;
    if (!modal) return;
    if (this.reportModalOpen) {
      this.renderReportModalBody();
    }
    modal.classList.toggle("hidden", !this.reportModalOpen);
  }

  private renderReportModalBody() {
    const body = this.root.querySelector("#report-modal-body") as HTMLElement | null;
    if (!body || !this.simState) return;
    const rep = computeOperationReport(this.simState, this.timetable);
    body.innerHTML = `
      <div class="kpi-strip" style="margin-bottom:8px">
        <span class="kpi-chip">定時率 <strong class="num">${Math.round(rep.onTimeRate * 100)}%</strong></span>
        <span class="kpi-chip">平均遅延 <strong class="num">${rep.avgDelaySec}秒</strong></span>
        <span class="kpi-chip">最大遅延 <strong class="num">${rep.maxDelaySec}秒</strong></span>
        <span class="kpi-chip">遅延列車(2分+) <strong class="num">${rep.delayedTrainCount}</strong></span>
        <span class="kpi-chip">運休本数 <strong class="num">${rep.cancelledCount}</strong></span>
        <span class="kpi-chip">山切り <strong class="num">${rep.shortTurnCount}</strong></span>
        <span class="kpi-chip">有効支障 <strong class="num">${rep.activeIncidentCount}</strong></span>
        <span class="kpi-chip">推定輸送人員 <strong class="num">${rep.estimatedPassengers.toLocaleString()}</strong></span>
        <span class="kpi-chip">接続達成 <strong class="num">${rep.connectionMet}</strong></span>
        <span class="kpi-chip">接続打切り <strong class="num">${rep.connectionMissed}</strong></span>
        <span class="kpi-chip">車両稼働率 <strong class="num">${rep.fleetUtilizationPct}%</strong></span>
      </div>
      <div class="info-box">評価時刻: ${formatClock(this.simState.timeSec)}</div>
    `;
  }

  private handleEditDemandClick(worldPos: Point2D) {
    if (!this.demandMap.demandField) {
      this.setBanner("需要グリッドがありません。", "warn");
      return;
    }
    this.pushUndoSnapshot("需要・地形編集");
    if (this.demandEditMode === "add-nucleus") {
      const k = this.demandNucleusKind;
      const next = addOrUpdateDemandNucleus(this.demandMap, {
        id: `nuc-${Date.now().toString(36)}-${this.seqCounter++}`,
        name: this.demandNucleusName.trim() || "新都心",
        kind: k,
        x: Math.round(worldPos.x),
        y: Math.round(worldPos.y),
        sigmaO: 2200,
        sigmaD: 2100,
        ampO: k === "suburb" ? 85 : k === "city" ? 68 : 48,
        ampD: k === "cbd" ? 95 : k === "city" ? 72 : 35,
      });
      this.demandMap = next;
      this.setBanner(`都市核「${this.demandNucleusName.trim() || "新都心"}」を配置しました。`, "ok");
    } else if (this.demandEditMode === "remove-nucleus") {
      const nuclei = this.demandMap.demandField.nuclei ?? [];
      let bestId: string | null = null;
      let bestDist = 4500;
      for (const n of nuclei) {
        const d = Math.hypot(n.x - worldPos.x, n.y - worldPos.y);
        if (d < bestDist) {
          bestDist = d;
          bestId = n.id;
        }
      }
      if (!bestId) {
        this.setBanner("削除対象の都市核が近くに見つかりません。", "warn");
        return;
      }
      this.demandMap = removeDemandNucleus(this.demandMap, bestId);
      this.setBanner("都市核を削除しました。", "info");
    } else if (this.demandEditMode === "river" || this.demandEditMode === "hill") {
      this.demandMap = applyTerrainBrush(
        this.demandMap,
        worldPos.x,
        worldPos.y,
        2800,
        this.demandEditMode === "river" ? -28 : 28,
      );
      this.setBanner(
        this.demandEditMode === "river" ? "河川・低地をペイントしました。" : "丘陵・高地をペイントしました。",
        "ok",
      );
    }
    this.saveLocalDraft();
    this.renderCanvas();
  }

  private setBottomCollapsed(collapsed: boolean) {
    this.bottomCollapsed = collapsed;
    const bp = this.root.querySelector("#bottom-pane") as HTMLElement | null;
    bp?.classList.toggle("collapsed", collapsed);
    this.applyPaneBasis();
    if (this.isViewVisible("map")) {
      this.renderCanvas();
    }
  }

  private getPanelEl(tab: BottomTab): HTMLElement {
    return (this.getViewEl(tab) ?? this.root.querySelector(`#panel-${tab}`)) as HTMLElement;
  }

  private preservePanelScrollAndFocus(panelEl: HTMLElement, renderFn: () => void) {
    const savedScrolls = new Map<string, { top: number; left: number }>();
    const panelScrollTop = panelEl.scrollTop;
    const panelScrollLeft = panelEl.scrollLeft;
    panelEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
      savedScrolls.set(el.dataset.scrollKey!, { top: el.scrollTop, left: el.scrollLeft });
    });

    const active = document.activeElement as HTMLElement | null;
    let focusSelector: string | null = null;
    if (active && panelEl.contains(active)) {
      if (active.id) {
        focusSelector = `#${CSS.escape(active.id)}`;
      } else if (active.dataset.stopIdx !== undefined && active.dataset.field) {
        focusSelector = `[data-stop-idx="${active.dataset.stopIdx}"][data-field="${active.dataset.field}"]`;
      }
    }

    renderFn();

    const restoreScrolls = () => {
      panelEl.scrollTop = panelScrollTop;
      panelEl.scrollLeft = panelScrollLeft;
      panelEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
        const prev = savedScrolls.get(el.dataset.scrollKey!);
        if (prev !== undefined) {
          el.scrollTop = prev.top;
          el.scrollLeft = prev.left;
        }
      });
    };
    restoreScrolls();
    const targetFocusSel = this.pendingFocusSelector ?? focusSelector;
    this.pendingFocusSelector = null;
    if (targetFocusSel) {
      const nextEl = panelEl.querySelector<HTMLElement>(targetFocusSel);
      if (nextEl) {
        nextEl.focus({ preventScroll: true });
        if (nextEl.tagName === "INPUT" && (nextEl as HTMLInputElement).type === "text") {
          (nextEl as HTMLInputElement).select();
        }
      }
    }
    queueMicrotask(restoreScrolls);
  }

  private scrollDiagramToTrain(trainId: string) {
    if (!this.isViewVisible("diagram")) return;
    const el = this.getPanelEl("diagram");
    if (!el) return;
    const wrap = el.querySelector<HTMLElement>(".diagram-wrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg) return;
    const poly = svg.querySelector<SVGPolylineElement>(`polyline[data-train-id="${CSS.escape(trainId)}"]`);
    if (!poly) return;
    const ptsAttr = poly.getAttribute("points");
    if (!ptsAttr) return;
    const coords = ptsAttr
      .trim()
      .split(/\s+/)
      .map((pair) => pair.split(",").map(Number))
      .filter((p) => p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (coords.length === 0) return;
    let sumX = 0;
    let sumY = 0;
    for (const [x, y] of coords) {
      sumX += x;
      sumY += y;
    }
    let targetX = sumX / coords.length;
    let targetY = sumY / coords.length;
    // 稼働中列車なら現在時刻カーソルに最も近い頂点へ合わせる
    const cursorLine = svg.querySelector<SVGLineElement>("#diagram-now-line");
    if (cursorLine) {
      const cx = Number(cursorLine.getAttribute("x1"));
      if (Number.isFinite(cx)) {
        let best = coords[0];
        let bestD = Math.abs(best[0] - cx);
        for (const p of coords) {
          const d = Math.abs(p[0] - cx);
          if (d < bestD) {
            bestD = d;
            best = p;
          }
        }
        if (bestD < 400) {
          targetX = best[0];
          targetY = best[1];
        }
      }
    }
    const vb = svg.viewBox?.baseVal;
    const scaleX = vb && vb.width > 0 ? svg.clientWidth / vb.width : 1;
    const scaleY = vb && vb.height > 0 ? svg.clientHeight / vb.height : 1;
    const pxX = targetX * (scaleX || 1);
    const pxY = targetY * (scaleY || 1);
    wrap.scrollLeft = Math.max(0, pxX - wrap.clientWidth * 0.45);
    if (wrap.scrollHeight > wrap.clientHeight + 8) {
      wrap.scrollTop = Math.max(0, pxY - wrap.clientHeight * 0.45);
    } else if (el.scrollHeight > el.clientHeight + 8) {
      el.scrollTop = Math.max(0, pxY - el.clientHeight * 0.45);
    }
  }

  private scrollDispatchToTrain(trainId: string) {
    if (!this.isViewVisible("dispatch")) return;
    const el = this.getPanelEl("dispatch");
    if (!el) return;
    const wrap = el.querySelector<HTMLElement>(".dispatch-table-wrap");
    const row = el.querySelector<HTMLElement>(`tr[data-dispatch-pick-train="${CSS.escape(trainId)}"]`);
    if (!row) return;
    if (wrap && wrap.scrollHeight > wrap.clientHeight + 4) {
      const rowTop = row.offsetTop;
      const rowHeight = row.offsetHeight;
      wrap.scrollTop = Math.max(0, rowTop - wrap.clientHeight / 2 + rowHeight / 2);
    } else if (el.scrollHeight > el.clientHeight + 4) {
      const rowTop = row.offsetTop;
      el.scrollTop = Math.max(0, rowTop - el.clientHeight * 0.45);
    }
  }

  private pushUndoSnapshot(label: string) {
    const snap = {
      label,
      demandMap: structuredClone(this.demandMap),
      trackGraph: structuredClone(this.trackGraph),
      timetable: structuredClone(this.timetable),
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    };
    this.undoStack.push(snap);
    if (this.undoStack.length > 30) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  private undo() {
    const snap = this.undoStack.pop();
    if (!snap) return;
    this.redoStack.push({
      label: snap.label,
      demandMap: structuredClone(this.demandMap),
      trackGraph: structuredClone(this.trackGraph),
      timetable: structuredClone(this.timetable),
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    });
    this.demandMap = snap.demandMap;
    this.trackGraph = snap.trackGraph;
    this.timetable = snap.timetable;
    this.selectedTrainId = snap.selectedTrainId;
    this.selectedTrainsetId = snap.selectedTrainsetId;
    this.resetSimulation();
    this.setBanner(`「${snap.label}」を元に戻しました。`, "info");
  }

  private redo() {
    const snap = this.redoStack.pop();
    if (!snap) return;
    this.undoStack.push({
      label: snap.label,
      demandMap: structuredClone(this.demandMap),
      trackGraph: structuredClone(this.trackGraph),
      timetable: structuredClone(this.timetable),
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    });
    this.demandMap = snap.demandMap;
    this.trackGraph = snap.trackGraph;
    this.timetable = snap.timetable;
    this.selectedTrainId = snap.selectedTrainId;
    this.selectedTrainsetId = snap.selectedTrainsetId;
    this.resetSimulation();
    this.setBanner(`「${snap.label}」をやり直しました。`, "info");
  }

  private openReachabilityView(fromGroupId: string | null, toGroupId: string | null = null) {
    const groups = getStationDisplayGroups(this.trackGraph);
    this.reachOriginGroupId =
      fromGroupId && groups.some((g) => g.id === fromGroupId)
        ? fromGroupId
        : (groups.find((g) => g.kind === "station")?.id ?? groups[0]?.id ?? null);
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = toGroupId && groups.some((g) => g.id === toGroupId) ? toGroupId : null;
    this.bottomTab = "timetable";
    this.timetableSubTab = "reachability";
    if (window.innerWidth < 960) {
      this.mobileTab = "timetable";
      this.syncMobilePaneVisibility();
    } else {
      this.setSecondaryView("timetable");
    }
    this.invalidateAnalysisCache();
    this.markPanelsDirty(["timetable"]);
    this.renderBottomPane(true);
    this.renderCanvas();
  }

  private parseWaypointRaw(raw: string): RouteWaypoint | null {
    if (!raw) return null;
    const [kind, refId, ...lblParts] = raw.split(":");
    if (!kind || !refId) return null;
    return {
      id: `wp-${Date.now().toString(36)}-${this.seqCounter++}`,
      kind: kind as RouteWaypoint["kind"],
      refId,
      label: lblParts.join(":") || refId,
    };
  }

  private restoreLocalDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw) as Partial<TnetDocument>;
      if (obj.format === "tnet" && obj.version === 1 && obj.demandMap && obj.trackGraph && obj.timetable) {
        this.demandMap = obj.demandMap;
        this.trackGraph = obj.trackGraph;
        this.timetable = obj.timetable;
        this.selectDefaults();
      }
    } catch {
      // 破損下書きは無視
    }
  }

  private saveLocalDraft() {
    try {
      const doc = this.buildTnetDocument(this.demandMap.name);
      localStorage.setItem(DRAFT_STORAGE_KEY, serializeTnetJson(doc));
    } catch {
      // ignore quota error
    }
  }

  private buildTnetDocument(name: string): TnetDocument {
    return {
      format: "tnet",
      version: 1,
      savedAt: new Date().toISOString(),
      name: name.trim() || this.demandMap.name,
      demandMap: this.demandMap,
      trackGraph: this.trackGraph,
      timetable: this.timetable,
    };
  }

  private async bootstrapAuth() {
    const url = new URL(window.location.href);
    const magicToken = url.searchParams.get("magicToken");
    if (magicToken) {
      url.searchParams.delete("magicToken");
      window.history.replaceState({}, "", url.toString());
      const verify = await api.verifyMagicLink(magicToken);
      if (verify.ok && verify.data) {
        this.currentUser = verify.data.user;
        this.currentCreds = verify.data.credentials;
        this.setBanner("メール認証リンクでログインしました。", "ok");
      } else {
        this.setBanner(verify.error ?? "認証リンクの確認に失敗しました。", "danger");
      }
      this.renderTopbar();
      return;
    }

    const me = await api.getMe();
    if (me.ok && me.data) {
      this.currentUser = me.data.user;
      this.currentCreds = me.data.credentials;
      this.renderTopbar();
    }
  }

  private setBanner(message: string, kind: "ok" | "warn" | "danger" | "info" = "info") {
    this.bannerMsg = message;
    this.bannerKind = kind;
    this.renderBanners();
  }

  private invalidateAnalysisCache() {
    this.cachedEval = null;
    this.cachedDiagnostics = null;
    this.cachedDuties = null;
    this.cachedHighlight = this.computeSelectedTrainHighlight();
  }

  private refreshSelectedHighlightOnly() {
    this.cachedHighlight = this.computeSelectedTrainHighlight();
  }

  private getEval(): ReturnType<typeof evaluateTimetableKpis> {
    if (!this.cachedEval) {
      this.cachedEval = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
    }
    return this.cachedEval;
  }

  private getDiagnostics(): ReturnType<typeof auditTimetableWarnings> {
    if (!this.cachedDiagnostics) {
      this.cachedDiagnostics = auditTimetableWarnings(this.trackGraph, this.timetable);
    }
    return this.cachedDiagnostics;
  }

  private getDuties(): ReturnType<typeof getTrainsetDuties> {
    if (!this.cachedDuties) {
      this.cachedDuties = getTrainsetDuties(this.trackGraph, this.timetable);
    }
    return this.cachedDuties;
  }

  private resetSimulation() {
    this.stopLoop();
    this.invalidateAnalysisCache();
    this.markPanelsDirty();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.saveLocalDraft();
    this.renderAll();
  }

  private togglePlay() {
    if (this.playing) this.stopLoop();
    else this.startLoop();
    this.renderTopbar();
  }

  private startLoop() {
    if (this.playing) return;
    this.playing = true;
    this.lastFrameTs = performance.now();

    const tick = (now: number) => {
      if (!this.playing) return;
      const targetFps = this.fpsMode === "auto" ? this.effectiveFps : this.fpsMode;
      const minIntervalMs = 1000 / targetFps;
      const elapsedMs = now - this.lastFrameTs;
      if (elapsedMs < minIntervalMs) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.lastFrameTs = now;
      const workStart = performance.now();
      const prevPhase2 = this.simState?.phase2Complete ?? false;
      const prevActiveInc = this.simState?.kpi.activeIncidentCount ?? 0;
      const dtSim = Math.min(elapsedMs / 1000, 0.2) * this.speedMultiplier;
      if (this.simState) {
        this.simState = stepSimulation(this.simState, this.trackGraph, dtSim);
        const curMin = Math.floor(this.simState.timeSec / 60);
        if (this.lastSnapshotMinute < 0 || curMin - this.lastSnapshotMinute >= 10) {
          this.captureSimSnapshot("定期");
        }
        // 自動復帰ログが発生したらバナー通知＋表示更新
        const logs = this.simState.logs;
        for (let li = logs.length - 1; li >= Math.max(0, logs.length - 5); li--) {
          const entry = logs[li];
          if (entry.message.startsWith("[自動復帰]")) {
            const k = `${entry.timeSec}:${entry.message}`;
            if (k !== this.lastAutoRevertLogKey) {
              this.lastAutoRevertLogKey = k;
              this.setBanner(entry.message, entry.level === "warn" ? "warn" : "ok");
              if (this.isViewVisible("dispatch")) this.renderDispatchPane();
              if (this.isViewVisible("diagram")) this.refreshDiagramDynamicOnly();
            }
            break;
          }
        }
      }
      this.updateTopbarLiveValues();
      if (this.isViewVisible("map")) {
        this.renderCanvas();
      }
      if (this.isViewVisible("diagram")) {
        // 毎フレームは現在時刻カーソル線のみ直接移動し、動的レイヤ（実績スジ）のみ 500ms 間隔にスロットル
        this.updateDiagramCursorLine();
        if (now - this.lastDiagramRedrawTs >= 500) {
          this.lastDiagramRedrawTs = now;
          this.refreshDiagramDynamicOnly();
        }
      }
      if (this.isViewVisible("dispatch")) {
        if (now - this.lastDispatchRedrawTs >= 350) {
          this.lastDispatchRedrawTs = now;
          this.updateDispatchLiveCells();
        }
      }
      if (
        (this.simState?.phase2Complete ?? false) !== prevPhase2 ||
        (this.simState?.kpi.activeIncidentCount ?? 0) !== prevActiveInc
      ) {
        this.renderTopbar();
        this.renderBanners();
      }

      // 自動適応 FPS（EMA ヒステリシス制御）
      if (this.fpsMode === "auto") {
        const workMs = performance.now() - workStart;
        this.emaFrameWorkMs = this.emaFrameWorkMs * 0.85 + workMs * 0.15;
        let nextFps = this.effectiveFps;
        if (
          (this.effectiveFps === 60 && this.emaFrameWorkMs > 12) ||
          (this.effectiveFps === 30 && this.emaFrameWorkMs > 22) ||
          (this.effectiveFps === 20 && this.emaFrameWorkMs > 34)
        ) {
          this.fpsOverStreak++;
          this.fpsUnderStreak = 0;
          if (this.fpsOverStreak >= 8) {
            nextFps = this.effectiveFps === 60 ? 30 : this.effectiveFps === 30 ? 20 : 15;
            this.fpsOverStreak = 0;
          }
        } else if (
          (this.effectiveFps === 30 && this.emaFrameWorkMs < 5) ||
          (this.effectiveFps === 20 && this.emaFrameWorkMs < 11) ||
          (this.effectiveFps === 15 && this.emaFrameWorkMs < 18)
        ) {
          this.fpsUnderStreak++;
          this.fpsOverStreak = 0;
          if (this.fpsUnderStreak >= 25) {
            nextFps = this.effectiveFps === 15 ? 20 : this.effectiveFps === 20 ? 30 : 60;
            this.fpsUnderStreak = 0;
          }
        } else {
          this.fpsOverStreak = 0;
          this.fpsUnderStreak = 0;
        }
        if (nextFps !== this.effectiveFps) {
          this.effectiveFps = nextFps;
          const fpsBtn = this.root.querySelector("#btn-fps");
          if (fpsBtn) fpsBtn.textContent = this.fpsButtonLabel();
        }
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop() {
    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private updateDiagramCursorLine() {
    const sim = this.simState;
    if (!sim) return;
    const svg = this.root.querySelector("#diagram-svg") as SVGSVGElement | null;
    const line = this.root.querySelector("#diagram-now-line") as SVGLineElement | null;
    if (!svg || !line) return;
    const minT = Number(svg.dataset.minT);
    const maxT = Number(svg.dataset.maxT);
    const left = Number(svg.dataset.plotLeft);
    const plotW = Number(svg.dataset.plotW);
    if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) return;
    const x = left + ((sim.timeSec - minT) / (maxT - minT)) * plotW;
    line.setAttribute("x1", x.toFixed(1));
    line.setAttribute("x2", x.toFixed(1));
  }

  private computeSelectedTrainHighlight(): { edgeIds: string[]; waypoints: RouteWaypoint[] } {
    if (this.bottomTab === "timetable" && this.timetableSubTab === "reachability" && this.reachOriginGroupId) {
      const report = analyzeStationReachability(
        this.trackGraph,
        this.reachOriginNodeId ? { originNodeId: this.reachOriginNodeId } : undefined,
      );
      const row = report.matrix[this.reachOriginGroupId];
      if (row) {
        if (this.reachTargetGroupId && row[this.reachTargetGroupId]?.sampleEdgeIds.length > 0) {
          return { edgeIds: row[this.reachTargetGroupId].sampleEdgeIds, waypoints: [] };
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
    const tr = this.timetable.trains.find((t) => t.id === this.selectedTrainId);
    if (!tr || tr.stops.length < 2) return { edgeIds: [], waypoints: [] };
    const edgeIds: string[] = [];
    for (let i = 0; i < tr.stops.length - 1; i++) {
      const a = tr.stops[i];
      const b = tr.stops[i + 1];
      const wps = a.viaWaypoints ?? (i === 0 && tr.stops.length === 2 ? tr.waypoints : undefined);
      const path = computeRoutePathWithWaypoints(this.trackGraph, a.nodeId, b.nodeId, wps ?? []);
      if (path) {
        for (const s of path) edgeIds.push(s.edge.id);
      }
    }
    return { edgeIds, waypoints: tr.waypoints ?? [] };
  }

  private mountShell() {
    this.root.innerHTML = `
      <div class="app-shell">
        <header id="topbar" class="topbar"></header>
        <div id="banner-area" class="banner-area" aria-live="polite"></div>

        <nav class="mobile-tabs" aria-label="画面切替">
          <button type="button" data-mobile-tab="map" class="active">地図</button>
          <button type="button" data-mobile-tab="diagram">スジ図</button>
          <button type="button" data-mobile-tab="timetable">時刻表</button>
          <button type="button" data-mobile-tab="dispatch">運行整理</button>
          <button type="button" data-mobile-tab="track">配線</button>
        </nav>

        <main class="workspace layout-horizontal">
          <section id="map-pane" class="pane map-pane mobile-visible" aria-label="主作業ペイン">
            <div class="pane-header primary-pane-header">
              <div class="bottom-tabs" role="group" aria-label="主ペイン表示">
                <button type="button" data-primary-view="map" class="active" aria-pressed="true">路線マップ</button>
                <button type="button" data-primary-view="diagram" aria-pressed="false">スジ図</button>
                <button type="button" data-primary-view="timetable" aria-pressed="false">時刻表・運用</button>
                <button type="button" data-primary-view="dispatch" aria-pressed="false">運行整理</button>
                <button type="button" data-primary-view="track" aria-pressed="false">配線・設備</button>
              </div>
              <div class="btn-row">
                <button type="button" id="btn-popout-primary" title="主ペインを別ウィンドウで開く">↗ 別窓</button>
                ${this.popoutManager.isPipSupported() ? `<button type="button" id="btn-pip-primary" title="常時手前ウィンドウ（PiP）で開く">📌</button>` : ""}
                <button type="button" id="btn-swap-panes" title="主ペインと副ペインを入れ替え">⇄ 入替</button>
              </div>
            </div>
            <div id="primary-slot" class="primary-slot">
              <div id="view-map" class="view-panel">
                <div class="tool-strip" role="toolbar" aria-label="路線敷設・信号ツール">
              <div class="tool-group">
                <button type="button" data-tool="select" class="active">選択・編集</button>
                <button type="button" data-tool="build-track">線路敷設</button>
                <button type="button" data-tool="place-station">駅設置</button>
                <button type="button" data-tool="place-depot">車庫設置</button>
                <button type="button" data-tool="place-signal">信号設置</button>
                <button type="button" data-tool="place-stop-marker" title="先頭車両の停止位置目標を線路上に設置（入換・スイッチバック用）">停止目標</button>
                <button type="button" data-tool="edit-demand">需要編集</button>
                <button type="button" data-tool="delete">削除</button>

                <span class="tool-opts" data-tool-opts="select">
                  <select id="sel-select-filter" aria-label="選択対象フィルタ">
                    <option value="all" selected>対象: すべて</option>
                    <option value="non-track">対象: 線路以外（路線編集ロック）</option>
                    <option value="track">対象: 線路</option>
                    <option value="station">対象: 駅・車庫</option>
                    <option value="signal">対象: 信号</option>
                    <option value="train">対象: 列車</option>
                  </select>
                </span>

                <span class="tool-opts hidden" data-tool-opts="build-track">
                  <span class="tool-label">本数</span>
                  <div class="stepper" title="並設する線路数（1単位・1〜12）">
                    <button type="button" id="btn-tr-dec" aria-label="敷設線路数を1減らす">−</button>
                    <input id="inp-build-tracks" type="number" min="1" max="12" step="1" value="${this.buildTrackCount}" aria-label="敷設線路数" />
                    <button type="button" id="btn-tr-inc" aria-label="敷設線路数を1増やす">＋</button>
                  </div>
                </span>

                <span class="tool-opts hidden" data-tool-opts="place-station">
                  <span class="tool-label">番線</span>
                  <div class="stepper" title="駅番線数（1単位・1〜12）">
                    <button type="button" id="btn-st-dec" aria-label="駅番線数を1減らす">−</button>
                    <input id="inp-build-station-tracks" type="number" min="1" max="12" step="1" value="${this.buildStationTrackCount}" aria-label="駅番線数" />
                    <button type="button" id="btn-st-inc" aria-label="駅番線数を1増やす">＋</button>
                  </div>
                  <select id="sel-station-arr" aria-label="駅ホーム配置">
                    <option value="island" selected>島式</option>
                    <option value="side">相対</option>
                    <option value="none">ホーム無</option>
                  </select>
                </span>

                <span class="tool-opts hidden" data-tool-opts="place-depot">
                  <span class="tool-label">留置</span>
                  <div class="stepper" title="車庫留置線数（1単位・1〜16）">
                    <button type="button" id="btn-dp-dec" aria-label="車庫留置線数を1減らす">−</button>
                    <input id="inp-build-depot-cap" type="number" min="1" max="16" step="1" value="${this.buildDepotCapacity}" aria-label="車庫留置線数" />
                    <button type="button" id="btn-dp-inc" aria-label="車庫留置線数を1増やす">＋</button>
                  </div>
                </span>

                <span class="tool-opts hidden" data-tool-opts="place-signal">
                  <select id="sel-signal-dir" aria-label="信号進行方向">
                    <option value="forward">順方向→</option>
                    <option value="backward">逆方向←</option>
                    <option value="both">双方向⇄</option>
                  </select>
                  <select id="sel-signal-preset" aria-label="信号現示体系">
                    <option value="3-aspect">3現示(進/注/停)</option>
                    <option value="4-aspect">4現示(+減速)</option>
                    <option value="5-aspect">5現示(+警戒)</option>
                  </select>
                  <label class="tool-label" title="背面側からの進入を許可（地図上に両方向矢印を表示）"><input type="checkbox" id="chk-signal-back-entry"/>背面進入可</label>
                </span>

                <span class="tool-opts hidden" data-tool-opts="edit-demand">
                  <select id="sel-demand-edit-mode" aria-label="需要編集モード">
                    <option value="add-nucleus">都市核配置</option>
                    <option value="river">河川</option>
                    <option value="hill">丘陵</option>
                    <option value="remove-nucleus">都市核削除</option>
                  </select>
                  <select id="sel-demand-nucleus-kind" aria-label="都市核種別">
                    <option value="suburb">住宅郊外</option>
                    <option value="cbd">都心業務</option>
                    <option value="city">拠点都市</option>
                    <option value="port">港湾工業</option>
                    <option value="resort">観光</option>
                  </select>
                  <input id="inp-demand-nucleus-name" type="text" value="${escapeHtml(this.demandNucleusName)}" placeholder="都市名" aria-label="都市核名称" style="width:92px" />
                </span>
              </div>
              <div class="tool-group">
                <label class="tool-label"><input type="checkbox" id="chk-demand" checked/>需要</label>
                <label class="tool-label"><input type="checkbox" id="chk-signals" checked/>信号</label>
                <label class="tool-label"><input type="checkbox" id="chk-guides" checked/>接円</label>
                <label class="tool-label"><input type="checkbox" id="chk-blocks" checked/>閉塞</label>
                <span class="label-toggle-group" role="group" aria-label="文字情報表示（表示／選択時のみ）">
                  <button type="button" id="btn-label-station" class="btn-label-toggle active" data-label-key="station" aria-pressed="true" title="駅名・地名の表示切替（クリックで「選択時のみ」へ）">駅名:表示</button>
                  <button type="button" id="btn-label-train" class="btn-label-toggle active" data-label-key="train" aria-pressed="true" title="列車情報の表示切替（クリックで「選択時のみ」へ）">列車:表示</button>
                  <button type="button" id="btn-label-signal" class="btn-label-toggle active" data-label-key="signal" aria-pressed="true" title="信号現示文字の表示切替（クリックで「選択時のみ」へ）">信号:表示</button>
                  <button type="button" id="btn-label-track" class="btn-label-toggle active" data-label-key="track" aria-pressed="true" title="線路・曲線情報の表示切替（クリックで「選択時のみ」へ）">線路:表示</button>
                </span>
                <button type="button" id="btn-zoom-in" aria-label="拡大">＋</button>
                <button type="button" id="btn-zoom-out" aria-label="縮小">－</button>
                <button type="button" id="btn-zoom-reset">全体</button>
              </div>
            </div>
            <div class="canvas-wrap">
              <canvas id="track-canvas" tabindex="0" aria-label="路線マップキャンバス。右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動、+/-で拡大縮小、0で全体表示、Escで敷設中断"></canvas>
              <div id="canvas-hint" class="canvas-hint">選択モード: 駅・車庫・信号クリック編集 / 右ドラッグ・中ドラッグ・Shift+ドラッグ・矢印/WASDキーで移動（42.0km × 26.25km）</div>
            </div>
              </div>
            </div>
          </section>

          <div id="pane-resizer" class="pane-resizer" role="separator" aria-orientation="vertical" aria-label="主ペインと副ペインのサイズ調整" tabindex="0"></div>

          <section id="bottom-pane" class="pane bottom-pane" aria-label="ダイヤ・時刻表・運行整理台帳">
            <div class="pane-header">
              <div class="bottom-tabs" role="tablist" aria-label="副ペイン表示">
                <button type="button" role="tab" data-bottom-tab="map">路線マップ</button>
                <button type="button" role="tab" data-bottom-tab="diagram" class="active">スジ図</button>
                <button type="button" role="tab" data-bottom-tab="timetable">時刻表・運用</button>
                <button type="button" role="tab" data-bottom-tab="dispatch">運行整理</button>
                <button type="button" role="tab" data-bottom-tab="track">配線・設備</button>
              </div>
              <div class="btn-row">
                <select id="sel-incident-type" aria-label="トラブル種別">
                  <option value="RANDOM">ランダム支障</option>
                  <option value="PASSENGER_SURGE">旅客集中</option>
                  <option value="VEHICLE_FAULT">車両故障</option>
                  <option value="EMERGENCY_STOP">非常停止ボタン</option>
                  <option value="SIGNAL_POINT_FAULT">信号・ポイント故障</option>
                  <option value="LINE_SUSPENSION">線区不通（強風規制）</option>
                </select>
                <button type="button" id="btn-trigger-incident" class="danger">トラブル発生</button>
                <button type="button" id="btn-popout-secondary" title="副ペインを別ウィンドウで開く">↗ 別窓</button>
                ${this.popoutManager.isPipSupported() ? `<button type="button" id="btn-pip-secondary" title="常時手前ウィンドウ（PiP）で開く">📌</button>` : ""}
                <button type="button" id="btn-expand-bottom">拡大</button>
                <button type="button" id="btn-toggle-bottom">折りたたむ</button>
              </div>
            </div>
            <div id="bottom-body" class="pane-body">
              <div id="panel-diagram" class="tab-panel"></div>
              <div id="panel-timetable" class="tab-panel hidden"></div>
              <div id="panel-dispatch" class="tab-panel hidden"></div>
              <div id="panel-track" class="tab-panel hidden"></div>
            </div>
          </section>
          <div id="view-parking" class="hidden" aria-hidden="true"></div>
        </main>

        <div id="shortcuts-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="shortcuts-modal-title">
          <div class="modal-dialog">
            <div class="modal-header">
              <h2 id="shortcuts-modal-title">キーボードショートカット一覧</h2>
              <button type="button" id="btn-close-shortcuts" aria-label="閉じる">閉じる</button>
            </div>
            <div class="modal-body">
              <table class="shortcut-list">
                <tbody>
                  <tr><th><kbd>Space</kbd></th><td>運行再生 / 一時停止</td></tr>
                  <tr><th><kbd>Ctrl</kbd> + <kbd>Z</kbd></th><td>元に戻す</td></tr>
                  <tr><th><kbd>Ctrl</kbd> + <kbd>Y</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd></th><td>やり直し</td></tr>
                  <tr><th><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> / 矢印キー</th><td>路線マップを移動</td></tr>
                  <tr><th><kbd>+</kbd> / <kbd>-</kbd> / <kbd>0</kbd></th><td>路線マップ拡大 / 縮小 / 全体表示</td></tr>
                  <tr><th><kbd>Esc</kbd></th><td>敷設中断・選択モード復帰・モーダルを閉じる</td></tr>
                  <tr><th><kbd>?</kbd></th><td>このショートカット一覧を開閉</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div id="map-setup-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="map-setup-modal-title">
          <div class="modal-dialog" style="max-width:460px">
            <div class="modal-header">
              <h2 id="map-setup-modal-title">新規マップ設定（サイズ・都市・需要・規模）</h2>
              <button type="button" id="btn-close-map-setup" aria-label="閉じる">閉じる</button>
            </div>
            <form id="form-map-setup" class="modal-body" style="display:flex;flex-direction:column;gap:8px">
              <div class="field-grid">
                <div class="field">
                  <label for="ms-size-preset">マップサイズ</label>
                  <select id="ms-size-preset">
                    <option value="42x26">標準 42×26 km</option>
                    <option value="70x44">広域 70×44 km</option>
                    <option value="100x62">大都市圏 100×62 km</option>
                    <option value="custom">カスタム指定</option>
                  </select>
                </div>
                <div class="field">
                  <label for="ms-mode">地形・需要生成</label>
                  <select id="ms-mode">
                    <option value="random">ランダム生成</option>
                    <option value="custom">カスタム（初期核少）</option>
                    <option value="blank">白紙から配置</option>
                  </select>
                </div>
                <div class="field">
                  <label for="ms-width-km">幅 (km)</label>
                  <input id="ms-width-km" type="number" min="15" max="150" step="1" value="42" />
                </div>
                <div class="field">
                  <label for="ms-height-km">高さ (km)</label>
                  <input id="ms-height-km" type="number" min="10" max="100" step="1" value="26" />
                </div>
                <div class="field">
                  <label for="ms-stations">自動生成駅数</label>
                  <select id="ms-stations">
                    <option value="0">なし（手動敷設）</option>
                    <option value="8" selected>8駅（標準）</option>
                    <option value="16">16駅（郊外長大）</option>
                    <option value="24">24駅（都市近郊）</option>
                    <option value="30">30駅（大都市圏）</option>
                  </select>
                </div>
                <div class="field">
                  <label for="ms-timetable">初期ダイヤ</label>
                  <select id="ms-timetable">
                    <option value="none">なし（手動作成）</option>
                    <option value="standard" selected>標準ダイヤ</option>
                    <option value="urban-dense">都市部高頻度（日中8分）</option>
                  </select>
                </div>
              </div>
              <label class="tool-label"><input type="checkbox" id="ms-quad-track" /> 都心区間を複々線化</label>
              <div class="btn-row" style="justify-content:flex-end;margin-top:4px">
                <button type="button" id="btn-cancel-map-setup">キャンセル</button>
                <button type="submit" class="primary">この条件で生成</button>
              </div>
            </form>
          </div>
        </div>

        <div id="report-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="report-modal-title">
          <div class="modal-dialog" style="max-width:540px">
            <div class="modal-header">
              <h2 id="report-modal-title">運行評価レポート</h2>
              <button type="button" id="btn-close-report" aria-label="閉じる">閉じる</button>
            </div>
            <div id="report-modal-body" class="modal-body"></div>
          </div>
        </div>

        <input id="tnet-file-input" type="file" accept=".tnet,.json,application/json,application/octet-stream" class="sr-only" />
        <input id="oud-file-input" type="file" accept=".oud,.oud2,.txt,text/plain" class="sr-only" />
        <footer class="footer-note">
          スジミア（Sujimia）— 広域連続需要（42.0×26.25km）・物理配線・自由信号・経路指定シミュレーター
        </footer>
      </div>
    `;

    // 工具バーイベント
    this.viewElements.clear();
    for (const v of ["map", "diagram", "timetable", "dispatch", "track"] as WorkspaceView[]) {
      this.getViewEl(v);
    }
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.tool = btn.dataset.tool as CanvasTool;
        this.syncToolStrip();
      });
    });

    const bindStepper = (
      decSel: string,
      inpSel: string,
      incSel: string,
      min: number,
      max: number,
      onChange: (val: number) => void,
    ) => {
      const inp = this.root.querySelector(inpSel) as HTMLInputElement;
      const clamp = (v: number) => Math.max(min, Math.min(max, Math.round(v)));
      this.root.querySelector(decSel)?.addEventListener("click", () => {
        const next = clamp(Number(inp.value) - 1);
        inp.value = String(next);
        onChange(next);
      });
      this.root.querySelector(incSel)?.addEventListener("click", () => {
        const next = clamp(Number(inp.value) + 1);
        inp.value = String(next);
        onChange(next);
      });
      inp.addEventListener("change", () => {
        const next = clamp(Number(inp.value) || min);
        inp.value = String(next);
        onChange(next);
      });
    };

    bindStepper("#btn-tr-dec", "#inp-build-tracks", "#btn-tr-inc", 1, 12, (v) => {
      this.buildTrackCount = v;
      this.canvasRenderer?.updateOptions({ buildTrackCount: v });
    });
    bindStepper("#btn-st-dec", "#inp-build-station-tracks", "#btn-st-inc", 1, 12, (v) => {
      this.buildStationTrackCount = v;
      this.canvasRenderer?.updateOptions({ buildStationTrackCount: v });
    });
    bindStepper("#btn-dp-dec", "#inp-build-depot-cap", "#btn-dp-inc", 1, 16, (v) => {
      this.buildDepotCapacity = v;
      this.canvasRenderer?.updateOptions({ buildDepotCapacity: v });
    });

    this.root.querySelector("#sel-station-arr")?.addEventListener("change", (e) => {
      this.buildStationArrangement = (e.target as HTMLSelectElement).value as "island" | "side" | "none";
      this.canvasRenderer?.updateOptions({ buildStationArrangement: this.buildStationArrangement });
    });
    this.root.querySelector("#sel-signal-dir")?.addEventListener("change", (e) => {
      this.buildSignalDirection = (e.target as HTMLSelectElement).value as "forward" | "backward" | "both";
      const backChk = this.root.querySelector("#chk-signal-back-entry") as HTMLInputElement | null;
      if (backChk) {
        backChk.disabled = this.buildSignalDirection === "both";
        if (this.buildSignalDirection === "both") {
          backChk.checked = false;
          this.buildSignalBackEntry = false;
        }
      }
      this.canvasRenderer?.updateOptions({ buildSignalDirection: this.buildSignalDirection });
    });
    this.root.querySelector("#chk-signal-back-entry")?.addEventListener("change", (e) => {
      this.buildSignalBackEntry = (e.target as HTMLInputElement).checked;
    });
    this.root.querySelector("#sel-signal-preset")?.addEventListener("change", (e) => {
      this.buildSignalPreset = (e.target as HTMLSelectElement).value as SignalAspectPreset;
    });
    this.root.querySelector("#sel-demand-edit-mode")?.addEventListener("change", (e) => {
      this.demandEditMode = (e.target as HTMLSelectElement).value as "add-nucleus" | "remove-nucleus" | "river" | "hill";
    });
    this.root.querySelector("#sel-demand-nucleus-kind")?.addEventListener("change", (e) => {
      this.demandNucleusKind = (e.target as HTMLSelectElement).value as "cbd" | "city" | "suburb" | "port" | "resort";
    });
    this.root.querySelector("#inp-demand-nucleus-name")?.addEventListener("input", (e) => {
      this.demandNucleusName = (e.target as HTMLInputElement).value;
    });

    this.root.querySelector("#chk-demand")?.addEventListener("change", (e) => {
      this.showDemand = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showDemand: this.showDemand });
      this.saveUiPrefs();
      this.renderCanvas();
    });
    this.root.querySelector("#chk-signals")?.addEventListener("change", (e) => {
      this.showSignals = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showSignals: this.showSignals });
      this.saveUiPrefs();
      this.renderCanvas();
    });
    this.root.querySelector("#chk-guides")?.addEventListener("change", (e) => {
      this.showCurvatureGuides = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showCurvatureGuides: this.showCurvatureGuides });
      this.saveUiPrefs();
      this.renderCanvas();
    });
    this.root.querySelector("#chk-blocks")?.addEventListener("change", (e) => {
      this.showBlockMarkers = (e.target as HTMLInputElement).checked;
      this.canvasRenderer?.updateOptions({ showBlockMarkers: this.showBlockMarkers });
      this.saveUiPrefs();
      this.renderCanvas();
    });
    this.root.querySelector("#sel-select-filter")?.addEventListener("change", (e) => {
      this.selectFilter = (e.target as HTMLSelectElement).value as SelectTargetFilter;
      this.tool = "select";
      this.canvasRenderer?.updateOptions({ selectFilter: this.selectFilter, tool: "select" });
      this.saveUiPrefs();
      this.syncToolStrip();
      if (this.isViewVisible("track")) {
        this.renderTrackEditorPane();
        this.dirtyPanels.track = false;
      } else {
        this.markPanelsDirty(["track"]);
      }
      this.renderCanvas();
      if (this.selectFilter === "non-track") {
        this.setBanner("選択対象を「線路以外」にしました。分岐点ドラッグを含む一切の路線形状編集がロックされます。", "info");
      }
    });
    const labelPrefixes: Record<keyof MapLabelSettings, { short: string; full: string }> = {
      station: { short: "駅名", full: "駅名・地名" },
      train: { short: "列車", full: "列車情報" },
      signal: { short: "信号", full: "信号現示文字" },
      track: { short: "線路", full: "線路・曲線情報" },
    };
    this.root.querySelectorAll<HTMLButtonElement>("[data-label-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.labelKey as keyof MapLabelSettings;
        const next = this.labelSettings[key] === "always" ? "selected" : "always";
        this.labelSettings = { ...this.labelSettings, [key]: next };
        const meta = labelPrefixes[key];
        const isAlways = next === "always";
        btn.textContent = `${meta.short}:${isAlways ? "表示" : "選択時"}`;
        btn.classList.toggle("active", isAlways);
        btn.setAttribute("aria-pressed", String(isAlways));
        btn.title = `${meta.full}の表示切替（クリックで「${isAlways ? "選択時のみ" : "表示"}」へ）`;
        this.canvasRenderer?.updateOptions({ labelSettings: { ...this.labelSettings } });
        this.saveUiPrefs();
        this.renderCanvas();
      });
    });
    this.root.querySelector("#btn-zoom-in")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(1.22));
    this.root.querySelector("#btn-zoom-out")?.addEventListener("click", () => this.canvasRenderer?.zoomBy(0.82));
    this.root.querySelector("#btn-zoom-reset")?.addEventListener("click", () => this.canvasRenderer?.resetView());

    // 主ペインのビュー切替・主副入替
    this.root.querySelectorAll<HTMLButtonElement>("[data-primary-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setPrimaryView(btn.dataset.primaryView as WorkspaceView);
      });
    });
    this.root.querySelector("#btn-swap-panes")?.addEventListener("click", () => {
      this.swapPanes();
    });
    this.root.querySelector("#btn-popout-primary")?.addEventListener("click", () => {
      void this.openPopoutForView(this.primaryView, "popup");
    });
    this.root.querySelector("#btn-pip-primary")?.addEventListener("click", () => {
      void this.openPopoutForView(this.primaryView, "pip");
    });
    this.root.querySelector("#btn-popout-secondary")?.addEventListener("click", () => {
      void this.openPopoutForView(this.secondaryView, "popup");
    });
    this.root.querySelector("#btn-pip-secondary")?.addEventListener("click", () => {
      void this.openPopoutForView(this.secondaryView, "pip");
    });

    // マップ設定モーダル
    const msPreset = this.root.querySelector("#ms-size-preset") as HTMLSelectElement | null;
    const msW = this.root.querySelector("#ms-width-km") as HTMLInputElement | null;
    const msH = this.root.querySelector("#ms-height-km") as HTMLInputElement | null;
    msPreset?.addEventListener("change", () => {
      if (!msW || !msH) return;
      if (msPreset.value === "42x26") { msW.value = "42"; msH.value = "26"; }
      else if (msPreset.value === "70x44") { msW.value = "70"; msH.value = "44"; }
      else if (msPreset.value === "100x62") { msW.value = "100"; msH.value = "62"; }
    });
    this.root.querySelector("#btn-close-map-setup")?.addEventListener("click", () => this.toggleMapSetupModal(false));
    this.root.querySelector("#btn-cancel-map-setup")?.addEventListener("click", () => this.toggleMapSetupModal(false));
    this.root.querySelector("#map-setup-modal")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this.toggleMapSetupModal(false);
    });
    this.root.querySelector("#form-map-setup")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const widthKm = Math.round(Math.max(15, Math.min(150, Number(msW?.value || 42))));
      const heightKm = Math.round(Math.max(10, Math.min(100, Number(msH?.value || 26))));
      const mode = (this.root.querySelector("#ms-mode") as HTMLSelectElement).value as "random" | "custom" | "blank";
      const stationCount = Number((this.root.querySelector("#ms-stations") as HTMLSelectElement).value);
      const ttMode = (this.root.querySelector("#ms-timetable") as HTMLSelectElement).value as "none" | "standard" | "urban-dense";
      const quadTrack = (this.root.querySelector("#ms-quad-track") as HTMLInputElement).checked;
      const seed = Math.floor(Date.now() % 100000000);

      this.pushUndoSnapshot("条件指定マップ生成");
      if (mode === "blank") {
        this.demandMap = createBlankDemandMap(widthKm * 1000, heightKm * 1000, "カスタム地域");
      } else {
        const mainTownCount = Math.max(8, Math.min(30, stationCount || 8));
        const branchTownCount = Math.max(6, Math.min(12, Math.round(mainTownCount * 0.4)));
        this.demandMap = generateProceduralDemandMap(seed, {
          widthMeters: widthKm * 1000,
          heightMeters: heightKm * 1000,
          mainTownCount,
          branchTownCount,
        });
      }

      if (stationCount <= 0) {
        this.trackGraph = { nodes: [], edges: [], crossovers: [], stationGroups: [], platforms: [], signals: [] };
        this.timetable = { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] };
      } else if (stationCount <= 8 && !quadTrack) {
        this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
        if (ttMode === "none") {
          this.timetable = { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] };
        } else if (ttMode === "urban-dense") {
          this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph, {
            density: "urban-dense",
            daytimeHeadwayMin: 8,
          });
        } else {
          this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
        }
      } else {
        this.trackGraph = autoGenerateTrackNetwork(this.demandMap, {
          stationCount,
          includeQuadTrackCore: quadTrack,
        });
        if (ttMode === "none") {
          this.timetable = { startSec: 3 * 3600, endSec: 26 * 3600, trains: [] };
        } else {
          this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph, {
            density: ttMode === "urban-dense" ? "urban-dense" : "standard",
            daytimeHeadwayMin: ttMode === "urban-dense" ? 8 : 10,
          });
        }
      }
      this.resetUiDraftsForNewDocument();
      this.selectDefaults();
      this.canvasRenderer?.fitToDemand(this.demandMap);
      this.simSnapshots = [];
      this.resetSimulation();
      this.toggleMapSetupModal(false);
      this.setBanner(`新規マップ（${widthKm}×${heightKm}km / 駅${stationCount} / ${ttMode}）を生成しました。`, "ok");
    });

    // 運行評価レポートモーダル
    this.root.querySelector("#btn-close-report")?.addEventListener("click", () => this.toggleReportModal(false));
    this.root.querySelector("#report-modal")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this.toggleReportModal(false);
    });

    // OuDia .oud/.oud2 インポート
    const oudFileInput = this.root.querySelector("#oud-file-input") as HTMLInputElement;
    oudFileInput.addEventListener("change", async () => {
      const file = oudFileInput.files?.[0];
      oudFileInput.value = "";
      if (!file) return;
      const text = await file.text();
      const res = parseOudiaText(text, this.trackGraph, this.timetable);
      if (!res.ok) {
        this.setBanner(`OuDia読込失敗: ${res.error}`, "danger");
        return;
      }
      if (res.importedCount === 0) {
        this.setBanner(`OuDia読込: 取り込める列車がありませんでした（${res.warnings[0] ?? ""}）。`, "warn");
        return;
      }
      this.pushUndoSnapshot(`.oud読込（${file.name}）`);
      this.timetable = res.timetable;
      this.resetSimulation();
      this.setBanner(
        `.oud読込完了: ${res.importedCount}本追加${res.warnings.length > 0 ? `（警告${res.warnings.length}件）` : ""}。`,
        res.warnings.length > 0 ? "warn" : "ok",
      );
    });

    // ショートカット一覧モーダル
    this.root.querySelector("#btn-close-shortcuts")?.addEventListener("click", () => {
      this.toggleShortcutsModal(false);
    });
    this.root.querySelector("#shortcuts-modal")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) this.toggleShortcutsModal(false);
    });

    // ペインリサイザー（左右/上下 自動切替）
    const applySecondaryPct = (pct: number) => {
      const minP = this.layoutMode === "horizontal" ? 20 : 16;
      const maxP = this.layoutMode === "horizontal" ? 80 : 84;
      this.bottomPanePct = Math.max(minP, Math.min(maxP, Math.round(pct)));
      this.applyPaneBasis();
      if (this.isViewVisible("map")) this.renderCanvas();
    };
    const resizer = this.root.querySelector("#pane-resizer") as HTMLElement | null;
    if (resizer) {
      let resizing = false;
      resizer.addEventListener("pointerdown", (e) => {
        if (this.layoutMode === "single") return;
        resizing = true;
        resizer.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      resizer.addEventListener("pointermove", (e) => {
        if (!resizing) return;
        const ws = this.root.querySelector(".workspace") as HTMLElement | null;
        if (!ws) return;
        const rect = ws.getBoundingClientRect();
        this.bottomCollapsed = false;
        this.root.querySelector("#bottom-pane")?.classList.remove("collapsed");
        if (this.layoutMode === "horizontal") {
          if (rect.width <= 0) return;
          applySecondaryPct(((rect.right - e.clientX) / rect.width) * 100);
        } else {
          if (rect.height <= 0) return;
          applySecondaryPct(((rect.bottom - e.clientY) / rect.height) * 100);
        }
      });
      const stopResize = () => {
        if (!resizing) return;
        resizing = false;
        this.saveUiPrefs();
      };
      resizer.addEventListener("pointerup", stopResize);
      resizer.addEventListener("pointercancel", stopResize);
    }

    this.root.querySelector("#btn-expand-bottom")?.addEventListener("click", () => {
      this.setBottomCollapsed(false);
      if (this.layoutMode === "horizontal") {
        applySecondaryPct(this.bottomPanePct >= 56 ? 44 : 66);
      } else {
        applySecondaryPct(this.bottomPanePct >= 60 ? 38 : 74);
      }
      this.saveUiPrefs();
    });

    // 副ペインタブ（DOM を破棄せず配置移動のみ行い、入力状態を完全保持）
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setSecondaryView(btn.dataset.bottomTab as WorkspaceView);
      });
    });

    this.root.querySelector("#btn-toggle-bottom")?.addEventListener("click", () => {
      this.setBottomCollapsed(!this.bottomCollapsed);
    });

    // モバイルタブ
    this.root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.mobileTab = btn.dataset.mobileTab as MobileTab;
        this.syncMobilePaneVisibility();
      });
    });

    // トラブル発生
    this.root.querySelector("#sel-incident-type")?.addEventListener("change", (e) => {
      this.selectedIncidentChoice = (e.target as HTMLSelectElement).value as "RANDOM" | IncidentType;
    });
    this.root.querySelector("#btn-trigger-incident")?.addEventListener("click", () => {
      if (!this.simState) return;
      this.captureSimSnapshot("支障発生前");
      const forced = this.selectedIncidentChoice === "RANDOM" ? undefined : this.selectedIncidentChoice;
      const seedVal = this.incidentSeedInput.trim();
      const seedOverride = seedVal && Number.isFinite(Number(seedVal)) ? Number(seedVal) : undefined;
      this.simState = triggerRandomIncident(this.simState, this.trackGraph, forced, seedOverride);
      const last = this.simState.incidents[this.simState.incidents.length - 1];
      this.bottomTab = "dispatch";
      this.setSecondaryView("dispatch");
      this.markPanelsDirty(["dispatch"]);
      if (window.innerWidth < 960) {
        this.mobileTab = "dispatch";
        this.syncMobilePaneVisibility();
      }
      this.setBanner(`支障発生: ${last.title} — ${last.description}`, "danger");
      this.renderAll();
    });

    // .tnet インポート
    const fileInput = this.root.querySelector("#tnet-file-input") as HTMLInputElement;
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = await parseTnet(buf);
      if (!parsed.ok) {
        this.setBanner(`インポート失敗（既存路線は保持）: ${parsed.error}`, "danger");
        return;
      }
      this.pushUndoSnapshot(`.tnet 読込（${parsed.document.name}）`);
      this.applyLoadedDocument(parsed.document);
      this.setBanner(`.tnet 読込完了（形式: ${parsed.formatDetected} / ${parsed.document.name}）。`, "ok");
    });

    window.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

      // Undo / Redo（Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z）
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === "z" || e.key === "Z") {
          e.preventDefault();
          if (e.shiftKey) this.redo();
          else this.undo();
        } else if (e.key === "y" || e.key === "Y") {
          e.preventDefault();
          this.redo();
        }
        return;
      }
      if (e.altKey) return;

      if (e.key === " ") {
        e.preventDefault();
        this.togglePlay();
      } else if (e.key === "?") {
        e.preventDefault();
        this.toggleShortcutsModal();
      } else if (e.key === "Escape") {
        if (this.shortcutsModalOpen) {
          this.toggleShortcutsModal(false);
          return;
        }
        if (this.mapSetupModalOpen) {
          this.toggleMapSetupModal(false);
          return;
        }
        if (this.reportModalOpen) {
          this.toggleReportModal(false);
          return;
        }
        const wasPickWp = this.tool === "pick-waypoint";
        this.tool = "select";
        this.syncToolStrip();
        this.canvasRenderer?.cancelBuildChain();
        if (wasPickWp) {
          this.markPanelsDirty(["timetable"]);
          if (this.isViewVisible("timetable")) this.renderTimetablePane();
        }
      } else if (e.key === "w" || e.key === "W") {
        this.canvasRenderer?.panBy(0, 70);
      } else if (e.key === "s" || e.key === "S") {
        this.canvasRenderer?.panBy(0, -70);
      } else if (e.key === "a" || e.key === "A") {
        this.canvasRenderer?.panBy(70, 0);
      } else if (e.key === "d" || e.key === "D") {
        this.canvasRenderer?.panBy(-70, 0);
      }
    });

    window.addEventListener("resize", () => this.renderCanvas());
  }

  private syncToolStrip() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === this.tool);
    });
    this.root.querySelectorAll<HTMLElement>("[data-tool-opts]").forEach((el) => {
      el.classList.toggle("hidden", el.dataset.toolOpts !== this.tool);
    });
    const sf = this.root.querySelector("#sel-select-filter") as HTMLSelectElement | null;
    if (sf && sf.value !== this.selectFilter) {
      sf.value = this.selectFilter;
    }
    this.canvasRenderer?.updateOptions({
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelSettings: { ...this.labelSettings },
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
    });
    const hint = this.root.querySelector("#canvas-hint");
    if (hint) {
      const panNote = "右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動";
      const hints: Record<CanvasTool, string> = {
        select: `選択モード: 対象フィルタで絞り込み可能 / ${panNote}`,
        "build-track": `線路敷設（1〜12本）: 接続で自動渡り線 / 短い右クリック・Escで中断 / ${panNote}`,
        "place-station": `駅設置: 任意位置をクリックして実番線・ホーム生成 / ${panNote}`,
        "place-depot": `車庫設置: 任意位置をクリックして梯子分岐・留置線生成 / ${panNote}`,
        "place-signal": `信号設置: 線路エッジ上をクリック（双方向は両半円表示） / ${panNote}`,
        "place-stop-marker": `停止目標: 線路上をクリックして先頭車両の停止位置目標を設置（入換・折返し・スイッチバック用） / ${panNote}`,
        "pick-waypoint": `経由地選択: 駅・信号・線路をクリック / Escで終了 / ${panNote}`,
        "edit-demand": `需要編集: 地図をクリックして都市核配置・河川/丘陵ペイント・削除 / ${panNote}`,
        delete: `削除: 対象をクリック / ${panNote}`,
      };
      hint.textContent = hints[this.tool];
    }
  }

  private syncBottomTabs() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.bottomTab === this.secondaryView);
    });
  }

  private syncMobilePaneVisibility() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.mobileTab === this.mobileTab);
    });
    const mapPane = this.root.querySelector("#map-pane")!;
    const bottomPane = this.root.querySelector("#bottom-pane")!;
    mapPane.classList.toggle("mobile-visible", this.mobileTab === "map");
    bottomPane.classList.toggle("mobile-visible", this.mobileTab !== "map");
    if (this.mobileTab === "map") {
      if (this.primaryView !== "map") {
        this.primaryView = "map";
        this.syncWorkspaceLayout();
      }
      this.renderCanvas();
    } else {
      this.secondaryView = this.mobileTab;
      this.bottomTab = this.mobileTab;
      this.setBottomCollapsed(false);
      this.syncWorkspaceLayout();
      this.invalidateAnalysisCache();
      this.renderBottomPane();
    }
  }

  private initCanvas() {
    const canvas = this.root.querySelector("#track-canvas") as HTMLCanvasElement;
    this.canvasRenderer = new MapCanvasRenderer(canvas, {
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelSettings: { ...this.labelSettings },
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      showSignals: this.showSignals,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedSignalId: this.selectedSignalId,
      selectedTrainId: this.selectedTrainId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: [],
      highlightedWaypoints: [],
      onSelectEdge: (edgeId) => {
        this.selectedEdgeId = edgeId;
        this.markPanelsDirty(["track"]);
        this.renderCanvas();
        if (this.bottomTab === "track") {
          this.renderTrackEditorPane();
          this.dirtyPanels.track = false;
        }
      },
      onSelectNode: (nodeId) => {
        this.selectedNodeId = nodeId;
        const n = this.trackGraph.nodes.find((nd) => nd.id === nodeId);
        if (n?.stationGroupId) this.selectedStationGroupId = n.stationGroupId;
        else if (n?.depotGroupId) this.selectedStationGroupId = n.depotGroupId;
        else if (n && (n.kind === "station" || n.kind === "depot")) this.selectedStationGroupId = n.id;
        this.markPanelsDirty(["track"]);
        this.renderCanvas();
        if (this.bottomTab === "track") {
          this.renderTrackEditorPane();
          this.dirtyPanels.track = false;
        }
      },
      onSelectSignal: (signalId) => {
        this.selectedSignalId = signalId;
        this.markPanelsDirty(["track"]);
        const sig = this.trackGraph.signals?.find((s) => s.id === signalId);
        // 別のタブで作業中の場合は勝手にタブを奪わない（対象フィルタ=信号 or 配線タブ表示時のみ切替）
        if (this.selectFilter === "signal" || this.bottomTab === "track") {
          this.bottomTab = "track";
          this.setBottomCollapsed(false);
          this.syncBottomTabs();
          this.renderTrackEditorPane();
          this.dirtyPanels.track = false;
        } else if (sig) {
          this.setBanner(`信号機「${sig.name}」を選択しました（「配線・設備」タブで設定編集できます）。`, "info");
        }
        this.renderCanvas();
      },
      onSelectTrain: (trainId) => {
        this.selectedTrainId = trainId;
        this.dispatchHoldStopIdx = null;
        this.dispatchTurnbackStopIdx = null;
        this.renderCanvas();
        this.refreshSelectedHighlightOnly();
        if (this.isViewVisible("dispatch")) {
          this.renderDispatchPane();
          this.dirtyPanels.dispatch = false;
        } else {
          this.markPanelsDirty(["dispatch"]);
        }
        this.scrollDiagramToTrain(trainId);
        this.scrollDispatchToTrain(trainId);
      },
      onMoveControlPoint: (edgeId, which, worldPos) => {
        this.updateEdgeControlPoint(edgeId, which, worldPos);
      },
      onMoveNode: (nodeId, worldPos) => {
        this.moveNodeAndEndpoints(nodeId, worldPos);
      },
      onBuildTrackSegment: (ev) => this.handleBuildTrackSegment(ev),
      onPlaceStation: (pt, snap) => this.handlePlaceStation(pt, snap),
      onPlaceDepot: (pt, snap) => this.handlePlaceDepot(pt, snap),
      onPlaceSignal: (edgeId, t, dir) => this.handlePlaceSignal(edgeId, t, dir),
      onPlaceStopMarker: (edgeId, t) => this.handlePlaceStopMarker(edgeId, t),
      onPickWaypoint: (wp) => this.handlePickWaypoint(wp),
      onEditDemandClick: (pt) => this.handleEditDemandClick(pt),
      onDeleteTarget: (kind, id) => this.handleDeleteTarget(kind, id),
    });
  }

  private handleBuildTrackSegment(ev: BuildTrackEvent) {
    this.pushUndoSnapshot("線路敷設");
    let graph = this.trackGraph;
    let startNodeId: string | undefined;
    const startIsExisting = Boolean(ev.startSnap);
    const endIsExisting = Boolean(ev.endSnap);

    if (ev.startSnap?.kind === "node" && ev.startSnap.nodeId) {
      startNodeId = ev.startSnap.nodeId;
    } else if (ev.startSnap?.kind === "edge" && ev.startSnap.edgeId && ev.startSnap.t !== undefined) {
      const jId = `n-jct-${this.seqCounter++}`;
      graph = splitEdgeAtPoint(graph, ev.startSnap.edgeId, ev.startSnap.t, {
        id: jId,
        name: `分岐${this.seqCounter}`,
        kind: "junction",
        position: ev.startPoint,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: Number((ev.startPoint.x / 1000).toFixed(2)),
      });
      startNodeId = jId;
    }

    let endNodeId: string | undefined;
    if (ev.endSnap?.kind === "node" && ev.endSnap.nodeId) {
      endNodeId = ev.endSnap.nodeId;
    } else if (ev.endSnap?.kind === "edge" && ev.endSnap.edgeId && ev.endSnap.t !== undefined) {
      const jId = `n-jct-${this.seqCounter++}`;
      graph = splitEdgeAtPoint(graph, ev.endSnap.edgeId, ev.endSnap.t, {
        id: jId,
        name: `合流${this.seqCounter}`,
        kind: "junction",
        position: ev.endPoint,
        tracks: 1,
        hasPassingSiding: false,
        canTurnback: false,
        km: Number((ev.endPoint.x / 1000).toFixed(2)),
      });
      endNodeId = jId;
    }

    if (startNodeId && endNodeId && startNodeId === endNodeId) return null;

    const bundle = buildParallelTrackBundle(graph, {
      idPrefix: `e-${Date.now().toString(36)}-${this.seqCounter++}`,
      startPoint: ev.startPoint,
      startTangent: ev.startTangent,
      endPoint: ev.endPoint,
      endTangent: ev.endTangent,
      count: ev.tracks,
      startNodeId,
      endNodeId,
      startIsExistingTrack: startIsExisting,
      endIsExistingTrack: endIsExisting,
    });

    this.trackGraph = bundle.graph;
    this.selectedEdgeId = bundle.createdEdgeIds[0] ?? null;
    this.invalidateAnalysisCache();
    this.markPanelsDirty();
    this.saveLocalDraft();
    this.renderAll();

    const rTxt =
      Number.isFinite(bundle.minRadiusM) && bundle.minRadiusM < 20000
        ? `R=${Math.round(bundle.minRadiusM)}m`
        : "直線";
    if (bundle.isAutoCrossover) {
      this.setBanner(
        `隣接線路を接続し、渡り線（#${bundle.estimatedTurnout} 推定 / ${rTxt}）を自動形成しました。`,
        bundle.minRadiusM < 160 ? "warn" : "ok",
      );
    } else {
      this.setBanner(
        `${trackCountLabel(ev.tracks)}（物理${ev.tracks}本）を敷設しました（最小${rTxt}）。`,
        bundle.minRadiusM < 160 ? "warn" : "ok",
      );
    }

    return {
      lastNodeId: bundle.lastNodeIds[0] ?? "",
      endPoint: ev.endPoint,
      endTangent: bundle.endTangent,
    };
  }

  private handlePlaceStation(point: Point2D, snap: SnapTarget | null) {
    this.pushUndoSnapshot("駅設置");
    const existingGroups = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "station").length;
    const id = `st-${Date.now().toString(36)}-${this.seqCounter++}`;
    const name = `新駅${existingGroups + 1}`;
    let angle = 0;
    let graph = this.trackGraph;

    if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
      angle = Math.atan2(snap.tangent.y, snap.tangent.x);
      if (angle > Math.PI / 2) angle -= Math.PI;
      if (angle < -Math.PI / 2) angle += Math.PI;
    }

    const built = buildStationTopology(graph, {
      id,
      name,
      position: point,
      orientationRad: angle,
      trackCount: this.buildStationTrackCount,
      arrangement: this.buildStationArrangement,
    });
    graph = built.graph;

    // 既存エッジ上にスナップした場合、分割して西/東スロートを実接続
    if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
      const targetEdge = this.trackGraph.edges.find((e) => e.id === snap.edgeId);
      if (targetEdge) {
        const fromId = targetEdge.fromNodeId;
        const toId = targetEdge.toNodeId;
        const fromNode = graph.nodes.find((n) => n.id === fromId);
        const toNode = graph.nodes.find((n) => n.id === toId);
        if (fromNode && toNode) {
          graph = { ...graph, edges: graph.edges.filter((e) => e.id !== targetEdge.id) };
          for (let i = 0; i < built.westNodes.length; i++) {
            const wNode = built.westNodes[i];
            const eNode = built.eastNodes[i];
            graph = {
              ...graph,
              edges: [
                ...graph.edges,
                makeScurveEdge(`${id}-lw-${i + 1}`, fromId, wNode.id, fromNode.position, wNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
                makeScurveEdge(`${id}-le-${i + 1}`, eNode.id, toId, eNode.position, toNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
              ],
            };
          }
        }
      }
    }

    this.trackGraph = graph;
    this.selectedStationGroupId = id;
    this.selectedNodeId = built.centerNodes[0]?.id ?? null;
    this.resetSimulation();
    this.setBanner(`駅「${name}（${this.buildStationTrackCount}線・実番線配線）」を設置しました。`, "ok");
  }

  private handlePlaceDepot(point: Point2D, snap: SnapTarget | null) {
    this.pushUndoSnapshot("車庫設置");
    const existingCount = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "depot").length;
    const id = `depot-${Date.now().toString(36)}-${this.seqCounter++}`;
    const name = `車庫${existingCount + 1}`;
    const built = buildDepotTopology(this.trackGraph, {
      id,
      name,
      entryPosition: point,
      orientationRad: 0,
      stablingCapacity: this.buildDepotCapacity,
    });
    let graph = built.graph;

    if (snap?.kind === "node" && snap.nodeId) {
      const target = graph.nodes.find((n) => n.id === snap.nodeId);
      if (target) {
        graph = {
          ...graph,
          edges: [
            ...graph.edges,
            makeScurveEdge(`${id}-lead`, target.id, built.entryNode.id, target.position, built.entryNode.position, 0, "depot_lead", 10, 45),
          ],
        };
      }
    }

    this.trackGraph = graph;
    this.selectedStationGroupId = id;
    this.selectedNodeId = built.stablingNodes[0]?.id ?? null;
    this.resetSimulation();
    this.setBanner(`車庫「${name}（実留置${this.buildDepotCapacity}線・梯子分岐）」を設置しました。`, "ok");
  }

  private handlePlaceStopMarker(edgeId: string, t: number) {
    this.pushUndoSnapshot("停止目標設置");
    const placed = placeStopMarkerOnEdge(this.trackGraph, edgeId, t);
    if (!placed) {
      this.setBanner("停止目標を設置できる線路エッジが見つかりません。", "warn");
      return;
    }
    this.trackGraph = placed.graph;
    this.selectedNodeId = placed.node.id;
    this.selectedEdgeId = null;
    this.selectedSignalId = null;
    this.resetSimulation();
    this.setBanner(`停止目標「${placed.node.name}」を設置しました（入換・折返し経由地として利用可能）。`, "ok");
  }

  private handlePlaceSignal(edgeId: string, t: number, dir: "forward" | "backward" | "both") {
    this.pushUndoSnapshot("信号設置");
    const signals = [...(this.trackGraph.signals ?? [])];
    const preset = this.buildSignalPreset;
    const allowBackEntry = dir === "both" ? false : this.buildSignalBackEntry;
    const added: TrackSignal[] = [];

    if (dir === "forward" || dir === "both") {
      const s: TrackSignal = {
        id: `sig-${Date.now().toString(36)}-${this.seqCounter++}`,
        name: `S${signals.length + added.length + 1}`,
        edgeId,
        t: Number(t.toFixed(2)),
        direction: "forward",
        allowBackEntry,
        aspectConfig: createSignalAspectConfig(preset),
      };
      added.push(s);
    }
    if (dir === "backward" || dir === "both") {
      const s: TrackSignal = {
        id: `sig-${Date.now().toString(36)}-${this.seqCounter++}`,
        name: `S${signals.length + added.length + 1}`,
        edgeId,
        t: Number(t.toFixed(2)),
        direction: "backward",
        allowBackEntry,
        aspectConfig: createSignalAspectConfig(preset),
      };
      added.push(s);
    }

    this.trackGraph = {
      ...this.trackGraph,
      signals: [...signals, ...added],
    };
    this.selectedSignalId = added[0]?.id ?? null;
    this.resetSimulation();
    if (this.bottomTab === "track") {
      this.renderTrackEditorPane();
      this.dirtyPanels.track = false;
    }
    this.setBanner(
      `信号機「${added.map((a) => a.name).join("・")}」を設置しました（${preset}）。配線・設備タブで現示・制限速度を自由に変更できます。`,
      "ok",
    );
  }

  private handlePickWaypoint(wpRaw: Omit<RouteWaypoint, "id">) {
    const tr = this.timetable.trains.find((t) => t.id === this.selectedTrainId);
    if (!tr) {
      this.setBanner("経由地を追加する対象列車を「時刻表・運用」タブで選択してください。", "warn");
      return;
    }
    this.pushUndoSnapshot("経由地追加");
    const wp: RouteWaypoint = { ...wpRaw, id: `wp-${Date.now().toString(36)}-${this.seqCounter++}` };
    const nextWps = [...(tr.waypoints ?? []), wp];
    this.timetable = updateTrainWaypoints(this.timetable, tr.id, nextWps);
    this.resetSimulation();
    this.setBanner(`列車 ${tr.number} の経由地に「${wp.label}」を追加しました。`, "ok");
  }

  private handleDeleteGroup(groupId: string) {
    const res = deleteStationOrDepotGroup(this.trackGraph, groupId);
    if (!res) return;
    const kindLbl = res.kind === "depot" ? "車庫" : "駅";
    this.pushUndoSnapshot(`${kindLbl}「${res.removedName}」全体を削除`);
    this.trackGraph = res.graph;
    this.groupDraftById.delete(groupId);
    this.edgeDraftById.clear();
    this.signalDraftById.clear();
    if (this.selectedStationGroupId === groupId) {
      this.selectedStationGroupId = getStationDisplayGroups(this.trackGraph)[0]?.id ?? null;
    }
    if (this.selectedEdgeId && !this.trackGraph.edges.some((e) => e.id === this.selectedEdgeId)) {
      this.selectedEdgeId = this.trackGraph.edges[0]?.id ?? null;
    }
    if (this.selectedNodeId && !this.trackGraph.nodes.some((n) => n.id === this.selectedNodeId)) {
      this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
    }
    if (this.selectedSignalId && !(this.trackGraph.signals ?? []).some((s) => s.id === this.selectedSignalId)) {
      this.selectedSignalId = this.trackGraph.signals?.[0]?.id ?? null;
    }
    this.resetSimulation();
    this.setBanner(`${kindLbl}「${res.removedName}」全体を削除しました（元に戻すで復元可）。`, "info");
  }

  private handleDeleteTarget(kind: "edge" | "node" | "signal", id: string) {
    if (kind === "signal") {
      const sig = (this.trackGraph.signals ?? []).find((s) => s.id === id);
      const sigEdge = sig ? this.trackGraph.edges.find((e) => e.id === sig.edgeId) : undefined;
      if (sigEdge?.depotGroupId) {
        this.handleDeleteGroup(sigEdge.depotGroupId);
        return;
      }
      this.pushUndoSnapshot("信号削除");
      this.trackGraph = {
        ...this.trackGraph,
        signals: (this.trackGraph.signals ?? []).filter((s) => s.id !== id),
      };
      this.signalDraftById.delete(id);
      if (this.selectedSignalId === id) this.selectedSignalId = this.trackGraph.signals?.[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner(`信号機「${sig?.name ?? id}」を削除しました（元に戻すで復元可）。`, "info");
      return;
    }

    if (kind === "edge") {
      const edge = this.trackGraph.edges.find((e) => e.id === id);
      if (edge?.stationGroupId) {
        this.handleDeleteGroup(edge.stationGroupId);
        return;
      }
      if (edge?.depotGroupId) {
        this.handleDeleteGroup(edge.depotGroupId);
        return;
      }
      this.pushUndoSnapshot("線路削除");
      this.trackGraph = {
        ...this.trackGraph,
        edges: this.trackGraph.edges.filter((e) => e.id !== id),
        signals: (this.trackGraph.signals ?? []).filter((s) => s.edgeId !== id),
        crossovers: this.trackGraph.crossovers.filter((x) => x.edgeId !== id),
      };
      this.edgeDraftById.delete(id);
      if (this.selectedEdgeId === id) this.selectedEdgeId = this.trackGraph.edges[0]?.id ?? null;
      this.resetSimulation();
      return;
    }

    const node = this.trackGraph.nodes.find((n) => n.id === id);
    if (node?.kind === "stop_marker") {
      this.pushUndoSnapshot("停止目標削除");
      this.trackGraph = deleteStopMarkerNode(this.trackGraph, id);
      if (this.selectedNodeId === id) this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner(`停止目標「${node.name}」を削除し線路を復元しました。`, "info");
      return;
    }
    if (node?.stationGroupId) {
      this.handleDeleteGroup(node.stationGroupId);
      return;
    }
    if (node?.depotGroupId) {
      this.handleDeleteGroup(node.depotGroupId);
      return;
    }
    this.pushUndoSnapshot("ノード削除");
    const removedEdgeIds = new Set(
      this.trackGraph.edges.filter((e) => e.fromNodeId === id || e.toNodeId === id).map((e) => e.id),
    );
    this.trackGraph = {
      ...this.trackGraph,
      nodes: this.trackGraph.nodes.filter((n) => n.id !== id),
      edges: this.trackGraph.edges.filter((e) => !removedEdgeIds.has(e.id)),
      signals: (this.trackGraph.signals ?? []).filter((s) => !removedEdgeIds.has(s.edgeId)),
      crossovers: this.trackGraph.crossovers.filter(
        (x) => x.nodeId !== id && (!x.edgeId || !removedEdgeIds.has(x.edgeId)),
      ),
    };
    if (this.selectedNodeId === id) this.selectedNodeId = this.trackGraph.nodes[0]?.id ?? null;
    this.resetSimulation();
  }

  private isTrackEditingLocked(): boolean {
    return this.tool === "select" && this.selectFilter === "non-track";
  }

  private updateEdgeControlPoint(edgeId: string, which: "p1" | "p2", worldPos: Point2D) {
    if (this.isTrackEditingLocked()) return;
    this.trackGraph = {
      ...this.trackGraph,
      edges: this.trackGraph.edges.map((e) =>
        e.id === edgeId ? refreshEdgeGeometry({ ...e, [which]: worldPos }) : e,
      ),
    };
    const edDraft = this.edgeDraftById.get(edgeId);
    if (edDraft) {
      if (which === "p1") {
        edDraft.p1x = String(Math.round(worldPos.x));
        edDraft.p1y = String(Math.round(worldPos.y));
      } else {
        edDraft.p2x = String(Math.round(worldPos.x));
        edDraft.p2y = String(Math.round(worldPos.y));
      }
    }
    this.invalidateAnalysisCache();
    this.markPanelsDirty(["diagram", "timetable", "track"]);
    this.saveLocalDraft();
    this.renderCanvas();
    if (this.bottomTab === "track") {
      this.renderTrackEditorPane();
      this.dirtyPanels.track = false;
    }
  }

  private moveNodeAndEndpoints(nodeId: string, worldPos: Point2D) {
    if (this.isTrackEditingLocked()) return;
    const oldNode = this.trackGraph.nodes.find((n) => n.id === nodeId);
    if (!oldNode) return;
    const dx = worldPos.x - oldNode.position.x;
    const dy = worldPos.y - oldNode.position.y;

    let graph: TrackGraph = {
      ...this.trackGraph,
      nodes: this.trackGraph.nodes.map((n) => (n.id === nodeId ? { ...n, position: worldPos } : n)),
      edges: this.trackGraph.edges.map((e) => {
        let next = e;
        if (e.fromNodeId === nodeId) {
          next = { ...next, p0: worldPos, p1: { x: e.p1.x + dx, y: e.p1.y + dy } };
        }
        if (e.toNodeId === nodeId) {
          next = { ...next, p3: worldPos, p2: { x: e.p2.x + dx, y: e.p2.y + dy } };
        }
        return next === e ? e : refreshEdgeGeometry(next);
      }),
    };
    graph = {
      ...graph,
      nodes: graph.nodes.map((n) =>
        n.id === nodeId ? { ...n, orientationRad: computeNodeOrientation(graph, nodeId) } : n,
      ),
    };
    this.trackGraph = graph;
    this.invalidateAnalysisCache();
    this.markPanelsDirty(["diagram", "timetable", "track"]);
    this.saveLocalDraft();
    this.renderCanvas();
  }

  private applyLoadedDocument(doc: TnetDocument) {
    this.stopLoop();
    this.demandMap = doc.demandMap;
    this.trackGraph = doc.trackGraph;
    this.timetable = doc.timetable;
    this.resetUiDraftsForNewDocument();
    this.selectDefaults();
    this.invalidateAnalysisCache();
    this.markPanelsDirty();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.canvasRenderer?.fitToDemand(this.demandMap);
    this.saveLocalDraft();
    this.renderAll();
  }

  private renderAll() {
    this.renderTopbar();
    this.renderBanners();
    this.renderCanvas();
    this.renderBottomPane();
  }

  private getManualTrainSummary(sim: SimulationState | null): {
    manualTrains: SimulationState["trains"];
    manualRouteCount: number;
    nonBlockCount: number;
    total: number;
  } {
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

  private formatModeBadgeText(tr: SimulationState["trains"][number], nowSec: number): {
    mode: ManualDriveMode;
    text: string;
    cls: string;
  } {
    const mode = getTrainEffectiveManualMode(tr);
    if (mode === "non_block") {
      const sc = formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec);
      return { mode, text: `無閉塞 25k・${sc}`, cls: "danger" };
    }
    if (tr.manualReverse) {
      return { mode, text: "退行 25k", cls: "warn" };
    }
    if (mode === "manual_route") {
      const sc = formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec);
      return { mode, text: `手動進路・${sc}`, cls: "warn" };
    }
    return { mode: "auto", text: "AUTO", cls: "ok" };
  }

  private updateTopbarLiveValues() {
    const sim = this.simState;
    if (!sim) return;
    const clockEl = this.root.querySelector("#kpi-clock");
    if (clockEl) clockEl.textContent = formatClock(sim.timeSec);
    const onTimeEl = this.root.querySelector("#kpi-ontime");
    if (onTimeEl) onTimeEl.textContent = `${Math.round(sim.kpi.onTimeRate * 100)}%`;
    const delayEl = this.root.querySelector("#kpi-delay");
    if (delayEl) {
      delayEl.textContent = `${Math.round(sim.kpi.avgDelaySec / 60)}分${Math.round(sim.kpi.avgDelaySec % 60)}秒`;
    }
    const manBtn = this.root.querySelector("#btn-topbar-manual-count") as HTMLButtonElement | null;
    if (manBtn) {
      const ms = this.getManualTrainSummary(sim);
      manBtn.textContent =
        ms.total === 0
          ? "手動: 0本"
          : ms.nonBlockCount > 0
            ? `手動: ${ms.total}本（無閉塞 ${ms.nonBlockCount}）`
            : `手動: ${ms.total}本`;
      manBtn.classList.toggle("is-danger", ms.nonBlockCount > 0);
      manBtn.classList.toggle("is-warn", ms.total > 0 && ms.nonBlockCount === 0);
    }
  }

  private renderTopbar() {
    const el = this.root.querySelector("#topbar")!;
    const evalRes = this.getEval();
    const sim = this.simState;
    const ms = this.getManualTrainSummary(sim);

    const phase1Tag = evalRes.isPhase1Complete
      ? `<span class="status-tag ok" data-testid="phase1-badge">ダイヤ目標達成</span>`
      : `<span class="status-tag warn" data-testid="phase1-badge">ダイヤ編成中</span>`;

    const phase2Tag = sim?.phase2Complete
      ? `<span class="status-tag ok" data-testid="phase2-badge">整理完了</span>`
      : (sim?.kpi.activeIncidentCount ?? 0) > 0
        ? `<span class="status-tag danger" data-testid="phase2-badge">支障${sim?.kpi.activeIncidentCount}</span>`
        : "";

    const manualCountLabel =
      ms.total === 0
        ? "手動: 0本"
        : ms.nonBlockCount > 0
          ? `手動: ${ms.total}本（無閉塞 ${ms.nonBlockCount}）`
          : `手動: ${ms.total}本`;
    const manualBtnCls = ms.nonBlockCount > 0 ? "is-danger" : ms.total > 0 ? "is-warn" : "";

    el.innerHTML = `
      <div class="topbar-left">
        <h1 class="brand-title">スジミア</h1>
        <span class="brand-sub">Sujimia</span>
        <span class="sep"></span>
        <span class="stat-inline">時刻 <strong id="kpi-clock">${formatClock(sim?.timeSec ?? this.timetable.startSec)}</strong></span>
        <span class="stat-inline">輸送 <strong>${Math.round(evalRes.transportAchievementRate * 100)}%</strong></span>
        <span class="stat-inline">時間 <strong>${Math.round(evalRes.travelTimeAchievementRate * 100)}%</strong></span>
        <span class="stat-inline">定時 <strong id="kpi-ontime">${Math.round((sim?.kpi.onTimeRate ?? 1) * 100)}%</strong></span>
        <span class="stat-inline">平均遅延 <strong id="kpi-delay">${Math.round((sim?.kpi.avgDelaySec ?? 0) / 60)}分${Math.round((sim?.kpi.avgDelaySec ?? 0) % 60)}秒</strong></span>
        ${phase1Tag}
        ${phase2Tag}
        <button type="button" id="btn-topbar-manual-count" class="topbar-manual-btn ${manualBtnCls}" title="手動進路・無閉塞運転中の列車一覧と一括解除へ移動">${manualCountLabel}</button>
      </div>

      <div class="topbar-right">
        <span class="layout-switch-group" role="group" aria-label="画面分割">
          <button type="button" id="btn-layout-horizontal" data-layout-mode="horizontal" class="${this.layoutMode === "horizontal" ? "active" : ""}" title="左右2分割表示">左右</button>
          <button type="button" id="btn-layout-vertical" data-layout-mode="vertical" class="${this.layoutMode === "vertical" ? "active" : ""}" title="上下2分割表示">上下</button>
          <button type="button" id="btn-layout-single" data-layout-mode="single" class="${this.layoutMode === "single" ? "active" : ""}" title="主ペインのみ1画面表示">1画面</button>
        </span>
        <span class="layout-switch-group" role="group" aria-label="ワークフロー切替">
          <button type="button" id="btn-wf-track" title="路線マップ＋配線・設備">配線</button>
          <button type="button" id="btn-wf-timetable" title="スジ図＋時刻表・運用">ダイヤ</button>
          <button type="button" id="btn-wf-dispatch" title="路線マップ＋運行整理">指令</button>
        </span>
        <span class="sep"></span>
        <button type="button" id="btn-undo" ${this.undoStack.length === 0 ? "disabled" : ""} title="直前の変更を元に戻す（Ctrl+Z）">元に戻す</button>
        <button type="button" id="btn-redo" ${this.redoStack.length === 0 ? "disabled" : ""} title="元に戻した変更をやり直す（Ctrl+Y）">やり直し</button>
        <span class="sep"></span>
        <button type="button" id="btn-new-map" title="新しい広域連続需要マップ（42.0×26.25km）を生成">新規マップ</button>
        <button type="button" id="btn-map-setup" title="サイズ・都市核・駅数・高頻度ダイヤを指定して新規マップを生成">マップ設定</button>
        <button type="button" id="btn-play" class="${this.playing ? "active" : "primary"}">${this.playing ? "一時停止" : "運行再生"}</button>
        <select id="sel-speed" aria-label="再生倍率">
          ${[1, 5, 15, 30, 60, 120].map((v) => `<option value="${v}" ${this.speedMultiplier === v ? "selected" : ""}>${v}x</option>`).join("")}
        </select>
        <button type="button" id="btn-reset-sim">初期化</button>
        <button type="button" id="btn-fps" title="描画FPS切替（自動 → 60fps → 30fps）">${this.fpsButtonLabel()}</button>
        <button type="button" id="btn-shortcuts" title="キーボードショートカット一覧（?）">?</button>
        <span class="sep"></span>
        <button type="button" id="btn-export-tnet">.tnet出力</button>
        <button type="button" id="btn-import-tnet">.tnet読込</button>
        <button type="button" id="btn-cloud">クラウド</button>
        <button type="button" id="btn-auth">${this.currentUser ? escapeHtml(this.currentUser.displayName) : "ログイン"}</button>
      </div>
    `;

    el.querySelectorAll<HTMLButtonElement>("[data-layout-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setLayoutMode(btn.dataset.layoutMode as LayoutMode);
      });
    });
    el.querySelector("#btn-wf-track")?.addEventListener("click", () => this.applyWorkflowPreset("track"));
    el.querySelector("#btn-wf-timetable")?.addEventListener("click", () => this.applyWorkflowPreset("timetable"));
    el.querySelector("#btn-wf-dispatch")?.addEventListener("click", () => this.applyWorkflowPreset("dispatch"));
    el.querySelector("#btn-topbar-manual-count")?.addEventListener("click", () => {
      if (!this.isViewVisible("dispatch")) {
        this.applyWorkflowPreset("dispatch");
      } else {
        this.renderDispatchPane();
      }
      const summaryEl = this.getPanelEl("dispatch")?.querySelector("#dispatch-manual-summary");
      summaryEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    el.querySelector("#btn-shortcuts")?.addEventListener("click", () => this.toggleShortcutsModal());

    el.querySelector("#btn-undo")?.addEventListener("click", () => this.undo());
    el.querySelector("#btn-redo")?.addEventListener("click", () => this.redo());

    el.querySelector("#btn-new-map")?.addEventListener("click", () => {
      this.pushUndoSnapshot("新規マップ生成");
      const seed = Math.floor(Date.now() % 100000000);
      this.demandMap = generateProceduralDemandMap(seed);
      this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
      this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
      this.resetUiDraftsForNewDocument();
      this.selectDefaults();
      this.canvasRenderer?.fitToDemand(this.demandMap);
      this.resetSimulation();
      this.setBanner(`新規連続需要マップ（シード ${seed} / 42.0×26.25km）を生成しました。`, "info");
    });
    el.querySelector("#btn-map-setup")?.addEventListener("click", () => {
      this.toggleMapSetupModal(true);
    });

    el.querySelector("#btn-play")?.addEventListener("click", () => this.togglePlay());
    el.querySelector("#sel-speed")?.addEventListener("change", (e) => {
      this.speedMultiplier = Number((e.target as HTMLSelectElement).value);
      this.saveUiPrefs();
    });
    el.querySelector("#btn-reset-sim")?.addEventListener("click", () => {
      this.resetSimulation();
      this.setBanner("シミュレーションを始発時刻に戻しました。", "info");
    });
    el.querySelector("#btn-fps")?.addEventListener("click", () => {
      if (this.fpsMode === "auto") {
        this.fpsMode = 60;
        this.effectiveFps = 60;
      } else if (this.fpsMode === 60) {
        this.fpsMode = 30;
        this.effectiveFps = 30;
      } else {
        this.fpsMode = "auto";
        this.effectiveFps = 60;
        this.fpsOverStreak = 0;
        this.fpsUnderStreak = 0;
      }
      this.saveUiPrefs();
      this.renderTopbar();
    });
    el.querySelector("#btn-export-tnet")?.addEventListener("click", async () => {
      const doc = this.buildTnetDocument(this.demandMap.name);
      const bin = await serializeTnetBinary(doc);
      const blob = new Blob([bin as BlobPart], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${this.demandMap.id}.tnet`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      this.setBanner(`.tnet ファイル（${Math.round((bin.byteLength / 1024) * 10) / 10} KB, gzip圧縮）を出力しました。`, "ok");
    });
    el.querySelector("#btn-import-tnet")?.addEventListener("click", () => {
      (this.root.querySelector("#tnet-file-input") as HTMLInputElement).click();
    });
    el.querySelector("#btn-cloud")?.addEventListener("click", () => {
      void openCloudModal({
        buildCurrentDocument: (name) => this.buildTnetDocument(name),
        onLoadDocument: (doc) => {
          this.applyLoadedDocument(doc);
          this.setBanner(`クラウド保存路線「${doc.name}」を読み込みました。`, "ok");
        },
        onNeedAuth: () => {
          this.setBanner("クラウド保存にはログインが必要です。", "warn");
          openAuthModal(this.currentUser, this.currentCreds, {
            onAuthChange: (u, c) => {
              this.currentUser = u;
              this.currentCreds = c;
              this.renderTopbar();
            },
            onClose: () => {},
          });
        },
        onClose: () => {},
      });
    });
    el.querySelector("#btn-auth")?.addEventListener("click", () => {
      openAuthModal(this.currentUser, this.currentCreds, {
        onAuthChange: (u, c) => {
          this.currentUser = u;
          this.currentCreds = c;
          this.renderTopbar();
        },
        onClose: () => {},
      });
    });
  }

  private renderBanners() {
    const el = this.root.querySelector("#banner-area")!;
    const evalRes = this.getEval();
    const items: string[] = [];

    if (this.bannerMsg) {
      items.push(
        `<div class="notice-bar ${this.bannerKind === "info" ? "" : this.bannerKind}" role="alert" data-testid="status-banner">
          <span>${escapeHtml(this.bannerMsg)}</span>
          <button type="button" id="btn-dismiss-banner" style="min-height:22px;padding:1px 6px">閉じる</button>
        </div>`,
      );
    }

    if (this.simState?.phase2Complete) {
      const reasonText =
        this.simState.phase2Reason === "all_returned"
          ? "全列車終了・車庫帰着"
          : "定時運行率85%以上・平均遅延90秒以内維持";
      items.push(
        `<div class="notice-bar ok" data-testid="phase2-complete-banner">
          <span>運行整理フェーズ完了（${reasonText}）</span>
        </div>`,
      );
    } else if (evalRes.isPhase1Complete) {
      items.push(
        `<div class="notice-bar ok" data-testid="phase1-complete-banner">
          <span>ダイヤ目標達成（輸送 ${Math.round(evalRes.transportAchievementRate * 100)}% / 時間 ${Math.round(evalRes.travelTimeAchievementRate * 100)}% / 致命競合 0件）</span>
        </div>`,
      );
    }

    el.innerHTML = items.join("");
    el.querySelector("#btn-dismiss-banner")?.addEventListener("click", () => {
      this.bannerMsg = "";
      this.renderBanners();
    });
  }

  private renderCanvas() {
    const hl = this.cachedHighlight;
    this.canvasRenderer?.updateOptions({
      tool: this.tool,
      selectFilter: this.selectFilter,
      labelSettings: { ...this.labelSettings },
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildStationArrangement: this.buildStationArrangement,
      buildDepotCapacity: this.buildDepotCapacity,
      buildSignalDirection: this.buildSignalDirection,
      showDemand: this.showDemand,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      showSignals: this.showSignals,
      selectedEdgeId: this.selectedEdgeId,
      selectedNodeId: this.selectedNodeId,
      selectedSignalId: this.selectedSignalId,
      selectedTrainId: this.selectedTrainId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: hl.edgeIds,
      highlightedWaypoints: hl.waypoints,
    });
    this.canvasRenderer?.render(this.demandMap, this.trackGraph, this.simState);
  }

  private renderBottomPane(force = false) {
    this.syncWorkspaceLayout();
    this.renderVisibleViews(force);
  }

  private getDiagramViewRange(): { minT: number; maxT: number } | undefined {
    switch (this.diagramTimePreset) {
      case "early":
        return { minT: 4 * 3600, maxT: 7 * 3600 };
      case "am":
        return { minT: 6.5 * 3600, maxT: 9.5 * 3600 };
      case "day":
        return { minT: 10 * 3600, maxT: 16 * 3600 };
      case "pm":
        return { minT: 17 * 3600, maxT: 20.5 * 3600 };
      case "late":
        return { minT: 22 * 3600, maxT: 26 * 3600 };
      default:
        return { minT: 3 * 3600, maxT: 26 * 3600 };
    }
  }

  private renderDiagramPane() {
    const el = this.getPanelEl("diagram");
    if (!el) return;
    this.preservePanelScrollAndFocus(el, () => {
      const evalRes = this.getEval();
      const plan = extractDiagramLines(this.trackGraph);
      const validModes = new Set(["all", "mainline", ...plan.branches.map((b) => b.id)]);
      if (!validModes.has(this.diagramLineMode)) {
        this.diagramLineMode = "all";
      }

      const activeTt = this.simState?.timetable ?? this.timetable;
      const viewRange = this.getDiagramViewRange();
      const overtakeCandidates = this.diagramShowOvertakes
        ? detectOvertakeAndConnectionCandidates(this.trackGraph, activeTt, viewRange)
        : [];
      this.lastOvertakeCandidates = overtakeCandidates;
      const selectedCand =
        overtakeCandidates.find((c) => c.id === this.selectedOvertakeCandId) ?? null;
      if (!selectedCand && this.selectedOvertakeCandId) {
        this.selectedOvertakeCandId = null;
      }

      const modeButtons = [
        { id: "all", label: "全線（分岐対応）" },
        { id: "mainline", label: plan.mainline.name },
        ...plan.branches.map((b) => ({ id: b.id, label: b.name })),
      ]
        .map(
          (m) =>
            `<button type="button" data-diagram-line="${escapeHtml(m.id)}" class="${this.diagramLineMode === m.id ? "active" : ""}">${escapeHtml(m.label)}</button>`,
        )
        .join("");

      const timeButtons = [
        { id: "all", label: "3-26時" },
        { id: "early", label: "早朝" },
        { id: "am", label: "朝ラッシュ" },
        { id: "day", label: "日中" },
        { id: "pm", label: "夕ラッシュ" },
        { id: "late", label: "深夜" },
      ]
        .map(
          (tp) =>
            `<button type="button" data-diagram-time="${tp.id}" class="${this.diagramTimePreset === tp.id ? "active" : ""}">${tp.label}</button>`,
        )
        .join("");

      const proposalBarHtml = selectedCand
        ? `<div id="diagram-overtake-proposal-bar" class="diagram-proposal-bar">
             <span>
               <strong>${selectedCand.kind === "overtake" ? "待避候補" : "緩急接続候補"}</strong>:
               ${escapeHtml(selectedCand.slowNumber)}（${trainClassLabel(selectedCand.slowClass)}） ×
               ${escapeHtml(selectedCand.fastNumber)}（${trainClassLabel(selectedCand.fastClass)}）
               ／ 区間: ${escapeHtml(selectedCand.precedeStationName)} → ${escapeHtml(selectedCand.nextStationName)}
             </span>
             <div class="btn-row">
               ${
                 selectedCand.canOvertakeAtPrecede
                   ? `<button type="button" id="btn-apply-overtake-prop" class="primary">直前駅（${escapeHtml(selectedCand.precedeStationName)}）で待避</button>`
                   : ""
               }
               ${
                 selectedCand.canConnectAtNext
                   ? `<button type="button" id="btn-apply-connect-prop">次駅（${escapeHtml(selectedCand.nextStationName)}）で接続</button>`
                   : ""
               }
               <button type="button" id="btn-close-overtake-prop">閉じる</button>
             </div>
           </div>`
        : "";

      el.innerHTML = `
        <div class="diagram-toolbar">
          <div class="btn-row">
            <span style="font-size:0.72rem;color:var(--ink-muted)">表示系統:</span>
            ${modeButtons}
          </div>
          <div class="btn-row">
            <span style="font-size:0.72rem;color:var(--ink-muted)">時間帯:</span>
            ${timeButtons}
          </div>
          <div class="btn-row">
            <label class="tool-label">スナップ
              <select id="sel-diagram-snap" aria-label="スジ図ドラッグスナップ" style="min-height:22px;padding:1px 4px;font-size:0.72rem">
                <option value="30s" ${this.diagramSnapMode === "30s" ? "selected" : ""}>30秒</option>
                <option value="60s" ${this.diagramSnapMode === "60s" ? "selected" : ""}>60秒</option>
                <option value="physics" ${this.diagramSnapMode === "physics" ? "selected" : ""}>物理基準＋余裕</option>
              </select>
            </label>
            <label class="tool-label"><input type="checkbox" id="chk-diagram-overtakes" ${this.diagramShowOvertakes ? "checked" : ""}/>待避・接続候補(${overtakeCandidates.length})</label>
            <label class="tool-label"><input type="checkbox" id="chk-diagram-margin-alerts" ${this.diagramShowMarginAlerts ? "checked" : ""}/>勾配/余裕警告</label>
          </div>
        </div>
        ${proposalBarHtml}
        <div class="diagram-wrap" data-scroll-key="diagram-wrap">${renderDiagramSvg({
          graph: this.trackGraph,
          timetable: activeTt,
          sim: this.simState,
          conflicts: evalRes.conflicts,
          selectedTrainId: this.selectedTrainId,
          lineMode: this.diagramLineMode,
          viewRange,
          previewTrains: this.patternPreviewTrains,
          showMarginAlerts: this.diagramShowMarginAlerts,
          overtakeCandidates,
          selectedOvertakeCandidateId: this.selectedOvertakeCandId,
        })}</div>
      `;

      el.querySelectorAll<HTMLButtonElement>("[data-diagram-line]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.diagramLineMode = btn.dataset.diagramLine ?? "all";
          this.renderDiagramPane();
        });
      });

      el.querySelectorAll<HTMLButtonElement>("[data-diagram-time]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.diagramTimePreset = (btn.dataset.diagramTime ?? "all") as typeof this.diagramTimePreset;
          this.renderDiagramPane();
        });
      });

      el.querySelector("#sel-diagram-snap")?.addEventListener("change", (e) => {
        this.diagramSnapMode = (e.target as HTMLSelectElement).value as typeof this.diagramSnapMode;
      });
      el.querySelector("#chk-diagram-overtakes")?.addEventListener("change", (e) => {
        this.diagramShowOvertakes = (e.target as HTMLInputElement).checked;
        if (!this.diagramShowOvertakes) this.selectedOvertakeCandId = null;
        this.renderDiagramPane();
      });
      el.querySelector("#chk-diagram-margin-alerts")?.addEventListener("change", (e) => {
        this.diagramShowMarginAlerts = (e.target as HTMLInputElement).checked;
        this.renderDiagramPane();
      });

      el.querySelector("#btn-apply-overtake-prop")?.addEventListener("click", () => {
        if (!selectedCand) return;
        const res = applyOvertakeProposal(this.trackGraph, this.timetable, selectedCand);
        if (!res.applied) {
          this.setBanner(res.message, "warn");
          return;
        }
        this.pushUndoSnapshot(`待避設定（${selectedCand.slowNumber}）`);
        this.timetable = res.timetable;
        this.selectedOvertakeCandId = null;
        this.resetSimulation();
        this.setBanner(res.message, "ok");
      });

      el.querySelector("#btn-apply-connect-prop")?.addEventListener("click", () => {
        if (!selectedCand) return;
        const res = applyConnectionProposal(this.trackGraph, this.timetable, selectedCand);
        if (!res.applied) {
          this.setBanner(res.message, "warn");
          return;
        }
        this.pushUndoSnapshot(`緩急接続設定（${selectedCand.slowNumber}）`);
        this.timetable = res.timetable;
        this.selectedOvertakeCandId = null;
        this.resetSimulation();
        this.setBanner(res.message, "ok");
      });

      el.querySelector("#btn-close-overtake-prop")?.addEventListener("click", () => {
        this.selectedOvertakeCandId = null;
        this.renderDiagramPane();
      });

      this.bindDiagramTrainClicks(el);
    });
  }

  private refreshDiagramDynamicOnly() {
    const el = this.getPanelEl("diagram");
    if (!el) return;
    const dynLayer = el.querySelector<SVGGElement>("#diagram-dynamic-layer");
    if (!dynLayer) {
      this.refreshDiagramSvgOnly();
      return;
    }
    const evalRes = this.getEval();
    dynLayer.innerHTML = renderDiagramDynamicLayerHtml({
      graph: this.trackGraph,
      timetable: this.simState?.timetable ?? this.timetable,
      sim: this.simState,
      conflicts: evalRes.conflicts,
      selectedTrainId: this.selectedTrainId,
      lineMode: this.diagramLineMode,
      viewRange: this.getDiagramViewRange(),
    });
    this.updateDiagramCursorLine();
  }

  private refreshDiagramSvgOnly() {
    const el = this.getPanelEl("diagram");
    if (!el) return;
    const wrap = el.querySelector<HTMLElement>(".diagram-wrap");
    if (!wrap) {
      this.renderDiagramPane();
      return;
    }
    const panelTop = el.scrollTop;
    const panelLeft = el.scrollLeft;
    const wrapTop = wrap.scrollTop;
    const wrapLeft = wrap.scrollLeft;
    const evalRes = this.getEval();
    const activeTt = this.simState?.timetable ?? this.timetable;
    const viewRange = this.getDiagramViewRange();
    const overtakeCandidates = this.diagramShowOvertakes
      ? detectOvertakeAndConnectionCandidates(this.trackGraph, activeTt, viewRange)
      : [];
    this.lastOvertakeCandidates = overtakeCandidates;
    wrap.innerHTML = renderDiagramSvg({
      graph: this.trackGraph,
      timetable: activeTt,
      sim: this.simState,
      conflicts: evalRes.conflicts,
      selectedTrainId: this.selectedTrainId,
      lineMode: this.diagramLineMode,
      viewRange,
      previewTrains: this.patternPreviewTrains,
      showMarginAlerts: this.diagramShowMarginAlerts,
      overtakeCandidates,
      selectedOvertakeCandidateId: this.selectedOvertakeCandId,
    });
    this.bindDiagramTrainClicks(wrap);
    wrap.scrollTop = wrapTop;
    wrap.scrollLeft = wrapLeft;
    el.scrollTop = panelTop;
    el.scrollLeft = panelLeft;
  }

  private bindDiagramTrainClicks(container: HTMLElement) {
    const wrap = container.classList.contains("diagram-wrap")
      ? container
      : container.querySelector<HTMLElement>(".diagram-wrap") ?? container;
    if (wrap.dataset.diagramBound === "1") return;
    wrap.dataset.diagramBound = "1";

    wrap.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const elTarget = e.target as Element | null;
      if (elTarget?.closest("[data-overtake-cand-id]")) return;
      const stopHandle = elTarget?.closest<SVGElement>("[data-drag-stop-idx]");
      const lineHandle = elTarget?.closest<SVGElement>("[data-drag-train-id]");
      const handle = stopHandle ?? lineHandle;
      if (!handle) return;

      const trainId = handle.dataset.dragTrainId;
      if (!trainId) return;
      const train = this.timetable.trains.find((t) => t.id === trainId);
      if (!train || train.stops.length < 2) return;

      const svg = wrap.querySelector<SVGSVGElement>("#diagram-svg");
      const previewLayer = wrap.querySelector<SVGGElement>("#diagram-preview-layer");
      if (!svg || !previewLayer) return;

      const minT = Number(svg.dataset.minT);
      const maxT = Number(svg.dataset.maxT);
      const plotW = Number(svg.dataset.plotW);
      if (!Number.isFinite(minT) || !Number.isFinite(maxT) || !Number.isFinite(plotW) || plotW <= 0) return;

      const svgRect = svg.getBoundingClientRect();
      const svgWidth = Number(svg.getAttribute("width")) || svgRect.width || 1;
      const stopIdx = stopHandle ? Number(stopHandle.dataset.dragStopIdx) : null;
      const startClientX = e.clientX;
      const origPreviewHtml = previewLayer.innerHTML;
      const legMargins = stopIdx !== null && stopIdx > 0 ? computeTrainLegMargins(this.trackGraph, train) : [];
      const physTargetArrSec =
        stopIdx !== null && stopIdx > 0 && legMargins[stopIdx - 1]
          ? train.stops[stopIdx - 1].departureSec + Math.round(legMargins[stopIdx - 1].basePhysicsSec * 1.1)
          : null;

      let dragged = false;
      let lastDeltaSec = 0;
      let snappedByPhysics = false;

      const onMove = (me: PointerEvent) => {
        const dxPx = me.clientX - startClientX;
        if (!dragged && Math.abs(dxPx) < 5) return;
        dragged = true;

        const dxSvg = dxPx * (svgWidth / Math.max(1, svgRect.width));
        const rawDelta = (dxSvg / plotW) * (maxT - minT);

        let deltaSec = 0;
        snappedByPhysics = false;
        if (this.diagramSnapMode === "30s") {
          deltaSec = Math.round(rawDelta / 30) * 30;
        } else if (this.diagramSnapMode === "60s") {
          deltaSec = Math.round(rawDelta / 60) * 60;
        } else {
          if (stopIdx !== null && physTargetArrSec !== null) {
            const origArr = train.stops[stopIdx].arrivalSec;
            const candArr = origArr + rawDelta;
            if (Math.abs(candArr - physTargetArrSec) <= 90) {
              deltaSec = Math.round(physTargetArrSec - origArr);
              snappedByPhysics = true;
            } else {
              deltaSec = Math.round(rawDelta / 30) * 30;
            }
          } else {
            deltaSec = Math.round(rawDelta / 30) * 30;
          }
        }

        if (deltaSec === lastDeltaSec) return;
        lastDeltaSec = deltaSec;

        // ドラッグ中は #diagram-preview-layer のみ差分更新（detectNetworkConflicts は実行しない）
        const ghostStops: TrainStop[] = train.stops.map((s, idx) => {
          const applyHere =
            stopIdx === null || idx === stopIdx || (this.cascadeTimeEdit && idx > stopIdx);
          if (!applyHere) return s;
          return {
            ...s,
            arrivalSec: Math.max(3 * 3600, Math.min(26 * 3600, s.arrivalSec + deltaSec)),
            departureSec: Math.max(3 * 3600, Math.min(26 * 3600, s.departureSec + deltaSec)),
          };
        });
        const sign = deltaSec >= 0 ? "+" : "";
        const anchorStop = ghostStops[stopIdx ?? 0];
        const snapNote = snappedByPhysics ? " [物理+10%]" : "";
        const labelText = `${train.number} ${formatHm(anchorStop.departureSec)} (${sign}${deltaSec}s${snapNote})`;
        previewLayer.innerHTML = renderDiagramDragGhostHtml({
          graph: this.trackGraph,
          timetable: this.timetable,
          ghostStops,
          lineMode: this.diagramLineMode,
          viewRange: this.getDiagramViewRange(),
          labelText,
        });
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (dragged && lastDeltaSec !== 0) {
          this.suppressNextDiagramClick = true;
          this.pushUndoSnapshot(`スジ図ドラッグ調整（${train.number}）`);
          if (stopIdx === null) {
            this.timetable = shiftTrainsBatch(this.timetable, [train.id], lastDeltaSec);
          } else {
            const orig = train.stops[stopIdx];
            const nextArr = Math.max(3 * 3600, Math.min(26 * 3600, orig.arrivalSec + lastDeltaSec));
            const nextDep = Math.max(3 * 3600, Math.min(26 * 3600, orig.departureSec + lastDeltaSec));
            const patch = orig.pass
              ? { pass: true, passTimeSpecified: true, arrivalSec: nextArr, departureSec: nextArr }
              : { arrivalSec: nextArr, departureSec: nextDep };
            this.timetable = updateTrainStopTimes(this.timetable, train.id, stopIdx, patch, this.cascadeTimeEdit);
          }
          this.selectedTrainId = train.id;
          this.resetSimulation();
          const sign = lastDeltaSec >= 0 ? "+" : "";
          const snapLbl =
            this.diagramSnapMode === "30s"
              ? "30秒"
              : this.diagramSnapMode === "60s"
                ? "60秒"
                : snappedByPhysics
                  ? "物理基準＋余裕"
                  : "物理(30秒)";
          this.setBanner(
            `スジ図ドラッグで ${train.number} を ${sign}${lastDeltaSec}秒 調整しました（スナップ: ${snapLbl}）。`,
            "ok",
          );
        } else if (dragged) {
          previewLayer.innerHTML = origPreviewHtml;
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });

    wrap.addEventListener("click", (e) => {
      if (this.suppressNextDiagramClick) {
        this.suppressNextDiagramClick = false;
        return;
      }
      const candTarget = (e.target as Element | null)?.closest<SVGElement>("[data-overtake-cand-id]");
      if (candTarget) {
        const cid = candTarget.dataset.overtakeCandId ?? null;
        this.selectedOvertakeCandId = this.selectedOvertakeCandId === cid ? null : cid;
        const found = this.lastOvertakeCandidates.find((c) => c.id === cid);
        if (found) this.selectedTrainId = found.slowTrainId;
        this.refreshSelectedHighlightOnly();
        this.renderCanvas();
        this.renderDiagramPane();
        return;
      }
      const target = (e.target as Element | null)?.closest<SVGElement>("[data-train-id]");
      if (!target) return;
      this.selectedTrainId = target.dataset.trainId ?? null;
      this.refreshSelectedHighlightOnly();
      this.markPanelsDirty(["timetable"]);
      this.renderCanvas();
      this.refreshDiagramSvgOnly();
    });
  }

  private buildTimetableCompareBarHtml(): string {
    const cur = computeTimetableComparisonMetrics(
      this.demandMap,
      this.trackGraph,
      this.timetable,
      this.getEval(),
      this.getDiagnostics(),
    );
    if (!this.baselineSnapshot) {
      return `
        <div id="tt-compare-bar" class="tt-compare-bar">
          <span>ダイヤ案比較（Before / After）: 改正前の基準案を保存すると編成数・警告数・達成率の差分比較と差し戻しが可能です。</span>
          <div class="btn-row">
            <button type="button" id="btn-tt-save-baseline">基準案を保存</button>
          </div>
        </div>
      `;
    }
    const base = this.baselineSnapshot.metrics;
    const fmtDiff = (after: number, before: number, lowerIsBetter: boolean, unit = "") => {
      const d = after - before;
      if (d === 0) return `<span>(±0)</span>`;
      const better = lowerIsBetter ? d < 0 : d > 0;
      const cls = better ? "compare-diff-better" : "compare-diff-worse";
      return `<span class="${cls}">(${d > 0 ? "+" : ""}${d}${unit})</span>`;
    };
    const warnTip = `時隔:${cur.warnings.headway} 番線:${cur.warnings.platform} 折返:${cur.warnings.turnback} 物理:${cur.warnings.physics} 未確定:${cur.warnings.uncertainPlatform}`;
    return `
      <div id="tt-compare-bar" class="tt-compare-bar">
        <div class="tt-compare-metrics">
          <strong>比較中（基準: ${escapeHtml(this.baselineSnapshot.savedAt)}）</strong>
          <span class="tt-compare-chip">列車 ${base.trainCount}→${cur.trainCount} ${fmtDiff(cur.trainCount, base.trainCount, false)}</span>
          <span class="tt-compare-chip">必要編成 ${base.requiredFleetCount}→${cur.requiredFleetCount} ${fmtDiff(cur.requiredFleetCount, base.requiredFleetCount, true)}</span>
          <span class="tt-compare-chip" title="${escapeHtml(warnTip)}">警告 ${base.warnings.total}→${cur.warnings.total} ${fmtDiff(cur.warnings.total, base.warnings.total, true)}</span>
          <span class="tt-compare-chip">時間達成 ${base.travelTimeAchieveRate}%→${cur.travelTimeAchieveRate}% ${fmtDiff(cur.travelTimeAchieveRate, base.travelTimeAchieveRate, false, "%")}</span>
          <span class="tt-compare-chip">輸送達成 ${base.transportAchieveRate}%→${cur.transportAchieveRate}% ${fmtDiff(cur.transportAchieveRate, base.transportAchieveRate, false, "%")}</span>
        </div>
        <div class="btn-row">
          <button type="button" id="btn-tt-save-baseline">基準案を更新</button>
          <button type="button" id="btn-tt-rollback-baseline" class="danger">基準案へ差し戻す</button>
          <button type="button" id="btn-tt-clear-baseline">比較解除</button>
        </div>
      </div>
    `;
  }

  private bindTimetableCompareBar(el: HTMLElement) {
    el.querySelector("#btn-tt-save-baseline")?.addEventListener("click", () => {
      const metrics = computeTimetableComparisonMetrics(
        this.demandMap,
        this.trackGraph,
        this.timetable,
        this.getEval(),
        this.getDiagnostics(),
      );
      const now = new Date();
      const stamp = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
      this.baselineSnapshot = {
        savedAt: stamp,
        label: `基準案 (${stamp})`,
        timetable: structuredClone(this.timetable),
        metrics,
      };
      this.saveBaselineSnapshotToStorage();
      this.renderTimetablePane();
      this.setBanner(`現在のダイヤ（${metrics.trainCount}本・必要${metrics.requiredFleetCount}編成・警告${metrics.warnings.total}件）を基準案として保存しました。`, "ok");
    });

    el.querySelector("#btn-tt-rollback-baseline")?.addEventListener("click", () => {
      if (!this.baselineSnapshot) return;
      this.pushUndoSnapshot("基準案へ差し戻し");
      this.timetable = structuredClone(this.baselineSnapshot.timetable);
      this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner(`基準案（${this.baselineSnapshot.savedAt}保存）へダイヤを差し戻しました。`, "ok");
    });

    el.querySelector("#btn-tt-clear-baseline")?.addEventListener("click", () => {
      this.baselineSnapshot = null;
      this.saveBaselineSnapshotToStorage();
      this.renderTimetablePane();
      this.setBanner("ダイヤ比較スナップショットを解除しました。", "info");
    });
  }

  private buildTimetableSubTabHtml(): string {
    return `
      <div class="subtab-bar">
        <button type="button" id="btn-subtab-trains" class="${this.timetableSubTab === "trains" ? "active" : ""}">列車ダイヤ（スジ）</button>
        <button type="button" id="btn-subtab-pattern" class="${this.timetableSubTab === "pattern" ? "active" : ""}">パターンダイヤ</button>
        <button type="button" id="btn-subtab-classes" class="${this.timetableSubTab === "classes" ? "active" : ""}">種別・停車駅設定</button>
        <button type="button" id="btn-subtab-duties" class="${this.timetableSubTab === "duties" ? "active" : ""}">車両編成・割当</button>
        <button type="button" id="btn-subtab-box-duty" class="${this.timetableSubTab === "box-duty" ? "active" : ""}">箱ダイヤ</button>
        <button type="button" id="btn-subtab-station-tt" class="${this.timetableSubTab === "station-tt" ? "active" : ""}">駅時刻表</button>
        <button type="button" id="btn-subtab-reach" class="${this.timetableSubTab === "reachability" ? "active" : ""}">到達経路図（接続診断）</button>
      </div>
    `;
  }

  private bindTimetableSubTabButtons(el: HTMLElement) {
    const switchTo = (tab: typeof this.timetableSubTab) => {
      if (this.timetableSubTab === tab) return;
      this.timetableSubTab = tab;
      if (this.timetable.trains.length >= 25 && (tab === "trains" || tab === "duties" || tab === "box-duty" || tab === "station-tt" || tab === "reachability")) {
        const panel = this.getPanelEl("timetable");
        if (panel) {
          panel.innerHTML = `${this.buildTimetableSubTabHtml()}<div class="panel-section" style="padding:24px;text-align:center;color:var(--ink-muted)">読み込み中…</div>`;
          this.bindTimetableSubTabButtons(panel);
        }
        this.scheduleAfterPaint("timetable", () => {
          if (!this.isViewVisible("timetable")) return;
          this.renderTimetablePane();
          this.dirtyPanels.timetable = false;
        });
      } else {
        this.renderTimetablePane();
      }
      this.renderCanvas();
    };
    el.querySelector("#btn-subtab-trains")?.addEventListener("click", () => switchTo("trains"));
    el.querySelector("#btn-subtab-pattern")?.addEventListener("click", () => switchTo("pattern"));
    el.querySelector("#btn-subtab-classes")?.addEventListener("click", () => switchTo("classes"));
    el.querySelector("#btn-subtab-duties")?.addEventListener("click", () => switchTo("duties"));
    el.querySelector("#btn-subtab-box-duty")?.addEventListener("click", () => switchTo("box-duty"));
    el.querySelector("#btn-subtab-station-tt")?.addEventListener("click", () => switchTo("station-tt"));
    el.querySelector("#btn-subtab-reach")?.addEventListener("click", () => switchTo("reachability"));
  }

  private buildStablingSlotOptions(excludeTrainsetId?: string): string {
    const groups = getStationDisplayGroups(this.trackGraph);
    const depots = groups.filter((g) => g.kind === "depot");
    const stations = groups.filter((g) => g.kind === "station");
    const duties = this.getDuties();
    const ownerByNodeId = new Map<string, string[]>();
    for (const d of duties) {
      if (excludeTrainsetId && d.trainsetId === excludeTrainsetId) continue;
      const key = d.trains[0]?.stops[0]?.nodeId ?? d.homeNodeId;
      if (!key) continue;
      const list = ownerByNodeId.get(key) ?? [];
      list.push(d.dutyNumber);
      ownerByNodeId.set(key, list);
    }

    const depotOpts = depots
      .map((d) => {
        const slots = this.trackGraph.nodes
          .filter((n) => n.depotGroupId === d.id && n.kind === "depot")
          .sort((a, b) => (a.stablingSlot ?? 0) - (b.stablingSlot ?? 0));
        if (slots.length === 0) {
          const owners = ownerByNodeId.get(d.representativeNodeId);
          return `<option value="${escapeHtml(d.representativeNodeId)}">${escapeHtml(d.name)}${owners ? ` [使用中: ${escapeHtml(owners.join(","))}]` : " (空き)"}</option>`;
        }
        return slots
          .map((sn) => {
            const owners = ownerByNodeId.get(sn.id);
            const slotLbl = sn.stablingSlot !== undefined ? `${sn.stablingSlot}番線` : "";
            return `<option value="${escapeHtml(sn.id)}">${escapeHtml(d.name)} ${slotLbl}${owners ? ` [使用中: ${escapeHtml(owners.join(","))}]` : " (空き)"}</option>`;
          })
          .join("");
      })
      .join("");

    const stOpts = stations
      .map((s) => {
        const pNodes = this.trackGraph.nodes
          .filter((n) => n.stationGroupId === s.id && n.kind === "station")
          .sort((a, b) => (a.platformNumber ?? 0) - (b.platformNumber ?? 0));
        if (pNodes.length === 0) {
          return `<option value="${escapeHtml(s.representativeNodeId)}">${escapeHtml(s.name)}（駅滞泊）</option>`;
        }
        return pNodes
          .map(
            (pn) =>
              `<option value="${escapeHtml(pn.id)}">${escapeHtml(s.name)} ${pn.platformNumber ?? 1}番線（駅滞泊）</option>`,
          )
          .join("");
      })
      .join("");

    return `<optgroup label="車庫留置線（番線指定）">${depotOpts}</optgroup><optgroup label="駅滞泊（番線指定）">${stOpts}</optgroup>`;
  }

  private renderTimetablePane() {
    const el = this.getPanelEl("timetable");
    if (!el) return;
    this.preservePanelScrollAndFocus(el, () => {
      const subtabHtml = this.buildTimetableSubTabHtml();
      if (this.timetableSubTab === "pattern") {
        this.renderPatternSubPane(el, subtabHtml);
        return;
      }
      if (this.timetableSubTab === "classes") {
        this.renderClassPresetsSubPane(el, subtabHtml);
        return;
      }
      if (this.timetableSubTab === "duties") {
        this.renderDutiesSubPane(el, subtabHtml);
        return;
      }
      if (this.timetableSubTab === "box-duty") {
        this.renderBoxDutySubPane(el, subtabHtml);
        return;
      }
      if (this.timetableSubTab === "station-tt") {
        this.renderStationTimetableSubPane(el, subtabHtml);
        return;
      }
      if (this.timetableSubTab === "reachability") {
        this.renderReachabilitySubPane(el, subtabHtml);
        return;
      }

      const groups = getStationDisplayGroups(this.trackGraph);

      const selectedTrain =
        this.timetable.trains.find((t) => t.id === this.selectedTrainId) ?? this.timetable.trains[0];
      if (selectedTrain && this.selectedTrainId !== selectedTrain.id) {
        this.selectedTrainId = selectedTrain.id;
      }

      const trainsets = ensureTrainsets(this.trackGraph, this.timetable);
      const assignOptions =
        `<option value="">未割当（スジのみ）</option>` +
        trainsets
          .map(
            (ts) =>
              `<option value="${escapeHtml(ts.id)}">${escapeHtml(ts.dutyNumber)}（${escapeHtml(ts.id)}・${ts.cars}両）</option>`,
          )
          .join("");

      const validNodeIds = new Set(this.trackGraph.nodes.map((n) => n.id));
      const fallbackStart = groups[0]?.representativeNodeId ?? "";
      const fallbackEnd = groups[groups.length - 1]?.representativeNodeId ?? fallbackStart;
      if (!validNodeIds.has(this.customTrainDraft.startNodeId)) {
        this.customTrainDraft.startNodeId = fallbackStart;
      }
      if (!validNodeIds.has(this.customTrainDraft.endNodeId)) {
        this.customTrainDraft.endNodeId = fallbackEnd;
      }
      if (this.customTrainDraft.trainsetId && !trainsets.some((ts) => ts.id === this.customTrainDraft.trainsetId)) {
        this.customTrainDraft.trainsetId = "";
      }

      // 既存列車に無い選択IDを清掃
      const existingTrainIds = new Set(this.timetable.trains.map((t) => t.id));
      for (const sid of Array.from(this.selectedBatchTrainIds)) {
        if (!existingTrainIds.has(sid)) this.selectedBatchTrainIds.delete(sid);
      }
      const allBatchSelected =
        this.timetable.trains.length > 0 &&
        this.selectedBatchTrainIds.size === this.timetable.trains.length;

      const nodeById = new Map(this.trackGraph.nodes.map((n) => [n.id, n]));
      const buildTrainRowHtml = (tr: TrainSchedule) => {
        const firstName = nodeById.get(tr.stops[0]?.nodeId ?? "")?.name ?? "-";
        const lastName = nodeById.get(tr.stops[tr.stops.length - 1]?.nodeId ?? "")?.name ?? "-";
        const carsTxt = tr.cars > 0 ? `${tr.cars}両` : "未割当";
        const checked = this.selectedBatchTrainIds.has(tr.id);
        return `<tr class="${tr.id === selectedTrain?.id ? "row-selected" : ""}" data-pick-train="${escapeHtml(tr.id)}" style="cursor:pointer">
          <td style="text-align:center"><input type="checkbox" data-batch-check="${escapeHtml(tr.id)}" ${checked ? "checked" : ""} aria-label="${escapeHtml(tr.number)}を選択"/></td>
          <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
          <td class="num" style="color:var(--ink-muted)">${escapeHtml(tr.dutyNumber ?? "未割当")}</td>
          <td>${trainClassLabel(tr.trainClass)} ${carsTxt}</td>
          <td>${escapeHtml(firstName)}→${escapeHtml(lastName)}</td>
          <td class="num">${tr.stops[0] ? formatHm(tr.stops[0].departureSec) : "-"}</td>
        </tr>`;
      };

      const INITIAL_TRAIN_CHUNK = 120;
      const initialTrains = this.timetable.trains.slice(0, INITIAL_TRAIN_CHUNK);
      const remainingTrains = this.timetable.trains.slice(INITIAL_TRAIN_CHUNK);
      const trainListRows = initialTrains.map(buildTrainRowHtml).join("");

      const legMargins = selectedTrain ? computeTrainLegMargins(this.trackGraph, selectedTrain) : [];
      const stopRows = selectedTrain
        ? selectedTrain.stops
            .map((s, idx) => {
              const node = nodeById.get(s.nodeId);
              const isEnd = idx === selectedTrain.stops.length - 1;
              const isStart = idx === 0;
              const maxPlat = node?.kind === "depot" ? 16 : 12;
              const arrCell = s.pass
                ? `<span class="pass-mark" title="通過駅（着時刻なし）">レ</span>`
                : `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="arr" value="${formatHmsInput(s.arrivalSec)}" aria-label="${escapeHtml(node?.name ?? "")}着時刻" ${isStart ? "disabled" : ""}/>`;
              const depCell = s.pass
                ? `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="passTime" value="${s.passTimeSpecified ? formatHmsInput(s.departureSec) : ""}" placeholder="通過(任意)" title="空欄で通過時刻未設定（自動計算）。時刻を入力すると通過時刻を指定します" aria-label="${escapeHtml(node?.name ?? "")}通過時刻"/>`
                : `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="dep" value="${formatHmsInput(s.departureSec)}" aria-label="${escapeHtml(node?.name ?? "")}発時刻" ${isEnd ? "disabled" : ""}/>`;
              let marginCell = "-";
              if (idx > 0 && legMargins[idx - 1]) {
                const m = legMargins[idx - 1];
                const col =
                  m.marginSec < -5
                    ? "var(--danger)"
                    : m.marginPct < 5 || m.marginPct > 30
                      ? "var(--warn)"
                      : "var(--ok)";
                const sign = m.marginSec >= 0 ? "+" : "";
                marginCell = `<span class="num" style="color:${col};font-size:0.7rem" title="前駅からの設定所要 ${m.scheduledSec}秒 / 物理基準 ${m.basePhysicsSec}秒">${sign}${m.marginSec}s (${sign}${m.marginPct}%)</span>`;
              }
              return `<tr>
                <td>${escapeHtml(node?.name ?? s.nodeId)}${s.switchback ? ` <span class="status-tag warn" title="スイッチバック折返し停車（通過不可）">[SB⇄]</span>` : ""}${s.platformUncertain ? ` <span class="status-tag warn" data-uncertain-plat="1" title="OuDia取込時は番線情報がないため仮割当です">未確定番線</span>` : ""}${s.manuallyPinned ? ` <span title="手入力固定時刻（手入力・SB保護ON時は以降自動で維持）" style="font-size:0.68rem;color:var(--accent)">📌</span>` : ""}${node?.kind === "depot" ? ` [車庫${node.stablingSlot ? ` ${node.stablingSlot}番` : ""}]` : ""}</td>
                <td>${arrCell}</td>
                <td>${depCell}</td>
                <td style="text-align:center">${marginCell}</td>
                <td style="text-align:center"><input type="checkbox" data-stop-idx="${idx}" data-field="pass" ${s.pass ? "checked" : ""} ${isStart || isEnd || s.switchback ? "disabled" : ""}/></td>
                <td><input type="number" min="1" max="${maxPlat}" value="${s.platform}" data-stop-idx="${idx}" data-field="platform" style="width:46px;min-height:24px;padding:1px 4px" title="${node?.kind === "depot" ? "留置線番線" : "駅番線"}"/></td>
                <td style="text-align:center">${isEnd ? "-" : `<button type="button" data-autofill-from="${idx}" style="min-height:22px;padding:1px 5px;font-size:0.68rem" title="この駅の時刻を起点に以降の時刻と空きホームを自動入力">以降自動</button>`}</td>
              </tr>`;
            })
            .join("")
        : "";

      const groupOptions = groups
        .map(
          (g) =>
            `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
        )
        .join("");

      const stopMarkers = this.trackGraph.nodes.filter((n) => n.kind === "stop_marker");
      const wpOptionsHtml = [
        `<optgroup label="駅">${groups.filter((g) => g.kind === "station").map((g) => `<option value="station:${escapeHtml(g.id)}:${escapeHtml(`駅 ${g.name}`)}">${escapeHtml(g.name)}</option>`).join("")}</optgroup>`,
        ...(stopMarkers.length > 0
          ? [
              `<optgroup label="停止目標（入換・折返し）">${stopMarkers.map((m) => `<option value="node:${escapeHtml(m.id)}:${escapeHtml(`停目 ${m.name}`)}">${escapeHtml(m.name)} [停目]</option>`).join("")}</optgroup>`,
            ]
          : []),
        `<optgroup label="信号">${(this.trackGraph.signals ?? []).map((s) => `<option value="signal:${escapeHtml(s.id)}:${escapeHtml(`信号 ${s.name}`)}">${escapeHtml(s.name)}（${s.direction === "forward" ? "順" : "逆"}）</option>`).join("")}</optgroup>`,
        `<optgroup label="線路区間">${this.trackGraph.edges.filter((e) => e.edgeRole === "mainline" || e.edgeRole === "crossover").slice(0, 40).map((e) => `<option value="edge:${escapeHtml(e.id)}:${escapeHtml(`線路 ${e.id}`)}">${escapeHtml(e.id)}${e.edgeRole === "crossover" ? " [渡り]" : ""}</option>`).join("")}</optgroup>`,
      ].join("");

      // 選択列車の全区間（stop[i]→stop[i+1]）到達性チェック
      let failingLeg: { fromNodeId: string; toNodeId: string; label: string } | null = null;
      if (selectedTrain && selectedTrain.stops.length >= 2) {
        for (let i = 0; i < selectedTrain.stops.length - 1; i++) {
          const sa = selectedTrain.stops[i];
          const sb = selectedTrain.stops[i + 1];
          const wps = sa.viaWaypoints ?? (i === 0 ? selectedTrain.waypoints : undefined);
          const p = computeRoutePathWithWaypoints(this.trackGraph, sa.nodeId, sb.nodeId, wps ?? []);
          if (!p || (sa.nodeId !== sb.nodeId && p.length === 0)) {
            failingLeg = {
              fromNodeId: sa.nodeId,
              toNodeId: sb.nodeId,
              label: `${formatNodeDisplayName(this.trackGraph, sa.nodeId)}→${formatNodeDisplayName(this.trackGraph, sb.nodeId)}`,
            };
            break;
          }
        }
      }

      const amb =
        selectedTrain && selectedTrain.stops.length >= 2
          ? detectRouteAmbiguity(
              this.trackGraph,
              selectedTrain.stops[0].nodeId,
              selectedTrain.stops[selectedTrain.stops.length - 1].nodeId,
              selectedTrain.waypoints ?? [],
            )
          : null;

      const isUnreachable = Boolean(failingLeg || !amb?.primaryPath);
      const idDraft = selectedTrain
        ? this.trainIdentityDraftById.get(selectedTrain.id) ?? {
            number: selectedTrain.number,
            trainsetId: selectedTrain.trainsetId ?? "",
          }
        : null;

      const wpChips = (selectedTrain?.waypoints ?? [])
        .map(
          (w, idx) =>
            `<span class="wp-chip">${idx + 1}. [${waypointKindLabel(w.kind)}] ${escapeHtml(w.label)} <button type="button" data-del-wp="${escapeHtml(w.id)}" aria-label="経由地削除">×</button></span>`,
        )
        .join("");

      const pickWpActive = this.tool === "pick-waypoint";
      const headerCarsTxt = selectedTrain
        ? selectedTrain.cars > 0
          ? `${selectedTrain.cars}両`
          : "編成未割当"
        : "";
      const evalRes = this.getEval();
      const diagnostics = this.getDiagnostics();
      const errDiagCount = diagnostics.filter((d) => d.severity === "error").length;
      const warnDiagCount = diagnostics.length - errDiagCount;
      const warpConflicts = evalRes.conflicts.filter((c) => c.kind === "trainset_warp");
      const platMismatchConflicts = warpConflicts.filter((c) => c.id.startsWith("cf-warp-plat-"));
      const selectedTrainWarps = selectedTrain
        ? warpConflicts.filter((c) => c.trainIds.includes(selectedTrain.id))
        : [];
      const batchCount = this.selectedBatchTrainIds.size;
      const uncertainPlatCount = this.timetable.trains.reduce(
        (sum, tr) => sum + tr.stops.filter((s) => s.platformUncertain).length,
        0,
      );

      el.innerHTML = `
        ${subtabHtml}
        ${this.buildTimetableCompareBarHtml()}
        ${
          uncertainPlatCount > 0
            ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
                 <span>OuDia取込による未確定番線（複数番線駅）が <strong>${uncertainPlatCount}</strong> 箇所あります。</span>
                 <button type="button" id="btn-resolve-uncertain-plats" class="primary" style="min-height:24px;padding:1px 8px">未確定番線を自動補完</button>
               </div>`
            : ""
        }
        ${
          diagnostics.length > 0
            ? `<div class="diag-bar ${errDiagCount > 0 ? "is-error" : "is-warn"}">
                 <div class="btn-row" style="justify-content:space-between;width:100%">
                   <span>リアルタイム診断: エラー <strong>${errDiagCount}</strong> 件 / 警告 <strong>${warnDiagCount}</strong> 件（編集は続行できます）</span>
                   <button type="button" id="btn-toggle-diags" style="min-height:22px;padding:1px 7px">${this.showDiagnosticsPanel ? "閉じる" : "一覧を見る"}</button>
                 </div>
                 ${
                   this.showDiagnosticsPanel
                     ? `<ul class="diag-list">${diagnostics
                         .slice(0, 30)
                         .map(
                           (d) =>
                             `<li class="${d.severity === "error" ? "diag-err" : "diag-warn"}" data-diag-train="${escapeHtml(d.trainIds[0] ?? "")}" style="cursor:pointer">[${escapeHtml(d.kind)}] ${escapeHtml(d.message)}</li>`,
                         )
                         .join("")}</ul>`
                     : ""
                 }
               </div>`
            : ""
        }
        ${
          warpConflicts.length > 0
            ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
                 <span>番線不整合・運用ワープ警告が ${warpConflicts.length} 件あります（${escapeHtml(warpConflicts[0].message)}）</span>
                 ${
                   platMismatchConflicts.length > 0
                     ? `<button type="button" id="btn-auto-align-turnback-platforms" class="primary" style="min-height:24px;padding:1px 8px">番線不整合を自動修正</button>`
                     : ""
                 }
               </div>`
            : ""
        }
        <div class="stack-split">
          <div id="section-train-list" class="panel-section">
            <div class="btn-row" style="justify-content:space-between;margin-bottom:4px">
              <h3 style="border:none;margin:0;padding:0">列車一覧（${this.timetable.trains.length}本）</h3>
              <div class="btn-row" style="font-size:0.72rem">
                ${
                  batchCount > 0 || this.copiedTrainIds.length > 0
                    ? `<span class="status-tag">選択 ${batchCount}本</span>
                       <label class="tool-label">シフト<input type="number" id="inp-batch-shift" value="${escapeHtml(this.batchShiftMin)}" style="width:44px;min-height:22px;padding:1px 3px"/>分</label>
                       <button type="button" id="btn-batch-shift-minus" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">−シフト</button>
                       <button type="button" id="btn-batch-shift-plus" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">＋シフト</button>
                       <button type="button" id="btn-batch-copy" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">コピー</button>
                       <button type="button" id="btn-batch-paste" ${this.copiedTrainIds.length === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">貼付</button>
                       <label class="tool-label"><input type="number" id="inp-batch-dup-int" min="1" max="120" value="${escapeHtml(this.batchDupIntervalMin)}" style="width:42px;min-height:22px;padding:1px 3px"/>分×<input type="number" id="inp-batch-dup-cnt" min="1" max="20" value="${escapeHtml(this.batchDupCount)}" style="width:36px;min-height:22px;padding:1px 3px"/>回</label>
                       <button type="button" id="btn-batch-dup" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">複製</button>
                       <button type="button" id="btn-batch-del" class="danger" ${batchCount === 0 ? "disabled" : ""} style="min-height:22px;padding:1px 5px">削除</button>`
                    : `<span style="color:var(--ink-muted)">チェックボックスで複数選択・一括シフト/複製が可能</span>`
                }
              </div>
            </div>
            <div class="inner-split">
              <div data-scroll-key="train-list" class="panel-scroll-box">
                <table class="ledger-table">
                  <thead><tr><th style="width:24px;text-align:center"><input type="checkbox" id="chk-batch-all" ${allBatchSelected ? "checked" : ""} aria-label="全列車選択"/></th><th>列番</th><th>運用</th><th>種別</th><th>区間</th><th>始発</th></tr></thead>
                  <tbody id="tbody-train-list">${trainListRows || `<tr><td colspan="6">列車なし</td></tr>`}</tbody>
                </table>
              </div>
              <form id="form-add-custom-train" class="inner-add-box">
                <h4>列車の追加</h4>
                <div class="field-grid">
                  <div class="field"><label for="ct-class">種別</label>
                    <select id="ct-class">
                      <option value="local" ${this.customTrainDraft.trainClass === "local" ? "selected" : ""}>普通</option>
                      <option value="rapid" ${this.customTrainDraft.trainClass === "rapid" ? "selected" : ""}>快速</option>
                      <option value="express" ${this.customTrainDraft.trainClass === "express" ? "selected" : ""}>特急</option>
                      <option value="deadhead" ${this.customTrainDraft.trainClass === "deadhead" ? "selected" : ""}>回送</option>
                    </select>
                  </div>
                  <div class="field"><label for="ct-dep">始発時刻</label><input id="ct-dep" type="text" value="${escapeHtml(this.customTrainDraft.depText)}"/></div>
                  <div class="field"><label for="ct-start">始発駅・車庫</label><select id="ct-start">${groupOptions}</select></div>
                  <div class="field"><label for="ct-end">終着駅・車庫</label><select id="ct-end">${groupOptions}</select></div>
                  <div class="field"><label for="ct-set">割当編成（任意・両数連動）</label><select id="ct-set">${assignOptions}</select></div>
                  <div class="field"><label for="ct-wp">経由地（任意・環状/支線/停目用）</label>
                    <select id="ct-wp"><option value="">指定なし</option>${wpOptionsHtml}</select>
                  </div>
                  <div class="field"><label for="ct-sb-dwell">入換・SB停車秒（任意）</label>
                    <input id="ct-sb-dwell" type="number" min="5" max="600" placeholder="自動(停目30/駅90)" style="min-height:26px"/>
                  </div>
                </div>
                <div style="font-size:0.69rem;color:var(--ink-muted);margin-bottom:4px">※両数は割当編成で自動決定。出庫・入庫は車庫を選んで回送スジを追加してください。</div>
                <div id="ct-reach-box" style="margin-bottom:5px"></div>
                <div class="btn-row">
                  <button type="submit" class="primary">列車を追加（種別停車自動適用）</button>
                  <button type="button" id="btn-auto-tt-mini">ダイヤ自動生成</button>
                  <button type="button" id="btn-import-oud" title="OuDia(.oud/.oud2)テキストから列車時刻表を取込">.oud読込</button>
                  <button type="button" id="btn-export-oud" title="現在のダイヤをOuDia(.oud)形式で出力">.oud出力</button>
                </div>
              </form>
            </div>
          </div>

          <div id="section-train-stops" class="panel-section">
            <div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
              <h3 style="border:none;margin:0;padding:0">
                ${selectedTrain ? `駅別発着時刻: ${escapeHtml(selectedTrain.number)}（${trainClassLabel(selectedTrain.trainClass)} ${headerCarsTxt} / ${selectedTrain.direction === "outbound" ? "下り奇数" : "上り偶数"}）` : "列車を選択してください"}
              </h3>
              <div class="btn-row">
                ${selectedTrain ? `<button type="button" id="btn-recalc-train-times" style="min-height:24px;padding:1px 7px">時刻自動調整</button>` : ""}
                <label class="tool-label"><input type="checkbox" id="chk-cascade-time" ${this.cascadeTimeEdit ? "checked" : ""}/>以降の時刻を連動シフト</label>
                ${selectedTrain ? `<button type="button" id="btn-del-train" class="danger">列車削除</button>` : ""}
              </div>
            </div>
            ${
              selectedTrain && idDraft
                ? `<div class="btn-row" style="margin-bottom:5px;justify-content:space-between">
                     <div class="btn-row">
                       <label class="tool-label">列車番号 <input type="text" id="inp-edit-tr-num" value="${escapeHtml(idDraft.number)}" style="width:76px;min-height:24px;padding:1px 4px"/></label>
                       <label class="tool-label">割当編成 <select id="sel-edit-tr-set" style="min-height:24px;padding:1px 4px">${assignOptions}</select></label>
                       <button type="button" id="btn-apply-tr-id" style="min-height:24px;padding:1px 8px">番号・割当更新</button>
                     </div>
                     <div class="btn-row" style="font-size:0.71rem">
                       <label class="tool-label">以降自動:
                         <select id="sel-autofill-plat-policy" aria-label="自動補完の番線方針" style="min-height:22px;padding:1px 4px;font-size:0.71rem">
                           <option value="free-first" ${this.autoFillPlatformPolicy === "free-first" ? "selected" : ""}>空き番線優先</option>
                           <option value="keep-fixed" ${this.autoFillPlatformPolicy === "keep-fixed" ? "selected" : ""}>番線固定</option>
                         </select>
                       </label>
                       <label class="tool-label"><input type="checkbox" id="chk-autofill-preserve" ${this.autoFillPreserveManual ? "checked" : ""}/>手入力・SB保護</label>
                       <label class="tool-label"><input type="checkbox" id="chk-autofill-pair" ${this.autoFillAutoPairTurnback ? "checked" : ""}/>折返し自動ペア</label>
                     </div>
                   </div>
                   <div data-scroll-key="stop-table" class="panel-scroll-box">
                     <table class="ledger-table">
                       <thead><tr><th>駅・車庫</th><th>着時刻</th><th>発／通過時刻</th><th>余裕</th><th>通過</th><th>番線</th><th>自動</th></tr></thead>
                       <tbody>${stopRows}</tbody>
                     </table>
                   </div>
                   <div class="panel-fixed-foot">
                     <div class="btn-row" style="justify-content:space-between">
                       <strong style="font-size:0.75rem">運行経路・経由地（支線・環状線用）</strong>
                       <div class="btn-row">
                         <span class="status-tag ${isUnreachable ? "danger" : amb?.ambiguous ? "warn" : "ok"}">${isUnreachable ? "到達不能" : amb?.ambiguous ? "複数経路あり" : "経路一意"}</span>
                         ${isUnreachable ? `<button type="button" id="btn-tr-open-reach" style="min-height:22px;padding:1px 7px">到達経路図で確認</button>` : ""}
                       </div>
                     </div>
                     ${
                       selectedTrainWarps.length > 0
                         ? selectedTrainWarps
                             .map(
                               (wc) =>
                                 `<div class="warning-box" style="margin:3px 0">${escapeHtml(wc.message)}</div>`,
                             )
                             .join("")
                         : ""
                     }
                     ${
                       failingLeg
                         ? `<div class="warning-box" style="margin:3px 0">区間 <strong>${escapeHtml(failingLeg.label)}</strong> が到達不能です。「到達経路図で確認」から各駅の接続・信号方向を確認してください。</div>`
                         : amb
                           ? `<div style="font-size:0.72rem;color:var(--ink-muted);margin:2px 0">${escapeHtml(amb.message)}</div>`
                           : ""
                     }
                     <div class="waypoint-strip">${wpChips || `<span style="font-size:0.72rem;color:var(--ink-muted)">経由地未指定（最短・信号許可経路で走行）</span>`}</div>
                     <div class="btn-row">
                       <select id="sel-add-wp" aria-label="経由地候補" style="max-width:210px">${wpOptionsHtml}</select>
                       <button type="button" id="btn-add-wp">経由地を追加</button>
                       <button type="button" id="btn-pick-wp-map" class="${pickWpActive ? "active" : ""}">${pickWpActive ? "地図から選択中…（終了）" : "地図から選択"}</button>
                     </div>
                   </div>`
                : `<div class="info-box">上の列車一覧から編集対象を選択してください。</div>`
            }
          </div>
        </div>
      `;

      this.bindTimetableSubTabButtons(el);
      this.bindTimetableCompareBar(el);
      this.bindAutoAlignTurnbackButton(el);

      el.querySelector("#btn-resolve-uncertain-plats")?.addEventListener("click", () => {
        this.pushUndoSnapshot("未確定番線の自動補完");
        const res = resolveUncertainPlatforms(this.trackGraph, this.timetable);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`未確定番線 ${res.resolvedStops} 箇所（${res.affectedTrains}本）を空き番線・方向基準で自動補完しました。`, "ok");
      });

      el.querySelector("#sel-autofill-plat-policy")?.addEventListener("change", (e) => {
        this.autoFillPlatformPolicy = (e.target as HTMLSelectElement).value as typeof this.autoFillPlatformPolicy;
      });
      el.querySelector("#chk-autofill-preserve")?.addEventListener("change", (e) => {
        this.autoFillPreserveManual = (e.target as HTMLInputElement).checked;
      });
      el.querySelector("#chk-autofill-pair")?.addEventListener("change", (e) => {
        this.autoFillAutoPairTurnback = (e.target as HTMLInputElement).checked;
      });

      const ctClassEl = el.querySelector("#ct-class") as HTMLSelectElement;
      const ctStartEl = el.querySelector("#ct-start") as HTMLSelectElement;
      const ctEndEl = el.querySelector("#ct-end") as HTMLSelectElement;
      const ctDepEl = el.querySelector("#ct-dep") as HTMLInputElement;
      const ctSetEl = el.querySelector("#ct-set") as HTMLSelectElement;
      const ctWpEl = el.querySelector("#ct-wp") as HTMLSelectElement;
      const ctReachBox = el.querySelector("#ct-reach-box") as HTMLElement;

      ctStartEl.value = this.customTrainDraft.startNodeId;
      ctEndEl.value = this.customTrainDraft.endNodeId;
      ctSetEl.value = this.customTrainDraft.trainsetId;
      if (this.customTrainDraft.initialWaypointRaw) {
        ctWpEl.value = this.customTrainDraft.initialWaypointRaw;
      }

      const updateCustomTrainReachPreview = () => {
        const startId = this.customTrainDraft.startNodeId;
        const endId = this.customTrainDraft.endNodeId;
        const wpObj = this.parseWaypointRaw(this.customTrainDraft.initialWaypointRaw);
        const wps = wpObj ? [wpObj] : [];
        if (!startId || !endId) {
          ctReachBox.innerHTML = "";
          return;
        }
        const match = computeBestStationRoute(this.trackGraph, startId, endId, wps);
        if (match) {
          const fromN = this.trackGraph.nodes.find((n) => n.id === match.fromNodeId);
          const toN = this.trackGraph.nodes.find((n) => n.id === match.toNodeId);
          const platInfo =
            fromN?.platformNumber && toN?.platformNumber
              ? `（発${fromN.platformNumber}番→着${toN.platformNumber}番）`
              : "";
          ctReachBox.innerHTML = `<div class="info-box" style="margin:0;color:var(--ok);border-color:var(--ok);background:var(--ok-bg)">経路確認: 到達可能 ${(match.distanceM / 1000).toFixed(1)}km ${escapeHtml(platInfo)}</div>`;
        } else {
          const fg = getNodeGroupId(this.trackGraph, startId);
          const tg = getNodeGroupId(this.trackGraph, endId);
          const report = analyzeStationReachability(this.trackGraph);
          const reason = report.matrix[fg]?.[tg]?.reasonText ?? "経路が見つかりません";
          ctReachBox.innerHTML = `<div class="warning-box" style="margin:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px">
            <span>到達不能: ${escapeHtml(reason)}</span>
            <button type="button" id="btn-ct-open-reach" style="min-height:22px;padding:1px 6px">到達経路図で確認</button>
          </div>`;
          ctReachBox.querySelector("#btn-ct-open-reach")?.addEventListener("click", () => {
            this.openReachabilityView(fg, tg);
          });
        }
      };

      updateCustomTrainReachPreview();

      ctClassEl.addEventListener("change", () => {
        this.customTrainDraft.trainClass = ctClassEl.value as TrainClass;
      });
      ctStartEl.addEventListener("change", () => {
        this.customTrainDraft.startNodeId = ctStartEl.value;
        updateCustomTrainReachPreview();
      });
      ctEndEl.addEventListener("change", () => {
        this.customTrainDraft.endNodeId = ctEndEl.value;
        updateCustomTrainReachPreview();
      });
      ctDepEl.addEventListener("input", () => {
        this.customTrainDraft.depText = ctDepEl.value;
      });
      ctSetEl.addEventListener("change", () => {
        this.customTrainDraft.trainsetId = ctSetEl.value;
      });
      ctWpEl.addEventListener("change", () => {
        this.customTrainDraft.initialWaypointRaw = ctWpEl.value;
        updateCustomTrainReachPreview();
      });

      el.querySelector("#btn-toggle-diags")?.addEventListener("click", () => {
        this.showDiagnosticsPanel = !this.showDiagnosticsPanel;
        this.renderTimetablePane();
      });
      el.querySelectorAll<HTMLElement>("[data-diag-train]").forEach((li) => {
        li.addEventListener("click", () => {
          const tid = li.dataset.diagTrain;
          if (!tid) return;
          this.selectedTrainId = tid;
          this.refreshSelectedHighlightOnly();
          this.renderTimetablePane();
          this.renderCanvas();
        });
      });

      // 複数選択チェックボックス＆列車選択はイベント委譲で O(1) バインド
      el.querySelector<HTMLInputElement>("#chk-batch-all")?.addEventListener("change", (e) => {
        const checked = (e.target as HTMLInputElement).checked;
        if (checked) {
          this.selectedBatchTrainIds = new Set(this.timetable.trains.map((t) => t.id));
        } else {
          this.selectedBatchTrainIds.clear();
        }
        this.renderTimetablePane();
      });
      const tbodyTrainList = el.querySelector<HTMLTableSectionElement>("#tbody-train-list");
      tbodyTrainList?.addEventListener("click", (e) => {
        const tgt = e.target as HTMLElement | null;
        if (tgt?.matches("[data-batch-check]")) return;
        const row = tgt?.closest<HTMLElement>("[data-pick-train]");
        if (!row) return;
        this.selectedTrainId = row.dataset.pickTrain ?? null;
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
      });
      tbodyTrainList?.addEventListener("change", (e) => {
        const chk = (e.target as HTMLElement | null)?.closest<HTMLInputElement>("[data-batch-check]");
        if (!chk) return;
        const tid = chk.dataset.batchCheck!;
        if (chk.checked) this.selectedBatchTrainIds.add(tid);
        else this.selectedBatchTrainIds.delete(tid);
        this.renderTimetablePane();
      });

      if (this.trainListChunkRaf !== null) {
        cancelAnimationFrame(this.trainListChunkRaf);
        this.trainListChunkRaf = null;
      }
      if (tbodyTrainList && remainingTrains.length > 0) {
        let offset = 0;
        const appendNextChunk = () => {
          this.trainListChunkRaf = null;
          if (!tbodyTrainList.isConnected) return;
          const slice = remainingTrains.slice(offset, offset + INITIAL_TRAIN_CHUNK);
          if (slice.length === 0) return;
          tbodyTrainList.insertAdjacentHTML("beforeend", slice.map(buildTrainRowHtml).join(""));
          offset += slice.length;
          if (offset < remainingTrains.length) {
            this.trainListChunkRaf = requestAnimationFrame(appendNextChunk);
          }
        };
        this.trainListChunkRaf = requestAnimationFrame(appendNextChunk);
      }
      const shiftInp = el.querySelector<HTMLInputElement>("#inp-batch-shift");
      shiftInp?.addEventListener("input", () => {
        this.batchShiftMin = shiftInp.value;
      });
      const dupIntInp = el.querySelector<HTMLInputElement>("#inp-batch-dup-int");
      dupIntInp?.addEventListener("input", () => {
        this.batchDupIntervalMin = dupIntInp.value;
      });
      const dupCntInp = el.querySelector<HTMLInputElement>("#inp-batch-dup-cnt");
      dupCntInp?.addEventListener("input", () => {
        this.batchDupCount = dupCntInp.value;
      });
      const runBatchShift = (sign: 1 | -1) => {
        const ids = Array.from(this.selectedBatchTrainIds);
        const mins = Math.max(1, Math.round(Math.abs(Number(this.batchShiftMin) || 5)));
        if (ids.length === 0) return;
        this.pushUndoSnapshot(`一括シフト（${ids.length}本 / ${sign > 0 ? "+" : "-"}${mins}分）`);
        this.timetable = shiftTrainsBatch(this.timetable, ids, sign * mins * 60);
        this.resetSimulation();
        this.setBanner(`${ids.length} 本の列車を ${sign > 0 ? "+" : "-"}${mins} 分シフトしました。`, "ok");
      };
      el.querySelector("#btn-batch-shift-minus")?.addEventListener("click", () => runBatchShift(-1));
      el.querySelector("#btn-batch-shift-plus")?.addEventListener("click", () => runBatchShift(1));
      el.querySelector("#btn-batch-copy")?.addEventListener("click", () => {
        this.copiedTrainIds = Array.from(this.selectedBatchTrainIds);
        this.renderTimetablePane();
        this.setBanner(`${this.copiedTrainIds.length} 本の列車をコピーしました（「貼付」で複製できます）。`, "info");
      });
      el.querySelector("#btn-batch-paste")?.addEventListener("click", () => {
        if (this.copiedTrainIds.length === 0) return;
        const mins = Math.max(1, Math.round(Math.abs(Number(this.batchShiftMin) || 5)));
        this.pushUndoSnapshot(`コピー貼付（${this.copiedTrainIds.length}本）`);
        const res = duplicateTrainsWithInterval(this.trackGraph, this.timetable, this.copiedTrainIds, mins * 60, 1);
        this.timetable = res.timetable;
        this.selectedBatchTrainIds = new Set(res.createdIds);
        this.resetSimulation();
        this.setBanner(`${res.createdIds.length} 本の列車を +${mins} 分ずらして貼り付けました（未割当スジ）。`, "ok");
      });
      el.querySelector("#btn-batch-dup")?.addEventListener("click", () => {
        const ids = Array.from(this.selectedBatchTrainIds);
        const intMin = Math.max(1, Math.round(Number(this.batchDupIntervalMin) || 10));
        const cnt = Math.max(1, Math.min(20, Math.round(Number(this.batchDupCount) || 1)));
        if (ids.length === 0) return;
        this.pushUndoSnapshot(`間隔複製（${ids.length}本×${cnt}回）`);
        const res = duplicateTrainsWithInterval(this.trackGraph, this.timetable, ids, intMin * 60, cnt);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`${intMin}分間隔×${cnt}回で ${res.createdIds.length} 本の列車を複製しました（未割当スジ）。`, "ok");
      });
      el.querySelector("#btn-batch-del")?.addEventListener("click", () => {
        const ids = Array.from(this.selectedBatchTrainIds);
        if (ids.length === 0) return;
        this.pushUndoSnapshot(`一括削除（${ids.length}本）`);
        this.timetable = deleteTrainsBatch(this.timetable, ids);
        this.selectedBatchTrainIds.clear();
        this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
        this.resetSimulation();
        this.setBanner(`${ids.length} 本の列車を削除しました（上部「元に戻す」で復元可）。`, "info");
      });

      // [data-pick-train] は #tbody-train-list のイベント委譲で処理済み

      const editNumInp = el.querySelector("#inp-edit-tr-num") as HTMLInputElement | null;
      const editSetSel = el.querySelector("#sel-edit-tr-set") as HTMLSelectElement | null;
      if (selectedTrain && editNumInp && editSetSel && idDraft) {
        editSetSel.value = idDraft.trainsetId;
        editNumInp.addEventListener("input", () => {
          const d = this.trainIdentityDraftById.get(selectedTrain.id) ?? {
            number: selectedTrain.number,
            trainsetId: selectedTrain.trainsetId ?? "",
          };
          d.number = editNumInp.value;
          this.trainIdentityDraftById.set(selectedTrain.id, d);
        });
        editNumInp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            (el.querySelector("#btn-apply-tr-id") as HTMLButtonElement | null)?.click();
          }
        });
        editSetSel.addEventListener("change", () => {
          const d = this.trainIdentityDraftById.get(selectedTrain.id) ?? {
            number: selectedTrain.number,
            trainsetId: selectedTrain.trainsetId ?? "",
          };
          d.trainsetId = editSetSel.value;
          this.trainIdentityDraftById.set(selectedTrain.id, d);
        });
      }

      const selAddWp = el.querySelector("#sel-add-wp") as HTMLSelectElement | null;
      if (selAddWp) {
        if (this.selectedAddWpValue && Array.from(selAddWp.options).some((o) => o.value === this.selectedAddWpValue)) {
          selAddWp.value = this.selectedAddWpValue;
        }
        selAddWp.addEventListener("change", () => {
          this.selectedAddWpValue = selAddWp.value;
        });
      }

      el.querySelector("#btn-recalc-train-times")?.addEventListener("click", () => {
        if (!selectedTrain) return;
        this.pushUndoSnapshot(`時刻・ホーム自動入力（${selectedTrain.number}）`);
        const res = autoFillTrainFromStop(this.trackGraph, this.timetable, selectedTrain.id, 0, {
          platformPolicy: this.autoFillPlatformPolicy,
          preserveManualAndSwitchback: this.autoFillPreserveManual,
          autoPairTurnback: this.autoFillAutoPairTurnback,
        });
        this.timetable = res.timetable;
        this.resetSimulation();
        const pairNote = res.pairedTrainNumber ? `／折返し編成自動ペア: ${res.pairedTrainNumber}` : "";
        this.setBanner(
          `列車 ${selectedTrain.number} の発着・通過時刻（${res.updatedStops}駅）とホーム（変更${res.reassignedPlatforms}件）を自動入力しました${pairNote}。`,
          "ok",
        );
      });

      el.querySelectorAll<HTMLButtonElement>("[data-autofill-from]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!selectedTrain) return;
          const idx = Number(btn.dataset.autofillFrom);
          this.pushUndoSnapshot(`途中駅以降自動入力（${selectedTrain.number}）`);
          const res = autoFillTrainFromStop(this.trackGraph, this.timetable, selectedTrain.id, idx, {
            platformPolicy: this.autoFillPlatformPolicy,
            preserveManualAndSwitchback: this.autoFillPreserveManual,
            autoPairTurnback: this.autoFillAutoPairTurnback,
          });
          this.timetable = res.timetable;
          this.resetSimulation();
          const pairNote = res.pairedTrainNumber ? `／折返し編成自動ペア: ${res.pairedTrainNumber}` : "";
          this.setBanner(
            `列車 ${selectedTrain.number} の${idx + 1}駅目以降 ${res.updatedStops} 駅の時刻とホーム（変更${res.reassignedPlatforms}件）を自動入力しました${pairNote}。`,
            "ok",
          );
        });
      });

      el.querySelector("#btn-tr-open-reach")?.addEventListener("click", () => {
        const fromId = failingLeg?.fromNodeId ?? selectedTrain?.stops[0]?.nodeId ?? null;
        const toId = failingLeg?.toNodeId ?? selectedTrain?.stops[selectedTrain.stops.length - 1]?.nodeId ?? null;
        this.openReachabilityView(
          fromId ? getNodeGroupId(this.trackGraph, fromId) : null,
          toId ? getNodeGroupId(this.trackGraph, toId) : null,
        );
      });

      el.querySelector("#btn-apply-tr-id")?.addEventListener("click", () => {
        if (!selectedTrain) return;
        const num = (el.querySelector("#inp-edit-tr-num") as HTMLInputElement).value;
        const nextSetId = (el.querySelector("#sel-edit-tr-set") as HTMLSelectElement).value || null;
        this.pushUndoSnapshot(`列車番号・割当変更（${selectedTrain.number}）`);
        let nextTt = updateTrainIdentity(this.timetable, selectedTrain.id, { number: num });
        nextTt = assignTrainToTrainset(this.trackGraph, nextTt, selectedTrain.id, nextSetId);
        this.timetable = nextTt;
        this.trainIdentityDraftById.delete(selectedTrain.id);
        this.resetSimulation();
        this.setBanner(
          `列車 ${num} を更新しました（編成: ${nextSetId ?? "未割当（スジのみ）"}）。`,
          "ok",
        );
      });

      el.querySelector("#chk-cascade-time")?.addEventListener("change", (e) => {
        this.cascadeTimeEdit = (e.target as HTMLInputElement).checked;
      });

      el.querySelector("#btn-auto-tt-mini")?.addEventListener("click", () => {
        this.pushUndoSnapshot("ダイヤ自動生成");
        this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
        this.trainIdentityDraftById.clear();
        this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
        this.resetSimulation();
        this.setBanner("ダイヤを自動生成しました（支線・途中始発・回送含む）。", "ok");
      });
      el.querySelector("#btn-import-oud")?.addEventListener("click", () => {
        (this.root.querySelector("#oud-file-input") as HTMLInputElement | null)?.click();
      });
      el.querySelector("#btn-export-oud")?.addEventListener("click", () => {
        const text = exportOudiaText(this.trackGraph, this.timetable);
        const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${this.demandMap.id}.oud`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        this.setBanner(`OuDia形式（${this.demandMap.id}.oud）を出力しました。`, "ok");
      });

      el.querySelector("#btn-del-train")?.addEventListener("click", () => {
        if (!selectedTrain) return;
        this.pushUndoSnapshot(`列車削除（${selectedTrain.number}）`);
        this.trainIdentityDraftById.delete(selectedTrain.id);
        this.timetable = {
          ...this.timetable,
          trains: this.timetable.trains.filter((t) => t.id !== selectedTrain.id),
        };
        this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
        this.resetSimulation();
        this.setBanner(`列車 ${selectedTrain.number} を削除しました（上部「元に戻す」で復元可）。`, "info");
      });

      el.querySelector("#btn-add-wp")?.addEventListener("click", () => {
        if (!selectedTrain) return;
        const raw = (el.querySelector("#sel-add-wp") as HTMLSelectElement).value;
        const [kind, refId, ...lblParts] = raw.split(":");
        if (!kind || !refId) return;
        this.handlePickWaypoint({
          kind: kind as RouteWaypoint["kind"],
          refId,
          label: lblParts.join(":") || refId,
        });
      });

      el.querySelector("#btn-pick-wp-map")?.addEventListener("click", () => {
        if (this.tool === "pick-waypoint") {
          this.tool = "select";
          this.syncToolStrip();
          this.renderTimetablePane();
          this.setBanner("経由地の地図選択を終了しました。", "info");
        } else {
          this.tool = "pick-waypoint";
          this.syncToolStrip();
          this.renderTimetablePane();
          this.setBanner("地図上で駅・信号・線路をクリックして経由地を追加してください（Escで終了）。", "info");
        }
      });

      el.querySelectorAll<HTMLButtonElement>("[data-del-wp]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!selectedTrain) return;
          this.pushUndoSnapshot("経由地削除");
          const id = btn.dataset.delWp!;
          const nextWps = (selectedTrain.waypoints ?? []).filter((w) => w.id !== id);
          this.timetable = updateTrainWaypoints(this.timetable, selectedTrain.id, nextWps);
          this.resetSimulation();
        });
      });

      el.querySelector("#form-add-custom-train")?.addEventListener("submit", (e) => {
        e.preventDefault();
        const trainClass = ctClassEl.value as TrainClass;
        const startNodeId = ctStartEl.value;
        const endNodeId = ctEndEl.value;
        const parsedDep = tryParseTimeToSec(ctDepEl.value);
        if (parsedDep === null) {
          this.setBanner(`始発時刻は「07:45」または「07:45:00」形式で入力してください（入力値: ${ctDepEl.value}）。`, "warn");
          ctDepEl.focus();
          return;
        }
        const trainsetId = ctSetEl.value || undefined;
        const initWp = this.parseWaypointRaw(ctWpEl.value);
        const sNode = this.trackGraph.nodes.find((n) => n.id === startNodeId);
        const eNode = this.trackGraph.nodes.find((n) => n.id === endNodeId);
        const dir: "outbound" | "inbound" = (sNode?.km ?? 0) <= (eNode?.km ?? 0) ? "outbound" : "inbound";
        const num = suggestTrainNumber(
          dir,
          trainClass,
          this.timetable.trains.map((t) => t.number),
        );
        const classPreset = ensureClassPresets(this.trackGraph, this.timetable)[trainClass];

        const sbDwellRaw = (this.getPanelEl("timetable").querySelector("#ct-sb-dwell") as HTMLInputElement | null)?.value?.trim();
        const switchbackDwellSec = sbDwellRaw ? Math.max(5, Math.min(600, Number(sbDwellRaw))) : undefined;
        const sched = createCustomTrainSchedule(this.trackGraph, {
          number: num,
          trainClass,
          startNodeId,
          endNodeId,
          departSec: parsedDep,
          isDeadhead: trainClass === "deadhead",
          waypoints: initWp ? [initWp] : undefined,
          classPreset,
          existingTrains: this.timetable.trains,
          ...(switchbackDwellSec !== undefined && Number.isFinite(switchbackDwellSec)
            ? { switchbackDwellSec }
            : {}),
        });
        if (!sched) {
          const fg = getNodeGroupId(this.trackGraph, startNodeId);
          const tg = getNodeGroupId(this.trackGraph, endNodeId);
          this.setBanner("指定した始発・終着駅間が到達不能です。「到達経路図で確認」から接続・信号方向を確認してください。", "danger");
          this.reachOriginGroupId = fg;
          this.reachTargetGroupId = tg;
          return;
        }
        this.pushUndoSnapshot(`列車追加（${sched.number}）`);
        let nextTt: Timetable = { ...this.timetable, trains: [...this.timetable.trains, sched] };
        if (trainsetId) {
          nextTt = assignTrainToTrainset(this.trackGraph, nextTt, sched.id, trainsetId);
        }
        this.timetable = nextTt;
        this.selectedTrainId = sched.id;
        this.resetSimulation();
        const assignedTs = trainsetId ? ensureTrainsets(this.trackGraph, this.timetable).find((ts) => ts.id === trainsetId) : null;
        this.setBanner(
          `列車 ${sched.number}（${trainClassLabel(sched.trainClass)}・${assignedTs ? `${assignedTs.dutyNumber}/${assignedTs.cars}両` : "編成未割当スジ"}）を追加しました（種別停車・通過時刻自動調整済）。`,
          "ok",
        );
      });

      if (selectedTrain) {
        el.querySelectorAll<HTMLInputElement>("[data-stop-idx]").forEach((inp) => {
          // テンキー連続入力: Enter で次の有効な同名セルへ移動
          if (inp.type === "text" && (inp.dataset.field === "arr" || inp.dataset.field === "dep" || inp.dataset.field === "passTime")) {
            inp.addEventListener("keydown", (e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              const curIdx = Number(inp.dataset.stopIdx);
              const fld = inp.dataset.field!;
              let nextSel: string | null = null;
              for (let j = curIdx + 1; j < selectedTrain.stops.length; j++) {
                const cand = el.querySelector<HTMLInputElement>(`[data-stop-idx="${j}"][data-field="${fld}"]:not(:disabled)`);
                if (cand) {
                  nextSel = `[data-stop-idx="${j}"][data-field="${fld}"]`;
                  break;
                }
              }
              this.pendingFocusSelector = nextSel;
              inp.dispatchEvent(new Event("change"));
              if (this.pendingFocusSelector) {
                const target = el.querySelector<HTMLElement>(this.pendingFocusSelector);
                if (target) {
                  target.focus();
                  if (target.tagName === "INPUT" && (target as HTMLInputElement).type === "text") {
                    (target as HTMLInputElement).select();
                  }
                }
                this.pendingFocusSelector = null;
              }
            });
          }
          inp.addEventListener("change", () => {
            const idx = Number(inp.dataset.stopIdx);
            const field = inp.dataset.field!;
            const oldStop = selectedTrain.stops[idx];
            if (!oldStop) return;

            if (field === "platform") {
              const curNode = this.trackGraph.nodes.find((n) => n.id === oldStop.nodeId);
              const maxPlat = curNode?.kind === "depot" ? 16 : 12;
              const pNum = Math.max(1, Math.min(maxPlat, Number(inp.value) || 1));
              this.pushUndoSnapshot(`番線変更（${selectedTrain.number}）`);
              this.timetable = changeTrainStopPlatform(this.trackGraph, this.timetable, selectedTrain.id, idx, pNum);
              this.resetSimulation();
              this.setBanner(
                `列車 ${selectedTrain.number} の${curNode?.kind === "depot" ? "留置番線" : "番線"}を ${pNum}番線 へ変更しました。`,
                "ok",
              );
              return;
            }

            let patch: Parameters<typeof updateTrainStopTimes>[3] = {};
            if (field === "arr") {
              const parsed = tryParseTimeToSec(inp.value);
              if (parsed === null) {
                inp.value = formatHmsInput(oldStop.arrivalSec);
                this.setBanner("時刻は「07:15」または「07:15:00」形式で入力してください。", "warn");
                return;
              }
              patch = { arrivalSec: parsed };
            } else if (field === "dep") {
              const parsed = tryParseTimeToSec(inp.value);
              if (parsed === null) {
                inp.value = formatHmsInput(oldStop.departureSec);
                this.setBanner("時刻は「07:15」または「07:15:00」形式で入力してください。", "warn");
                return;
              }
              patch = { departureSec: parsed };
            } else if (field === "passTime") {
              const raw = inp.value.trim();
              if (raw === "") {
                patch = { pass: true, passTimeSpecified: false };
              } else {
                const parsed = tryParseTimeToSec(raw);
                if (parsed === null) {
                  inp.value = oldStop.passTimeSpecified ? formatHmsInput(oldStop.departureSec) : "";
                  this.setBanner("通過時刻は「07:15」または「07:15:00」形式で入力してください（空欄で自動計算）。", "warn");
                  return;
                }
                patch = { pass: true, passTimeSpecified: true, arrivalSec: parsed, departureSec: parsed };
              }
            } else if (field === "pass") {
              patch = { pass: inp.checked, passTimeSpecified: inp.checked ? false : undefined };
            } else if (field === "overtake") {
              patch = { overtakeWait: inp.checked };
            }

            this.pushUndoSnapshot(`時刻・停車編集（${selectedTrain.number}）`);
            this.timetable = updateTrainStopTimes(
              this.timetable,
              selectedTrain.id,
              idx,
              patch,
              field === "dep" || field === "pass" ? this.cascadeTimeEdit : false,
            );
            this.resetSimulation();
            this.setBanner(`列車 ${selectedTrain.number} の時刻・停車設定を更新しました。`, "ok");
          });
        });
      }
    });
  }

  private renderPatternSubPane(el: HTMLElement, subtabHtml: string) {
    const groups = getStationDisplayGroups(this.trackGraph);
    const stationOpts = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
      )
      .join("");
    const validIds = new Set(this.trackGraph.nodes.map((n) => n.id));
    if (!validIds.has(this.patternDraft.startNodeId)) {
      this.patternDraft.startNodeId = groups.find((g) => g.kind === "station")?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
    }
    if (!validIds.has(this.patternDraft.endNodeId)) {
      const stGroups = groups.filter((g) => g.kind === "station");
      this.patternDraft.endNodeId = stGroups[stGroups.length - 1]?.representativeNodeId ?? this.patternDraft.startNodeId;
    }

    // 既存パターングループ一覧
    const patMap = new Map<string, { id: string; name: string; count: number; minDep: number; maxDep: number; cls: TrainClass; startNodeId: string; endNodeId: string }>();
    for (const tr of this.timetable.trains) {
      if (!tr.patternGroupId || tr.stops.length < 2) continue;
      const dep = tr.stops[0].departureSec;
      const cur = patMap.get(tr.patternGroupId);
      if (cur) {
        cur.count++;
        cur.minDep = Math.min(cur.minDep, dep);
        cur.maxDep = Math.max(cur.maxDep, dep);
      } else {
        patMap.set(tr.patternGroupId, {
          id: tr.patternGroupId,
          name: tr.name || tr.patternGroupId,
          count: 1,
          minDep: dep,
          maxDep: dep,
          cls: tr.trainClass,
          startNodeId: tr.stops[0].nodeId,
          endNodeId: tr.stops[tr.stops.length - 1].nodeId,
        });
      }
    }
    const patRows = Array.from(patMap.values())
      .map(
        (p) => `<tr>
          <td class="num">${escapeHtml(p.id)}</td>
          <td>${escapeHtml(p.name)}（${trainClassLabel(p.cls)}）</td>
          <td class="num">${p.count}本</td>
          <td class="num">${formatHm(p.minDep)}〜${formatHm(p.maxDep)}</td>
          <td class="action-cell">
            <button type="button" data-pat-edit="${escapeHtml(p.id)}">再読込</button>
            <button type="button" data-pat-thin="${escapeHtml(p.id)}" title="2本に1本を残して間引き">2本に1本間引き</button>
            <select data-pat-cls-sel="${escapeHtml(p.id)}" aria-label="置換先種別" style="min-height:22px;padding:1px 3px;font-size:0.7rem">
              <option value="local" ${p.cls === "local" ? "selected" : ""}>普通</option>
              <option value="rapid" ${p.cls === "rapid" ? "selected" : ""}>快速</option>
              <option value="express" ${p.cls === "express" ? "selected" : ""}>特急</option>
            </select>
            <button type="button" data-pat-cls-apply="${escapeHtml(p.id)}">種別置換</button>
            <button type="button" data-pat-fade="${escapeHtml(p.id)}" title="フォームの初回〜最終発車時刻外を整理">境界整理</button>
            <button type="button" data-pat-del="${escapeHtml(p.id)}" class="danger">グループ削除</button>
          </td>
        </tr>`,
      )
      .join("");

    const headMin = Math.max(2, Math.round(this.patternDraft.headwaySec / 60));
    const turnMin = Math.max(1, Math.round((this.patternDraft.turnbackDwellSec ?? 240) / 60));

    el.innerHTML = `
      ${subtabHtml}
      ${this.buildTimetableCompareBarHtml()}
      <div class="stack-split">
        <div class="panel-section">
          <h3>パターンダイヤ生成・一括展開</h3>
          <div class="field-grid" style="grid-template-columns:repeat(auto-fill,minmax(150px,1fr))">
            <div class="field"><label for="pat-id">グループID（同一で一括更新）</label><input id="pat-id" type="text" value="${escapeHtml(this.patternDraft.id)}"/></div>
            <div class="field"><label for="pat-name">パターン名</label><input id="pat-name" type="text" value="${escapeHtml(this.patternDraft.name)}"/></div>
            <div class="field"><label for="pat-class">種別</label>
              <select id="pat-class">
                <option value="local" ${this.patternDraft.trainClass === "local" ? "selected" : ""}>普通</option>
                <option value="rapid" ${this.patternDraft.trainClass === "rapid" ? "selected" : ""}>快速</option>
                <option value="express" ${this.patternDraft.trainClass === "express" ? "selected" : ""}>特急</option>
                <option value="deadhead" ${this.patternDraft.trainClass === "deadhead" ? "selected" : ""}>回送</option>
              </select>
            </div>
            <div class="field"><label for="pat-start">始発駅</label><select id="pat-start">${stationOpts}</select></div>
            <div class="field"><label for="pat-end">終着駅</label><select id="pat-end">${stationOpts}</select></div>
            <div class="field"><label for="pat-first">初回発車時刻</label><input id="pat-first" type="text" value="${formatHm(this.patternDraft.firstDepSec)}"/></div>
            <div class="field"><label for="pat-last">最終発車時刻</label><input id="pat-last" type="text" value="${formatHm(this.patternDraft.lastDepSec)}"/></div>
            <div class="field"><label for="pat-headway">運転間隔（分）</label><input id="pat-headway" type="number" min="2" max="120" value="${headMin}"/></div>
            <div class="field"><label for="pat-turn">折返し時分（分）</label><input id="pat-turn" type="number" min="1" max="60" value="${turnMin}"/></div>
          </div>
          <div class="btn-row" style="margin-bottom:6px">
            <label class="tool-label"><input type="checkbox" id="pat-roundtrip" ${this.patternDraft.roundTrip ? "checked" : ""}/>往復を同時展開</label>
            <button type="button" data-pat-preset="am">朝ラッシュ(06:30-09:30/6分)</button>
            <button type="button" data-pat-preset="day">日中(10:00-16:00/10分)</button>
            <button type="button" data-pat-preset="pm">夕ラッシュ(17:00-20:00/6分)</button>
            <button type="button" data-pat-preset="all">終日(05:00-24:00/15分)</button>
          </div>
          <div class="btn-row">
            <button type="button" id="btn-pat-preview">スジ図でプレビュー</button>
            <button type="button" id="btn-pat-apply" class="primary">ダイヤへ一括展開</button>
            ${this.patternPreviewTrains.length > 0 ? `<button type="button" id="btn-pat-clear-preview">プレビュー解除</button>` : ""}
          </div>
          ${
            this.patternPreviewMeta
              ? `<div class="info-box" style="margin-top:6px">
                   プレビュー中: <strong>${this.patternPreviewTrains.length}本</strong> ／ 概算必要編成数: <strong>${this.patternPreviewMeta.requiredFleetCount}編成</strong>
                   ${this.patternPreviewMeta.warnings.length > 0 ? `<div style="color:var(--warn)">${escapeHtml(this.patternPreviewMeta.warnings.join(" / "))}</div>` : ""}
                 </div>`
              : ""
          }
        </div>
        <div class="panel-section">
          <h3>登録済みパターングループ（${patMap.size}件）</h3>
          <div class="panel-scroll-box">
            <table class="ledger-table">
              <thead><tr><th>ID</th><th>名前（種別）</th><th>本数</th><th>時間帯</th><th>操作</th></tr></thead>
              <tbody>${patRows || `<tr><td colspan="5">まだパターンダイヤは展開されていません。</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    this.bindTimetableSubTabButtons(el);
    this.bindTimetableCompareBar(el);
    const startSel = el.querySelector("#pat-start") as HTMLSelectElement;
    const endSel = el.querySelector("#pat-end") as HTMLSelectElement;
    startSel.value = this.patternDraft.startNodeId;
    endSel.value = this.patternDraft.endNodeId;

    const readDraft = () => {
      const id = (el.querySelector("#pat-id") as HTMLInputElement).value.trim() || "pat-1";
      const name = (el.querySelector("#pat-name") as HTMLInputElement).value.trim() || "パターン";
      const trainClass = (el.querySelector("#pat-class") as HTMLSelectElement).value as TrainClass;
      const startNodeId = startSel.value;
      const endNodeId = endSel.value;
      const firstDepSec = tryParseTimeToSec((el.querySelector("#pat-first") as HTMLInputElement).value) ?? this.patternDraft.firstDepSec;
      const lastDepSec = tryParseTimeToSec((el.querySelector("#pat-last") as HTMLInputElement).value) ?? this.patternDraft.lastDepSec;
      const headwaySec = Math.max(120, (Number((el.querySelector("#pat-headway") as HTMLInputElement).value) || 10) * 60);
      const turnbackDwellSec = Math.max(60, (Number((el.querySelector("#pat-turn") as HTMLInputElement).value) || 4) * 60);
      const roundTrip = (el.querySelector("#pat-roundtrip") as HTMLInputElement).checked;
      this.patternDraft = { id, name, trainClass, startNodeId, endNodeId, firstDepSec, lastDepSec, headwaySec, roundTrip, turnbackDwellSec };
      return this.patternDraft;
    };

    el.querySelectorAll<HTMLButtonElement>("[data-pat-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        readDraft();
        const k = btn.dataset.patPreset;
        if (k === "am") {
          this.patternDraft = { ...this.patternDraft, firstDepSec: 6.5 * 3600, lastDepSec: 9.5 * 3600, headwaySec: 360 };
        } else if (k === "day") {
          this.patternDraft = { ...this.patternDraft, firstDepSec: 10 * 3600, lastDepSec: 16 * 3600, headwaySec: 600 };
        } else if (k === "pm") {
          this.patternDraft = { ...this.patternDraft, firstDepSec: 17 * 3600, lastDepSec: 20 * 3600, headwaySec: 360 };
        } else {
          this.patternDraft = { ...this.patternDraft, firstDepSec: 5 * 3600, lastDepSec: 24 * 3600, headwaySec: 900 };
        }
        this.renderTimetablePane();
      });
    });

    el.querySelector("#btn-pat-preview")?.addEventListener("click", () => {
      const rule = readDraft();
      const res = generatePatternPreviewTrains(this.trackGraph, this.timetable, rule);
      this.patternPreviewTrains = res.trains;
      this.patternPreviewMeta = { requiredFleetCount: res.requiredFleetCount, warnings: res.warnings };
      this.markPanelsDirty(["diagram"]);
      if (this.isViewVisible("diagram")) this.renderDiagramPane();
      this.renderTimetablePane();
      this.setBanner(`パターンプレビューをスジ図へ表示しました（${res.trains.length}本・必要目安 ${res.requiredFleetCount}編成）。`, "info");
    });

    el.querySelector("#btn-pat-clear-preview")?.addEventListener("click", () => {
      this.patternPreviewTrains = [];
      this.patternPreviewMeta = null;
      this.markPanelsDirty(["diagram"]);
      if (this.isViewVisible("diagram")) this.renderDiagramPane();
      this.renderTimetablePane();
    });

    el.querySelector("#btn-pat-apply")?.addEventListener("click", () => {
      const rule = readDraft();
      const res = applyPatternToTimetable(this.trackGraph, this.timetable, rule);
      if (res.addedCount === 0) {
        this.setBanner(res.warnings[0] ?? "パターンを展開できませんでした。", "warn");
        return;
      }
      this.pushUndoSnapshot(`パターンダイヤ展開（${rule.name}）`);
      this.timetable = res.timetable;
      this.patternPreviewTrains = [];
      this.patternPreviewMeta = null;
      this.resetSimulation();
      this.setBanner(`パターン「${rule.name}」を展開しました（${res.addedCount}本・概算必要編成 ${res.requiredFleetCount}編成）。`, "ok");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-pat-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.patEdit!;
        const info = patMap.get(pid);
        if (!info) return;
        this.patternDraft = {
          ...this.patternDraft,
          id: info.id,
          name: info.name,
          trainClass: info.cls,
          startNodeId: info.startNodeId,
          endNodeId: info.endNodeId,
          firstDepSec: info.minDep,
          lastDepSec: info.maxDep,
        };
        this.renderTimetablePane();
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-pat-thin]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.patThin!;
        this.pushUndoSnapshot(`パターン間引き（${pid}）`);
        const res = thinPatternGroup(this.timetable, pid, 2);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`パターングループ「${pid}」を2本に1本間引きしました（${res.removedCount}本削減）。`, "ok");
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-pat-cls-apply]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.patClsApply!;
        const sel = el.querySelector<HTMLSelectElement>(`[data-pat-cls-sel="${CSS.escape(pid)}"]`);
        const nextCls = (sel?.value ?? "rapid") as TrainClass;
        this.pushUndoSnapshot(`パターン種別置換（${pid}→${trainClassLabel(nextCls)}）`);
        const res = replacePatternGroupClass(this.trackGraph, this.timetable, pid, nextCls);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`パターングループ「${pid}」の ${res.updatedCount} 本を「${trainClassLabel(nextCls)}」へ一括置換しました。`, "ok");
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-pat-fade]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.patFade!;
        const rule = readDraft();
        this.pushUndoSnapshot(`パターン境界整理（${pid}）`);
        const res = fadePatternGroupBoundaries(this.timetable, pid, rule.firstDepSec, rule.lastDepSec);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(
          `パターングループ「${pid}」の ${formatHm(rule.firstDepSec)}〜${formatHm(rule.lastDepSec)} 境界外列車 ${res.removedCount} 本を整理しました。`,
          "ok",
        );
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-pat-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.patDel!;
        this.pushUndoSnapshot(`パターングループ削除（${pid}）`);
        this.timetable = deletePatternGroup(this.timetable, pid);
        this.resetSimulation();
        this.setBanner(`パターングループ「${pid}」を削除しました（元に戻すで復元可）。`, "info");
      });
    });
  }

  private renderStationTimetableSubPane(el: HTMLElement, subtabHtml: string) {
    const stations = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "station");
    if (!this.stationTtGroupId || !stations.some((g) => g.id === this.stationTtGroupId)) {
      this.stationTtGroupId = stations[0]?.id ?? null;
    }
    const stationOpts = stations
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${s.trackCount}線)</option>`)
      .join("");

    if (!this.stationTtGroupId) {
      el.innerHTML = `${subtabHtml}<div class="info-box">駅がありません。路線上に駅を配置してください。</div>`;
      this.bindTimetableSubTabButtons(el);
      return;
    }

    const view = buildStationTimetable(this.trackGraph, this.timetable, this.stationTtGroupId, {
      includeDeadhead: this.stationTtIncludeDh,
    });
    const nowSec = this.simState?.timeSec ?? this.timetable.startSec;
    const nextDeps = view.allEntries
      .filter((e) => e.departureSec >= nowSec && (this.stationTtDir === "both" || e.direction === this.stationTtDir))
      .slice(0, 4);

    const buildHourTable = (title: string, bucket: Record<number, typeof view.allEntries>) => {
      const hours = Array.from({ length: 23 }, (_, i) => i + 3); // 03〜25時
      const rows = hours
        .filter((h) => (bucket[h]?.length ?? 0) > 0)
        .map((h) => {
          const cells = (bucket[h] ?? [])
            .map(
              (e) =>
                `<button type="button" class="stt-chip" data-stt-train="${escapeHtml(e.trainId)}" style="border-color:${trainClassColor(e.trainClass)};color:${trainClassColor(e.trainClass)}" title="${escapeHtml(e.number)} ${trainClassLabel(e.trainClass)} ${escapeHtml(e.destinationName)}行 ${e.platform}番線">${String(e.minute).padStart(2, "0")}</button>`,
            )
            .join(" ");
          return `<tr><th class="num" style="width:42px;text-align:center">${String(h).padStart(2, "0")}</th><td>${cells}</td></tr>`;
        })
        .join("");
      return `
        <div class="panel-section">
          <h3>${escapeHtml(title)}</h3>
          <table class="ledger-table stt-table">
            <thead><tr><th>時</th><th>発車分（色: 種別 / クリックで列車選択）</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="2">発車列車なし</td></tr>`}</tbody>
          </table>
        </div>
      `;
    };

    const boardHtml = nextDeps.length > 0
      ? `<div class="dep-board">
           ${nextDeps
             .map(
               (e) =>
                 `<div class="dep-board-item" data-stt-train="${escapeHtml(e.trainId)}" style="cursor:pointer">
                    <span class="num">${formatHm(e.departureSec)}</span>
                    <span style="color:${trainClassColor(e.trainClass)};font-weight:700">${trainClassLabel(e.trainClass)}</span>
                    <span>${escapeHtml(e.destinationName)}行</span>
                    <span class="num">${e.platform}番</span>
                  </div>`,
             )
             .join("")}
         </div>`
      : `<div class="info-box">現在時刻（${formatHm(nowSec)}）以降の発車予定はありません。</div>`;

    el.innerHTML = `
      ${subtabHtml}
      <div class="btn-row no-print" style="margin-bottom:6px;justify-content:space-between">
        <div class="btn-row">
          <label class="tool-label">駅 <select id="sel-stt-station">${stationOpts}</select></label>
          <select id="sel-stt-dir" aria-label="方面フィルタ">
            <option value="both" ${this.stationTtDir === "both" ? "selected" : ""}>両方面</option>
            <option value="outbound" ${this.stationTtDir === "outbound" ? "selected" : ""}>下り</option>
            <option value="inbound" ${this.stationTtDir === "inbound" ? "selected" : ""}>上り</option>
          </select>
          <label class="tool-label"><input type="checkbox" id="chk-stt-dh" ${this.stationTtIncludeDh ? "checked" : ""}/>回送を含む</label>
        </div>
        <div class="btn-row">
          <button type="button" id="btn-stt-csv">CSV出力</button>
          <button type="button" id="btn-stt-print">印刷 / PDF</button>
        </div>
      </div>
      <div class="printable-station-tt">
        <h3 style="margin:0 0 4px;font-size:0.9rem">${escapeHtml(view.stationName)} 発車時刻表（${view.allEntries.length}本）</h3>
        <div style="margin-bottom:6px">${boardHtml}</div>
        <div class="inner-split" style="grid-template-columns:${this.stationTtDir === "both" ? "1fr 1fr" : "1fr"}">
          ${this.stationTtDir === "both" || this.stationTtDir === "outbound" ? buildHourTable("下り方面", view.outboundByHour) : ""}
          ${this.stationTtDir === "both" || this.stationTtDir === "inbound" ? buildHourTable("上り方面", view.inboundByHour) : ""}
        </div>
      </div>
    `;

    this.bindTimetableSubTabButtons(el);
    const stSel = el.querySelector("#sel-stt-station") as HTMLSelectElement;
    stSel.value = this.stationTtGroupId;
    stSel.addEventListener("change", () => {
      this.stationTtGroupId = stSel.value;
      this.renderTimetablePane();
    });
    el.querySelector("#sel-stt-dir")?.addEventListener("change", (e) => {
      this.stationTtDir = (e.target as HTMLSelectElement).value as typeof this.stationTtDir;
      this.renderTimetablePane();
    });
    el.querySelector("#chk-stt-dh")?.addEventListener("change", (e) => {
      this.stationTtIncludeDh = (e.target as HTMLInputElement).checked;
      this.renderTimetablePane();
    });
    el.querySelector("#btn-stt-csv")?.addEventListener("click", () => {
      if (!this.stationTtGroupId) return;
      const csv = exportStationTimetableCsv(this.trackGraph, this.timetable, this.stationTtGroupId, {
        includeDeadhead: this.stationTtIncludeDh,
      });
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${view.stationName}_時刻表.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      this.setBanner(`「${view.stationName}」の駅時刻表 CSV を出力しました。`, "ok");
    });
    el.querySelector("#btn-stt-print")?.addEventListener("click", () => {
      window.print();
    });
    el.querySelectorAll<HTMLElement>("[data-stt-train]").forEach((node) => {
      node.addEventListener("click", () => {
        this.selectedTrainId = node.dataset.sttTrain ?? null;
        this.refreshSelectedHighlightOnly();
        this.renderCanvas();
        if (this.isViewVisible("diagram")) this.refreshDiagramSvgOnly();
      });
    });
  }

  private renderBoxDutySubPane(el: HTMLElement, subtabHtml: string) {
    const diagnostics = this.getDiagnostics();
    const dutyDiags = diagnostics.filter((d) => d.kind === "duty_continuity" || d.kind === "turnback");
    const trainsets = ensureTrainsets(this.trackGraph, this.timetable);
    const unassigned = getUnassignedTrains(this.trackGraph, this.timetable);
    const metrics = computeTimetableComparisonMetrics(
      this.demandMap,
      this.trackGraph,
      this.timetable,
      this.getEval(),
      diagnostics,
    );
    const tsById = new Map(trainsets.map((ts) => [ts.id, ts]));
    const activeTrId = this.boxSelectedTrainId ?? this.selectedTrainId;
    const activeTr = this.timetable.trains.find((t) => t.id === activeTrId) ?? null;

    const tsOpts =
      `<option value="">未割当にする</option>` +
      trainsets
        .map(
          (ts) =>
            `<option value="${escapeHtml(ts.id)}" ${activeTr?.trainsetId === ts.id ? "selected" : ""}>${escapeHtml(ts.dutyNumber)}（${escapeHtml(ts.id)}・${ts.cars}両）</option>`,
        )
        .join("");

    const unassignedRows = unassigned
      .slice(0, 20)
      .map(
        (tr) => `<tr>
          <td class="num">${escapeHtml(tr.number)}</td>
          <td>${trainClassLabel(tr.trainClass)}</td>
          <td class="num">${tr.stops[0] ? formatHm(tr.stops[0].departureSec) : "-"}</td>
          <td><button type="button" data-box-assign-unassigned="${escapeHtml(tr.id)}" ${trainsets.length === 0 ? "disabled" : ""}>選択編成へ割当</button></td>
        </tr>`,
      )
      .join("");

    const depotGapButtons = [
      ...metrics.missingOutboundDepotIds.map((tsId) => {
        const lbl = tsById.get(tsId)?.dutyNumber ?? tsId;
        return `<button type="button" data-fix-depot-out="${escapeHtml(tsId)}" style="min-height:22px;padding:1px 6px;font-size:0.7rem">${escapeHtml(lbl)} 出庫回送追加</button>`;
      }),
      ...metrics.missingInboundDepotIds.map((tsId) => {
        const lbl = tsById.get(tsId)?.dutyNumber ?? tsId;
        return `<button type="button" data-fix-depot-in="${escapeHtml(tsId)}" style="min-height:22px;padding:1px 6px;font-size:0.7rem">${escapeHtml(lbl)} 入庫回送追加</button>`;
      }),
    ].join("");

    el.innerHTML = `
      ${subtabHtml}
      ${this.buildTimetableCompareBarHtml()}
      <div id="box-duty-fleet-summary" class="box-fleet-summary">
        <span>必要編成数(ピーク): <strong>${metrics.requiredFleetCount}</strong>編成（最大同時在線 ${metrics.maxSimultaneousTrains}本）</span>
        <span>割当済稼働編成: <strong>${metrics.assignedTrainsetCount}</strong> / 全${trainsets.length}編成</span>
        <span>未割当スジ: <strong>${metrics.unassignedTrainCount}</strong>本</span>
        <span>出庫欠損: <strong>${metrics.missingOutboundDepotIds.length}</strong>件 ／ 入庫欠損: <strong>${metrics.missingInboundDepotIds.length}</strong>件</span>
        <span class="status-tag ${dutyDiags.length > 0 ? "warn" : "ok"}">運用警告 ${dutyDiags.length}件</span>
      </div>
      ${
        depotGapButtons
          ? `<div id="box-duty-depot-gaps" class="box-depot-gaps">
               <strong>出庫/入庫回送の欠損補完:</strong>
               ${depotGapButtons}
             </div>`
          : ""
      }
      <div class="btn-row" style="margin-bottom:6px;justify-content:space-between">
        <span style="font-size:0.74rem;color:var(--ink-muted)">帯グラフ（箱ダイヤ）をクリックして列車を選択し、運用編成を付け替えできます（赤枠: 駅不一致/時刻逆転、橙枠: 番線不一致/折返し不足）</span>
      </div>
      ${
        activeTr
          ? `<div class="btn-row" style="margin-bottom:6px;padding:4px 6px;background:var(--surface-sub);border:1px solid var(--border)">
               <strong>選択列車: ${escapeHtml(activeTr.number)}</strong>（${trainClassLabel(activeTr.trainClass)}）
               <label class="tool-label">割当編成 <select id="sel-box-reassign">${tsOpts}</select></label>
               <button type="button" id="btn-box-reassign" class="primary">編成を付替</button>
             </div>`
          : ""
      }
      <div class="diagram-wrap" data-scroll-key="box-duty-wrap" style="margin-bottom:8px">
        ${renderBoxDutySvg({
          graph: this.trackGraph,
          timetable: this.timetable,
          selectedTrainId: activeTrId,
          selectedTrainsetId: this.selectedTrainsetId,
          diagnostics,
        })}
      </div>
      <div class="panel-section">
        <h3>未割当スジ（${unassigned.length}本）</h3>
        <div class="panel-scroll-box" style="max-height:150px">
          <table class="ledger-table">
            <thead><tr><th>列番</th><th>種別</th><th>始発</th><th>操作</th></tr></thead>
            <tbody>${unassignedRows || `<tr><td colspan="4">未割当スジはありません。</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `;

    this.bindTimetableSubTabButtons(el);
    this.bindTimetableCompareBar(el);
    el.querySelectorAll<HTMLButtonElement>("[data-fix-depot-out]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tsId = btn.dataset.fixDepotOut!;
        const res = addMissingDepotDeadhead(this.trackGraph, this.timetable, tsId, "outbound");
        if (res.error) {
          this.setBanner(res.error, "warn");
          return;
        }
        this.pushUndoSnapshot(`出庫回送補完（${tsId}）`);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`編成 ${tsId} に出庫回送（${res.createdTrainNumber}）を追加しました。`, "ok");
      });
    });
    el.querySelectorAll<HTMLButtonElement>("[data-fix-depot-in]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tsId = btn.dataset.fixDepotIn!;
        const res = addMissingDepotDeadhead(this.trackGraph, this.timetable, tsId, "inbound");
        if (res.error) {
          this.setBanner(res.error, "warn");
          return;
        }
        this.pushUndoSnapshot(`入庫回送補完（${tsId}）`);
        this.timetable = res.timetable;
        this.resetSimulation();
        this.setBanner(`編成 ${tsId} に入庫回送（${res.createdTrainNumber}）を追加しました。`, "ok");
      });
    });
    el.querySelectorAll<SVGElement>("[data-box-train-id]").forEach((node) => {
      node.addEventListener("click", (e) => {
        e.stopPropagation();
        this.boxSelectedTrainId = node.dataset.boxTrainId ?? null;
        this.selectedTrainId = this.boxSelectedTrainId;
        this.selectedTrainsetId = node.dataset.boxTrainsetId ?? this.selectedTrainsetId;
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });
    el.querySelectorAll<SVGElement>("[data-box-trainset-id]").forEach((node) => {
      node.addEventListener("click", () => {
        this.selectedTrainsetId = node.dataset.boxTrainsetId ?? null;
        this.renderTimetablePane();
      });
    });
    el.querySelector("#btn-box-reassign")?.addEventListener("click", () => {
      if (!activeTr) return;
      const targetSetId = (el.querySelector("#sel-box-reassign") as HTMLSelectElement).value || null;
      this.pushUndoSnapshot(`箱ダイヤ編成付替（${activeTr.number}）`);
      this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, activeTr.id, targetSetId);
      if (targetSetId) this.selectedTrainsetId = targetSetId;
      this.resetSimulation();
      this.setBanner(`列車 ${activeTr.number} の割当編成を更新しました。`, "ok");
    });
    el.querySelectorAll<HTMLButtonElement>("[data-box-assign-unassigned]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.dataset.boxAssignUnassigned!;
        const targetSet = this.selectedTrainsetId ?? trainsets[0]?.id;
        if (!targetSet) return;
        this.pushUndoSnapshot("未割当スジ割当");
        this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, tid, targetSet);
        this.resetSimulation();
        this.setBanner(`未割当スジを ${targetSet} へ割り当てました。`, "ok");
      });
    });
  }

  private renderClassPresetsSubPane(el: HTMLElement, subtabHtml: string) {
    const presets = ensureClassPresets(this.trackGraph, this.timetable);
    const activeClass = this.selectedPresetClass;
    const preset = presets[activeClass];
    const stations = getStationDisplayGroups(this.trackGraph).filter((g) => g.kind === "station");

    const classBtns = (["local", "rapid", "express", "deadhead"] as TrainClass[])
      .map(
        (tc) =>
          `<button type="button" data-preset-class="${tc}" class="${activeClass === tc ? "active" : ""}">${trainClassLabel(tc)}</button>`,
      )
      .join("");

    const rows = stations
      .map((st) => {
        const rule = preset.stationRules[st.id] ?? { stop: true };
        const platOpts = (selected?: number) =>
          `<option value="" ${selected === undefined ? "selected" : ""}>自動</option>` +
          Array.from({ length: Math.max(1, st.trackCount) }, (_, i) => {
            const p = i + 1;
            return `<option value="${p}" ${selected === p ? "selected" : ""}>${p}番線</option>`;
          }).join("");
        return `<tr>
          <td><strong>${escapeHtml(st.name)}</strong></td>
          <td class="num">${st.trackCount}線</td>
          <td>
            <label class="tool-label" style="margin:0;cursor:pointer">
              <input type="checkbox" data-class-stop="${escapeHtml(st.id)}" ${rule.stop ? "checked" : ""}/>
              <span>${rule.stop ? "停車" : "通過"}</span>
            </label>
          </td>
          <td><select data-class-plat-out="${escapeHtml(st.id)}" aria-label="${escapeHtml(st.name)}下り到着番線">${platOpts(rule.outboundPlatform)}</select></td>
          <td><select data-class-plat-in="${escapeHtml(st.id)}" aria-label="${escapeHtml(st.name)}上り到着番線">${platOpts(rule.inboundPlatform)}</select></td>
        </tr>`;
      })
      .join("");

    el.innerHTML = `
      ${subtabHtml}
      <div class="class-preset-wrap">
        <div class="diagram-toolbar" style="margin-bottom:0">
          <div class="btn-row">
            <span style="font-size:0.72rem;color:var(--ink-muted)">対象種別:</span>
            ${classBtns}
          </div>
          <div class="btn-row">
            <span style="font-size:0.7rem;color:var(--ink-muted)">※スジ新規作成時に停車駅・通過による時刻短縮・任意到着番線が自動適用されます（始発/終着駅は常に停車）。</span>
            <button type="button" id="btn-apply-class-preset" class="primary">既存の${trainClassLabel(activeClass)}列車へ反映</button>
          </div>
        </div>
        <div class="panel-section" style="flex:1 1 auto;display:flex;flex-direction:column;min-height:0;overflow:hidden">
          <div data-scroll-key="class-preset-table" class="panel-scroll-box">
            <table class="ledger-table">
              <thead><tr><th>駅名</th><th>番線数</th><th>停車 / 通過</th><th>下り到着番線（任意）</th><th>上り到着番線（任意）</th></tr></thead>
              <tbody>${rows || `<tr><td colspan="5">駅がありません</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    this.bindTimetableSubTabButtons(el);

    el.querySelectorAll<HTMLButtonElement>("[data-preset-class]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.selectedPresetClass = btn.dataset.presetClass as TrainClass;
        this.renderTimetablePane();
      });
    });

    el.querySelectorAll<HTMLInputElement>("[data-class-stop]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const gid = chk.dataset.classStop!;
        this.pushUndoSnapshot(`種別停車設定変更（${trainClassLabel(activeClass)}）`);
        this.timetable = updateClassStationRule(this.trackGraph, this.timetable, activeClass, gid, {
          stop: chk.checked,
        });
        this.saveLocalDraft();
        this.markPanelsDirty(["timetable"]);
        this.renderTimetablePane();
      });
    });

    el.querySelectorAll<HTMLSelectElement>("[data-class-plat-out]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const gid = sel.dataset.classPlatOut!;
        const v = sel.value ? Number(sel.value) : undefined;
        this.pushUndoSnapshot(`下り到着番線設定（${trainClassLabel(activeClass)}）`);
        this.timetable = updateClassStationRule(this.trackGraph, this.timetable, activeClass, gid, {
          outboundPlatform: v,
        });
        this.saveLocalDraft();
      });
    });

    el.querySelectorAll<HTMLSelectElement>("[data-class-plat-in]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const gid = sel.dataset.classPlatIn!;
        const v = sel.value ? Number(sel.value) : undefined;
        this.pushUndoSnapshot(`上り到着番線設定（${trainClassLabel(activeClass)}）`);
        this.timetable = updateClassStationRule(this.trackGraph, this.timetable, activeClass, gid, {
          inboundPlatform: v,
        });
        this.saveLocalDraft();
      });
    });

    el.querySelector("#btn-apply-class-preset")?.addEventListener("click", () => {
      this.pushUndoSnapshot(`種別設定を一括反映（${trainClassLabel(activeClass)}）`);
      this.timetable = applyClassPresetsToTrains(this.trackGraph, this.timetable, activeClass);
      this.resetSimulation();
      this.setBanner(
        `既存の「${trainClassLabel(activeClass)}」列車へ停車駅・到着番線を反映し、通過・停車時刻を自動再計算しました。`,
        "ok",
      );
    });
  }

  private renderDutiesSubPane(el: HTMLElement, subtabHtml: string) {
    const duties = this.getDuties();
    const unassigned = getUnassignedTrains(this.trackGraph, this.timetable);
    const groups = getStationDisplayGroups(this.trackGraph);
    const selectedDuty =
      duties.find((d) => d.trainsetId === this.selectedTrainsetId) ?? duties[0] ?? null;
    if (selectedDuty && this.selectedTrainsetId !== selectedDuty.trainsetId) {
      this.selectedTrainsetId = selectedDuty.trainsetId;
    }

    const validNodeIds = new Set(this.trackGraph.nodes.map((n) => n.id));
    if (!validNodeIds.has(this.newTrainsetDraft.homeNodeId)) {
      this.newTrainsetDraft.homeNodeId =
        groups.find((g) => g.kind === "depot")?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
    }
    if (!validNodeIds.has(this.dutyAppendDraft.nextDestNodeId)) {
      this.dutyAppendDraft.nextDestNodeId =
        groups[groups.length - 1]?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
    }

    const nodeName = (id: string) =>
      this.trackGraph.nodes.find((n) => n.id === id)?.name ?? id;

    const dutyListRows = duties
      .map((d) => {
        const badge =
          d.trains.length === 0
            ? `<span class="status-tag">待機中</span>`
            : d.hasWarp
              ? `<span class="status-tag danger">不整合</span>`
              : d.isBalanced
                ? `<span class="status-tag ok">一致</span>`
                : `<span class="status-tag warn">片道</span>`;
        return `<tr class="${d.trainsetId === selectedDuty?.trainsetId ? "row-selected" : ""}" data-pick-duty="${escapeHtml(d.trainsetId)}" style="cursor:pointer">
          <td><strong>${escapeHtml(d.dutyNumber)}</strong> <span style="color:var(--ink-muted)">(${escapeHtml(d.trainsetId)})</span></td>
          <td class="num">${d.cars}両・${d.trains.length}本</td>
          <td>${badge}</td>
        </tr>`;
      })
      .join("");

    const legRows = selectedDuty
      ? selectedDuty.trains
          .map((tr, idx) => {
            const first = tr.stops[0];
            const last = tr.stops[tr.stops.length - 1];
            const dirTxt = tr.direction === "outbound" ? "下り(奇)" : "上り(偶)";
            return `<tr>
              <td class="num">${idx + 1}</td>
              <td class="num"><strong>${escapeHtml(tr.number)}</strong></td>
              <td>${trainClassLabel(tr.trainClass)}</td>
              <td>${dirTxt}</td>
              <td>${escapeHtml(nodeName(first.nodeId))}→${escapeHtml(nodeName(last.nodeId))}</td>
              <td class="num">${formatHm(first.departureSec)}→${formatHm(last.arrivalSec)}</td>
              <td class="action-cell">
                <button type="button" data-duty-move="-1" data-train-id="${escapeHtml(tr.id)}" ${idx === 0 ? "disabled" : ""} aria-label="上へ">↑</button>
                <button type="button" data-duty-move="1" data-train-id="${escapeHtml(tr.id)}" ${idx === selectedDuty.trains.length - 1 ? "disabled" : ""} aria-label="下へ">↓</button>
                <button type="button" data-duty-edit="${escapeHtml(tr.id)}">時刻編集</button>
                <button type="button" data-duty-unassign="${escapeHtml(tr.id)}">解除</button>
              </td>
            </tr>`;
          })
          .join("")
      : "";

    const destOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
      )
      .join("");

    const assignableTrains = this.timetable.trains.filter(
      (t) => !t.isSpare && t.trainsetId !== selectedDuty?.trainsetId,
    );
    const assignTrainOptions = assignableTrains
      .map((t) => {
        const first = t.stops[0];
        const last = t.stops[t.stops.length - 1];
        const owner = t.dutyNumber ? `[${t.dutyNumber}] ` : "[未割当] ";
        return `<option value="${escapeHtml(t.id)}">${escapeHtml(owner)}${escapeHtml(t.number)} ${formatHm(first?.departureSec ?? 0)} ${escapeHtml(nodeName(first?.nodeId ?? ""))}→${escapeHtml(nodeName(last?.nodeId ?? ""))}</option>`;
      })
      .join("");

    const dutyDraft = selectedDuty
      ? this.dutyEditDraftById.get(selectedDuty.trainsetId) ?? {
          dutyNumber: selectedDuty.dutyNumber,
          cars: String(selectedDuty.cars),
          homeNodeId: selectedDuty.trains[0]?.stops[0]?.nodeId ?? selectedDuty.homeNodeId,
        }
      : null;

    const evalRes = this.getEval();
    const slotOverlaps = evalRes.conflicts.filter((c) => c.kind === "depot_slot_overlap");
    const warpConflicts = evalRes.conflicts.filter((c) => c.kind === "trainset_warp");
    const platMismatchConflicts = warpConflicts.filter((c) => c.id.startsWith("cf-warp-plat-"));
    const newSlotOptionsHtml = this.buildStablingSlotOptions();
    const dutySlotOptionsHtml = selectedDuty ? this.buildStablingSlotOptions(selectedDuty.trainsetId) : "";

    el.innerHTML = `
      ${subtabHtml}
      ${
        warpConflicts.length > 0
          ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
               <span>番線不整合・運用ワープ警告が ${warpConflicts.length} 件あります（${escapeHtml(warpConflicts[0].message)}）</span>
               ${
                 platMismatchConflicts.length > 0
                   ? `<button type="button" id="btn-auto-align-turnback-platforms" class="primary" style="min-height:24px;padding:1px 8px">番線不整合を自動修正</button>`
                   : ""
               }
             </div>`
          : ""
      }
      ${
        slotOverlaps.length > 0
          ? `<div class="warning-box" style="margin:0 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px">
               <span>留置線重複が ${slotOverlaps.length} 件あります（${escapeHtml(slotOverlaps[0].message)}）</span>
               <button type="button" id="btn-auto-resolve-depot-slots" class="primary" style="min-height:24px;padding:1px 8px">留置番線の重複を自動解消</button>
             </div>`
          : ""
      }
      <div class="stack-split">
        <div id="section-duty-list" class="panel-section">
          <h3>車両編成一覧（${duties.length}編成 / 未割当スジ ${unassigned.length}本）</h3>
          <div class="inner-split">
            <div data-scroll-key="duty-list" class="panel-scroll-box">
              <table class="ledger-table">
                <thead><tr><th>運用番号（編成）</th><th>組成・担当</th><th>始終</th></tr></thead>
                <tbody>${dutyListRows || `<tr><td colspan="3">車両編成なし</td></tr>`}</tbody>
              </table>
            </div>
            <form id="form-add-trainset" class="inner-add-box">
              <h4>編成の追加</h4>
              <div class="field-grid">
                <div class="field"><label for="ts-new-duty">運用番号</label><input id="ts-new-duty" type="text" placeholder="例: 31運用" value="${escapeHtml(this.newTrainsetDraft.dutyNumber)}"/></div>
                <div class="field"><label for="ts-new-cars">両数</label>
                  <select id="ts-new-cars">
                    ${[2, 4, 6, 8].map((c) => `<option value="${c}" ${this.newTrainsetDraft.cars === c ? "selected" : ""}>${c}両</option>`).join("")}
                  </select>
                </div>
                <div class="field" style="grid-column:span 2"><label for="ts-new-home">所属車庫・留置番線（空き自動選択）</label><select id="ts-new-home">${newSlotOptionsHtml}</select></div>
              </div>
              <button type="submit" id="btn-create-trainset" class="primary">新規車両編成を追加</button>
            </form>
          </div>
        </div>

        <div id="section-duty-detail" class="panel-section">
          ${
            selectedDuty && dutyDraft
              ? `<div class="btn-row" style="justify-content:space-between;margin-bottom:6px">
                   <h3 style="border:none;margin:0;padding:0">
                     運用順序: ${escapeHtml(selectedDuty.dutyNumber)}（${escapeHtml(selectedDuty.trainsetId)} / ${selectedDuty.cars}両）
                   </h3>
                   <div class="btn-row">
                     <label class="tool-label">運用番号 <input type="text" id="inp-duty-code" value="${escapeHtml(dutyDraft.dutyNumber)}" style="width:72px;min-height:24px;padding:1px 4px"/></label>
                     <label class="tool-label">両数 <input type="number" id="inp-duty-cars" min="1" max="12" value="${escapeHtml(dutyDraft.cars)}" style="width:46px;min-height:24px;padding:1px 4px"/></label>
                     <label class="tool-label">留置番線 <select id="sel-duty-home" style="min-height:24px;padding:1px 4px;max-width:190px">${dutySlotOptionsHtml}</select></label>
                     <button type="button" id="btn-save-duty-code" style="min-height:24px;padding:1px 8px">更新</button>
                     <button type="button" id="btn-del-trainset" class="danger" style="min-height:24px;padding:1px 8px" title="編成のみ削除し、列車スジは未割当として残します">編成削除</button>
                     <span class="status-tag ${selectedDuty.hasWarp ? "danger" : selectedDuty.isBalanced ? "ok" : "warn"}">${selectedDuty.hasWarp ? "ワープ/時刻逆転あり" : selectedDuty.isBalanced ? "始終配置一致" : "始終不一致"}</span>
                   </div>
                 </div>
                 <div style="font-size:0.72rem;color:var(--ink-muted);margin-bottom:4px">
                   所属: <strong>${escapeHtml(formatNodeDisplayName(this.trackGraph, selectedDuty.homeNodeId))}</strong> ／ 開始: <strong>${escapeHtml(formatNodeDisplayName(this.trackGraph, selectedDuty.startNodeId))}</strong> → 終了: <strong>${escapeHtml(formatNodeDisplayName(this.trackGraph, selectedDuty.endNodeId))}</strong>
                 </div>
                 <div data-scroll-key="duty-legs" class="panel-scroll-box">
                   <table class="ledger-table">
                     <thead><tr><th>順</th><th>列車番号</th><th>種別</th><th>方向</th><th>区間</th><th>発→着</th><th>操作</th></tr></thead>
                     <tbody>${legRows || `<tr><td colspan="7">未割当（下のフォームから既存スジの割当、または新規追加が可能）</td></tr>`}</tbody>
                   </table>
                 </div>
                 <div class="panel-fixed-foot" style="display:flex;flex-direction:column;gap:5px">
                   <div class="btn-row">
                     <strong style="font-size:0.73rem">既存スジを割当:</strong>
                     <select id="sel-assign-existing" aria-label="割り当てる列車スジ" style="max-width:300px">${assignTrainOptions || `<option value="">割当候補なし</option>`}</select>
                     <button type="button" id="btn-assign-existing-train" ${assignableTrains.length === 0 ? "disabled" : ""}>この編成へ割当</button>
                   </div>
                   <div class="btn-row">
                     <strong style="font-size:0.73rem">新規スジを追加:</strong>
                     <select id="sel-duty-next-dest" aria-label="次運用の終着駅・車庫">${destOptions}</select>
                     <select id="sel-duty-next-class" aria-label="次運用の種別">
                       <option value="local" ${this.dutyAppendDraft.nextClass === "local" ? "selected" : ""}>普通</option>
                       <option value="rapid" ${this.dutyAppendDraft.nextClass === "rapid" ? "selected" : ""}>快速</option>
                       <option value="express" ${this.dutyAppendDraft.nextClass === "express" ? "selected" : ""}>特急</option>
                       <option value="deadhead" ${this.dutyAppendDraft.nextClass === "deadhead" ? "selected" : ""}>回送</option>
                     </select>
                     <label class="tool-label">折返し <input type="number" id="inp-duty-dwell" min="1" max="60" value="${escapeHtml(this.dutyAppendDraft.dwellMin)}" style="width:44px;min-height:24px;padding:1px 4px"/>分</label>
                     <button type="button" id="btn-append-duty-trip" class="primary">折返し・次運用を追加</button>
                     <button type="button" id="btn-return-home-depot">始発車庫へ入庫回送</button>
                   </div>
                 </div>`
              : `<div class="info-box">上の編成一覧から車両編成を選択または新規作成してください。</div>`
          }
        </div>
      </div>
    `;

    this.bindTimetableSubTabButtons(el);
    this.bindAutoAlignTurnbackButton(el);

    el.querySelector("#btn-auto-resolve-depot-slots")?.addEventListener("click", () => {
      const res = autoResolveDepotSlotOverlaps(this.trackGraph, this.timetable);
      if (res.movedCount === 0) {
        this.setBanner("空き留置線がなく自動解消できませんでした。車庫留置線数を増設してください。", "warn");
        return;
      }
      this.pushUndoSnapshot("留置番線重複の自動解消");
      this.timetable = res.timetable;
      this.dutyEditDraftById.clear();
      this.resetSimulation();
      this.setBanner(`${res.movedCount} 編成を空き留置番線へ再配置し、出庫・入庫スジも更新しました。`, "ok");
    });

    const newDutyInp = el.querySelector("#ts-new-duty") as HTMLInputElement;
    const newCarsSel = el.querySelector("#ts-new-cars") as HTMLSelectElement;
    const newHomeSel = el.querySelector("#ts-new-home") as HTMLSelectElement;
    newHomeSel.value = findAvailableDepotSlot(this.trackGraph, this.timetable, this.newTrainsetDraft.homeNodeId);
    this.newTrainsetDraft.homeNodeId = newHomeSel.value;
    newDutyInp.addEventListener("input", () => {
      this.newTrainsetDraft.dutyNumber = newDutyInp.value;
    });
    newCarsSel.addEventListener("change", () => {
      this.newTrainsetDraft.cars = Number(newCarsSel.value) || 4;
    });
    newHomeSel.addEventListener("change", () => {
      this.newTrainsetDraft.homeNodeId = newHomeSel.value;
    });

    el.querySelector("#form-add-trainset")?.addEventListener("submit", (e) => {
      e.preventDefault();
      this.pushUndoSnapshot("新規車両編成追加");
      const dutyNumber = newDutyInp.value.trim() || undefined;
      const cars = Number(newCarsSel.value) || 4;
      const homeNodeId = newHomeSel.value;
      const res = createTrainset(this.trackGraph, this.timetable, { dutyNumber, cars, homeNodeId });
      this.newTrainsetDraft.dutyNumber = "";
      this.timetable = res.timetable;
      this.selectedTrainsetId = res.created.id;
      this.resetSimulation();
      this.setBanner(`車両編成「${res.created.dutyNumber}（${res.created.id}・${res.created.cars}両）」を追加しました。`, "ok");
    });

    el.querySelectorAll<HTMLElement>("[data-pick-duty]").forEach((row) => {
      row.addEventListener("click", () => {
        this.selectedTrainsetId = row.dataset.pickDuty ?? null;
        this.renderTimetablePane();
      });
    });

    if (!selectedDuty || !dutyDraft) return;

    const dutyCodeInp = el.querySelector("#inp-duty-code") as HTMLInputElement;
    const dutyCarsInp = el.querySelector("#inp-duty-cars") as HTMLInputElement;
    const dutyHomeSel = el.querySelector("#sel-duty-home") as HTMLSelectElement;
    if (Array.from(dutyHomeSel.options).some((o) => o.value === dutyDraft.homeNodeId)) {
      dutyHomeSel.value = dutyDraft.homeNodeId;
    }
    const saveDutyDraft = () => {
      this.dutyEditDraftById.set(selectedDuty.trainsetId, {
        dutyNumber: dutyCodeInp.value,
        cars: dutyCarsInp.value,
        homeNodeId: dutyHomeSel.value,
      });
    };
    dutyCodeInp.addEventListener("input", saveDutyDraft);
    dutyCarsInp.addEventListener("input", saveDutyDraft);
    dutyHomeSel.addEventListener("change", saveDutyDraft);
    const onDutyEnter = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        (el.querySelector("#btn-save-duty-code") as HTMLButtonElement | null)?.click();
      }
    };
    dutyCodeInp.addEventListener("keydown", onDutyEnter);
    dutyCarsInp.addEventListener("keydown", onDutyEnter);

    const assignSel = el.querySelector("#sel-assign-existing") as HTMLSelectElement;
    if (this.dutyAppendDraft.assignTrainId && assignableTrains.some((t) => t.id === this.dutyAppendDraft.assignTrainId)) {
      assignSel.value = this.dutyAppendDraft.assignTrainId;
    }
    assignSel.addEventListener("change", () => {
      this.dutyAppendDraft.assignTrainId = assignSel.value;
    });

    const nextDestSel = el.querySelector("#sel-duty-next-dest") as HTMLSelectElement;
    const nextClassSel = el.querySelector("#sel-duty-next-class") as HTMLSelectElement;
    const dwellInp = el.querySelector("#inp-duty-dwell") as HTMLInputElement;
    nextDestSel.value = this.dutyAppendDraft.nextDestNodeId;
    nextDestSel.addEventListener("change", () => {
      this.dutyAppendDraft.nextDestNodeId = nextDestSel.value;
    });
    nextClassSel.addEventListener("change", () => {
      this.dutyAppendDraft.nextClass = nextClassSel.value as TrainClass;
    });
    dwellInp.addEventListener("input", () => {
      this.dutyAppendDraft.dwellMin = dwellInp.value;
    });

    el.querySelector("#btn-save-duty-code")?.addEventListener("click", () => {
      this.pushUndoSnapshot(`編成更新（${selectedDuty.trainsetId}）`);
      const code = dutyCodeInp.value.trim();
      const cars = Math.max(1, Math.min(12, Number(dutyCarsInp.value) || selectedDuty.cars));
      const homeNodeId = dutyHomeSel.value || selectedDuty.homeNodeId;
      this.timetable = updateTrainsetSpec(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        dutyNumber: code || selectedDuty.dutyNumber,
        cars,
        homeNodeId,
      });
      this.dutyEditDraftById.delete(selectedDuty.trainsetId);
      this.resetSimulation();
      this.setBanner(
        `編成 ${selectedDuty.trainsetId} を「${code || selectedDuty.dutyNumber}（${cars}両 / ${formatNodeDisplayName(this.trackGraph, homeNodeId)}）」に更新しました。`,
        "ok",
      );
    });

    el.querySelector("#btn-del-trainset")?.addEventListener("click", () => {
      this.pushUndoSnapshot(`編成削除（${selectedDuty.trainsetId}）`);
      this.dutyEditDraftById.delete(selectedDuty.trainsetId);
      this.timetable = deleteTrainset(this.trackGraph, this.timetable, selectedDuty.trainsetId);
      this.selectedTrainsetId = ensureTrainsets(this.trackGraph, this.timetable)[0]?.id ?? null;
      this.resetSimulation();
      this.setBanner(`編成 ${selectedDuty.trainsetId} を削除しました（担当していた列車スジは未割当として保持）。`, "info");
    });

    el.querySelector("#btn-assign-existing-train")?.addEventListener("click", () => {
      const tid = assignSel.value;
      if (!tid) return;
      this.pushUndoSnapshot("スジ割当変更");
      this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, tid, selectedDuty.trainsetId);
      this.dutyAppendDraft.assignTrainId = "";
      this.resetSimulation();
      this.setBanner(`列車スジを「${selectedDuty.dutyNumber}（${selectedDuty.trainsetId}）」へ割り当てました。`, "ok");
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-move]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.pushUndoSnapshot("運用順序入替");
        const delta = Number(btn.dataset.dutyMove) as -1 | 1;
        const trainId = btn.dataset.trainId!;
        this.timetable = reorderTrainInDuty(this.timetable, selectedDuty.trainsetId, trainId, delta);
        this.resetSimulation();
        this.setBanner(`運用 ${selectedDuty.dutyNumber} の列車順序を入れ替えました。`, "ok");
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.selectedTrainId = btn.dataset.dutyEdit ?? null;
        this.timetableSubTab = "trains";
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-duty-unassign]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.pushUndoSnapshot("スジ割当解除");
        const tid = btn.dataset.dutyUnassign!;
        this.timetable = assignTrainToTrainset(this.trackGraph, this.timetable, tid, null);
        this.resetSimulation();
        this.setBanner("列車スジの編成割当を解除しました（列車ダイヤは保持されています）。", "info");
      });
    });

    el.querySelector("#btn-append-duty-trip")?.addEventListener("click", () => {
      const destId = nextDestSel.value;
      const tc = nextClassSel.value as TrainClass;
      const dwellMin = Math.max(1, Number(dwellInp.value) || 4);
      const res = appendDutyTrip(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        endNodeId: destId,
        trainClass: tc,
        turnbackDwellSec: dwellMin * 60,
      });
      if (!res) {
        this.reachOriginGroupId = getNodeGroupId(this.trackGraph, selectedDuty.endNodeId);
        this.reachTargetGroupId = getNodeGroupId(this.trackGraph, destId);
        this.setBanner("終着位置から選択先へ到達できません。「到達経路図（接続診断）」サブタブで接続・信号方向を確認してください。", "danger");
        return;
      }
      this.pushUndoSnapshot(`次運用追加（${res.created.number}）`);
      this.timetable = res.timetable;
      this.selectedTrainId = res.created.id;
      this.resetSimulation();
      this.setBanner(
        `運用 ${selectedDuty.dutyNumber} に次列車 ${res.created.number}（${trainClassLabel(res.created.trainClass)}・${res.created.direction === "outbound" ? "下り奇数" : "上り偶数"}）を追加しました。`,
        "ok",
      );
    });

    el.querySelector("#btn-return-home-depot")?.addEventListener("click", () => {
      const res = appendDutyTrip(this.trackGraph, this.timetable, selectedDuty.trainsetId, {
        endNodeId: selectedDuty.homeNodeId,
        trainClass: "deadhead",
        turnbackDwellSec: 180,
      });
      if (!res) {
        this.reachOriginGroupId = getNodeGroupId(this.trackGraph, selectedDuty.endNodeId);
        this.reachTargetGroupId = getNodeGroupId(this.trackGraph, selectedDuty.homeNodeId);
        this.setBanner("所属位置・車庫への入庫回送経路が見つかりませんでした。「到達経路図（接続診断）」で確認してください。", "danger");
        return;
      }
      this.pushUndoSnapshot(`入庫回送追加（${res.created.number}）`);
      this.timetable = res.timetable;
      this.selectedTrainId = res.created.id;
      this.resetSimulation();
      this.setBanner(`入庫回送 ${res.created.number} を運用 ${selectedDuty.dutyNumber} の末尾に追加しました。`, "ok");
    });
  }

  private renderReachabilitySubPane(el: HTMLElement, subtabHtml: string) {
    const groups = getStationDisplayGroups(this.trackGraph);
    if (!this.reachOriginGroupId || !groups.some((g) => g.id === this.reachOriginGroupId)) {
      this.reachOriginGroupId = groups.find((g) => g.kind === "station")?.id ?? groups[0]?.id ?? null;
      this.reachOriginNodeId = "";
    }
    const originGroup = groups.find((g) => g.id === this.reachOriginGroupId) ?? null;
    if (this.reachOriginNodeId && (!originGroup || !originGroup.nodeIds.includes(this.reachOriginNodeId))) {
      this.reachOriginNodeId = "";
    }

    const report = analyzeStationReachability(
      this.trackGraph,
      this.reachOriginNodeId ? { originNodeId: this.reachOriginNodeId } : undefined,
    );

    const originOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}" ${g.id === this.reachOriginGroupId ? "selected" : ""}>${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
      )
      .join("");

    const platOptions = originGroup
      ? `<option value="" ${this.reachOriginNodeId === "" ? "selected" : ""}>全番線（自動最適）</option>` +
        originGroup.nodeIds
          .map((nid, i) => {
            const nd = this.trackGraph.nodes.find((n) => n.id === nid);
            const pLbl = nd?.platformNumber ? `${nd.platformNumber}番線` : nd?.stablingSlot ? `${nd.stablingSlot}番線` : `ホーム${i + 1}`;
            return `<option value="${escapeHtml(nid)}" ${nid === this.reachOriginNodeId ? "selected" : ""}>${escapeHtml(pLbl)}</option>`;
          })
          .join("")
      : `<option value="">-</option>`;

    const originRow = this.reachOriginGroupId ? report.matrix[this.reachOriginGroupId] : undefined;
    const destRows = groups
      .filter((g) => g.id !== this.reachOriginGroupId)
      .map((g) => {
        const entry = originRow?.[g.id];
        const status = entry?.status ?? "disconnected";
        const tagCls = status === "reachable" ? "ok" : status === "disconnected" ? "danger" : "warn";
        const tagLbl =
          status === "reachable"
            ? "到達可"
            : status === "blocked_by_unprotected_turnout"
              ? "分岐信号なし"
              : status === "blocked_by_signal"
                ? "信号逆向"
                : status === "blocked_by_turnout"
                  ? "分岐逆向"
                  : "未接続";
        const distTxt =
          entry?.distanceM !== null && entry?.distanceM !== undefined
            ? `${(entry.distanceM / 1000).toFixed(1)}km`
            : "-";
        const platTxt =
          entry?.bestFromPlatform && entry?.bestToPlatform
            ? ` (発${entry.bestFromPlatform}→着${entry.bestToPlatform})`
            : "";
        return `<tr class="${g.id === this.reachTargetGroupId ? "row-selected" : ""}">
          <td><strong>${escapeHtml(g.name)}</strong>${g.kind === "depot" ? " [車庫]" : ""}</td>
          <td><span class="status-tag ${tagCls}">${tagLbl}</span></td>
          <td class="num">${distTxt}${escapeHtml(platTxt)}</td>
          <td style="font-size:0.71rem;color:var(--ink-muted)">${escapeHtml(entry?.reasonText ?? "")}</td>
          <td class="action-cell">
            ${
              status === "reachable" && entry?.bestFromNodeId && entry?.bestToNodeId
                ? `<button type="button" data-reach-set-train="${escapeHtml(g.id)}" data-from-node="${escapeHtml(entry.bestFromNodeId)}" data-to-node="${escapeHtml(entry.bestToNodeId)}">列車追加へ</button>`
                : ""
            }
            <button type="button" data-reach-focus="${escapeHtml(g.id)}">地図</button>
          </td>
        </tr>`;
      })
      .join("");

    const matrixHtml = this.reachShowMatrix
      ? `<div class="reach-matrix-wrap">
           <table class="reach-matrix" aria-label="全駅・車庫 到達可否マトリクス">
             <thead>
               <tr>
                 <th>発＼着</th>
                 ${groups.map((g) => `<th title="${escapeHtml(g.name)}">${escapeHtml(g.name.length > 4 ? g.name.slice(0, 4) : g.name)}</th>`).join("")}
               </tr>
             </thead>
             <tbody>
               ${groups
                 .map((fg) => {
                   const cells = groups
                     .map((tg) => {
                       const e = report.matrix[fg.id]?.[tg.id];
                       const st = e?.status ?? "disconnected";
                       const isActive = fg.id === this.reachOriginGroupId && tg.id === this.reachTargetGroupId;
                       const cls =
                         st === "self"
                           ? "reach-cell-self"
                           : st === "reachable"
                             ? "reach-cell-ok"
                             : st === "disconnected"
                               ? "reach-cell-ng"
                               : "reach-cell-warn";
                       const sym =
                         st === "self"
                           ? "－"
                           : st === "reachable"
                             ? "○"
                             : st === "blocked_by_unprotected_turnout"
                               ? "無"
                               : st === "blocked_by_signal"
                                 ? "信"
                                 : st === "blocked_by_turnout"
                                   ? "岐"
                                   : "×";
                       return `<td class="${cls}${isActive ? " reach-cell-active" : ""}">
                         <button type="button" data-matrix-from="${escapeHtml(fg.id)}" data-matrix-to="${escapeHtml(tg.id)}" title="${escapeHtml(`${fg.name} → ${tg.name}: ${e?.reasonText ?? ""}`)}">${sym}</button>
                       </td>`;
                     })
                     .join("");
                   return `<tr><th style="text-align:left">${escapeHtml(fg.name)}</th>${cells}</tr>`;
                 })
                 .join("")}
             </tbody>
           </table>
         </div>`
      : "";

    el.innerHTML = `
      ${subtabHtml}
      <div class="diagram-toolbar">
        <div class="btn-row">
          <label class="tool-label">出発駅・車庫 <select id="sel-reach-origin">${originOptions}</select></label>
          <label class="tool-label">出発番線 <select id="sel-reach-platform">${platOptions}</select></label>
        </div>
        <div class="btn-row">
          <label class="tool-label"><input type="checkbox" id="chk-reach-matrix" ${this.reachShowMatrix ? "checked" : ""}/>全駅マトリクス表示</label>
          ${this.reachTargetGroupId ? `<button type="button" id="btn-reach-clear-target">目的強調解除</button>` : ""}
        </div>
      </div>
      <div class="reach-layout">
        <div class="reach-svg-wrap">
          ${renderReachabilitySvg({
            report,
            originGroupId: this.reachOriginGroupId,
            highlightTargetGroupId: this.reachTargetGroupId,
          })}
        </div>
        <div class="panel-section" style="padding:6px">
          <h3>${originGroup ? `${escapeHtml(originGroup.name)} からの到達診断` : "到達診断"}</h3>
          <div data-scroll-key="reach-dest-list" style="max-height:245px;overflow:auto">
            <table class="ledger-table">
              <thead><tr><th>目的地</th><th>状態</th><th>距離・番線</th><th>理由</th><th>操作</th></tr></thead>
              <tbody>${destRows || `<tr><td colspan="5">他の駅・車庫がありません</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      </div>
      ${matrixHtml}
    `;

    this.bindTimetableSubTabButtons(el);

    el.querySelector("#sel-reach-origin")?.addEventListener("change", (e) => {
      this.reachOriginGroupId = (e.target as HTMLSelectElement).value || null;
      this.reachOriginNodeId = "";
      this.refreshSelectedHighlightOnly();
      this.renderTimetablePane();
      this.renderCanvas();
    });
    el.querySelector("#sel-reach-platform")?.addEventListener("change", (e) => {
      this.reachOriginNodeId = (e.target as HTMLSelectElement).value || "";
      this.refreshSelectedHighlightOnly();
      this.renderTimetablePane();
      this.renderCanvas();
    });
    el.querySelector("#chk-reach-matrix")?.addEventListener("change", (e) => {
      this.reachShowMatrix = (e.target as HTMLInputElement).checked;
      this.renderTimetablePane();
    });
    el.querySelector("#btn-reach-clear-target")?.addEventListener("click", () => {
      this.reachTargetGroupId = null;
      this.refreshSelectedHighlightOnly();
      this.renderTimetablePane();
      this.renderCanvas();
    });

    el.querySelectorAll<SVGElement>("[data-reach-group]").forEach((node) => {
      const activate = () => {
        const gid = node.dataset.reachGroup ?? null;
        if (!gid) return;
        this.reachOriginGroupId = gid;
        this.reachOriginNodeId = "";
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
      };
      node.addEventListener("click", activate);
      node.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-matrix-from]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fg = btn.dataset.matrixFrom!;
        const tg = btn.dataset.matrixTo!;
        this.reachOriginGroupId = fg;
        this.reachOriginNodeId = "";
        this.reachTargetGroupId = fg === tg ? null : tg;
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-reach-focus]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const g = groups.find((x) => x.id === btn.dataset.reachFocus);
        if (g) this.canvasRenderer?.focusWorldPoint(g.position, 0.25);
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-reach-set-train]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fn = btn.dataset.fromNode!;
        const tn = btn.dataset.toNode!;
        this.customTrainDraft.startNodeId = fn;
        this.customTrainDraft.endNodeId = tn;
        this.timetableSubTab = "trains";
        this.refreshSelectedHighlightOnly();
        this.renderTimetablePane();
        this.renderCanvas();
        this.setBanner("選択した区間を「列車追加」フォームへセットしました。", "ok");
      });
    });
  }

  private bindAutoAlignTurnbackButton(el: HTMLElement) {
    el.querySelector("#btn-auto-align-turnback-platforms")?.addEventListener("click", () => {
      const res = alignTrainsetTurnbackPlatforms(this.trackGraph, this.timetable);
      if (res.fixedCount === 0) {
        this.setBanner(
          "配線や信号方向の制約により自動修正できませんでした。渡り線の追加または番線の見直しを行ってください。",
          "warn",
        );
        return;
      }
      this.pushUndoSnapshot("折返し番線不整合の自動修正");
      this.timetable = res.timetable;
      this.resetSimulation();
      if (res.unresolvedCount > 0) {
        this.setBanner(
          `${res.fixedCount} 件の番線不整合を自動修正しました（残り ${res.unresolvedCount} 件は配線・信号方向の見直しが必要です）。`,
          "warn",
        );
      } else {
        this.setBanner(`${res.fixedCount} 件の番線不整合を自動修正しました。`, "ok");
      }
    });
  }

  private computeDispatchStructuralKey(sim: SimulationState): string {
    const incKey = sim.incidents
      .map(
        (i) =>
          `${i.id}:${i.resolved ? 1 : 0}:${i.confirmAvailableAtSec !== undefined && sim.timeSec >= i.confirmAvailableAtSec ? 1 : 0}`,
      )
      .join(",");
    const trKey = sim.trains
      .map(
        (t) =>
          `${t.trainId}:${t.status}:${t.cancelled ? 1 : 0}:${t.heldByUser ? 1 : 0}:${t.faulted ? 1 : 0}:${t.manualDriveMode ?? "auto"}:${t.manualScope ?? ""}:${t.manualMode ? 1 : 0}:${t.manualReverse ? 1 : 0}:${t.manualSignalOverride ? 1 : 0}:${t.manualCommand ?? ""}:${t.manualArrivedNodeId ?? ""}:${t.currentStopIndex}:${t.effectiveStops.length}:${t.effectiveStops.map((s) => `${s.holdOnArrival ? "H" : "."}${s.pass ? "P" : "S"}${s.platform ?? ""}`).join("")}`,
      )
      .join("|");
    const sigKey = Object.entries(sim.manualSignalOverrides ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join(",");
    const swKey = Object.entries(sim.manualSwitchOverrides ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join(",");
    return `${sim.trains.length}#${this.dispatchNonBlockConfirmTrainId ?? ""}#${incKey}#${sigKey}#${swKey}#${trKey}`;
  }

  private formatDispatchStatusCell(tr: SimulationState["trains"][number]): string {
    const nowSec = this.simState?.timeSec ?? 0;
    const flags: string[] = [];
    const mode = getTrainEffectiveManualMode(tr);
    if (mode === "non_block") {
      flags.push(`無閉塞:${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`);
    } else if (tr.manualReverse) {
      flags.push("退行25k");
    } else if (mode === "manual_route") {
      flags.push(`手動進路:${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`);
    }
    if (tr.effectiveStops.some((s, idx) => idx >= tr.currentStopIndex && s.holdOnArrival)) {
      flags.push("先駅抑止");
    }
    const prefix = flags.length > 0 ? `[${flags.join("/")}] ` : "";
    return `${prefix}${statusLabel(tr.status)} / ${tr.limitReason}`;
  }

  private updateDispatchLiveCells() {
    const el = this.getPanelEl("dispatch");
    const sim = this.simState;
    if (!el || !sim) return;
    if (!el.querySelector(".dispatch-table-wrap")) {
      this.renderDispatchPane();
      return;
    }

    const nextKey = this.computeDispatchStructuralKey(sim);
    const active = document.activeElement;
    const userInteracting =
      active instanceof HTMLElement &&
      el.contains(active) &&
      (active.tagName === "SELECT" || active.tagName === "INPUT");

    if (nextKey !== this.dispatchStructuralKey && !userInteracting) {
      this.renderDispatchPane();
      return;
    }

    // 構造が変わっていない（または入力・ドロップダウン操作中）場合はセルのみ軽量更新しスクロール/入力を維持
    const byId = new Map(sim.trains.map((t) => [t.trainId, t]));
    el.querySelectorAll<HTMLTableRowElement>("tr[data-dispatch-pick-train]").forEach((row) => {
      const tid = row.dataset.dispatchPickTrain;
      if (!tid) return;
      const tr = byId.get(tid);
      if (!tr) return;
      const delayMin = Math.floor(tr.delaySec / 60);
      const stCell = row.querySelector<HTMLElement>('[data-dispatch-cell="status"]');
      if (stCell) stCell.textContent = this.formatDispatchStatusCell(tr);
      const spdCell = row.querySelector<HTMLElement>('[data-dispatch-cell="speed"]');
      if (spdCell) spdCell.textContent = `${Math.round(tr.speedKmh)} km/h`;
      const dlyCell = row.querySelector<HTMLElement>('[data-dispatch-cell="delay"]');
      if (dlyCell) dlyCell.textContent = delayMin >= 1 ? `+${delayMin}分` : "定時";
    });

    const detailStatus = el.querySelector<HTMLElement>("#dispatch-detail-status");
    const selId = detailStatus?.dataset.trainId;
    if (detailStatus && selId) {
      const tr = byId.get(selId);
      if (tr) {
        const delayMin = Math.floor(tr.delaySec / 60);
        detailStatus.textContent = `${this.formatDispatchStatusCell(tr)} / ${Math.round(tr.speedKmh)} km/h / ${delayMin >= 1 ? `+${delayMin}分` : "定時"}`;
        const modeBadge = el.querySelector<HTMLElement>("#dispatch-detail-mode-badge");
        if (modeBadge) {
          const mb = this.formatModeBadgeText(tr, sim.timeSec);
          modeBadge.textContent = mb.text;
          modeBadge.className = `status-tag ${mb.cls}`;
        }
      }
    }
    // 手動サマリーバー内の時限カウントダウンも軽量更新
    el.querySelectorAll<HTMLElement>("[data-manual-chip-badge]").forEach((badgeEl) => {
      const tid = badgeEl.dataset.manualChipBadge;
      if (!tid) return;
      const tr = byId.get(tid);
      if (!tr) return;
      const mb = this.formatModeBadgeText(tr, sim.timeSec);
      badgeEl.textContent = mb.text;
    });

    const logList = el.querySelector<HTMLUListElement>("ul.log-list");
    if (logList && logList.dataset.logCount !== String(sim.logs.length)) {
      logList.dataset.logCount = String(sim.logs.length);
      logList.innerHTML = sim.logs
        .slice(-8)
        .reverse()
        .map(
          (l) => `<li><span class="num" style="color:var(--ink-muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
        )
        .join("");
    }

    // 非常停止ボタン等の安全確認カウントダウン表示をリアルタイム更新
    el.querySelectorAll<HTMLButtonElement>("button[data-clear-inc][disabled]").forEach((btn) => {
      const incId = btn.dataset.clearInc;
      const inc = sim.incidents.find((i) => i.id === incId);
      if (inc && !inc.resolved && inc.confirmAvailableAtSec !== undefined) {
        const rem = Math.max(0, Math.ceil(inc.confirmAvailableAtSec - sim.timeSec));
        btn.textContent = `安全確認中（あと ${Math.floor(rem / 60)}分${rem % 60}秒）`;
      }
    });
  }

  private renderDispatchPane() {
    const el = this.getPanelEl("dispatch");
    if (!el) return;
    const sim = this.simState;
    if (!sim) return;

    this.dispatchStructuralKey = this.computeDispatchStructuralKey(sim);

    this.preservePanelScrollAndFocus(el, () => {
      const groups = getStationDisplayGroups(this.trackGraph);
      const nodeById = new Map(this.trackGraph.nodes.map((n) => [n.id, n]));
      const depotChips = sim.depots
        .map((d) => {
          const name = groups.find((g) => g.id === d.depotNodeId)?.name ?? d.depotNodeId;
          return `<span class="depot-chip ${d.overflow ? "overflow" : ""}">${escapeHtml(name)}: 留置 <strong class="num">${d.stabledTrainsetIds.length}/${d.capacity}</strong>${d.overflow ? "（超過）" : ""}</span>`;
        })
        .join("");

      const passingGroups = groups.filter((g) => g.kind === "station" && g.hasPassingSiding);

      const formatRemainMinSec = (sec: number) => {
        const s = Math.max(0, Math.ceil(sec));
        return `${Math.floor(s / 60)}分${s % 60}秒`;
      };
      const incHtml = sim.incidents.length
        ? sim.incidents
            .slice()
            .reverse()
            .map((inc) => {
              let actionHtml = "";
              if (!inc.resolved && inc.type === "EMERGENCY_STOP") {
                const remConfirm = Math.max(0, Math.ceil((inc.confirmAvailableAtSec ?? 0) - sim.timeSec));
                actionHtml =
                  remConfirm > 0
                    ? `<button type="button" disabled data-clear-inc="${escapeHtml(inc.id)}">安全確認中（あと ${formatRemainMinSec(remConfirm)}）</button>`
                    : `<button type="button" class="primary" data-clear-inc="${escapeHtml(inc.id)}">安全確認・抑止解除</button>`;
              } else if (!inc.resolved && inc.type === "LINE_SUSPENSION") {
                const remHours = Math.max(1, Math.round((inc.estimatedClearAtSec - sim.timeSec) / 3600));
                const edgeCount = inc.affectedEdgeIds?.length ?? (inc.targetEdgeId ? 1 : 0);
                actionHtml = `<span class="status-tag danger">天候回復見込 約${remHours}時間後（影響${edgeCount}線）</span>`;
              } else if (!inc.resolved) {
                const remSec = Math.max(0, Math.ceil(inc.estimatedClearAtSec - sim.timeSec));
                actionHtml = `<span class="status-tag warn">復旧見込 あと ${formatRemainMinSec(remSec)}</span>`;
              }
              return `<div class="incident-row ${inc.resolved ? "resolved" : ""}">
                <span><strong>${inc.resolved ? "【復旧】" : "【支障】"}${escapeHtml(inc.title)}</strong>（${incidentTypeLabel(inc.type)}）— ${escapeHtml(inc.description)}</span>
                ${actionHtml}
              </div>`;
            })
            .join("")
        : `<div class="info-box">現在有効なトラブルはありません。右上の「トラブル発生」から支障訓練を実行できます。</div>`;

      // 詳細操作対象の列車を決定（選択列車優先、なければ最初の有効列車）
      const selectedTrain =
        sim.trains.find((t) => t.trainId === this.selectedTrainId) ??
        sim.trains.find((t) => !t.cancelled && t.status !== "returned") ??
        sim.trains[0] ??
        null;

      const formatStopShortLabel = (nodeId: string, platform?: number) => {
        const name = formatNodeDisplayName(this.trackGraph, nodeId);
        return platform ? `${name}` : name;
      };

      let detailCardHtml = "";
      let defaultDepSec = Math.ceil((sim.timeSec + 120) / 60) * 60;
      if (selectedTrain) {
        const tr = selectedTrain;
        const trainSelectOpts = sim.trains
          .map(
            (t) =>
              `<option value="${escapeHtml(t.trainId)}" ${t.trainId === tr.trainId ? "selected" : ""}>${escapeHtml(t.number)}${t.dutyNumber ? ` [${escapeHtml(t.dutyNumber)}]` : ""} ${trainClassLabel(t.trainClass)}（${statusLabel(t.status)}）</option>`,
          )
          .join("");

        // 1) 先の駅での抑止予約候補
        const minHoldIdx =
          tr.status === "running"
            ? Math.min(tr.effectiveStops.length, tr.currentStopIndex + 1)
            : tr.status === "scheduled"
              ? 1
              : Math.max(0, tr.currentStopIndex);
        const holdStopOptions = tr.effectiveStops
          .map((st, idx) => ({ st, idx }))
          .filter(({ idx }) => idx >= minHoldIdx);
        const activeHoldIdx =
          this.dispatchHoldStopIdx !== null && holdStopOptions.some((o) => o.idx === this.dispatchHoldStopIdx)
            ? this.dispatchHoldStopIdx
            : (holdStopOptions[0]?.idx ?? -1);
        this.dispatchHoldStopIdx = activeHoldIdx >= 0 ? activeHoldIdx : null;

        const holdStopOptHtml = holdStopOptions.length
          ? holdStopOptions
              .map(
                ({ st, idx }) =>
                  `<option value="${idx}" ${idx === activeHoldIdx ? "selected" : ""}>${escapeHtml(formatStopShortLabel(st.nodeId, st.platform))}（${formatHm(st.arrivalSec)}着${st.pass ? "・通過" : ""}）</option>`,
              )
              .join("")
          : `<option value="">対象駅なし</option>`;

        const scheduledHoldChips = tr.effectiveStops
          .map((st, idx) => ({ st, idx }))
          .filter(({ st, idx }) => idx >= tr.currentStopIndex && st.holdOnArrival)
          .map(
            ({ st, idx }) =>
              `<span class="dispatch-hold-chip">${escapeHtml(formatStopShortLabel(st.nodeId))} 到着抑止 <button type="button" data-cancel-hold-stop="${idx}" title="予約解除" style="min-height:16px;padding:0 4px">×</button></span>`,
          )
          .join("");

        // 2) 折り返し・山切り候補（必ず現在駅以降の先の駅のみ）
        const minTbIdx =
          tr.status === "running"
            ? Math.min(tr.effectiveStops.length, tr.currentStopIndex + 1)
            : tr.status === "scheduled"
              ? 1
              : Math.max(1, tr.currentStopIndex);
        const tbStopOptions = tr.effectiveStops
          .map((st, idx) => {
            const node = nodeById.get(st.nodeId);
            return { st, idx, canTurnback: Boolean(node?.canTurnback || node?.kind === "station" || node?.kind === "depot") };
          })
          .filter(({ idx, canTurnback }) => idx >= minTbIdx && canTurnback);

        const activeTbIdx =
          this.dispatchTurnbackStopIdx !== null && tbStopOptions.some((o) => o.idx === this.dispatchTurnbackStopIdx)
            ? this.dispatchTurnbackStopIdx
            : (tbStopOptions.find((o) => o.idx < tr.effectiveStops.length - 1)?.idx ?? tbStopOptions[0]?.idx ?? -1);
        this.dispatchTurnbackStopIdx = activeTbIdx >= 0 ? activeTbIdx : null;

        const tbStopOptHtml = tbStopOptions.length
          ? tbStopOptions
              .map(({ st, idx }) => {
                const node = nodeById.get(st.nodeId);
                const mark = node?.canTurnback ? " [折返設備]" : "";
                return `<option value="${idx}" ${idx === activeTbIdx ? "selected" : ""}>${escapeHtml(formatStopShortLabel(st.nodeId))}${mark}（${formatHm(st.arrivalSec)}着）</option>`;
              })
              .join("")
          : `<option value="">折返候補なし</option>`;

        // 折り返し運用割当の基準駅ノード（手動退行到着駅があればそれを優先、なければ選択山切り駅）
        const selectedTbStop = activeTbIdx >= 0 ? tr.effectiveStops[activeTbIdx] : undefined;
        const dutyAnchorNodeId = tr.manualArrivedNodeId ?? selectedTbStop?.nodeId ?? tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId ?? "";
        const takeoverCandidates = dutyAnchorNodeId
          ? getTurnbackTakeoverCandidates(sim, this.trackGraph, tr.trainId, dutyAnchorNodeId)
          : [];
        if (
          this.dispatchTurnbackMode === "takeover" &&
          takeoverCandidates.length > 0 &&
          !takeoverCandidates.some((c) => c.trainId === this.dispatchTurnbackTakeoverId)
        ) {
          this.dispatchTurnbackTakeoverId = takeoverCandidates[0].trainId;
        }
        const takeoverOptsHtml = takeoverCandidates.length
          ? takeoverCandidates
              .map((c) => {
                const platNote = c.willChangePlatform ? ` → 番線自動変更` : "";
                return `<option value="${escapeHtml(c.trainId)}" ${c.trainId === this.dispatchTurnbackTakeoverId ? "selected" : ""}>${escapeHtml(c.number)} ${trainClassLabel(c.trainClass)} ${formatHm(c.departureSec)}発 → ${escapeHtml(c.destinationName)}${c.originalDutyNumber ? `（元:${escapeHtml(c.originalDutyNumber)}）` : ""}${platNote}</option>`;
              })
              .join("")
          : `<option value="">充当可能な既存列車なし</option>`;

        const destCandidates = dutyAnchorNodeId
          ? getTurnbackDestinationCandidates(this.trackGraph, dutyAnchorNodeId)
          : [];
        if (
          destCandidates.length > 0 &&
          !destCandidates.some((d) => d.nodeId === this.dispatchTurnbackDestNodeId)
        ) {
          this.dispatchTurnbackDestNodeId = destCandidates[0].nodeId;
        }
        const destOptsHtml = destCandidates.length
          ? destCandidates
              .map(
                (d) =>
                  `<option value="${escapeHtml(d.nodeId)}" ${d.nodeId === this.dispatchTurnbackDestNodeId ? "selected" : ""}>${escapeHtml(d.name)} (${d.km.toFixed(1)}k)</option>`,
              )
              .join("")
          : `<option value="">到達可能な行先なし</option>`;

        defaultDepSec = tr.manualArrivedNodeId
          ? Math.ceil((sim.timeSec + 90) / 60) * 60
          : Math.ceil(((selectedTbStop?.arrivalSec ?? sim.timeSec) + 120) / 60) * 60;
        const depHmVal = this.dispatchTurnbackDepHm || formatHm(defaultDepSec);

        const canDirectAssignAtStation =
          !tr.cancelled &&
          tr.status !== "returned" &&
          (Boolean(tr.manualArrivedNodeId) ||
            (tr.status === "stopped" && tr.currentStopIndex >= tr.effectiveStops.length - 1));

        // 3) 付近の分岐器・信号機（手動制御）
        const curPos = tr.position;
        const nearbySwitches = this.trackGraph.nodes
          .map((n) => {
            const opts = getSwitchBranchOptions(this.trackGraph, n.id);
            const dist = Math.hypot(n.position.x - curPos.x, n.position.y - curPos.y);
            return { node: n, opts, dist };
          })
          .filter((x) => x.opts.length >= 2)
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 6);

        const manualSwitchHtml = nearbySwitches.length
          ? nearbySwitches
              .map(({ node, opts }) => {
                const curLocked = sim.manualSwitchOverrides?.[node.id] ?? "";
                const optsHtml =
                  `<option value="">自動</option>` +
                  opts
                    .map(
                      (o) =>
                        `<option value="${escapeHtml(o.edgeId)}" ${curLocked === o.edgeId ? "selected" : ""}>${escapeHtml(o.label)}</option>`,
                    )
                    .join("");
                return `<label class="dispatch-manual-item"><span>${escapeHtml(node.name)}</span><select data-manual-switch-node="${escapeHtml(node.id)}" aria-label="${escapeHtml(node.name)}分岐">${optsHtml}</select></label>`;
              })
              .join("")
          : `<span style="color:var(--ink-muted)">周辺に分岐器なし</span>`;

        const edgeById = new Map(this.trackGraph.edges.map((e) => [e.id, e]));
        const nearbySignals = (this.trackGraph.signals ?? [])
          .map((sig) => {
            const e = edgeById.get(sig.edgeId);
            if (!e) return null;
            const px = (e.p0.x + e.p3.x) * 0.5;
            const py = (e.p0.y + e.p3.y) * 0.5;
            const dist = Math.hypot(px - curPos.x, py - curPos.y);
            return { sig, dist };
          })
          .filter((x): x is { sig: TrackSignal; dist: number } => x !== null)
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 6);

        const manualSignalHtml = nearbySignals.length
          ? nearbySignals
              .map(({ sig }) => {
                const ov = sim.manualSignalOverrides?.[sig.id] ?? "";
                const aspect = sim.signalAspects?.[sig.id]?.aspect ?? "G";
                return `<label class="dispatch-manual-item"><span>${escapeHtml(sig.name)}(${aspect})</span><select data-manual-signal-id="${escapeHtml(sig.id)}" aria-label="${escapeHtml(sig.name)}現示">
                  <option value="auto" ${!ov ? "selected" : ""}>自動</option>
                  <option value="R" ${ov === "R" ? "selected" : ""}>R 停止</option>
                  <option value="YY" ${ov === "YY" ? "selected" : ""}>YY 25k</option>
                  <option value="G" ${ov === "G" ? "selected" : ""}>G 進行</option>
                </select></label>`;
              })
              .join("")
          : `<span style="color:var(--ink-muted)">周辺に信号機なし</span>`;

        const delayMin = Math.floor(tr.delaySec / 60);
        const canReverseNow = tr.speedKmh <= 0.5 && !tr.cancelled && tr.status !== "returned";
        const modeInfo = this.formatModeBadgeText(tr, sim.timeSec);
        const isActiveTrain = !tr.cancelled && tr.status !== "returned";
        const nonBlockSpeedOk = tr.speedKmh <= 25.5;

        // 2B) 停車・通過系（次駅以降の途中駅候補）
        const minModIdx = Math.max(1, tr.currentStopIndex + 1);
        const stopModOptions = tr.effectiveStops
          .map((st, idx) => ({ st, idx }))
          .filter(({ idx }) => idx >= minModIdx && idx < tr.effectiveStops.length - 1);
        const activeStopModIdx =
          this.dispatchStopModIdx !== null && stopModOptions.some((o) => o.idx === this.dispatchStopModIdx)
            ? this.dispatchStopModIdx
            : (stopModOptions[0]?.idx ?? -1);
        this.dispatchStopModIdx = activeStopModIdx >= 0 ? activeStopModIdx : null;
        const selectedModStop = activeStopModIdx >= 0 ? tr.effectiveStops[activeStopModIdx] : undefined;
        const stopModOptHtml = stopModOptions.length
          ? stopModOptions
              .map(
                ({ st, idx }) =>
                  `<option value="${idx}" ${idx === activeStopModIdx ? "selected" : ""}>${escapeHtml(formatStopShortLabel(st.nodeId))}（${formatHm(st.arrivalSec)}・${st.pass ? "現在:通過" : "現在:停車"}）</option>`,
              )
              .join("")
          : `<option value="">変更可能な次駅以降なし</option>`;

        // 次停車駅の番線変更オプション（Block 2 内に統合）
        const detailNextStopIdx = Math.min(
          tr.effectiveStops.length - 1,
          tr.status === "running" ? tr.currentStopIndex + 1 : Math.max(0, tr.currentStopIndex),
        );
        const detailNextStop = tr.effectiveStops[detailNextStopIdx];
        const detailNextNode = detailNextStop ? nodeById.get(detailNextStop.nodeId) : undefined;
        const detailNextGroup = detailNextNode?.stationGroupId
          ? groups.find((g) => g.id === detailNextNode.stationGroupId)
          : undefined;
        const detailPlatControlHtml =
          isActiveTrain && detailNextStop && detailNextGroup && detailNextGroup.trackCount > 1
            ? (() => {
                const isStoppedHere = tr.status === "stopped" && detailNextStopIdx === tr.currentStopIndex;
                const opts = Array.from({ length: detailNextGroup.trackCount }, (_, i) => {
                  const pNum = i + 1;
                  const chk = isStoppedHere
                    ? { ok: false, reason: "すでにホームへ入線・停車中です。" }
                    : canChangePlatformLive(sim, this.trackGraph, tr.trainId, detailNextStopIdx, pNum);
                  return `<option value="${pNum}" ${detailNextStop.platform === pNum ? "selected" : ""} ${!chk.ok && detailNextStop.platform !== pNum ? `disabled title="${escapeHtml(chk.reason ?? "変更不可")}"` : ""}>${pNum}番線${!chk.ok && detailNextStop.platform !== pNum ? "×" : ""}</option>`;
                }).join("");
                return `<div class="btn-row" style="margin-top:2px">
                  <span style="font-size:0.71rem;color:var(--ink-muted)">次駅番線（${escapeHtml(detailNextGroup.name)}）:</span>
                  <select id="sel-detail-live-plat" data-stop-idx="${detailNextStopIdx}" ${isStoppedHere ? "disabled" : ""}>${opts}</select>
                </div>`;
              })()
            : "";

        const showNonBlockConfirm = this.dispatchNonBlockConfirmTrainId === tr.trainId && modeInfo.mode !== "non_block";
        const effectiveScope: ManualOperationScope =
          modeInfo.mode !== "auto" && tr.manualScope ? tr.manualScope : this.dispatchManualScope;

        detailCardHtml = `
          <section id="dispatch-detail-card" class="dispatch-detail-card" aria-label="選択列車の詳細運転整理">
            <div class="dispatch-detail-head">
              <div class="btn-row">
                <strong>対象列車</strong>
                <select id="sel-dispatch-train" aria-label="運転整理対象列車">${trainSelectOpts}</select>
                <span id="dispatch-detail-mode-badge" class="status-tag ${modeInfo.cls}">${escapeHtml(modeInfo.text)}</span>
                <span id="dispatch-detail-status" data-train-id="${escapeHtml(tr.trainId)}" class="num" style="color:var(--ink-muted)">
                  ${escapeHtml(this.formatDispatchStatusCell(tr))} / ${Math.round(tr.speedKmh)} km/h / ${delayMin >= 1 ? `+${delayMin}分` : "定時"}
                </span>
              </div>
              <div class="btn-row">
                ${
                  modeInfo.mode !== "auto"
                    ? `<button type="button" id="btn-dispatch-quick-auto" class="primary" title="この列車をAUTO（既定）へ戻し、待避バイパス等も解除">AUTOへ復帰</button>`
                    : ""
                }
                <button type="button" id="btn-dispatch-focus-map" title="マップ上でこの列車を選択・強調">マップ強調</button>
              </div>
            </div>
            <div class="dispatch-detail-grid dispatch-4block-grid">
              <div class="dispatch-subbox" data-dispatch-block="depart-stop">
                <div class="dispatch-subbox-title">
                  <span>① 発車・停止系（延発 / 抑止）</span>
                  <button type="button" id="btn-dispatch-hold-now" class="${tr.heldByUser ? "primary" : ""}" ${!isActiveTrain ? "disabled" : ""}>${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                </div>
                <div class="btn-row">
                  <span style="font-size:0.71rem;color:var(--ink-muted)">延発:</span>
                  <button type="button" data-detail-delay="60" ${!isActiveTrain ? "disabled" : ""}>+1分</button>
                  <button type="button" data-detail-delay="120" ${!isActiveTrain ? "disabled" : ""}>+2分</button>
                  <button type="button" data-detail-delay="180" ${!isActiveTrain ? "disabled" : ""}>+3分</button>
                  <button type="button" data-detail-delay="300" ${!isActiveTrain ? "disabled" : ""}>+5分</button>
                </div>
                <div class="btn-row">
                  <select id="sel-dispatch-hold-stop" aria-label="抑止予約駅" style="flex:1">${holdStopOptHtml}</select>
                  <button type="button" id="btn-dispatch-hold-at-station" ${holdStopOptions.length === 0 || !isActiveTrain ? "disabled" : ""}>先駅抑止予約</button>
                </div>
                ${scheduledHoldChips ? `<div class="dispatch-chip-row">${scheduledHoldChips}</div>` : `<span style="color:var(--ink-muted);font-size:0.7rem">指定駅到着時に自動停止・抑止します。</span>`}
              </div>

              <div class="dispatch-subbox" data-dispatch-block="stop-pass">
                <div class="dispatch-subbox-title">
                  <span>② 停車・通過系（次駅以降の臨時変更）</span>
                </div>
                <div class="btn-row">
                  <select id="sel-dispatch-stop-mod" aria-label="臨時停車・通過の対象駅" style="flex:1">${stopModOptHtml}</select>
                </div>
                <div class="btn-row">
                  <button type="button" id="btn-dispatch-extra-stop" ${!isActiveTrain || !selectedModStop || !selectedModStop.pass ? "disabled" : ""}>臨時停車</button>
                  <button type="button" id="btn-dispatch-skip-stop" ${!isActiveTrain || !selectedModStop || selectedModStop.pass || selectedModStop.switchback ? "disabled" : ""}>臨時通過</button>
                </div>
                ${detailPlatControlHtml || `<span style="color:var(--ink-muted);font-size:0.7rem">変更はスジ図・時刻表へ即時反映されます。</span>`}
              </div>

              <div class="dispatch-subbox" data-dispatch-block="manual-mode">
                <div class="dispatch-subbox-title">
                  <span>③ 運転モード・保安装置（特定列車手動）</span>
                  <span class="status-tag ${modeInfo.cls}">${escapeHtml(modeInfo.text)}</span>
                </div>
                <div class="btn-row">
                  <span class="mode-segment-group" role="group" aria-label="運転モード切替">
                    <button type="button" id="btn-mode-auto" class="${modeInfo.mode === "auto" ? "active" : ""}" ${!isActiveTrain ? "disabled" : ""}>AUTO</button>
                    <button type="button" id="btn-mode-manual-route" class="${modeInfo.mode === "manual_route" ? "active" : ""}" ${!isActiveTrain ? "disabled" : ""} title="閉塞遵守のまま手動進路・自動待避バイパス">手動進路</button>
                    <button type="button" id="btn-mode-non-block" class="${modeInfo.mode === "non_block" ? "danger active" : ""}" ${!isActiveTrain ? "disabled" : ""} title="閉塞信号を無視して25km/h上限で進入（要確認）">無閉塞 25k</button>
                  </span>
                  <select id="sel-manual-scope" aria-label="手動適用スコープ" title="自動復帰のタイミング">
                    <option value="until_turnback" ${effectiveScope === "until_turnback" ? "selected" : ""}>次の折返しまで</option>
                    <option value="next_station" ${effectiveScope === "next_station" ? "selected" : ""}>次駅到着まで</option>
                    <option value="timed" ${effectiveScope === "timed" ? "selected" : ""}>時限指定</option>
                    <option value="train" ${effectiveScope === "train" ? "selected" : ""}>列車全体</option>
                  </select>
                  ${
                    effectiveScope === "timed"
                      ? `<select id="sel-manual-duration" aria-label="時限秒数">
                          <option value="60" ${this.dispatchManualDurationSec === 60 ? "selected" : ""}>60秒</option>
                          <option value="180" ${this.dispatchManualDurationSec === 180 ? "selected" : ""}>3分(180s)</option>
                          <option value="300" ${this.dispatchManualDurationSec === 300 ? "selected" : ""}>5分(300s)</option>
                        </select>`
                      : ""
                  }
                </div>
                ${
                  showNonBlockConfirm
                    ? `<div id="dispatch-nonblock-confirm" class="nonblock-confirm-box" role="alert">
                        <div><strong>⚠ 無閉塞運転（25km/h上限）の確認</strong>: 閉塞信号無視・衝突リスクあり。${!nonBlockSpeedOk ? `<span style="text-decoration:underline">現在 ${Math.round(tr.speedKmh)}km/h のため、25km/h以下または停車中に実行してください。</span>` : ""}</div>
                        <div class="btn-row" style="margin-top:4px">
                          <button type="button" id="btn-confirm-nonblock" class="danger" ${!nonBlockSpeedOk ? "disabled" : ""}>確認して無閉塞開始</button>
                          <button type="button" id="btn-cancel-nonblock">キャンセル</button>
                        </div>
                      </div>`
                    : ""
                }
                <div class="btn-row">
                  <button type="button" id="btn-dispatch-manual-mode" class="${tr.manualMode ? "active" : ""}" title="自由操縦（退行・個別発停）のON/OFF">${tr.manualMode ? "自由操縦解除" : "自由操縦ON"}</button>
                  <button type="button" id="btn-dispatch-manual-reverse" ${!canReverseNow ? `disabled title="停車中（0.5km/h以下）のみ進行方向を反転できます"` : ""} class="${tr.manualReverse ? "active" : ""}">${tr.manualReverse ? "前進へ復帰" : "進行方向反転(退行25k)"}</button>
                  <button type="button" id="btn-dispatch-manual-drive" ${!isActiveTrain ? "disabled" : ""} class="${tr.manualCommand === "proceed" ? "primary" : ""}">手動発車</button>
                  <button type="button" id="btn-dispatch-manual-stop" ${!isActiveTrain ? "disabled" : ""}>手動停止</button>
                  <button type="button" id="btn-dispatch-signal-override" ${!isActiveTrain ? "disabled" : ""} class="${tr.manualSignalOverride ? "danger" : ""}" title="自由操縦時の信号無視許可トグル">${tr.manualSignalOverride ? "信号無視ON" : "信号無視(自由)"}</button>
                </div>
                <div class="dispatch-manual-grid">
                  <div>
                    <div style="font-size:0.7rem;color:var(--ink-muted);margin-bottom:2px">周辺分岐器（手動開通）</div>
                    <div style="display:flex;flex-direction:column;gap:2px">${manualSwitchHtml}</div>
                  </div>
                  <div>
                    <div style="font-size:0.7rem;color:var(--ink-muted);margin-bottom:2px">周辺信号機（手動現示）</div>
                    <div style="display:flex;flex-direction:column;gap:2px">${manualSignalHtml}</div>
                  </div>
                </div>
              </div>

              <div class="dispatch-subbox" data-dispatch-block="schedule-ops">
                <div class="dispatch-subbox-title">
                  <span>④ ダイヤ変更・山切り・運用整理</span>
                  ${tr.manualArrivedNodeId ? `<span class="status-tag ok">退行到着: ${escapeHtml(formatNodeDisplayName(this.trackGraph, tr.manualArrivedNodeId))}</span>` : ""}
                </div>
                <div class="btn-row">
                  <select id="sel-dispatch-tb-stop" aria-label="山切り折り返し駅" style="flex:1">${tbStopOptHtml}</select>
                  <select id="sel-dispatch-tb-mode" aria-label="折り返し後の運用">
                    <option value="none" ${this.dispatchTurnbackMode === "none" ? "selected" : ""}>折返しのみ（留置）</option>
                    <option value="takeover" ${this.dispatchTurnbackMode === "takeover" ? "selected" : ""}>既存運用を引継</option>
                    <option value="create_new" ${this.dispatchTurnbackMode === "create_new" ? "selected" : ""}>新規列車を作成</option>
                  </select>
                </div>
                ${
                  this.dispatchTurnbackMode === "takeover"
                    ? `<div class="btn-row"><select id="sel-dispatch-tb-takeover" aria-label="引継対象列車" style="flex:1">${takeoverOptsHtml}</select></div>`
                    : this.dispatchTurnbackMode === "create_new"
                      ? `<div class="btn-row">
                          <select id="sel-dispatch-tb-dest" aria-label="折返し行先" style="flex:1">${destOptsHtml}</select>
                          <input id="inp-dispatch-tb-dep" type="text" value="${escapeHtml(depHmVal)}" placeholder="HH:MM" style="width:62px" aria-label="折返し発車時刻"/>
                          <select id="sel-dispatch-tb-class" aria-label="折返し種別">
                            <option value="local" ${this.dispatchTurnbackClass === "local" ? "selected" : ""}>普通</option>
                            <option value="rapid" ${this.dispatchTurnbackClass === "rapid" ? "selected" : ""}>快速</option>
                            <option value="express" ${this.dispatchTurnbackClass === "express" ? "selected" : ""}>特急</option>
                            <option value="deadhead" ${this.dispatchTurnbackClass === "deadhead" ? "selected" : ""}>回送</option>
                          </select>
                        </div>`
                      : ""
                }
                <div class="btn-row">
                  <button type="button" class="primary" id="btn-dispatch-short-turn" ${tbStopOptions.length === 0 || !isActiveTrain ? "disabled" : ""}>指定駅で山切り実行</button>
                  ${
                    canDirectAssignAtStation
                      ? `<button type="button" id="btn-dispatch-assign-duty" ${this.dispatchTurnbackMode === "none" ? "disabled title='引継または新規作成を選択してください'" : ""}>現在駅から折返し運用を割当</button>`
                      : ""
                  }
                </div>
                <div class="btn-row" style="margin-top:2px">
                  ${passingGroups[0] ? `<button type="button" id="btn-detail-passing" ${!isActiveTrain ? "disabled" : ""}>待避変更</button>` : ""}
                  <button type="button" id="btn-detail-reorder" ${!isActiveTrain ? "disabled" : ""}>先発順序</button>
                  ${tr.faulted ? `<button type="button" class="primary" id="btn-detail-swap">車両差替</button>` : ""}
                  <button type="button" class="danger" id="btn-detail-cancel" ${!isActiveTrain ? "disabled" : ""}>${tr.cancelled ? "運休済" : tr.status === "returned" ? "運転終了" : "全運休"}</button>
                </div>
              </div>
            </div>
          </section>
        `;
      }

      const trainRows = sim.trains
        .map((tr) => {
          const delayMin = Math.floor(tr.delaySec / 60);
          const rowCls = [
            tr.cancelled
              ? "row-cancelled"
              : tr.faulted
                ? "row-danger"
                : tr.heldByUser || tr.manualMode || delayMin >= 2
                  ? "row-warn"
                  : "",
            tr.trainId === this.selectedTrainId ? "selected-row" : "",
          ]
            .filter(Boolean)
            .join(" ");

          // クイック山切りは必ず「現在位置より先の途中折返し可能駅」のみを対象にする（過去駅への逆走・ワープ防止）
          const minQuickTbIdx =
            tr.status === "running"
              ? Math.min(tr.effectiveStops.length, tr.currentStopIndex + 1)
              : tr.status === "scheduled"
                ? 1
                : Math.max(1, tr.currentStopIndex);
          let quickTurnStopIdx = -1;
          let quickTurnNodeId = "";
          for (let i = minQuickTbIdx; i < tr.effectiveStops.length - 1; i++) {
            const stNode = nodeById.get(tr.effectiveStops[i].nodeId);
            if (stNode?.canTurnback) {
              quickTurnStopIdx = i;
              quickTurnNodeId = stNode.id;
              break;
            }
          }

          const passTarget = passingGroups[0];
          const nextStopIdx = Math.min(
            tr.effectiveStops.length - 1,
            tr.status === "running" ? tr.currentStopIndex + 1 : Math.max(0, tr.currentStopIndex),
          );
          const nextStop = tr.effectiveStops[nextStopIdx];
          const nextStopNode = nextStop ? nodeById.get(nextStop.nodeId) : undefined;
          const nextStopGroup = nextStopNode?.stationGroupId
            ? groups.find((g) => g.id === nextStopNode.stationGroupId)
            : undefined;
          const cong = tr.congestionPct ?? 0;
          const congBadge =
            cong >= 100
              ? `<span class="status-tag ${cong >= 150 ? "danger" : "warn"}" style="margin-left:3px">混${cong}%</span>`
              : cong > 0
                ? `<span style="color:var(--ink-muted);font-size:0.7rem;margin-left:3px">${cong}%</span>`
                : "";
          const platCheck =
            !tr.cancelled &&
            tr.status !== "returned" &&
            nextStop &&
            nextStopGroup &&
            nextStopGroup.trackCount > 1
              ? (() => {
                  const isSel = tr.trainId === this.selectedTrainId;
                  const isStopped = tr.status === "stopped";
                  const opts = Array.from({ length: nextStopGroup.trackCount }, (_, i) => {
                    const pNum = i + 1;
                    if (!isSel || isStopped) {
                      return `<option value="${pNum}" ${nextStop.platform === pNum ? "selected" : ""}>${pNum}番</option>`;
                    }
                    const chk = canChangePlatformLive(sim, this.trackGraph, tr.trainId, nextStopIdx, pNum);
                    return `<option value="${pNum}" ${nextStop.platform === pNum ? "selected" : ""} ${!chk.ok && nextStop.platform !== pNum ? `disabled title="${escapeHtml(chk.reason ?? "変更不可")}"` : ""}>${pNum}番${!chk.ok && nextStop.platform !== pNum ? "×" : ""}</option>`;
                  }).join("");
                  return `<select data-live-plat-train="${escapeHtml(tr.trainId)}" data-live-plat-idx="${nextStopIdx}" aria-label="番線変更" ${isStopped ? `disabled title="すでにホームへ入線・停車中です。"` : `title="次停車駅の番線変更（不可時は変更時に理由表示）"`} style="min-height:22px;padding:0 2px;font-size:0.7rem">${opts}</select>`;
                })()
              : "";
          return `<tr class="${rowCls}" data-dispatch-pick-train="${escapeHtml(tr.trainId)}">
            <td class="num"><strong>${escapeHtml(tr.number)}</strong> ${tr.dutyNumber ? `<span style="color:var(--ink-muted)">[${escapeHtml(tr.dutyNumber)}]</span> ` : ""}${trainClassLabel(tr.trainClass)} ${tr.cars}両${congBadge}</td>
            <td data-dispatch-cell="status">${escapeHtml(this.formatDispatchStatusCell(tr))}</td>
            <td class="num" data-dispatch-cell="speed">${Math.round(tr.speedKmh)} km/h</td>
            <td class="num" data-dispatch-cell="delay">${delayMin >= 1 ? `+${delayMin}分` : "定時"}</td>
            <td class="action-cell">
              ${
                tr.cancelled || tr.status === "returned"
                  ? `<span style="color:var(--ink-muted)">整理済</span>`
                  : `
                  <button type="button" data-dispatch="toggle-hold" data-train-id="${escapeHtml(tr.trainId)}">${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                  <button type="button" data-dispatch="delay-dep" data-train-id="${escapeHtml(tr.trainId)}" title="発車時刻を2分遅らせる">延発+2m</button>
                  ${nextStop && nextStop.pass ? `<button type="button" data-dispatch="extra-stop" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${nextStopIdx}" title="次駅へ臨時停車">臨停</button>` : ""}
                  ${nextStop && !nextStop.pass && !nextStop.switchback && nextStopIdx > 0 && nextStopIdx < tr.effectiveStops.length - 1 ? `<button type="button" data-dispatch="skip-stop" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${nextStopIdx}" title="次駅を臨時通過">臨通</button>` : ""}
                  ${platCheck}
                  ${passTarget ? `<button type="button" data-dispatch="passing" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(passTarget.representativeNodeId)}">待避変更</button>` : ""}
                  <button type="button" data-dispatch="reorder" data-train-id="${escapeHtml(tr.trainId)}">先発順序</button>
                  ${quickTurnStopIdx >= 0 ? `<button type="button" data-dispatch="short-turn" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${quickTurnStopIdx}" data-node-id="${escapeHtml(quickTurnNodeId)}" title="先の最寄り折返可能駅（${escapeHtml(formatNodeDisplayName(this.trackGraph, quickTurnNodeId))}）で山切り">山切り</button>` : ""}
                  ${tr.faulted ? `<button type="button" class="primary" data-dispatch="swap" data-train-id="${escapeHtml(tr.trainId)}">車両差替</button>` : ""}
                  <button type="button" class="danger" data-dispatch="cancel" data-train-id="${escapeHtml(tr.trainId)}">全運休</button>
                  `
              }
            </td>
          </tr>`;
        })
        .join("");

      const logsHtml = sim.logs
        .slice(-8)
        .reverse()
        .map(
          (l) => `<li><span class="num" style="color:var(--ink-muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
        )
        .join("");

      const crewCfg = {
        enabled: this.crewModeEnabled,
        reliefStationGroupIds: groups.filter((g) => g.kind === "station" && g.canTurnback).map((g) => g.id),
        maxContinuousDriveMin: 120,
        minRestMin: 15,
      };
      const crewRosters = this.crewModeEnabled ? buildCrewRosters(this.trackGraph, this.timetable, crewCfg) : [];
      const crewWarnings = this.crewModeEnabled ? evaluateCrewWarnings(sim, crewRosters, crewCfg) : [];
      const crewHtml = this.crewModeEnabled
        ? crewWarnings.length > 0
          ? `<div class="warning-box" style="margin-bottom:6px"><strong>乗務員運用警告（${crewWarnings.length}件・参考）:</strong> ${crewWarnings.slice(0, 3).map((w) => escapeHtml(w.message)).join(" / ")}</div>`
          : `<div class="info-box" style="margin-bottom:6px">乗務員運用: 警告なし</div>`
        : "";

      const snapshotOpts = this.simSnapshots
        .slice()
        .reverse()
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`)
        .join("");

      const manualSummary = this.getManualTrainSummary(sim);
      const manualSummaryChipsHtml = manualSummary.manualTrains
        .map((mt) => {
          const mb = this.formatModeBadgeText(mt, sim.timeSec);
          return `<span class="dispatch-manual-chip ${mb.mode === "non_block" ? "is-danger" : "is-warn"}">
            <button type="button" class="link-like" data-manual-jump="${escapeHtml(mt.trainId)}"><strong>${escapeHtml(mt.number)}</strong></button>
            <span data-manual-chip-badge="${escapeHtml(mt.trainId)}">${escapeHtml(mb.text)}</span>
            <button type="button" data-manual-revert="${escapeHtml(mt.trainId)}" title="AUTOへ復帰">AUTO復帰</button>
          </span>`;
        })
        .join("");
      const manualSummaryBarHtml = `
        <div id="dispatch-manual-summary" class="dispatch-manual-summary ${manualSummary.nonBlockCount > 0 ? "is-danger" : manualSummary.total > 0 ? "is-warn" : ""}">
          <div class="btn-row" style="justify-content:space-between;width:100%">
            <div class="btn-row">
              <strong>運転モード管理:</strong>
              ${
                manualSummary.total === 0
                  ? `<span class="status-tag ok">全列車 AUTO（既定）稼働中</span>`
                  : `<span class="status-tag ${manualSummary.nonBlockCount > 0 ? "danger" : "warn"}">手動制御中 ${manualSummary.total}本（手動進路 ${manualSummary.manualRouteCount} / 無閉塞 ${manualSummary.nonBlockCount}）</span>`
              }
            </div>
            <div class="btn-row">
              <button type="button" id="btn-clear-all-nonblock" class="${manualSummary.nonBlockCount > 0 ? "danger" : ""}" ${manualSummary.nonBlockCount === 0 ? "disabled" : ""}>無閉塞のみ一括解除</button>
              <button type="button" id="btn-revert-all-manual" class="${manualSummary.total > 0 ? "primary" : ""}" ${manualSummary.total === 0 ? "disabled" : ""}>全自動復帰</button>
            </div>
          </div>
          ${manualSummaryChipsHtml ? `<div class="dispatch-chip-row" style="margin-top:4px">${manualSummaryChipsHtml}</div>` : ""}
        </div>
      `;

      el.innerHTML = `
        <div class="diagram-toolbar" style="margin-bottom:6px">
          <div class="btn-row">
            <label class="tool-label">時刻ジャンプ <input type="text" id="inp-jump-time" value="${escapeHtml(this.jumpTimeInput)}" style="width:58px;min-height:22px;padding:1px 4px"/></label>
            <button type="button" id="btn-jump-time">移動</button>
            <select id="sel-sim-snapshot" aria-label="巻戻しスナップショット" style="min-height:22px;max-width:160px">
              ${snapshotOpts || `<option value="">スナップショットなし</option>`}
            </select>
            <button type="button" id="btn-rewind-snapshot" ${this.simSnapshots.length === 0 ? "disabled" : ""}>巻戻し</button>
          </div>
          <div class="btn-row">
            <label class="tool-label">支障シード <input type="text" id="inp-incident-seed" value="${escapeHtml(this.incidentSeedInput)}" placeholder="任意" style="width:66px;min-height:22px;padding:1px 4px"/></label>
            <label class="tool-label" title="乗務員連続乗務・休憩チェック（警告のみ・既定OFF）"><input type="checkbox" id="chk-crew-mode" ${this.crewModeEnabled ? "checked" : ""}/>乗務員運用（警告）</label>
            <button type="button" id="btn-op-report">評価レポート</button>
          </div>
        </div>
        ${manualSummaryBarHtml}
        ${crewHtml}
        <div class="depot-strip">${depotChips}</div>
        ${incHtml}
        ${detailCardHtml}
        <div class="dispatch-table-wrap" data-scroll-key="dispatch-table-wrap">
          <table class="ledger-table">
            <thead>
              <tr><th>列車</th><th>状態 / 速度制限要因</th><th>速度</th><th>遅延</th><th>運行整理</th></tr>
            </thead>
            <tbody>${trainRows}</tbody>
          </table>
        </div>
        <ul class="log-list" data-scroll-key="dispatch-logs" data-log-count="${sim.logs.length}" aria-label="指令ログ">${logsHtml}</ul>
      `;

      // 手動制御サマリーバーの一括解除・ジャンプハンドラ
      el.querySelector("#btn-clear-all-nonblock")?.addEventListener("click", () => {
        this.dispatchNonBlockConfirmTrainId = null;
        this.applyAction({ type: "CLEAR_ALL_NON_BLOCK" });
      });
      el.querySelector("#btn-revert-all-manual")?.addEventListener("click", () => {
        this.dispatchNonBlockConfirmTrainId = null;
        this.applyAction({ type: "REVERT_ALL_MANUAL_TO_AUTO" });
      });
      el.querySelectorAll<HTMLButtonElement>("[data-manual-jump]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tid = btn.dataset.manualJump;
          if (!tid) return;
          this.selectedTrainId = tid;
          this.dispatchNonBlockConfirmTrainId = null;
          this.refreshSelectedHighlightOnly();
          if (this.isViewVisible("map")) this.renderCanvas();
          this.renderDispatchPane();
          this.scrollDispatchToTrain(tid);
        });
      });
      el.querySelectorAll<HTMLButtonElement>("[data-manual-revert]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tid = btn.dataset.manualRevert;
          if (!tid) return;
          this.dispatchNonBlockConfirmTrainId = null;
          this.applyAction({ type: "SET_TRAIN_MANUAL_DRIVE_MODE", trainId: tid, mode: "auto", reason: "一括バー解除" });
        });
      });

      // 詳細操作カードのイベントハンドラ
      if (selectedTrain) {
        const buildTurnbackAssignment = (): TurnbackAssignmentOption => {
          if (this.dispatchTurnbackMode === "takeover") {
            const takeId = (el.querySelector("#sel-dispatch-tb-takeover") as HTMLSelectElement | null)?.value || this.dispatchTurnbackTakeoverId;
            return takeId ? { mode: "takeover", targetTrainId: takeId, overrideDeparturePlatform: true } : { mode: "none" };
          }
          if (this.dispatchTurnbackMode === "create_new") {
            const destId = (el.querySelector("#sel-dispatch-tb-dest") as HTMLSelectElement | null)?.value || this.dispatchTurnbackDestNodeId;
            const depRaw = (el.querySelector("#inp-dispatch-tb-dep") as HTMLInputElement | null)?.value || this.dispatchTurnbackDepHm;
            const parsedDep = tryParseTimeToSec(depRaw);
            const cls = ((el.querySelector("#sel-dispatch-tb-class") as HTMLSelectElement | null)?.value || this.dispatchTurnbackClass) as TrainClass;
            return destId
              ? {
                  mode: "create_new",
                  destinationNodeId: destId,
                  departureSec: parsedDep ?? defaultDepSec,
                  trainClass: cls,
                }
              : { mode: "none" };
          }
          return { mode: "none" };
        };

        el.querySelector("#sel-dispatch-train")?.addEventListener("change", (e) => {
          const nextId = (e.target as HTMLSelectElement).value;
          if (!nextId) return;
          this.selectedTrainId = nextId;
          this.dispatchHoldStopIdx = null;
          this.dispatchStopModIdx = null;
          this.dispatchTurnbackStopIdx = null;
          this.dispatchTurnbackDepHm = "";
          this.dispatchNonBlockConfirmTrainId = null;
          this.refreshSelectedHighlightOnly();
          if (this.isViewVisible("map")) this.renderCanvas();
          this.renderDispatchPane();
          this.scrollDispatchToTrain(nextId);
        });

        el.querySelector("#btn-dispatch-quick-auto")?.addEventListener("click", () => {
          this.dispatchNonBlockConfirmTrainId = null;
          this.applyAction({
            type: "SET_TRAIN_MANUAL_DRIVE_MODE",
            trainId: selectedTrain.trainId,
            mode: "auto",
            reason: "ワンクリック復帰",
          });
        });

        el.querySelectorAll<HTMLButtonElement>("[data-detail-delay]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const delaySec = Number(btn.dataset.detailDelay);
            if (!Number.isFinite(delaySec) || delaySec <= 0) return;
            const stopIndex = Math.max(0, selectedTrain.currentStopIndex);
            this.applyAction({
              type: "DELAY_DEPARTURE",
              trainId: selectedTrain.trainId,
              stopIndex,
              delaySec,
            });
          });
        });

        el.querySelector("#sel-dispatch-stop-mod")?.addEventListener("change", (e) => {
          const v = Number((e.target as HTMLSelectElement).value);
          this.dispatchStopModIdx = Number.isFinite(v) ? v : null;
          this.renderDispatchPane();
        });

        el.querySelector("#btn-dispatch-extra-stop")?.addEventListener("click", () => {
          const selVal = (el.querySelector("#sel-dispatch-stop-mod") as HTMLSelectElement | null)?.value;
          const idx = Number(selVal);
          if (!Number.isFinite(idx) || idx < 0) return;
          this.applyAction({
            type: "EXTRA_STOP",
            trainId: selectedTrain.trainId,
            stopIndex: idx,
            dwellSec: 45,
          });
        });

        el.querySelector("#btn-dispatch-skip-stop")?.addEventListener("click", () => {
          const selVal = (el.querySelector("#sel-dispatch-stop-mod") as HTMLSelectElement | null)?.value;
          const idx = Number(selVal);
          if (!Number.isFinite(idx) || idx < 0) return;
          this.applyAction({
            type: "SKIP_STOP",
            trainId: selectedTrain.trainId,
            stopIndex: idx,
          });
        });

        el.querySelector("#sel-detail-live-plat")?.addEventListener("change", (e) => {
          const sel = e.target as HTMLSelectElement;
          const stopIndex = Number(sel.dataset.stopIdx);
          const platform = Number(sel.value);
          const chk = canChangePlatformLive(sim, this.trackGraph, selectedTrain.trainId, stopIndex, platform);
          if (!chk.ok) {
            this.setBanner(`番線変更不可: ${chk.reason ?? "条件未達"}`, "warn");
            this.renderDispatchPane();
            return;
          }
          this.captureSimSnapshot("番線変更前");
          this.applyAction({
            type: "CHANGE_PLATFORM_LIVE",
            trainId: selectedTrain.trainId,
            stopIndex,
            platform,
          });
        });

        el.querySelector("#sel-manual-scope")?.addEventListener("change", (e) => {
          const sc = (e.target as HTMLSelectElement).value as ManualOperationScope;
          this.dispatchManualScope = sc;
          const curMode = getTrainEffectiveManualMode(selectedTrain);
          if (curMode === "manual_route") {
            this.applyAction({
              type: "SET_TRAIN_MANUAL_DRIVE_MODE",
              trainId: selectedTrain.trainId,
              mode: "manual_route",
              scope: sc,
              durationSec: this.dispatchManualDurationSec,
            });
          } else if (curMode === "non_block") {
            this.applyAction({
              type: "SET_TRAIN_MANUAL_DRIVE_MODE",
              trainId: selectedTrain.trainId,
              mode: "non_block",
              scope: sc,
              durationSec: this.dispatchManualDurationSec,
              confirmed: true,
            });
          } else {
            this.renderDispatchPane();
          }
        });

        el.querySelector("#sel-manual-duration")?.addEventListener("change", (e) => {
          const dur = Number((e.target as HTMLSelectElement).value) || 180;
          this.dispatchManualDurationSec = dur;
          const curMode = getTrainEffectiveManualMode(selectedTrain);
          if (curMode === "manual_route" && selectedTrain.manualScope === "timed") {
            this.applyAction({
              type: "SET_TRAIN_MANUAL_DRIVE_MODE",
              trainId: selectedTrain.trainId,
              mode: "manual_route",
              scope: "timed",
              durationSec: dur,
            });
          } else if (curMode === "non_block" && selectedTrain.manualScope === "timed") {
            this.applyAction({
              type: "SET_TRAIN_MANUAL_DRIVE_MODE",
              trainId: selectedTrain.trainId,
              mode: "non_block",
              scope: "timed",
              durationSec: dur,
              confirmed: true,
            });
          }
        });

        el.querySelector("#btn-mode-auto")?.addEventListener("click", () => {
          this.dispatchNonBlockConfirmTrainId = null;
          this.applyAction({
            type: "SET_TRAIN_MANUAL_DRIVE_MODE",
            trainId: selectedTrain.trainId,
            mode: "auto",
            reason: "モード切替",
          });
        });

        el.querySelector("#btn-mode-manual-route")?.addEventListener("click", () => {
          this.dispatchNonBlockConfirmTrainId = null;
          this.applyAction({
            type: "SET_TRAIN_MANUAL_DRIVE_MODE",
            trainId: selectedTrain.trainId,
            mode: "manual_route",
            scope: this.dispatchManualScope,
            durationSec: this.dispatchManualDurationSec,
          });
        });

        el.querySelector("#btn-mode-non-block")?.addEventListener("click", () => {
          if (getTrainEffectiveManualMode(selectedTrain) === "non_block") return;
          this.dispatchNonBlockConfirmTrainId = selectedTrain.trainId;
          this.renderDispatchPane();
        });

        el.querySelector("#btn-confirm-nonblock")?.addEventListener("click", () => {
          this.dispatchNonBlockConfirmTrainId = null;
          this.applyAction({
            type: "SET_TRAIN_MANUAL_DRIVE_MODE",
            trainId: selectedTrain.trainId,
            mode: "non_block",
            scope: this.dispatchManualScope,
            durationSec: this.dispatchManualDurationSec,
            confirmed: true,
          });
        });

        el.querySelector("#btn-cancel-nonblock")?.addEventListener("click", () => {
          this.dispatchNonBlockConfirmTrainId = null;
          this.renderDispatchPane();
        });

        el.querySelector("#btn-detail-passing")?.addEventListener("click", () => {
          if (!passingGroups[0]) return;
          this.applyAction({
            type: "CHANGE_PASSING_STATION",
            trainId: selectedTrain.trainId,
            stationNodeId: passingGroups[0].representativeNodeId,
          });
        });

        el.querySelector("#btn-detail-reorder")?.addEventListener("click", () => {
          const other = sim.trains.find(
            (t) => t.trainId !== selectedTrain.trainId && !t.cancelled && t.status !== "returned",
          );
          if (!other) return;
          this.applyAction({
            type: "REORDER_TRAINS",
            stationNodeId: passingGroups[0]?.representativeNodeId ?? this.trackGraph.nodes[0].id,
            leadTrainId: selectedTrain.trainId,
            yieldTrainId: other.trainId,
          });
        });

        el.querySelector("#btn-detail-swap")?.addEventListener("click", () => {
          this.applyAction({ type: "SWAP_VEHICLE", trainId: selectedTrain.trainId });
        });

        el.querySelector("#btn-detail-cancel")?.addEventListener("click", () => {
          this.applyAction({ type: "CANCEL_TRAIN", trainId: selectedTrain.trainId });
        });

        el.querySelector("#btn-dispatch-focus-map")?.addEventListener("click", () => {
          this.selectedTrainId = selectedTrain.trainId;
          this.refreshSelectedHighlightOnly();
          if (this.isViewVisible("map")) this.renderCanvas();
          if (this.isViewVisible("diagram")) {
            this.renderDiagramPane();
            this.scrollDiagramToTrain(selectedTrain.trainId);
          }
        });

        el.querySelector("#btn-dispatch-hold-now")?.addEventListener("click", () => {
          this.applyAction(
            selectedTrain.heldByUser
              ? { type: "RELEASE_HOLD", trainId: selectedTrain.trainId }
              : { type: "HOLD_TRAIN", trainId: selectedTrain.trainId, reason: "運転整理" },
          );
        });

        el.querySelector("#sel-dispatch-hold-stop")?.addEventListener("change", (e) => {
          const v = Number((e.target as HTMLSelectElement).value);
          this.dispatchHoldStopIdx = Number.isFinite(v) ? v : null;
        });

        el.querySelector("#btn-dispatch-hold-at-station")?.addEventListener("click", () => {
          const selVal = (el.querySelector("#sel-dispatch-hold-stop") as HTMLSelectElement | null)?.value;
          const idx = Number(selVal);
          if (!Number.isFinite(idx) || idx < 0) return;
          this.applyAction({
            type: "HOLD_AT_STATION",
            trainId: selectedTrain.trainId,
            stopIndex: idx,
            reason: "先駅抑止予約",
          });
        });

        el.querySelectorAll<HTMLButtonElement>("[data-cancel-hold-stop]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const idx = Number(btn.dataset.cancelHoldStop);
            if (!Number.isFinite(idx)) return;
            this.applyAction({
              type: "CANCEL_HOLD_AT_STATION",
              trainId: selectedTrain.trainId,
              stopIndex: idx,
            });
          });
        });

        el.querySelector("#sel-dispatch-tb-stop")?.addEventListener("change", (e) => {
          const v = Number((e.target as HTMLSelectElement).value);
          this.dispatchTurnbackStopIdx = Number.isFinite(v) ? v : null;
          this.dispatchTurnbackDepHm = "";
          this.renderDispatchPane();
        });

        el.querySelector("#sel-dispatch-tb-mode")?.addEventListener("change", (e) => {
          this.dispatchTurnbackMode = (e.target as HTMLSelectElement).value as "none" | "takeover" | "create_new";
          this.renderDispatchPane();
        });

        el.querySelector("#sel-dispatch-tb-takeover")?.addEventListener("change", (e) => {
          this.dispatchTurnbackTakeoverId = (e.target as HTMLSelectElement).value;
        });

        el.querySelector("#sel-dispatch-tb-dest")?.addEventListener("change", (e) => {
          this.dispatchTurnbackDestNodeId = (e.target as HTMLSelectElement).value;
        });

        el.querySelector("#inp-dispatch-tb-dep")?.addEventListener("input", (e) => {
          this.dispatchTurnbackDepHm = (e.target as HTMLInputElement).value;
        });

        el.querySelector("#sel-dispatch-tb-class")?.addEventListener("change", (e) => {
          this.dispatchTurnbackClass = (e.target as HTMLSelectElement).value as TrainClass;
        });

        el.querySelector("#btn-dispatch-short-turn")?.addEventListener("click", () => {
          const selVal = (el.querySelector("#sel-dispatch-tb-stop") as HTMLSelectElement | null)?.value;
          const idx = Number(selVal);
          const stop = Number.isFinite(idx) ? selectedTrain.effectiveStops[idx] : undefined;
          if (!stop) return;
          const assignment = buildTurnbackAssignment();
          this.applyAction({
            type: "SHORT_TURN",
            trainId: selectedTrain.trainId,
            stopIndex: idx,
            turnbackNodeId: stop.nodeId,
            assignment,
          });
        });

        el.querySelector("#btn-dispatch-assign-duty")?.addEventListener("click", () => {
          const assignment = buildTurnbackAssignment();
          if (assignment.mode === "none") {
            this.setBanner("折返し運用は「既存運用を引継」または「新規列車を作成」を選択してください。", "warn");
            return;
          }
          this.applyAction({
            type: "ASSIGN_TURNBACK_DUTY",
            trainId: selectedTrain.trainId,
            assignment,
          });
        });

        el.querySelector("#btn-dispatch-manual-mode")?.addEventListener("click", () => {
          this.applyAction({
            type: "TOGGLE_MANUAL_MODE",
            trainId: selectedTrain.trainId,
            enabled: !selectedTrain.manualMode,
          });
        });

        el.querySelector("#btn-dispatch-manual-reverse")?.addEventListener("click", () => {
          this.applyAction({
            type: "MANUAL_REVERSE_DIRECTION",
            trainId: selectedTrain.trainId,
          });
        });

        el.querySelector("#btn-dispatch-manual-drive")?.addEventListener("click", () => {
          this.applyAction({
            type: "MANUAL_DRIVE_COMMAND",
            trainId: selectedTrain.trainId,
            command: "proceed",
          });
        });

        el.querySelector("#btn-dispatch-manual-stop")?.addEventListener("click", () => {
          this.applyAction({
            type: "MANUAL_DRIVE_COMMAND",
            trainId: selectedTrain.trainId,
            command: "stop",
          });
        });

        el.querySelector("#btn-dispatch-signal-override")?.addEventListener("click", () => {
          this.applyAction({
            type: "TOGGLE_SIGNAL_OVERRIDE",
            trainId: selectedTrain.trainId,
            enabled: !selectedTrain.manualSignalOverride,
          });
        });

        el.querySelectorAll<HTMLSelectElement>("[data-manual-switch-node]").forEach((sel) => {
          sel.addEventListener("change", () => {
            const nodeId = sel.dataset.manualSwitchNode!;
            const targetEdgeId = sel.value || null;
            this.applyAction({ type: "SET_MANUAL_SWITCH", nodeId, targetEdgeId });
          });
        });

        el.querySelectorAll<HTMLSelectElement>("[data-manual-signal-id]").forEach((sel) => {
          sel.addEventListener("change", () => {
            const signalId = sel.dataset.manualSignalId!;
            const mode = sel.value as "auto" | "R" | "YY" | "G";
            this.applyAction({ type: "SET_MANUAL_SIGNAL", signalId, mode });
          });
        });
      }

      // テーブル行クリックで列車を選択（操作ボタン・セレクト上でのクリックは無視）
      el.querySelectorAll<HTMLTableRowElement>("tr[data-dispatch-pick-train]").forEach((row) => {
        row.addEventListener("click", (ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest("button, select, input, a")) return;
          const tid = row.dataset.dispatchPickTrain;
          if (!tid || tid === this.selectedTrainId) return;
          this.selectedTrainId = tid;
          this.dispatchHoldStopIdx = null;
          this.dispatchTurnbackStopIdx = null;
          this.dispatchTurnbackDepHm = "";
          this.refreshSelectedHighlightOnly();
          if (this.isViewVisible("map")) this.renderCanvas();
          if (this.isViewVisible("diagram")) {
            this.renderDiagramPane();
            this.scrollDiagramToTrain(tid);
          }
          this.renderDispatchPane();
        });
      });

      el.querySelector("#inp-jump-time")?.addEventListener("input", (e) => {
        this.jumpTimeInput = (e.target as HTMLInputElement).value;
      });
      el.querySelector("#btn-jump-time")?.addEventListener("click", () => {
        const target = tryParseTimeToSec(this.jumpTimeInput);
        if (target === null) {
          this.setBanner("時刻は HH:MM または HH:MM:SS 形式で入力してください。", "warn");
          return;
        }
        this.captureSimSnapshot("時刻ジャンプ前");
        this.playing = false;
        const base =
          this.simState && this.simState.timeSec <= target
            ? this.simState
            : createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
        this.simState = fastForwardSimulationTo(base, this.trackGraph, target);
        this.markPanelsDirty(["dispatch", "diagram"]);
        this.renderAll();
        this.setBanner(`${formatHm(target)} まで早送りしました。`, "ok");
      });
      el.querySelector("#btn-rewind-snapshot")?.addEventListener("click", () => {
        const id = (el.querySelector("#sel-sim-snapshot") as HTMLSelectElement | null)?.value;
        if (id) this.rewindToSnapshot(id);
      });
      el.querySelector("#inp-incident-seed")?.addEventListener("input", (e) => {
        this.incidentSeedInput = (e.target as HTMLInputElement).value;
      });
      el.querySelector("#chk-crew-mode")?.addEventListener("change", (e) => {
        this.crewModeEnabled = (e.target as HTMLInputElement).checked;
        this.renderDispatchPane();
      });
      el.querySelector("#btn-op-report")?.addEventListener("click", () => {
        this.toggleReportModal(true);
      });

      el.querySelectorAll<HTMLSelectElement>("[data-live-plat-train]").forEach((sel) => {
        sel.addEventListener("change", () => {
          const trainId = sel.dataset.livePlatTrain!;
          const stopIndex = Number(sel.dataset.livePlatIdx);
          const platform = Number(sel.value);
          const chk = canChangePlatformLive(sim, this.trackGraph, trainId, stopIndex, platform);
          if (!chk.ok) {
            this.setBanner(`番線変更不可: ${chk.reason ?? "条件未達"}`, "warn");
            this.renderDispatchPane();
            return;
          }
          this.captureSimSnapshot("番線変更前");
          this.applyAction({ type: "CHANGE_PLATFORM_LIVE", trainId, stopIndex, platform });
        });
      });

      el.querySelectorAll<HTMLButtonElement>("[data-clear-inc]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.applyAction({ type: "CONFIRM_SAFETY_CLEAR", incidentId: btn.dataset.clearInc });
        });
      });

      el.querySelectorAll<HTMLButtonElement>("[data-dispatch]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const kind = btn.dataset.dispatch!;
          const trainId = btn.dataset.trainId!;
          const nodeId = btn.dataset.nodeId;
          const tr = sim.trains.find((t) => t.trainId === trainId);
          if (!tr) return;
          if (kind === "toggle-hold") {
            this.applyAction(
              tr.heldByUser
                ? { type: "RELEASE_HOLD", trainId }
                : { type: "HOLD_TRAIN", trainId, reason: "運転整理" },
            );
          } else if (kind === "delay-dep") {
            const stopIndex = Math.max(0, tr.currentStopIndex);
            this.applyAction({ type: "DELAY_DEPARTURE", trainId, stopIndex, delaySec: 120 });
          } else if (kind === "extra-stop") {
            const stopIndex = Number(btn.dataset.stopIdx);
            this.applyAction({ type: "EXTRA_STOP", trainId, stopIndex, dwellSec: 45 });
          } else if (kind === "skip-stop") {
            const stopIndex = Number(btn.dataset.stopIdx);
            this.applyAction({ type: "SKIP_STOP", trainId, stopIndex });
          } else if (kind === "passing" && nodeId) {
            this.applyAction({ type: "CHANGE_PASSING_STATION", trainId, stationNodeId: nodeId });
          } else if (kind === "reorder") {
            const other = sim.trains.find((t) => t.trainId !== trainId && !t.cancelled && t.status !== "returned");
            if (other) {
              this.applyAction({
                type: "REORDER_TRAINS",
                stationNodeId: passingGroups[0]?.representativeNodeId ?? this.trackGraph.nodes[0].id,
                leadTrainId: trainId,
                yieldTrainId: other.trainId,
              });
            }
          } else if (kind === "short-turn" && nodeId) {
            const stopIndex = btn.dataset.stopIdx !== undefined ? Number(btn.dataset.stopIdx) : undefined;
            this.applyAction({ type: "SHORT_TURN", trainId, stopIndex, turnbackNodeId: nodeId });
          } else if (kind === "swap") {
            this.applyAction({ type: "SWAP_VEHICLE", trainId });
          } else if (kind === "cancel") {
            this.applyAction({ type: "CANCEL_TRAIN", trainId });
          }
        });
      });
    });
  }

  private renderTrackEditorPane() {
    const el = this.getPanelEl("track");
    if (!el) return;
    this.preservePanelScrollAndFocus(el, () => {
      const selectedEdge =
        this.trackGraph.edges.find((e) => e.id === this.selectedEdgeId) ?? this.trackGraph.edges[0];
      const groups = getStationDisplayGroups(this.trackGraph);
      const selectedGroup =
        groups.find((g) => g.id === this.selectedStationGroupId) ?? groups[0];
      const rawGroupMeta = selectedGroup
        ? this.trackGraph.stationGroups?.find((g) => g.id === selectedGroup.id)
        : undefined;
      const signals = this.trackGraph.signals ?? [];
      const selectedSignal =
        signals.find((s) => s.id === this.selectedSignalId) ?? signals[0];
      const evalRes = this.getEval();

      const curveCheck = selectedEdge
        ? evaluateEdgeCurvatureCorrection(selectedEdge, DEFAULT_MIN_ALLOWED_RADIUS_M)
        : null;

      const edDraft = selectedEdge
        ? this.edgeDraftById.get(selectedEdge.id) ?? {
            tracks: String(selectedEdge.tracks),
            edgeRole: selectedEdge.edgeRole ?? "mainline",
            controlSystem: selectedEdge.controlSystem,
            maxSpeedKmh: String(selectedEdge.maxSpeedKmh),
            turnoutNumber: selectedEdge.turnoutNumber ? String(selectedEdge.turnoutNumber) : "",
            tempSlowLimitKmh: selectedEdge.tempSlowLimitKmh ? String(selectedEdge.tempSlowLimitKmh) : "",
            p1x: String(Math.round(selectedEdge.p1.x)),
            p1y: String(Math.round(selectedEdge.p1.y)),
            p2x: String(Math.round(selectedEdge.p2.x)),
            p2y: String(Math.round(selectedEdge.p2.y)),
          }
        : null;

      const grpDraft = selectedGroup
        ? this.groupDraftById.get(selectedGroup.id) ?? {
            name: selectedGroup.name,
            tracks: String(
              selectedGroup.kind === "depot"
                ? (selectedGroup.stablingCapacity ?? selectedGroup.trackCount)
                : selectedGroup.trackCount,
            ),
            arrangement: (rawGroupMeta?.platformArrangement ?? "island") as "island" | "side" | "none",
          }
        : null;

      const selectedSignalEdge = selectedSignal
        ? this.trackGraph.edges.find((e) => e.id === selectedSignal.edgeId)
        : undefined;
      const sigDraft = selectedSignal
        ? this.signalDraftById.get(selectedSignal.id) ?? {
            name: selectedSignal.name,
            t: String(selectedSignal.t),
            direction: selectedSignal.direction,
            allowBackEntry: isSignalBackEntryAllowed(selectedSignal, selectedSignalEdge),
            preset: selectedSignal.aspectConfig.preset,
            enYY: selectedSignal.aspectConfig.enabledAspects.includes("YY"),
            enY: selectedSignal.aspectConfig.enabledAspects.includes("Y"),
            enYG: selectedSignal.aspectConfig.enabledAspects.includes("YG"),
            spdYY: String(selectedSignal.aspectConfig.speedLimitsKmh.YY ?? 25),
            spdY: String(selectedSignal.aspectConfig.speedLimitsKmh.Y ?? 45),
            spdYG: String(selectedSignal.aspectConfig.speedLimitsKmh.YG ?? 70),
            spdG: selectedSignal.aspectConfig.speedLimitsKmh.G ? String(selectedSignal.aspectConfig.speedLimitsKmh.G) : "",
          }
        : null;
      const selectedSignalInDepot = Boolean(selectedSignalEdge?.depotGroupId);

      const edgeOptions = this.trackGraph.edges
        .map(
          (e) =>
            `<option value="${escapeHtml(e.id)}" ${e.id === selectedEdge?.id ? "selected" : ""}>${escapeHtml(e.id)}（${trackCountLabel(e.tracks)}${e.edgeRole === "crossover" ? "・渡り" : ""} / R=${Number.isFinite(e.minCurveRadiusM) && e.minCurveRadiusM < 20000 ? `${Math.round(e.minCurveRadiusM)}m` : "直線"}）</option>`,
        )
        .join("");

      const groupOptions = groups
        .map(
          (g) =>
            `<option value="${escapeHtml(g.id)}" ${g.id === selectedGroup?.id ? "selected" : ""}>${escapeHtml(g.name)}（${g.kind === "depot" ? `車庫 ${g.stablingCapacity ?? g.trackCount}線` : `駅 ${g.trackCount}線`}）</option>`,
        )
        .join("");

      const sigOptions = signals
        .map(
          (s) =>
            `<option value="${escapeHtml(s.id)}" ${s.id === selectedSignal?.id ? "selected" : ""}>${escapeHtml(s.name)}（${s.direction === "forward" ? "順→" : "逆←"} / ${s.edgeId}）</option>`,
        )
        .join("");

      const conflictHtml = evalRes.conflicts.length
        ? evalRes.conflicts
            .slice(0, 4)
            .map((c) => {
              const fixBtn =
                c.kind === "depot_slot_overlap"
                  ? ` <button type="button" data-track-resolve-slots="1" class="primary" style="min-height:20px;padding:0 6px;margin-left:4px">留置番線を自動解消</button>`
                  : "";
              return `<div class="warning-box">${escapeHtml(c.message)}${fixBtn}</div>`;
            })
            .join("")
        : `<div class="info-box">配線・車庫容量・経路・ダイヤの致命的競合はありません。</div>`;

      const xoCount =
        this.trackGraph.edges.filter((e) => e.edgeRole === "crossover").length +
        this.trackGraph.crossovers.length;
      const trackLocked = this.isTrackEditingLocked();
      const lockAttr = trackLocked ? "disabled" : "";
      const trackLockBannerHtml = trackLocked
        ? `<div id="track-edit-lock-banner" class="warning-box" style="margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
             <span><strong>路線編集ロック中</strong>:「選択・編集」が「線路以外」のため、マップ上のドラッグおよび配線形状の変更は無効化されています。</span>
             <button type="button" id="btn-unlock-track-edit" class="primary">ロック解除（対象: すべて）</button>
           </div>`
        : "";

      el.innerHTML = `
        <div class="desktop-rec-note">
          精密なベジェ制御点調整・自由配線・信号機設置はデスクトップ画面での操作を推奨します。
        </div>
        ${trackLockBannerHtml}
        <div class="edit-grid">
          <div class="panel-section">
            <h3>自動生成・初期化</h3>
            <div class="btn-row" style="margin-bottom:6px">
              <button type="button" id="btn-auto-track" class="primary" ${lockAttr}>路線を自動生成</button>
              <button type="button" id="btn-auto-timetable">ダイヤを自動生成</button>
              <button type="button" id="btn-clear-timetable">ダイヤ初期化</button>
            </div>
            <div class="info-box" style="margin-bottom:4px">
              駅 ${groups.filter((g) => g.kind === "station").length} / 車庫 ${groups.filter((g) => g.kind === "depot").length} / 線路 ${this.trackGraph.edges.length}本 / 渡り線 ${xoCount} / 信号 ${signals.length}基
            </div>
            ${conflictHtml}
          </div>

          <div class="panel-section">
            <h3>区間・3次ベジェ曲線（1単位線路数）</h3>
            <div class="field" style="margin-bottom:5px">
              <label for="sel-edge">編集対象区間</label>
              <select id="sel-edge">${edgeOptions}</select>
            </div>
            ${
              selectedEdge && edDraft
                ? `<div class="field-grid">
                    <div class="field"><label for="ed-tracks">線路数 (1〜12)</label>
                      <input id="ed-tracks" type="number" min="1" max="12" step="1" value="${escapeHtml(edDraft.tracks)}" ${lockAttr}/>
                    </div>
                    <div class="field"><label for="ed-role">役割</label>
                      <select id="ed-role" ${lockAttr}>
                        <option value="mainline" ${edDraft.edgeRole === "mainline" ? "selected" : ""}>本線/支線</option>
                        <option value="crossover" ${edDraft.edgeRole === "crossover" ? "selected" : ""}>渡り線</option>
                        <option value="turnout" ${edDraft.edgeRole === "turnout" ? "selected" : ""}>分岐器側線</option>
                        <option value="platform" ${edDraft.edgeRole === "platform" ? "selected" : ""}>駅番線</option>
                        <option value="depot_lead" ${edDraft.edgeRole === "depot_lead" ? "selected" : ""}>車庫引込</option>
                        <option value="stabling" ${edDraft.edgeRole === "stabling" ? "selected" : ""}>留置線</option>
                      </select>
                    </div>
                    <div class="field"><label for="ed-control">制御方式</label>
                      <select id="ed-control" ${lockAttr}>
                        ${(["ATS", "ATC", "CBTC"] as ControlSystem[]).map((c) => `<option value="${c}" ${edDraft.controlSystem === c ? "selected" : ""}>${controlLabel(c)}</option>`).join("")}
                      </select>
                    </div>
                    <div class="field"><label for="ed-maxspd">最高速度 (km/h)</label><input id="ed-maxspd" type="number" min="15" max="160" value="${escapeHtml(edDraft.maxSpeedKmh)}" ${lockAttr}/></div>
                    <div class="field"><label for="ed-turnout">分岐器番数</label>
                      <select id="ed-turnout" ${lockAttr}>
                        <option value="" ${edDraft.turnoutNumber === "" ? "selected" : ""}>なし</option>
                        ${([8, 10, 12, 16] as TurnoutNumber[]).map((n) => `<option value="${n}" ${edDraft.turnoutNumber === String(n) ? "selected" : ""}>#${n}</option>`).join("")}
                      </select>
                    </div>
                    <div class="field"><label for="ed-slow">臨時徐行 (km/h)</label><input id="ed-slow" type="number" min="15" max="130" value="${escapeHtml(edDraft.tempSlowLimitKmh)}" ${lockAttr}/></div>
                    <div class="field"><label for="ed-p1x">P1.x (m)</label><input id="ed-p1x" type="number" step="50" value="${escapeHtml(edDraft.p1x)}" ${lockAttr}/></div>
                    <div class="field"><label for="ed-p1y">P1.y (m)</label><input id="ed-p1y" type="number" step="50" value="${escapeHtml(edDraft.p1y)}" ${lockAttr}/></div>
                    <div class="field"><label for="ed-p2x">P2.x (m)</label><input id="ed-p2x" type="number" step="50" value="${escapeHtml(edDraft.p2x)}" ${lockAttr}/></div>
                    <div class="field"><label for="ed-p2y">P2.y (m)</label><input id="ed-p2y" type="number" step="50" value="${escapeHtml(edDraft.p2y)}" ${lockAttr}/></div>
                  </div>
                  <div class="btn-row">
                    <button type="button" id="btn-apply-edge" class="primary" ${lockAttr}>反映</button>
                    <button type="button" id="btn-test-tight" ${lockAttr}>急曲線テスト</button>
                  </div>
                  ${
                    curveCheck?.warning && curveCheck.suggestedCorrection
                      ? `<div class="warning-box">${escapeHtml(curveCheck.warning.message)} ${escapeHtml(curveCheck.suggestedCorrection.description)} <button type="button" id="btn-apply-correction" class="primary" ${lockAttr}>補正案を適用</button></div>`
                      : `<div class="info-box">最小半径 R=${Number.isFinite(selectedEdge.minCurveRadiusM) && selectedEdge.minCurveRadiusM < 20000 ? `${Math.round(selectedEdge.minCurveRadiusM)}m` : "直線"} / 全長 ${selectedEdge.lengthM}m</div>`
                  }`
                : ""
            }
          </div>

          <div class="panel-section">
            <h3>駅番線・車庫留置線（1単位変更）</h3>
            <div class="field" style="margin-bottom:5px">
              <label for="ed-group">対象駅・車庫</label>
              <select id="ed-group">${groupOptions}</select>
            </div>
            ${
              selectedGroup?.kind === "station" && grpDraft
                ? `<div class="field-grid">
                     <div class="field"><label for="ed-group-name">駅名</label><input id="ed-group-name" type="text" value="${escapeHtml(grpDraft.name)}" ${lockAttr}/></div>
                     <div class="field"><label for="ed-group-tracks">番線数 (1〜12)</label><input id="ed-group-tracks" type="number" min="1" max="12" step="1" value="${escapeHtml(grpDraft.tracks)}" ${lockAttr}/></div>
                     <div class="field"><label for="ed-group-arr">ホーム配置</label>
                       <select id="ed-group-arr" ${lockAttr}>
                         <option value="island" ${grpDraft.arrangement === "island" ? "selected" : ""}>島式優先</option>
                         <option value="side" ${grpDraft.arrangement === "side" ? "selected" : ""}>相対式</option>
                         <option value="none" ${grpDraft.arrangement === "none" ? "selected" : ""}>ホーム無（操車場）</option>
                       </select>
                     </div>
                     <div class="field" style="grid-column:span 2"><label class="tool-label"><input type="checkbox" id="ed-group-turnback" ${selectedGroup.canTurnback ? "checked" : ""} ${lockAttr}/>折返し／スイッチバック可能駅</label></div>
                   </div>
                   <div class="btn-row">
                     <button type="button" id="btn-rename-group" ${lockAttr}>名称変更</button>
                     <button type="button" id="btn-apply-group" class="primary" ${lockAttr}>名称・番線を反映</button>
                     <button type="button" id="btn-focus-group">拡大表示</button>
                     <button type="button" id="btn-del-group" class="danger" ${lockAttr}>駅を削除</button>
                   </div>`
                : selectedGroup?.kind === "depot" && grpDraft
                  ? `<div class="field-grid">
                       <div class="field"><label for="ed-group-name">車庫名</label><input id="ed-group-name" type="text" value="${escapeHtml(grpDraft.name)}" ${lockAttr}/></div>
                       <div class="field"><label for="ed-group-tracks">留置線数 (1〜16)</label><input id="ed-group-tracks" type="number" min="1" max="16" step="1" value="${escapeHtml(grpDraft.tracks)}" ${lockAttr}/></div>
                     </div>
                     <div class="btn-row">
                       <button type="button" id="btn-rename-group" ${lockAttr}>名称変更</button>
                       <button type="button" id="btn-apply-group" class="primary" ${lockAttr}>名称・留置線を反映</button>
                       <button type="button" id="btn-focus-group">拡大表示</button>
                       <button type="button" id="btn-del-group" class="danger" ${lockAttr}>車庫を削除</button>
                     </div>`
                  : `<div class="info-box">駅または車庫を選択してください。</div>`
            }
          </div>

          <div class="panel-section">
            <h3>信号機（位置・向き・現示・制限速度）</h3>
            ${
              signals.length > 0 && selectedSignal && sigDraft
                ? `<div class="field" style="margin-bottom:5px">
                     <label for="ed-signal">対象信号機</label>
                     <select id="ed-signal">${sigOptions}</select>
                   </div>
                   <div class="field-grid">
                     <div class="field"><label for="sig-name">名称</label><input id="sig-name" type="text" value="${escapeHtml(sigDraft.name)}"/></div>
                     <div class="field"><label for="sig-t">位置 (0.05〜0.95)</label><input id="sig-t" type="number" min="0.05" max="0.95" step="0.05" value="${escapeHtml(sigDraft.t)}"/></div>
                     <div class="field" style="grid-column:span 2"><label class="tool-label"><input type="checkbox" id="sig-back-entry" ${sigDraft.allowBackEntry ? "checked" : ""}/>背面進入可（地図上に両方向矢印を表示。分岐を含む閉塞は自動で場内相当として動作）</label></div>
                     <div class="field"><label for="sig-dir">進行方向</label>
                       <select id="sig-dir">
                         <option value="forward" ${sigDraft.direction === "forward" ? "selected" : ""}>順方向（from→to）</option>
                         <option value="backward" ${sigDraft.direction === "backward" ? "selected" : ""}>逆方向（to→from）</option>
                       </select>
                     </div>
                     <div class="field"><label for="sig-preset">現示体系</label>
                       <select id="sig-preset">
                         <option value="3-aspect" ${sigDraft.preset === "3-aspect" ? "selected" : ""}>3現示（進・注・停）</option>
                         <option value="4-aspect" ${sigDraft.preset === "4-aspect" ? "selected" : ""}>4現示（+減速）</option>
                         <option value="5-aspect" ${sigDraft.preset === "5-aspect" ? "selected" : ""}>5現示（+警戒）</option>
                         <option value="custom" ${sigDraft.preset === "custom" ? "selected" : ""}>カスタム</option>
                       </select>
                     </div>
                   </div>
                   <div class="signal-aspect-grid">
                     ${(["YY", "Y", "YG"] as SignalAspectCode[]).map((code) => {
                       const checked = code === "YY" ? sigDraft.enYY : code === "Y" ? sigDraft.enY : sigDraft.enYG;
                       const spd = code === "YY" ? sigDraft.spdYY : code === "Y" ? sigDraft.spdY : sigDraft.spdYG;
                       return `
                       <label class="signal-aspect-row">
                         <span><input type="checkbox" id="sig-en-${code}" ${checked ? "checked" : ""}/> ${signalAspectLabel(code)}(${code})</span>
                         <input type="number" id="sig-spd-${code}" min="10" max="130" step="5" value="${escapeHtml(spd)}" aria-label="${signalAspectLabel(code)}制限速度"/>
                       </label>`;
                     }).join("")}
                     <label class="signal-aspect-row">
                       <span>進行(G)上限</span>
                       <input type="number" id="sig-spd-G" min="15" max="160" step="5" placeholder="線区" value="${escapeHtml(sigDraft.spdG)}" aria-label="進行制限速度"/>
                     </label>
                   </div>
                   <div class="btn-row">
                     <button type="button" id="btn-apply-signal" class="primary">信号設定を反映</button>
                     <button type="button" id="btn-flip-signal">向き反転</button>
                     ${(() => {
                       const pairEdge = this.trackGraph.edges.find((e) => e.id === selectedSignal.edgeId);
                       const partner = pairEdge
                         ? signals.find(
                             (s) =>
                               s.id !== selectedSignal.id &&
                               s.edgeId === selectedSignal.edgeId &&
                               s.direction !== selectedSignal.direction &&
                               Math.abs(s.t - selectedSignal.t) <= 0.05 &&
                               Math.abs(s.t - selectedSignal.t) * pairEdge.lengthM <= 80,
                           )
                         : undefined;
                       return partner
                         ? `<button type="button" id="btn-switch-paired-signal" data-partner-id="${escapeHtml(partner.id)}">反対側(${escapeHtml(partner.name)})へ</button>`
                         : "";
                     })()}
                     <button type="button" id="btn-del-signal" class="danger">${selectedSignalInDepot ? "車庫ごと削除" : "削除"}</button>
                   </div>`
                : `<div class="info-box">信号機が未配置です。上部の「信号設置」ツールで線路をクリックして配置できます。</div>`
            }
          </div>
        </div>
      `;

      el.querySelectorAll<HTMLButtonElement>("[data-track-resolve-slots]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const res = autoResolveDepotSlotOverlaps(this.trackGraph, this.timetable);
          if (res.movedCount === 0) {
            this.setBanner("空き留置線がなく自動解消できませんでした。車庫留置線数を増設してください。", "warn");
            return;
          }
          this.pushUndoSnapshot("留置番線重複の自動解消");
          this.timetable = res.timetable;
          this.dutyEditDraftById.clear();
          this.resetSimulation();
          this.setBanner(`${res.movedCount} 編成を空き留置番線へ再配置しました。`, "ok");
        });
      });

      el.querySelector("#btn-unlock-track-edit")?.addEventListener("click", () => {
        this.selectFilter = "all";
        this.tool = "select";
        this.canvasRenderer?.updateOptions({ selectFilter: "all", tool: "select" });
        this.saveUiPrefs();
        this.syncToolStrip();
        this.renderTrackEditorPane();
        this.renderCanvas();
        this.setBanner("選択対象を「すべて」へ切替え、路線編集ロックを解除しました。", "info");
      });

      el.querySelector("#btn-auto-track")?.addEventListener("click", () => {
        if (this.isTrackEditingLocked()) return;
        this.pushUndoSnapshot("路線自動生成");
        this.trackGraph = autoGenerateTrackNetwork(this.demandMap);
        this.edgeDraftById.clear();
        this.groupDraftById.clear();
        this.signalDraftById.clear();
        this.selectDefaults();
        this.resetSimulation();
        this.setBanner("広域マップ上に物理1線トポロジ（複々線・駅・車庫・単線支線・信号）を自動生成しました。", "ok");
      });
      el.querySelector("#btn-auto-timetable")?.addEventListener("click", () => {
        this.pushUndoSnapshot("ダイヤ自動生成");
        this.timetable = autoGenerateTimetable(this.demandMap, this.trackGraph);
        this.trainIdentityDraftById.clear();
        this.selectedTrainId = this.timetable.trains[0]?.id ?? null;
        this.resetSimulation();
        this.setBanner("ダイヤを自動生成しました。", "ok");
      });
      el.querySelector("#btn-clear-timetable")?.addEventListener("click", () => {
        this.pushUndoSnapshot("ダイヤ初期化");
        this.timetable = { startSec: 7 * 3600, endSec: 9 * 3600 + 30 * 60, trains: [] };
        this.trainIdentityDraftById.clear();
        this.selectedTrainId = null;
        this.resetSimulation();
        this.setBanner("ダイヤを初期化しました（上部「元に戻す」で復元可）。", "info");
      });

      el.querySelector("#sel-edge")?.addEventListener("change", (e) => {
        this.selectedEdgeId = (e.target as HTMLSelectElement).value;
        this.renderCanvas();
        this.renderTrackEditorPane();
      });
      el.querySelector("#ed-group")?.addEventListener("change", (e) => {
        this.selectedStationGroupId = (e.target as HTMLSelectElement).value;
        this.renderCanvas();
        this.renderTrackEditorPane();
      });
      el.querySelector("#btn-focus-group")?.addEventListener("click", () => {
        if (selectedGroup) this.canvasRenderer?.focusWorldPoint(selectedGroup.position, 0.34);
      });
      el.querySelector("#ed-signal")?.addEventListener("change", (e) => {
        this.selectedSignalId = (e.target as HTMLSelectElement).value;
        this.renderCanvas();
        this.renderTrackEditorPane();
      });
      el.querySelector<HTMLButtonElement>("#btn-switch-paired-signal")?.addEventListener("click", (e) => {
        const pid = (e.currentTarget as HTMLButtonElement).dataset.partnerId;
        if (pid) {
          this.selectedSignalId = pid;
          this.renderCanvas();
          this.renderTrackEditorPane();
        }
      });

      // エッジ編集下書きの自動同期
      if (selectedEdge && edDraft) {
        const syncEdgeDraft = () => {
          this.edgeDraftById.set(selectedEdge.id, {
            tracks: (el.querySelector("#ed-tracks") as HTMLInputElement).value,
            edgeRole: (el.querySelector("#ed-role") as HTMLSelectElement).value as EdgeRole,
            controlSystem: (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem,
            maxSpeedKmh: (el.querySelector("#ed-maxspd") as HTMLInputElement).value,
            turnoutNumber: (el.querySelector("#ed-turnout") as HTMLSelectElement).value,
            tempSlowLimitKmh: (el.querySelector("#ed-slow") as HTMLInputElement).value,
            p1x: (el.querySelector("#ed-p1x") as HTMLInputElement).value,
            p1y: (el.querySelector("#ed-p1y") as HTMLInputElement).value,
            p2x: (el.querySelector("#ed-p2x") as HTMLInputElement).value,
            p2y: (el.querySelector("#ed-p2y") as HTMLInputElement).value,
          });
        };
        ["#ed-tracks", "#ed-role", "#ed-control", "#ed-maxspd", "#ed-turnout", "#ed-slow", "#ed-p1x", "#ed-p1y", "#ed-p2x", "#ed-p2y"].forEach((sel) => {
          const inp = el.querySelector(sel);
          inp?.addEventListener("input", syncEdgeDraft);
          inp?.addEventListener("change", syncEdgeDraft);
        });
      }

      // 駅/車庫編集下書きの自動同期
      if (selectedGroup && grpDraft) {
        const syncGroupDraft = () => {
          const arrEl = el.querySelector("#ed-group-arr") as HTMLSelectElement | null;
          this.groupDraftById.set(selectedGroup.id, {
            name: (el.querySelector("#ed-group-name") as HTMLInputElement).value,
            tracks: (el.querySelector("#ed-group-tracks") as HTMLInputElement).value,
            arrangement: (arrEl?.value ?? grpDraft.arrangement) as "island" | "side" | "none",
          });
        };
        ["#ed-group-name", "#ed-group-tracks", "#ed-group-arr"].forEach((sel) => {
          const inp = el.querySelector(sel);
          inp?.addEventListener("input", syncGroupDraft);
          inp?.addEventListener("change", syncGroupDraft);
        });
        el.querySelector("#ed-group-name")?.addEventListener("keydown", (e) => {
          if ((e as KeyboardEvent).key === "Enter") {
            e.preventDefault();
            (el.querySelector("#btn-rename-group") as HTMLButtonElement | null)?.click();
          }
        });
      }

      // 信号編集下書き＆現示プリセット自動同期
      if (selectedSignal && sigDraft) {
        const syncSigDraft = () => {
          this.signalDraftById.set(selectedSignal.id, {
            name: (el.querySelector("#sig-name") as HTMLInputElement).value,
            t: (el.querySelector("#sig-t") as HTMLInputElement).value,
            direction: (el.querySelector("#sig-dir") as HTMLSelectElement).value as "forward" | "backward",
            allowBackEntry: (el.querySelector("#sig-back-entry") as HTMLInputElement).checked,
            preset: (el.querySelector("#sig-preset") as HTMLSelectElement).value as SignalAspectPreset,
            enYY: (el.querySelector("#sig-en-YY") as HTMLInputElement).checked,
            enY: (el.querySelector("#sig-en-Y") as HTMLInputElement).checked,
            enYG: (el.querySelector("#sig-en-YG") as HTMLInputElement).checked,
            spdYY: (el.querySelector("#sig-spd-YY") as HTMLInputElement).value,
            spdY: (el.querySelector("#sig-spd-Y") as HTMLInputElement).value,
            spdYG: (el.querySelector("#sig-spd-YG") as HTMLInputElement).value,
            spdG: (el.querySelector("#sig-spd-G") as HTMLInputElement).value,
          });
        };
        el.querySelector("#sig-preset")?.addEventListener("change", (e) => {
          const val = (e.target as HTMLSelectElement).value as SignalAspectPreset;
          const enYY = el.querySelector("#sig-en-YY") as HTMLInputElement;
          const enY = el.querySelector("#sig-en-Y") as HTMLInputElement;
          const enYG = el.querySelector("#sig-en-YG") as HTMLInputElement;
          if (val === "3-aspect") {
            enYY.checked = false;
            enY.checked = true;
            enYG.checked = false;
          } else if (val === "4-aspect") {
            enYY.checked = false;
            enY.checked = true;
            enYG.checked = true;
          } else if (val === "5-aspect") {
            enYY.checked = true;
            enY.checked = true;
            enYG.checked = true;
          }
          syncSigDraft();
        });
        ["#sig-en-YY", "#sig-en-Y", "#sig-en-YG"].forEach((sel) => {
          el.querySelector(sel)?.addEventListener("change", () => {
            const pSel = el.querySelector("#sig-preset") as HTMLSelectElement;
            if (pSel) pSel.value = "custom";
            syncSigDraft();
          });
        });
        ["#sig-name", "#sig-back-entry", "#sig-t", "#sig-dir", "#sig-spd-YY", "#sig-spd-Y", "#sig-spd-YG", "#sig-spd-G"].forEach((sel) => {
          const inp = el.querySelector(sel);
          inp?.addEventListener("input", syncSigDraft);
          inp?.addEventListener("change", syncSigDraft);
        });
      }

      el.querySelector("#btn-apply-edge")?.addEventListener("click", () => {
        if (!selectedEdge) return;
        this.pushUndoSnapshot(`区間編集（${selectedEdge.id}）`);
        const tracks = Math.max(1, Math.min(12, Math.round(Number((el.querySelector("#ed-tracks") as HTMLInputElement).value) || 1)));
        const edgeRole = (el.querySelector("#ed-role") as HTMLSelectElement).value as EdgeRole;
        const controlSystem = (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem;
        const maxSpeedKmh = Math.max(15, Math.min(160, Number((el.querySelector("#ed-maxspd") as HTMLInputElement).value) || 100));
        const tOutRaw = (el.querySelector("#ed-turnout") as HTMLSelectElement).value;
        const turnoutNumber = tOutRaw ? (Number(tOutRaw) as TurnoutNumber) : undefined;
        const slowRaw = (el.querySelector("#ed-slow") as HTMLInputElement).value.trim();
        const tempSlowLimitKmh = slowRaw ? Number(slowRaw) : undefined;
        const p1 = {
          x: Number((el.querySelector("#ed-p1x") as HTMLInputElement).value),
          y: Number((el.querySelector("#ed-p1y") as HTMLInputElement).value),
        };
        const p2 = {
          x: Number((el.querySelector("#ed-p2x") as HTMLInputElement).value),
          y: Number((el.querySelector("#ed-p2y") as HTMLInputElement).value),
        };
        this.trackGraph = {
          ...this.trackGraph,
          edges: this.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id
              ? refreshEdgeGeometry({ ...e, tracks, edgeRole, controlSystem, maxSpeedKmh, turnoutNumber, tempSlowLimitKmh, p1, p2 })
              : e,
          ),
        };
        this.edgeDraftById.delete(selectedEdge.id);
        this.invalidateAnalysisCache();
        this.markPanelsDirty();
        this.saveLocalDraft();
        this.renderAll();
        this.setBanner(`区間 ${selectedEdge.id} を更新しました（${trackCountLabel(tracks)}）。`, "ok");
      });

      el.querySelector("#btn-test-tight")?.addEventListener("click", () => {
        if (!selectedEdge) return;
        this.pushUndoSnapshot(`急曲線テスト（${selectedEdge.id}）`);
        const dx = selectedEdge.p3.x - selectedEdge.p0.x;
        const dy = selectedEdge.p3.y - selectedEdge.p0.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        const ux = dx / len;
        const uy = dy / len;
        const nx = -dy / len;
        const ny = dx / len;
        const p1 = { x: selectedEdge.p0.x + ux * 80 + nx * 120, y: selectedEdge.p0.y + uy * 80 + ny * 120 };
        const p2 = { x: selectedEdge.p0.x + ux * 400 - nx * 700, y: selectedEdge.p0.y + uy * 400 - ny * 700 };
        this.trackGraph = {
          ...this.trackGraph,
          edges: this.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1, p2 }) : e,
          ),
        };
        this.edgeDraftById.delete(selectedEdge.id);
        this.invalidateAnalysisCache();
        this.markPanelsDirty();
        this.saveLocalDraft();
        this.renderAll();
        this.setBanner("急曲線（基準下回り）を適用しました。警告と破線補正案を確認できます。", "warn");
      });

      el.querySelector("#btn-apply-correction")?.addEventListener("click", () => {
        if (!selectedEdge || !curveCheck?.suggestedCorrection) return;
        this.pushUndoSnapshot(`曲率補正適用（${selectedEdge.id}）`);
        this.trackGraph = {
          ...this.trackGraph,
          edges: this.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id
              ? refreshEdgeGeometry({ ...e, p1: curveCheck.suggestedCorrection!.p1, p2: curveCheck.suggestedCorrection!.p2 })
              : e,
          ),
        };
        this.edgeDraftById.delete(selectedEdge.id);
        this.invalidateAnalysisCache();
        this.markPanelsDirty();
        this.saveLocalDraft();
        this.renderAll();
        this.setBanner("曲率補正案を適用しました。", "ok");
      });

      el.querySelector("#btn-rename-group")?.addEventListener("click", () => {
        if (!selectedGroup) return;
        const name = (el.querySelector("#ed-group-name") as HTMLInputElement)?.value.trim();
        if (!name) {
          this.setBanner("名称を入力してください。", "warn");
          return;
        }
        const kindLbl = selectedGroup.kind === "depot" ? "車庫" : "駅";
        this.pushUndoSnapshot(`${kindLbl}名変更（${selectedGroup.name}→${name}）`);
        this.trackGraph = renameStationOrDepot(this.trackGraph, selectedGroup.id, name);
        this.groupDraftById.delete(selectedGroup.id);
        this.invalidateAnalysisCache();
        this.markPanelsDirty();
        this.saveLocalDraft();
        this.renderAll();
        this.setBanner(`${kindLbl}名を「${name}」に変更しました。`, "ok");
      });

      el.querySelector("#btn-del-group")?.addEventListener("click", () => {
        if (!selectedGroup) return;
        this.handleDeleteGroup(selectedGroup.id);
      });

      el.querySelector("#btn-apply-group")?.addEventListener("click", () => {
        if (!selectedGroup) return;
        const name = (el.querySelector("#ed-group-name") as HTMLInputElement)?.value.trim() || selectedGroup.name;
        const countVal = Math.max(
          1,
          Math.min(
            selectedGroup.kind === "depot" ? 16 : 12,
            Math.round(Number((el.querySelector("#ed-group-tracks") as HTMLInputElement).value) || 2),
          ),
        );
        const curCount =
          selectedGroup.kind === "depot"
            ? (selectedGroup.stablingCapacity ?? selectedGroup.trackCount)
            : selectedGroup.trackCount;
        const arrEl = el.querySelector("#ed-group-arr") as HTMLSelectElement | null;
        const turnbackEl = el.querySelector("#ed-group-turnback") as HTMLInputElement | null;
        const nextArr = (arrEl?.value ?? rawGroupMeta?.platformArrangement ?? "island") as "island" | "side" | "none";
        const nextTurnback = turnbackEl ? turnbackEl.checked : selectedGroup.canTurnback;
        const needsRebuild =
          countVal !== curCount ||
          (selectedGroup.kind === "station" && nextArr !== (rawGroupMeta?.platformArrangement ?? "island"));

        this.pushUndoSnapshot(`駅/車庫更新（${selectedGroup.name}）`);
        if (!needsRebuild) {
          let g = renameStationOrDepot(this.trackGraph, selectedGroup.id, name);
          if (selectedGroup.kind === "station" && turnbackEl) {
            g = {
              ...g,
              nodes: g.nodes.map((n) =>
                n.stationGroupId === selectedGroup.id || n.id === selectedGroup.id
                  ? { ...n, canTurnback: nextTurnback }
                  : n,
              ),
            };
          }
          this.trackGraph = g;
          this.groupDraftById.delete(selectedGroup.id);
          this.invalidateAnalysisCache();
          this.markPanelsDirty();
          this.saveLocalDraft();
          this.renderAll();
          this.setBanner(`「${name}」の設定を更新しました。`, "ok");
          return;
        }
        if (selectedGroup.kind === "station") {
          let g = resizeStationTracks(this.trackGraph, selectedGroup.id, countVal, nextArr);
          g = renameStationOrDepot(g, selectedGroup.id, name);
          this.trackGraph = g;
        } else {
          let g = resizeDepotTracks(this.trackGraph, selectedGroup.id, countVal);
          g = renameStationOrDepot(g, selectedGroup.id, name);
          this.trackGraph = g;
        }
        this.groupDraftById.delete(selectedGroup.id);
        this.resetSimulation();
        this.setBanner(`「${name}」を ${countVal}線 に再構成しました。`, "ok");
      });

      el.querySelector("#btn-apply-signal")?.addEventListener("click", () => {
        if (!selectedSignal) return;
        this.pushUndoSnapshot(`信号設定更新（${selectedSignal.name}）`);
        const name = (el.querySelector("#sig-name") as HTMLInputElement).value.trim() || selectedSignal.name;
        const allowBackEntry = (el.querySelector("#sig-back-entry") as HTMLInputElement).checked;
        const t = Math.max(0.05, Math.min(0.95, Number((el.querySelector("#sig-t") as HTMLInputElement).value) || 0.5));
        const direction = (el.querySelector("#sig-dir") as HTMLSelectElement).value as "forward" | "backward";
        const preset = (el.querySelector("#sig-preset") as HTMLSelectElement).value as SignalAspectPreset;
        const enabledAspects: SignalAspectCode[] = ["R", "G"];
        if ((el.querySelector("#sig-en-YY") as HTMLInputElement).checked) enabledAspects.push("YY");
        if ((el.querySelector("#sig-en-Y") as HTMLInputElement).checked) enabledAspects.push("Y");
        if ((el.querySelector("#sig-en-YG") as HTMLInputElement).checked) enabledAspects.push("YG");
        const gRaw = (el.querySelector("#sig-spd-G") as HTMLInputElement).value.trim();
        const cfg = createSignalAspectConfig(preset, {
          enabledAspects,
          speedLimitsKmh: {
            R: 0,
            YY: Number((el.querySelector("#sig-spd-YY") as HTMLInputElement).value) || 25,
            Y: Number((el.querySelector("#sig-spd-Y") as HTMLInputElement).value) || 45,
            YG: Number((el.querySelector("#sig-spd-YG") as HTMLInputElement).value) || 70,
            G: gRaw ? Number(gRaw) : null,
          },
        });
        this.trackGraph = {
          ...this.trackGraph,
          signals: (this.trackGraph.signals ?? []).map((s) =>
            s.id === selectedSignal.id ? { ...s, name, allowBackEntry, t, direction, aspectConfig: cfg } : s,
          ),
        };
        this.signalDraftById.delete(selectedSignal.id);
        this.resetSimulation();
        this.setBanner(`信号機「${name}」の設定を更新しました（Y=${cfg.speedLimitsKmh.Y}km/h 等）。`, "ok");
      });

      el.querySelector("#btn-flip-signal")?.addEventListener("click", () => {
        if (!selectedSignal) return;
        this.pushUndoSnapshot(`信号向き反転（${selectedSignal.name}）`);
        this.trackGraph = {
          ...this.trackGraph,
          signals: (this.trackGraph.signals ?? []).map((s) =>
            s.id === selectedSignal.id
              ? { ...s, direction: s.direction === "forward" ? "backward" : "forward" }
              : s,
          ),
        };
        this.signalDraftById.delete(selectedSignal.id);
        this.resetSimulation();
        this.setBanner(`信号機「${selectedSignal.name}」の進行方向を反転しました。`, "ok");
      });

      el.querySelector("#btn-del-signal")?.addEventListener("click", () => {
        if (!selectedSignal) return;
        this.signalDraftById.delete(selectedSignal.id);
        this.handleDeleteTarget("signal", selectedSignal.id);
      });
    });
  }

  private applyAction(action: DispatchAction) {
    if (!this.simState) return;
    const nowMs = Date.now();
    if (nowMs - this.lastActionSnapshotWallMs >= 1500) {
      this.captureSimSnapshot("指令操作前");
      this.lastActionSnapshotWallMs = nowMs;
    }
    this.simState = applyDispatchAction(this.simState, this.trackGraph, action);
    this.markPanelsDirty(["diagram", "dispatch"]);
    const latestLog = this.simState.logs[this.simState.logs.length - 1];
    if (latestLog) {
      this.setBanner(latestLog.message, latestLog.level === "warn" ? "warn" : latestLog.level === "ok" ? "ok" : "info");
    }
    this.renderTopbar();
    if (this.isViewVisible("map")) this.renderCanvas();
    if (this.isViewVisible("dispatch")) {
      this.renderDispatchPane();
      this.dirtyPanels.dispatch = false;
    }
    if (this.isViewVisible("diagram")) {
      this.renderDiagramPane();
      this.dirtyPanels.diagram = false;
    }
  }
}

const appRoot = document.getElementById("app");
if (appRoot) {
  new SujimiaApp(appRoot);
}
