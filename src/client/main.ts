import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../core/autogen";
import type { SnapTarget } from "../core/bezier";
import { generateProceduralDemandMap } from "../core/demand";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
} from "../core/simulation";
import {
  auditTimetableWarnings,
  computeTimetableComparisonMetrics,
  evaluateTimetableKpis,
  getTrainsetDuties,
} from "../core/timetable";
import { serializeTnetBinary } from "../core/tnet";
import { getStationDisplayGroups } from "../core/topology";
import type {
  DemandMap,
  DispatchAction,
  IncidentType,
  ManualDriveMode,
  ManualOperationScope,
  OvertakeConnectionCandidate,
  PatternTimetableRule,
  Point2D,
  RouteWaypoint,
  SignalAspectPreset,
  SimulationState,
  Timetable,
  TrackGraph,
  TrainClass,
  TrainSchedule,
} from "../core/types";
import { api, type AuthCredentialMeta, type AuthUser } from "./api";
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
  computeDefaultSelectionsAndDrafts,
  computeSelectedHighlight,
  formatTrainModeBadge,
  summarizeManualTrains,
} from "./controllers/analysisHelpers";
import {
  handleBuildTrackSegmentOp,
  handleDeleteGroupOp,
  handleDeleteTargetOp,
  handleEditDemandClickOp,
  handlePickWaypointOp,
  handlePlaceDepotOp,
  handlePlaceSignalOp,
  handlePlaceStationOp,
  handlePlaceStopMarkerOp,
  moveNodeAndEndpointsOp,
  updateEdgeControlPointOp,
  type CanvasEditHost,
} from "./controllers/canvasEditController";
import {
  capturePanelScrollSnapshot,
  preservePanelScrollAndFocusDom,
  restorePanelScrollSnapshot,
  scrollDiagramToTrainDom,
  scrollDispatchToTrainDom,
} from "./controllers/panelDomHelpers";
import { FramePriorityScheduler } from "./controllers/framePriorityScheduler";
import {
  buildTnetDocument,
  loadBaselineFromStorage,
  loadLocalDraftFromStorage,
  loadUiPrefsFromStorage,
  saveBaselineToStorage,
  saveLocalDraftToStorage,
  saveUiPrefsToStorage,
} from "./controllers/persistenceController";
import { WorkspacePopoutController } from "./controllers/popoutController";
import { SimLoopController } from "./controllers/simLoopController";
import {
  bindGlobalKeyboard,
  bindModalAndFileEvents,
  bindToolStripEvents,
  bindWorkspaceControls,
  syncToolControlsFromStateDom,
  syncToolStripDom,
  type ShellBindingHost,
} from "./controllers/shellBindings";
import { formatHm } from "./format";
import {
  computeDocumentKey,
  isBaselineCompatibleWithGraph,
  SimSnapshotHistory,
  UndoHistory,
  type BaselineSnapshot,
  type SimSnapshotEntry,
} from "./state/appLifecycle";
import {
  ALL_PANEL_VIEWS,
  ALL_WORKSPACE_VIEWS,
  applyWorkflowPresetState,
  createDefaultWorkspaceLayout,
  isWorkspaceViewVisible,
  setLayoutModeState,
  setPrimaryViewState,
  setSecondaryViewState,
  swapPanesState,
  type FpsMode,
  type LayoutMode,
  type PanelView,
  type PersistedUiPrefs,
  type WorkflowPreset,
  type WorkspaceLayoutState,
  type WorkspaceView,
} from "./state/workspaceState";
import {
  refreshDiagramDynamicView,
  refreshDiagramSvgView,
  renderDiagramView,
  updateDiagramCursorLineInPanel,
} from "./views/diagramView";
import { renderDispatchView, updateDispatchLiveCellsView } from "./views/dispatchView";
import { buildAppShellHtml, buildReportModalBodyHtml } from "./views/shellTemplate";
import { buildTimetableSubTabHtml } from "./views/timetableCompareBar";
import { renderBoxDutySubPane, renderDutiesSubPane } from "./views/timetableDutiesView";
import { renderClassPresetsSubPane, renderPatternSubPane } from "./views/timetablePatternView";
import {
  renderReachabilitySubPane,
  renderStationTimetableSubPane,
} from "./views/timetableStationReachView";
import { renderTimetableTrainsSubPane } from "./views/timetableTrainsView";
import { renderBannersView, renderTopbarView, updateTopbarLiveStats } from "./views/topbarView";
import { renderTrackEditorView } from "./views/trackEditorView";
import {
  triggerFileDownload,
  type BannerKind,
  type CommitEditOptions,
  type CustomTrainDraft,
  type DiagramSnapMode,
  type DiagramTimePreset,
  type DutyAppendDraft,
  type DutyEditDraft,
  type EdgeDraft,
  type GroupDraft,
  type ManualTrainSummary,
  type NewTrainsetDraft,
  type SignalDraft,
  type TimetableSubTab,
  type TrainIdentityDraft,
} from "./views/viewHost";
import "./styles/main.css";

class SujimiaApp implements ShellBindingHost, CanvasEditHost {
  private root: HTMLElement;

  public demandMap: DemandMap;
  public trackGraph: TrackGraph;
  public timetable: Timetable;
  public simState: SimulationState | null = null;
  public canvasRenderer: MapCanvasRenderer | null = null;

  public workspace: WorkspaceLayoutState = createDefaultWorkspaceLayout();
  public tool: CanvasTool = "select";
  public selectFilter: SelectTargetFilter = "all";
  public labelSettings: MapLabelSettings = {
    station: "always",
    train: "always",
    signal: "always",
    track: "always",
  };
  public buildTrackCount = 2;
  public buildStationTrackCount = 2;
  public buildStationArrangement: "island" | "side" | "none" = "island";
  public buildDepotCapacity = 4;
  public buildSignalDirection: "forward" | "backward" | "both" = "forward";
  public buildSignalPreset: SignalAspectPreset = "3-aspect";
  public buildSignalBackEntry = false;

  public selectedEdgeId: string | null = null;
  public selectedNodeId: string | null = null;
  public selectedSignalId: string | null = null;
  public selectedStationGroupId: string | null = null;
  public selectedTrainId: string | null = null;
  public selectedTrainsetId: string | null = null;
  public selectedParkedTrainsetId: string | null = null;

  public showDemand = true;
  public showCurvatureGuides = true;
  public showBlockMarkers = true;
  public showSignals = true;

  public timetableSubTab: TimetableSubTab = "trains";
  public selectedPresetClass: TrainClass = "rapid";
  public selectedBatchTrainIds = new Set<string>();
  public copiedTrainIds: string[] = [];
  public batchShiftMin = "5";
  public batchDupIntervalMin = "10";
  public batchDupCount = "2";
  public showDiagnosticsPanel = false;
  public patternDraft: PatternTimetableRule = {
    id: "pat-day-local",
    name: "日中パターン",
    trainClass: "local",
    startNodeId: "",
    endNodeId: "",
    firstDepSec: 10 * 3600,
    lastDepSec: 16 * 3600,
    headwaySec: 600,
    roundTrip: true,
    turnbackDwellSec: 240,
  };
  public patternPreviewTrains: TrainSchedule[] = [];
  public patternPreviewMeta: { requiredFleetCount: number; warnings: string[] } | null = null;
  public stationTtGroupId: string | null = null;
  public stationTtDir: "both" | "outbound" | "inbound" = "both";
  public stationTtIncludeDh = false;
  public boxSelectedTrainId: string | null = null;
  public pendingFocusSelector: string | null = null;
  public diagramLineMode = "all";
  public diagramTimePreset: DiagramTimePreset = "all";
  public diagramSnapMode: DiagramSnapMode = "60s";
  public diagramShowOvertakes = true;
  public diagramShowMarginAlerts = true;
  public selectedOvertakeCandId: string | null = null;
  public lastOvertakeCandidates: OvertakeConnectionCandidate[] = [];
  public suppressNextDiagramClick = false;
  public autoFillPlatformPolicy: "free-first" | "keep-fixed" = "free-first";
  public autoFillPreserveManual = true;
  public autoFillAutoPairTurnback = false;
  public baselineSnapshot: BaselineSnapshot | null = null;
  public cascadeTimeEdit = true;

  public shortcutsModalOpen = false;
  public mapSetupModalOpen = false;
  public reportModalOpen = false;

  private popoutController = new WorkspacePopoutController();
  private viewElements = new Map<WorkspaceView, HTMLElement>();

  public demandEditMode: "add-nucleus" | "remove-nucleus" | "river" | "hill" = "add-nucleus";
  public demandNucleusKind: "cbd" | "city" | "suburb" | "port" | "resort" = "suburb";
  public demandNucleusName = "新都心";

  public incidentSeedInput = "";
  public crewModeEnabled = false;
  public jumpTimeInput = "08:00";
  public dispatchHoldStopIdx: number | null = null;
  public dispatchTurnbackStopIdx: number | null = null;
  public dispatchTurnbackMode: "none" | "takeover" | "create_new" = "none";
  public dispatchTurnbackTakeoverId = "";
  public dispatchTurnbackDestNodeId = "";
  public dispatchTurnbackDepHm = "";
  public dispatchTurnbackClass: TrainClass = "local";
  public dispatchStopModIdx: number | null = null;
  public dispatchManualScope: ManualOperationScope = "until_turnback";
  public dispatchManualDurationSec = 180;
  public dispatchNonBlockConfirmTrainId: string | null = null;
  public dispatchStructuralKey = "";

  private simSnapshotHistory = new SimSnapshotHistory(20);
  private undoHistory = new UndoHistory(30);
  private lastSnapshotMinute = -1;
  private lastActionSnapshotWallMs = 0;
  private lastAutoRevertLogKey = "";

  private dirtyPanels: Record<PanelView, boolean> = {
    diagram: true,
    timetable: true,
    dispatch: true,
    track: true,
  };
  private deferredRenderTokens = new Map<PanelView, { cancel: () => void }>();

  public customTrainDraft: CustomTrainDraft = {
    trainClass: "local",
    startNodeId: "",
    endNodeId: "",
    depText: "07:45:00",
    trainsetId: "",
    initialWaypointRaw: "",
  };
  public selectedAddWpValue = "";
  public trainIdentityDraftById = new Map<string, TrainIdentityDraft>();
  public dutyEditDraftById = new Map<string, DutyEditDraft>();
  public newTrainsetDraft: NewTrainsetDraft = { dutyNumber: "", cars: 4, homeNodeId: "" };
  public dutyAppendDraft: DutyAppendDraft = {
    assignTrainId: "",
    nextDestNodeId: "",
    nextClass: "local",
    dwellMin: "4",
  };
  public edgeDraftById = new Map<string, EdgeDraft>();
  public groupDraftById = new Map<string, GroupDraft>();
  public signalDraftById = new Map<string, SignalDraft>();

  public reachOriginGroupId: string | null = null;
  public reachOriginNodeId = "";
  public reachTargetGroupId: string | null = null;
  public reachShowMatrix = true;

  public speedMultiplier = 15;
  public fpsMode: FpsMode = "auto";
  private simLoop: SimLoopController;
  private frameScheduler = new FramePriorityScheduler();

  public get playing(): boolean {
    return this.simLoop.playing;
  }

  public set playing(val: boolean) {
    if (val) this.simLoop.start();
    else this.simLoop.stop();
  }

  public get effectiveFps(): 60 | 30 | 20 | 15 {
    return this.simLoop.effectiveFps;
  }

  private cachedHighlight: { edgeIds: string[]; waypoints: RouteWaypoint[] } = { edgeIds: [], waypoints: [] };
  private cachedEval: ReturnType<typeof evaluateTimetableKpis> | null = null;
  private cachedDiagnostics: ReturnType<typeof auditTimetableWarnings> | null = null;
  private cachedDuties: ReturnType<typeof getTrainsetDuties> | null = null;
  public trainListChunkRaf: number | null = null;

  private bannerMsg = "";
  private bannerKind: BannerKind = "info";
  public selectedIncidentChoice: "RANDOM" | IncidentType = "RANDOM";

  public currentUser: AuthUser | null = null;
  public currentCreds: AuthCredentialMeta[] = [];
  private seqCounter = 100;

  constructor(root: HTMLElement) {
    this.root = root;
    this.simLoop = new SimLoopController({
      getFpsMode: () => this.fpsMode,
      getSpeedMultiplier: () => this.speedMultiplier,
      onStep: (dtSim, now) => this.handleSimLoopStep(dtSim, now),
      onEffectiveFpsChange: () => {
        const fpsBtn = this.root.querySelector("#btn-fps");
        if (fpsBtn) fpsBtn.textContent = this.fpsButtonLabel();
      },
    });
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
    syncToolControlsFromStateDom(this, this.root);
    this.renderAll();
    void this.bootstrapAuth();
  }

  public nextSeq(): number {
    return this.seqCounter++;
  }

  // ===========================================================================
  // 統一ライフサイクル・ドキュメント編集パイプライン
  // ===========================================================================

  public commitDocumentEdit(label: string, mutate: () => void, opts: CommitEditOptions = {}) {
    if (!opts.skipUndo) this.pushUndoSnapshot(label);
    mutate();
    if (opts.resetSim === false) {
      this.invalidateAnalysisCache();
      this.saveLocalDraft();
      if (opts.dirtyPanels !== undefined) {
        if (opts.dirtyPanels.length > 0) {
          this.markPanelsDirty(opts.dirtyPanels);
          this.renderVisibleViews();
        }
      } else {
        this.markPanelsDirty();
        this.renderAll();
      }
    } else {
      this.resetSimulation();
    }
    if (opts.banner) this.setBanner(opts.banner.message, opts.banner.kind ?? "info");
  }

  public loadNewDocument(
    doc: { demandMap: DemandMap; trackGraph: TrackGraph; timetable: Timetable },
    undoLabel: string | null,
    banner?: { message: string; kind?: BannerKind },
  ) {
    if (undoLabel) this.pushUndoSnapshot(undoLabel);
    this.stopLoop();
    this.demandMap = doc.demandMap;
    this.trackGraph = doc.trackGraph;
    this.timetable = doc.timetable;
    this.resetUiDraftsForNewDocument();
    this.selectDefaults();
    this.syncBaselineCompatibility();
    this.canvasRenderer?.fitToDemand(this.demandMap);
    this.resetSimulation();
    if (banner) this.setBanner(banner.message, banner.kind ?? "info");
  }

  public pushUndoSnapshot(label: string) {
    this.undoHistory.push({
      label,
      demandMap: this.demandMap,
      trackGraph: this.trackGraph,
      timetable: this.timetable,
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    });
  }

  public canUndo(): boolean {
    return this.undoHistory.canUndo;
  }

  public canRedo(): boolean {
    return this.undoHistory.canRedo;
  }

  public undo() {
    const snap = this.undoHistory.undo({
      demandMap: this.demandMap,
      trackGraph: this.trackGraph,
      timetable: this.timetable,
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    });
    if (!snap) return;
    this.demandMap = snap.demandMap;
    this.trackGraph = snap.trackGraph;
    this.timetable = snap.timetable;
    this.selectedTrainId = snap.selectedTrainId;
    this.selectedTrainsetId = snap.selectedTrainsetId;
    this.syncBaselineCompatibility();
    this.resetSimulation();
    this.setBanner(`「${snap.label}」を元に戻しました。`, "info");
  }

  public redo() {
    const snap = this.undoHistory.redo({
      demandMap: this.demandMap,
      trackGraph: this.trackGraph,
      timetable: this.timetable,
      selectedTrainId: this.selectedTrainId,
      selectedTrainsetId: this.selectedTrainsetId,
    });
    if (!snap) return;
    this.demandMap = snap.demandMap;
    this.trackGraph = snap.trackGraph;
    this.timetable = snap.timetable;
    this.selectedTrainId = snap.selectedTrainId;
    this.selectedTrainsetId = snap.selectedTrainsetId;
    this.syncBaselineCompatibility();
    this.resetSimulation();
    this.setBanner(`「${snap.label}」をやり直しました。`, "info");
  }

  public resetSimulation() {
    this.stopLoop();
    this.frameScheduler.reset();
    this.simSnapshotHistory.clear();
    this.lastSnapshotMinute = -1;
    this.lastAutoRevertLogKey = "";
    this.selectedParkedTrainsetId = null;
    this.invalidateAnalysisCache();
    this.markPanelsDirty();
    this.simState = createInitialSimulationState(this.demandMap, this.trackGraph, this.timetable);
    this.saveLocalDraft();
    this.renderAll();
  }

  // ===========================================================================
  // 選択・ドラフト・永続化
  // ===========================================================================

  private selectDefaults() {
    const d = computeDefaultSelectionsAndDrafts(this.trackGraph, this.timetable);
    this.selectedEdgeId = d.selectedEdgeId;
    this.selectedStationGroupId = d.selectedStationGroupId;
    this.selectedNodeId = d.selectedNodeId;
    this.selectedSignalId = d.selectedSignalId;
    this.selectedTrainId = d.selectedTrainId;
    this.selectedTrainsetId = d.selectedTrainsetId;
    this.selectedParkedTrainsetId = null;
    this.reachOriginGroupId = d.reachOriginGroupId;
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = null;
    if (!this.customTrainDraft.startNodeId) this.customTrainDraft.startNodeId = d.customTrainDraft.startNodeId;
    if (!this.customTrainDraft.endNodeId) this.customTrainDraft.endNodeId = d.customTrainDraft.endNodeId;
    if (!this.newTrainsetDraft.homeNodeId) this.newTrainsetDraft.homeNodeId = d.newTrainsetDraft.homeNodeId;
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
    this.selectedOvertakeCandId = null;
    this.dispatchHoldStopIdx = null;
    this.dispatchStopModIdx = null;
    this.dispatchTurnbackStopIdx = null;
    this.dispatchTurnbackDepHm = "";
    this.dispatchNonBlockConfirmTrainId = null;
    const d = computeDefaultSelectionsAndDrafts(this.trackGraph, this.timetable);
    this.customTrainDraft = d.customTrainDraft;
    this.newTrainsetDraft = d.newTrainsetDraft;
    this.dutyAppendDraft = d.dutyAppendDraft;
    this.reachOriginGroupId = d.reachOriginGroupId;
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = null;
  }

  public saveUiPrefs() {
    const payload: PersistedUiPrefs = {
      layoutMode: this.workspace.layoutMode,
      secondaryPanePct: this.workspace.bottomPanePct,
      primaryView: this.workspace.primaryView,
      secondaryView: this.workspace.secondaryView,
      showDemand: this.showDemand,
      showSignals: this.showSignals,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      labelSettings: this.labelSettings,
      selectFilter: this.selectFilter,
      fpsMode: this.fpsMode,
      speedMultiplier: this.speedMultiplier,
    };
    saveUiPrefsToStorage(payload);
  }

  private restoreUiPrefs() {
    const p = loadUiPrefsFromStorage({
      layoutMode: this.workspace.layoutMode,
      secondaryPanePct: this.workspace.bottomPanePct,
      primaryView: this.workspace.primaryView,
      secondaryView: this.workspace.secondaryView,
      showDemand: this.showDemand,
      showSignals: this.showSignals,
      showCurvatureGuides: this.showCurvatureGuides,
      showBlockMarkers: this.showBlockMarkers,
      labelSettings: this.labelSettings,
      selectFilter: this.selectFilter,
      fpsMode: this.fpsMode,
      speedMultiplier: this.speedMultiplier,
    });
    this.workspace = {
      ...this.workspace,
      layoutMode: p.layoutMode,
      bottomPanePct: p.secondaryPanePct,
      primaryView: p.primaryView,
      secondaryView: p.secondaryView,
    };
    this.showDemand = p.showDemand;
    this.showSignals = p.showSignals;
    this.showCurvatureGuides = p.showCurvatureGuides;
    this.showBlockMarkers = p.showBlockMarkers;
    this.labelSettings = p.labelSettings;
    this.selectFilter = p.selectFilter;
    this.fpsMode = p.fpsMode;
    this.simLoop.resetAdaptiveCounters(p.fpsMode === "auto" ? 60 : p.fpsMode);
    this.speedMultiplier = p.speedMultiplier;
  }

  private restoreBaselineSnapshot() {
    this.baselineSnapshot = loadBaselineFromStorage(this.demandMap, this.trackGraph);
  }

  private syncBaselineCompatibility() {
    if (
      this.baselineSnapshot &&
      !isBaselineCompatibleWithGraph(this.baselineSnapshot, this.demandMap, this.trackGraph)
    ) {
      this.baselineSnapshot = null;
      saveBaselineToStorage(null);
    }
  }

  public saveBaselineSnapshot() {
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
      documentKey: computeDocumentKey(this.demandMap, this.trackGraph),
      timetable: structuredClone(this.timetable),
      metrics,
    };
    saveBaselineToStorage(this.baselineSnapshot);
    this.renderTimetablePane();
    this.setBanner(
      `現在のダイヤ（${metrics.trainCount}本・必要${metrics.requiredFleetCount}編成・警告${metrics.warnings.total}件）を基準案として保存しました。`,
      "ok",
    );
  }

  public clearBaselineSnapshot() {
    this.baselineSnapshot = null;
    saveBaselineToStorage(null);
    this.renderTimetablePane();
  }

  private restoreLocalDraft() {
    const draft = loadLocalDraftFromStorage();
    if (!draft) return;
    this.demandMap = draft.demandMap;
    this.trackGraph = draft.trackGraph;
    this.timetable = draft.timetable;
    this.selectDefaults();
  }

  public saveLocalDraft() {
    saveLocalDraftToStorage(
      buildTnetDocument(this.demandMap.name, this.demandMap, this.trackGraph, this.timetable),
    );
  }

  // ===========================================================================
  // ワークスペース・ビュー制御
  // ===========================================================================

  public queryRoot<T extends Element = HTMLElement>(selector: string): T | null {
    return this.root.querySelector<T>(selector);
  }

  private getViewEl(view: WorkspaceView): HTMLElement | null {
    const cached = this.viewElements.get(view);
    if (cached) return cached;
    const found =
      view === "map"
        ? this.root.querySelector<HTMLElement>("#view-map")
        : this.root.querySelector<HTMLElement>(`#panel-${view}`);
    if (found) this.viewElements.set(view, found);
    return found;
  }

  public getPanelEl(tab: PanelView): HTMLElement {
    return (this.getViewEl(tab) ?? this.root.querySelector(`#panel-${tab}`)) as HTMLElement;
  }

  public isViewVisible(view: WorkspaceView): boolean {
    return isWorkspaceViewVisible(this.workspace, view, {
      isPoppedOut: this.popoutController.isPoppedOut(view),
      isMobileViewport: window.innerWidth < 960,
    });
  }

  public markPanelsDirty(tabs?: PanelView[]) {
    for (const t of tabs ?? ALL_PANEL_VIEWS) this.dirtyPanels[t] = true;
  }

  public clearPanelDirty(tab: PanelView) {
    this.dirtyPanels[tab] = false;
  }

  public fpsButtonLabel(): string {
    return this.fpsMode === "auto" ? `自動:${this.effectiveFps}` : `${this.fpsMode}fps`;
  }

  public cycleFpsMode() {
    if (this.fpsMode === "auto") {
      this.fpsMode = 60;
      this.simLoop.resetAdaptiveCounters(60);
    } else if (this.fpsMode === 60) {
      this.fpsMode = 30;
      this.simLoop.resetAdaptiveCounters(30);
    } else {
      this.fpsMode = "auto";
      this.simLoop.resetAdaptiveCounters(60);
    }
    this.saveUiPrefs();
    this.renderTopbar();
  }

  public applyPaneBasis() {
    const bp = this.root.querySelector<HTMLElement>("#bottom-pane");
    const mp = this.root.querySelector<HTMLElement>("#map-pane");
    const expandBtn = this.root.querySelector<HTMLButtonElement>("#btn-expand-bottom");
    const toggleBtn = this.root.querySelector<HTMLButtonElement>("#btn-toggle-bottom");
    if (bp && mp) {
      if (this.workspace.layoutMode === "single" || this.workspace.bottomCollapsed) {
        bp.style.flexBasis = "";
        mp.style.flexBasis = "100%";
      } else {
        bp.style.flexBasis = `${this.workspace.bottomPanePct}%`;
        mp.style.flexBasis = `${100 - this.workspace.bottomPanePct}%`;
      }
    }
    if (expandBtn) {
      const threshold = this.workspace.layoutMode === "horizontal" ? 56 : 60;
      expandBtn.textContent = this.workspace.bottomPanePct >= threshold ? "標準" : "拡大";
    }
    if (toggleBtn) {
      toggleBtn.textContent = this.workspace.bottomCollapsed ? "展開" : "折りたたむ";
    }
  }

  private syncWorkspaceLayout() {
    const ws = this.root.querySelector<HTMLElement>(".workspace");
    const resizer = this.root.querySelector<HTMLElement>("#pane-resizer");
    const primarySlot = this.root.querySelector<HTMLElement>("#primary-slot");
    const secondarySlot = this.root.querySelector<HTMLElement>("#bottom-body");
    const parking = this.root.querySelector<HTMLElement>("#view-parking");
    if (ws) {
      ws.classList.toggle("layout-horizontal", this.workspace.layoutMode === "horizontal");
      ws.classList.toggle("layout-vertical", this.workspace.layoutMode === "vertical");
      ws.classList.toggle("layout-single", this.workspace.layoutMode === "single");
    }
    if (resizer) {
      resizer.setAttribute("aria-orientation", this.workspace.layoutMode === "horizontal" ? "vertical" : "horizontal");
    }

    if (primarySlot && secondarySlot && parking) {
      const mountIfMoved = (el: HTMLElement, target: HTMLElement) => {
        if (el.parentElement === target) return;
        capturePanelScrollSnapshot(el);
        target.appendChild(el);
        restorePanelScrollSnapshot(el);
      };
      for (const v of ALL_WORKSPACE_VIEWS) {
        if (this.popoutController.isPoppedOut(v)) {
          const ph = this.popoutController.ensurePlaceholder(v);
          const target = v === this.workspace.primaryView ? primarySlot : v === this.workspace.secondaryView ? secondarySlot : parking;
          if (ph.parentElement !== target) target.appendChild(ph);
          continue;
        }
        const ph = this.popoutController.getPlaceholder(v);
        if (ph && ph.parentNode) ph.parentNode.removeChild(ph);
        const el = this.getViewEl(v);
        if (!el) continue;
        el.classList.remove("hidden");
        const target = v === this.workspace.primaryView ? primarySlot : v === this.workspace.secondaryView ? secondarySlot : parking;
        mountIfMoved(el, target);
      }
    }

    this.root.querySelectorAll<HTMLButtonElement>("[data-primary-view]").forEach((btn) => {
      const isAct = btn.dataset.primaryView === this.workspace.primaryView;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-pressed", String(isAct));
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-bottom-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.bottomTab === this.workspace.secondaryView);
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-layout-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.layoutMode === this.workspace.layoutMode);
    });
    this.applyPaneBasis();
  }

  public setPrimaryView(view: WorkspaceView) {
    const next = setPrimaryViewState(this.workspace, view);
    if (next === this.workspace) return;
    this.workspace = next;
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  public setSecondaryView(view: WorkspaceView) {
    this.workspace = setSecondaryViewState(this.workspace, view);
    this.setBottomCollapsed(false);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  public swapPanes() {
    this.workspace = swapPanesState(this.workspace);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  public setLayoutMode(mode: LayoutMode) {
    this.workspace = setLayoutModeState(this.workspace, mode);
    this.root.querySelector("#bottom-pane")?.classList.toggle("collapsed", this.workspace.bottomCollapsed);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  public applyWorkflowPreset(preset: WorkflowPreset) {
    this.workspace = applyWorkflowPresetState(this.workspace, preset);
    this.setBottomCollapsed(false);
    this.syncWorkspaceLayout();
    this.saveUiPrefs();
    this.renderVisibleViews(false, true);
  }

  public setBottomCollapsed(collapsed: boolean) {
    this.workspace = { ...this.workspace, bottomCollapsed: collapsed };
    this.root.querySelector("#bottom-pane")?.classList.toggle("collapsed", collapsed);
    this.applyPaneBasis();
    if (this.isViewVisible("map")) this.renderCanvas();
  }

  public syncMobilePaneVisibility() {
    this.root.querySelectorAll<HTMLButtonElement>("[data-mobile-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.mobileTab === this.workspace.mobileTab);
    });
    const mapPane = this.root.querySelector("#map-pane")!;
    const bottomPane = this.root.querySelector("#bottom-pane")!;
    mapPane.classList.toggle("mobile-visible", this.workspace.mobileTab === "map");
    bottomPane.classList.toggle("mobile-visible", this.workspace.mobileTab !== "map");
    if (this.workspace.mobileTab === "map") {
      if (this.workspace.primaryView !== "map") {
        this.workspace = setPrimaryViewState(this.workspace, "map");
        this.syncWorkspaceLayout();
      }
      this.renderCanvas();
    } else {
      this.workspace = setSecondaryViewState(this.workspace, this.workspace.mobileTab);
      this.setBottomCollapsed(false);
      this.syncWorkspaceLayout();
      this.renderVisibleViews(false, true);
    }
  }

  public scheduleAfterPaint(v: PanelView, cb: () => void) {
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

  private renderSinglePanel(v: PanelView) {
    if (v === "diagram") this.renderDiagramPane();
    else if (v === "timetable") this.renderTimetablePane();
    else if (v === "dispatch") this.renderDispatchPane();
    else this.renderTrackEditorPane();
    this.dirtyPanels[v] = false;
  }

  private renderVisibleViews(force = false, allowDefer = false) {
    if (this.isViewVisible("map")) this.renderCanvas();
    const heavy = allowDefer && this.timetable.trains.length >= 25;
    for (const v of ALL_PANEL_VIEWS) {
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
          capturePanelScrollSnapshot(panel);
          panel.dataset.loadingPlaceholder = "1";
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

  // ===========================================================================
  // ポップアウト・モーダル・スナップショット
  // ===========================================================================

  public async openPopoutForView(view: WorkspaceView, mode: "popup" | "pip" = "popup") {
    await this.popoutController.openView(view, mode, {
      getViewEl: (v) => this.getViewEl(v),
      getParkingEl: () => this.root.querySelector<HTMLElement>("#view-parking"),
      syncWorkspaceLayout: () => this.syncWorkspaceLayout(),
      markPanelsDirty: (tabs) => this.markPanelsDirty(tabs),
      renderVisibleViews: (force) => this.renderVisibleViews(force),
      renderCanvas: () => this.renderCanvas(),
      renderDiagramPane: () => this.renderDiagramPane(),
      setBanner: (msg, kind) => this.setBanner(msg, kind),
    });
  }

  public getSimSnapshots(): readonly SimSnapshotEntry[] {
    return this.simSnapshotHistory.list();
  }

  public captureSimSnapshot(label: string) {
    if (!this.simState) return;
    const min = Math.floor(this.simState.timeSec / 60);
    const id = `snap-${Date.now().toString(36)}-${this.nextSeq()}`;
    this.simSnapshotHistory.capture(id, `${formatHm(this.simState.timeSec)} ${label}`, this.simState);
    this.lastSnapshotMinute = min;
  }

  public rewindToSnapshot(snapshotId: string) {
    const snap = this.simSnapshotHistory.getCloned(snapshotId);
    if (!snap) return;
    this.stopLoop();
    this.simState = snap.state;
    this.markPanelsDirty(["dispatch", "diagram"]);
    this.renderAll();
    this.setBanner(`スナップショット「${snap.label}」へ巻き戻しました。`, "ok");
  }

  public toggleShortcutsModal(open?: boolean) {
    this.shortcutsModalOpen = open ?? !this.shortcutsModalOpen;
    this.root.querySelector("#shortcuts-modal")?.classList.toggle("hidden", !this.shortcutsModalOpen);
  }

  public toggleMapSetupModal(open?: boolean) {
    this.mapSetupModalOpen = open ?? !this.mapSetupModalOpen;
    this.root.querySelector("#map-setup-modal")?.classList.toggle("hidden", !this.mapSetupModalOpen);
  }

  public toggleReportModal(open?: boolean) {
    this.reportModalOpen = open ?? !this.reportModalOpen;
    const modal = this.root.querySelector<HTMLElement>("#report-modal");
    if (!modal) return;
    if (this.reportModalOpen && this.simState) {
      const body = this.root.querySelector<HTMLElement>("#report-modal-body");
      if (body) body.innerHTML = buildReportModalBodyHtml(this.simState, this.timetable);
    }
    modal.classList.toggle("hidden", !this.reportModalOpen);
  }

  // ===========================================================================
  // 解析キャッシュ・DOM ヘルパー
  // ===========================================================================

  public setBanner(message: string, kind: BannerKind = "info") {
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

  public refreshSelectedHighlightOnly() {
    this.cachedHighlight = this.computeSelectedTrainHighlight();
  }

  public getEval(): ReturnType<typeof evaluateTimetableKpis> {
    if (!this.cachedEval) {
      this.cachedEval = evaluateTimetableKpis(this.demandMap, this.trackGraph, this.timetable);
    }
    return this.cachedEval;
  }

  public getDiagnostics(): ReturnType<typeof auditTimetableWarnings> {
    if (!this.cachedDiagnostics) {
      this.cachedDiagnostics = auditTimetableWarnings(this.trackGraph, this.timetable);
    }
    return this.cachedDiagnostics;
  }

  public getDuties(): ReturnType<typeof getTrainsetDuties> {
    if (!this.cachedDuties) {
      this.cachedDuties = getTrainsetDuties(this.trackGraph, this.timetable);
    }
    return this.cachedDuties;
  }

  public getManualTrainSummary(sim: SimulationState | null): ManualTrainSummary {
    return summarizeManualTrains(sim);
  }

  public formatModeBadgeText(tr: SimulationState["trains"][number], nowSec: number): {
    mode: ManualDriveMode;
    text: string;
    cls: string;
  } {
    return formatTrainModeBadge(tr, nowSec);
  }

  private computeSelectedTrainHighlight(): { edgeIds: string[]; waypoints: RouteWaypoint[] } {
    return computeSelectedHighlight({
      trackGraph: this.trackGraph,
      timetable: this.timetable,
      selectedTrainId: this.selectedTrainId,
      isTimetableVisible: this.isViewVisible("timetable"),
      timetableSubTab: this.timetableSubTab,
      reachOriginGroupId: this.reachOriginGroupId,
      reachOriginNodeId: this.reachOriginNodeId,
      reachTargetGroupId: this.reachTargetGroupId,
    });
  }

  public preservePanelScrollAndFocus(panelEl: HTMLElement, renderFn: () => void) {
    const ref = { selector: this.pendingFocusSelector };
    preservePanelScrollAndFocusDom(panelEl, ref, renderFn);
    this.pendingFocusSelector = ref.selector;
  }

  public scrollDiagramToTrain(trainId: string) {
    if (!this.isViewVisible("diagram")) return;
    scrollDiagramToTrainDom(this.getPanelEl("diagram"), trainId);
  }

  public scrollDispatchToTrain(trainId: string) {
    if (!this.isViewVisible("dispatch")) return;
    scrollDispatchToTrainDom(this.getPanelEl("dispatch"), trainId);
  }

  public openReachabilityView(fromGroupId: string | null, toGroupId: string | null = null) {
    const groups = getStationDisplayGroups(this.trackGraph);
    this.reachOriginGroupId =
      fromGroupId && groups.some((g) => g.id === fromGroupId)
        ? fromGroupId
        : (groups.find((g) => g.kind === "station")?.id ?? groups[0]?.id ?? null);
    this.reachOriginNodeId = "";
    this.reachTargetGroupId = toGroupId && groups.some((g) => g.id === toGroupId) ? toGroupId : null;
    this.timetableSubTab = "reachability";
    if (window.innerWidth < 960) {
      this.workspace = { ...this.workspace, mobileTab: "timetable" };
      this.syncMobilePaneVisibility();
    } else {
      this.setSecondaryView("timetable");
    }
    this.refreshSelectedHighlightOnly();
    this.markPanelsDirty(["timetable"]);
    this.renderVisibleViews(true);
    this.renderCanvas();
  }

  public parseWaypointRaw(raw: string): RouteWaypoint | null {
    if (!raw) return null;
    const [kind, refId, ...lblParts] = raw.split(":");
    if (!kind || !refId) return null;
    return {
      id: `wp-${Date.now().toString(36)}-${this.nextSeq()}`,
      kind: kind as RouteWaypoint["kind"],
      refId,
      label: lblParts.join(":") || refId,
    };
  }

  // ===========================================================================
  // 再生ループ・認証・トップバーアクション
  // ===========================================================================

  public togglePlay() {
    if (this.playing) this.stopLoop();
    else this.simLoop.start();
    this.renderTopbar();
  }

  private handleSimLoopStep(dtSim: number, now: number) {
    const workStart = performance.now();
    const prevPhase2 = this.simState?.phase2Complete ?? false;
    const prevActiveInc = this.simState?.kpi.activeIncidentCount ?? 0;

    if (this.simState) {
      this.simState = stepSimulation(this.simState, this.trackGraph, dtSim);
      const curMin = Math.floor(this.simState.timeSec / 60);
      if (this.lastSnapshotMinute < 0 || curMin - this.lastSnapshotMinute >= 10) {
        this.captureSimSnapshot("定期");
      }
      const logs = this.simState.logs;
      for (let li = logs.length - 1; li >= Math.max(0, logs.length - 5); li--) {
        const entry = logs[li];
        if (entry.message.startsWith("[自動復帰]")) {
          const k = `${entry.timeSec}:${entry.message}`;
          if (k !== this.lastAutoRevertLogKey) {
            this.lastAutoRevertLogKey = k;
            this.setBanner(entry.message, entry.level === "warn" ? "warn" : "ok");
            if (this.isViewVisible("dispatch")) this.renderDispatchPane();
            if (this.isViewVisible("diagram")) refreshDiagramDynamicView(this);
          }
          break;
        }
      }
    }

    // 優先度 1（毎フレーム）: トップバー数値・路線マップ・スジ図現在時刻線のみ即時更新
    updateTopbarLiveStats(this);
    if (this.isViewVisible("map")) this.renderCanvas();
    const diagramVis = this.isViewVisible("diagram");
    if (diagramVis) updateDiagramCursorLineInPanel(this);

    // 優先度 2 / 3（フレーム分散・負荷適応）: 運行整理とスジ図動的層を別フレームへ順に配分
    const delayedCount = this.simState
      ? this.simState.trains.reduce((acc, t) => acc + (!t.cancelled && t.status !== "returned" && t.delaySec > 20 ? 1 : 0), 0)
      : 0;
    const sched = this.frameScheduler.decide(now, {
      dispatchVisible: this.isViewVisible("dispatch"),
      diagramVisible: diagramVis,
      activeIncidentCount: this.simState?.kpi.activeIncidentCount ?? 0,
      delayedTrainCount: delayedCount,
    });
    if (sched.runDispatch) updateDispatchLiveCellsView(this);
    else if (sched.runDiagramDynamic) refreshDiagramDynamicView(this);

    if (
      (this.simState?.phase2Complete ?? false) !== prevPhase2 ||
      (this.simState?.kpi.activeIncidentCount ?? 0) !== prevActiveInc
    ) {
      this.renderTopbar();
      this.renderBanners();
    }
    this.frameScheduler.recordFrameWorkMs(performance.now() - workStart);
  }

  private stopLoop() {
    this.simLoop.stop();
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

  public createRandomNewMap() {
    const seed = Math.floor(Date.now() % 100000000);
    const demandMap = generateProceduralDemandMap(seed);
    const trackGraph = autoGenerateTrackNetwork(demandMap);
    const timetable = autoGenerateTimetable(demandMap, trackGraph);
    this.loadNewDocument(
      { demandMap, trackGraph, timetable },
      "新規マップ生成",
      { message: `新規連続需要マップ（シード ${seed} / 42.0×26.25km）を生成しました。`, kind: "info" },
    );
  }

  public async exportTnetFile() {
    const doc = buildTnetDocument(this.demandMap.name, this.demandMap, this.trackGraph, this.timetable);
    const bin = await serializeTnetBinary(doc);
    triggerFileDownload(new Blob([bin as BlobPart], { type: "application/octet-stream" }), `${this.demandMap.id}.tnet`);
    this.setBanner(`.tnet ファイル（${Math.round((bin.byteLength / 1024) * 10) / 10} KB, gzip圧縮）を出力しました。`, "ok");
  }

  public openCloudSaveModal() {
    void openCloudModal({
      buildCurrentDocument: (name) =>
        buildTnetDocument(name, this.demandMap, this.trackGraph, this.timetable),
      onLoadDocument: (doc) => {
        this.loadNewDocument(
          { demandMap: doc.demandMap, trackGraph: doc.trackGraph, timetable: doc.timetable },
          `クラウド読込（${doc.name}）`,
          { message: `クラウド保存路線「${doc.name}」を読み込みました。`, kind: "ok" },
        );
      },
      onNeedAuth: () => {
        this.setBanner("クラウド保存にはログインが必要です。", "warn");
        this.openAuthDialog();
      },
      onClose: () => {},
    });
  }

  public openAuthDialog() {
    openAuthModal(this.currentUser, this.currentCreds, {
      onAuthChange: (u, c) => {
        this.currentUser = u;
        this.currentCreds = c;
        this.renderTopbar();
      },
      onClose: () => {},
    });
  }

  // ===========================================================================
  // シェル初期化・キャンバス接続・ビュー委譲
  // ===========================================================================

  private mountShell() {
    this.root.innerHTML = buildAppShellHtml({
      isPipSupported: this.popoutController.isPipSupported(),
      buildTrackCount: this.buildTrackCount,
      buildStationTrackCount: this.buildStationTrackCount,
      buildDepotCapacity: this.buildDepotCapacity,
      demandNucleusName: this.demandNucleusName,
    });
    this.viewElements.clear();
    for (const v of ALL_WORKSPACE_VIEWS) this.getViewEl(v);

    bindToolStripEvents(this, this.root);
    bindWorkspaceControls(this, this.root);
    bindModalAndFileEvents(this, this.root);
    bindGlobalKeyboard(this);
  }

  public syncToolStrip() {
    syncToolStripDom(this, this.root);
  }

  public isTrackEditingLocked(): boolean {
    return this.tool === "select" && this.selectFilter === "non-track";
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
      selectedParkedTrainsetId: this.selectedParkedTrainsetId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: [],
      highlightedWaypoints: [],
      onSelectEdge: (edgeId) => {
        this.selectedEdgeId = edgeId;
        this.markPanelsDirty(["track"]);
        this.renderCanvas();
        if (this.isViewVisible("track")) {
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
        if (this.isViewVisible("track")) {
          this.renderTrackEditorPane();
          this.dirtyPanels.track = false;
        }
      },
      onSelectSignal: (signalId) => {
        this.selectedSignalId = signalId;
        this.markPanelsDirty(["track"]);
        const sig = this.trackGraph.signals?.find((s) => s.id === signalId);
        if (this.selectFilter === "signal" || this.isViewVisible("track")) {
          if (!this.isViewVisible("track")) this.setSecondaryView("track");
          else {
            this.renderTrackEditorPane();
            this.dirtyPanels.track = false;
          }
        } else if (sig) {
          this.setBanner(`信号機「${sig.name}」を選択しました（「配線・設備」タブで設定編集できます）。`, "info");
        }
        this.renderCanvas();
      },
      onSelectTrain: (trainId) => {
        this.selectedParkedTrainsetId = null;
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
      onSelectParkedTrainset: (trainsetId) => {
        this.selectedParkedTrainsetId = trainsetId;
        this.selectedTrainId = null;
        this.dispatchHoldStopIdx = null;
        this.dispatchTurnbackStopIdx = null;
        this.refreshSelectedHighlightOnly();
        this.renderCanvas();
        if (this.isViewVisible("dispatch")) {
          this.renderDispatchPane();
          this.dirtyPanels.dispatch = false;
        } else {
          this.markPanelsDirty(["dispatch"]);
        }
      },
      onDragStart: (kind, id) => {
        if (this.isTrackEditingLocked()) return;
        this.pushUndoSnapshot(kind === "node" ? `ノード移動（${id}）` : `曲線制御点ドラッグ（${id}）`);
      },
      onDragEnd: () => {
        if (this.isTrackEditingLocked()) return;
        this.invalidateAnalysisCache();
        this.markPanelsDirty(["diagram", "timetable", "track"]);
        this.saveLocalDraft();
        this.renderTopbar();
        if (this.isViewVisible("track")) {
          this.renderTrackEditorPane();
          this.dirtyPanels.track = false;
        }
      },
      onMoveControlPoint: (edgeId, which, pt) => updateEdgeControlPointOp(this, edgeId, which, pt),
      onMoveNode: (nodeId, pt) => moveNodeAndEndpointsOp(this, nodeId, pt),
      onBuildTrackSegment: (ev: BuildTrackEvent) => handleBuildTrackSegmentOp(this, ev),
      onPlaceStation: (pt: Point2D, snap: SnapTarget | null) => handlePlaceStationOp(this, pt, snap),
      onPlaceDepot: (pt: Point2D, snap: SnapTarget | null) => handlePlaceDepotOp(this, pt, snap),
      onPlaceSignal: (edgeId, t, dir) => handlePlaceSignalOp(this, edgeId, t, dir),
      onPlaceStopMarker: (edgeId, t) => handlePlaceStopMarkerOp(this, edgeId, t),
      onPickWaypoint: (wp) => handlePickWaypointOp(this, wp),
      onEditDemandClick: (pt) => handleEditDemandClickOp(this, pt),
      onDeleteTarget: (kind, id) => handleDeleteTargetOp(this, kind, id),
    });
  }

  public handlePickWaypoint(wpRaw: Omit<RouteWaypoint, "id">) {
    handlePickWaypointOp(this, wpRaw);
  }

  public handleDeleteGroup(groupId: string) {
    handleDeleteGroupOp(this, groupId);
  }

  public handleDeleteTarget(kind: "edge" | "node" | "signal", id: string) {
    handleDeleteTargetOp(this, kind, id);
  }

  public renderAll() {
    this.renderTopbar();
    this.renderBanners();
    this.renderCanvas();
    this.syncWorkspaceLayout();
    this.renderVisibleViews();
  }

  private renderTopbar() {
    renderTopbarView(this);
  }

  private renderBanners() {
    renderBannersView(this, this.bannerMsg, this.bannerKind, () => {
      this.bannerMsg = "";
      this.renderBanners();
    });
  }

  public renderCanvas() {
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
      selectedParkedTrainsetId: this.selectedParkedTrainsetId,
      selectedStationGroupId: this.selectedStationGroupId,
      highlightedPathEdgeIds: hl.edgeIds,
      highlightedWaypoints: hl.waypoints,
    });
    this.canvasRenderer?.render(this.demandMap, this.trackGraph, this.simState);
  }

  public renderDiagramPane() {
    renderDiagramView(this);
  }

  public refreshDiagramSvgOnly() {
    refreshDiagramSvgView(this);
  }

  public renderTimetablePane() {
    const el = this.getPanelEl("timetable");
    if (!el) return;
    this.preservePanelScrollAndFocus(el, () => {
      const subtabHtml = buildTimetableSubTabHtml(this.timetableSubTab);
      if (this.timetableSubTab === "pattern") renderPatternSubPane(this, el, subtabHtml);
      else if (this.timetableSubTab === "classes") renderClassPresetsSubPane(this, el, subtabHtml);
      else if (this.timetableSubTab === "duties") renderDutiesSubPane(this, el, subtabHtml);
      else if (this.timetableSubTab === "box-duty") renderBoxDutySubPane(this, el, subtabHtml);
      else if (this.timetableSubTab === "station-tt") renderStationTimetableSubPane(this, el, subtabHtml);
      else if (this.timetableSubTab === "reachability") renderReachabilitySubPane(this, el, subtabHtml);
      else renderTimetableTrainsSubPane(this, el, subtabHtml);
    });
  }

  public renderDispatchPane() {
    renderDispatchView(this);
  }

  public renderTrackEditorPane() {
    renderTrackEditorView(this);
  }

  public applyAction(action: DispatchAction) {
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
      this.refreshDiagramSvgOnly();
      this.dirtyPanels.diagram = false;
    }
  }
}

const appRoot = document.getElementById("app");
if (appRoot) {
  new SujimiaApp(appRoot);
}
