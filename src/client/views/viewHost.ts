import type {
  ControlSystem,
  DemandMap,
  DispatchAction,
  EdgeRole,
  ManualDriveMode,
  ManualOperationScope,
  OvertakeConnectionCandidate,
  PatternTimetableRule,
  RouteWaypoint,
  SignalAspectPreset,
  SimulationState,
  Timetable,
  TrackGraph,
  TrainClass,
  TrainSchedule,
} from "../../core/types";
import type {
  auditTimetableWarnings,
  evaluateTimetableKpis,
  getTrainsetDuties,
} from "../../core/timetable";
import type { AuthCredentialMeta, AuthUser } from "../api";
import type { CanvasTool, MapCanvasRenderer, SelectTargetFilter } from "../canvas/mapCanvas";
import type {
  BaselineSnapshot,
  SimSnapshotEntry,
} from "../state/appLifecycle";
import type {
  FpsMode,
  LayoutMode,
  PanelView,
  WorkflowPreset,
  WorkspaceLayoutState,
  WorkspaceView,
} from "../state/workspaceState";

export type TimetableSubTab =
  | "trains"
  | "pattern"
  | "classes"
  | "duties"
  | "box-duty"
  | "station-tt"
  | "reachability";

export type DiagramTimePreset = "all" | "early" | "am" | "day" | "pm" | "late";
export type DiagramSnapMode = "30s" | "60s" | "physics";
export type BannerKind = "ok" | "warn" | "danger" | "info";

export interface CustomTrainDraft {
  trainClass: TrainClass;
  startNodeId: string;
  endNodeId: string;
  depText: string;
  trainsetId: string;
  initialWaypointRaw: string;
}

export interface NewTrainsetDraft {
  dutyNumber: string;
  cars: number;
  homeNodeId: string;
}

export interface DutyAppendDraft {
  assignTrainId: string;
  nextDestNodeId: string;
  nextClass: TrainClass;
  dwellMin: string;
}

export interface EdgeDraft {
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

export interface GroupDraft {
  name: string;
  tracks: string;
  arrangement: "island" | "side" | "none";
}

export interface SignalDraft {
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

export interface TrainIdentityDraft {
  number: string;
  trainsetId: string;
}

export interface DutyEditDraft {
  dutyNumber: string;
  cars: string;
  homeNodeId: string;
}

export interface ManualTrainSummary {
  manualTrains: SimulationState["trains"];
  manualRouteCount: number;
  nonBlockCount: number;
  total: number;
}

export interface CommitEditOptions {
  /** 変更後にシミュレーションを始発時刻へ初期化する（既定: true） */
  resetSim?: boolean;
  /** 変更後にパネルのみ dirty にし、sim は維持する（resetSim: false 時に有効） */
  dirtyPanels?: PanelView[];
  /** Undo 履歴を積まない軽微更新か（既定: false） */
  skipUndo?: boolean;
  /** バナー表示メッセージ（任意） */
  banner?: { message: string; kind?: BannerKind };
}

/**
 * ビューモジュールから SujimiaApp（状態・コミット・再描画オーケストレータ）へ
 * アクセスするための型安全なホスト契約。
 */
export interface ViewHost {
  // コアドキュメント・シミュレーション状態
  demandMap: DemandMap;
  trackGraph: TrackGraph;
  timetable: Timetable;
  simState: SimulationState | null;
  canvasRenderer: MapCanvasRenderer | null;

  // ワークスペース・ツール状態
  workspace: WorkspaceLayoutState;
  tool: CanvasTool;
  selectFilter: SelectTargetFilter;
  playing: boolean;
  speedMultiplier: number;
  fpsMode: FpsMode;
  effectiveFps: 60 | 30 | 20 | 15;
  currentUser: AuthUser | null;
  currentCreds: AuthCredentialMeta[];

  // 選択状態
  selectedEdgeId: string | null;
  selectedNodeId: string | null;
  selectedSignalId: string | null;
  selectedStationGroupId: string | null;
  selectedTrainId: string | null;
  selectedTrainsetId: string | null;
  selectedParkedTrainsetId: string | null;

  // スジ図状態
  diagramLineMode: string;
  diagramTimePreset: DiagramTimePreset;
  diagramSnapMode: DiagramSnapMode;
  diagramShowOvertakes: boolean;
  diagramShowMarginAlerts: boolean;
  selectedOvertakeCandId: string | null;
  lastOvertakeCandidates: OvertakeConnectionCandidate[];
  suppressNextDiagramClick: boolean;

  // 時刻表・編成・パターン・到達診断状態
  timetableSubTab: TimetableSubTab;
  selectedPresetClass: TrainClass;
  selectedBatchTrainIds: Set<string>;
  copiedTrainIds: string[];
  batchShiftMin: string;
  batchDupIntervalMin: string;
  batchDupCount: string;
  showDiagnosticsPanel: boolean;
  cascadeTimeEdit: boolean;
  autoFillPlatformPolicy: "free-first" | "keep-fixed";
  autoFillPreserveManual: boolean;
  autoFillAutoPairTurnback: boolean;
  patternDraft: PatternTimetableRule;
  patternPreviewTrains: TrainSchedule[];
  patternPreviewMeta: { requiredFleetCount: number; warnings: string[] } | null;
  stationTtGroupId: string | null;
  stationTtDir: "both" | "outbound" | "inbound";
  stationTtIncludeDh: boolean;
  boxSelectedTrainId: string | null;
  pendingFocusSelector: string | null;
  baselineSnapshot: BaselineSnapshot | null;
  reachOriginGroupId: string | null;
  reachOriginNodeId: string;
  reachTargetGroupId: string | null;
  reachShowMatrix: boolean;
  trainListChunkRaf: number | null;

  // 下書きキャッシュ
  customTrainDraft: CustomTrainDraft;
  newTrainsetDraft: NewTrainsetDraft;
  dutyAppendDraft: DutyAppendDraft;
  trainIdentityDraftById: Map<string, TrainIdentityDraft>;
  dutyEditDraftById: Map<string, DutyEditDraft>;
  edgeDraftById: Map<string, EdgeDraft>;
  groupDraftById: Map<string, GroupDraft>;
  signalDraftById: Map<string, SignalDraft>;
  selectedAddWpValue: string;

  // 運行整理UI状態
  incidentSeedInput: string;
  crewModeEnabled: boolean;
  jumpTimeInput: string;
  dispatchHoldStopIdx: number | null;
  dispatchTurnbackStopIdx: number | null;
  dispatchTurnbackMode: "none" | "takeover" | "create_new";
  dispatchTurnbackTakeoverId: string;
  dispatchTurnbackDestNodeId: string;
  dispatchTurnbackDepHm: string;
  dispatchTurnbackClass: TrainClass;
  dispatchStopModIdx: number | null;
  dispatchManualScope: ManualOperationScope;
  dispatchManualDurationSec: number;
  dispatchNonBlockConfirmTrainId: string | null;
  dispatchStructuralKey: string;

  // 解析・履歴アクセサ
  getEval(): ReturnType<typeof evaluateTimetableKpis>;
  getDiagnostics(): ReturnType<typeof auditTimetableWarnings>;
  getDuties(): ReturnType<typeof getTrainsetDuties>;
  getManualTrainSummary(sim: SimulationState | null): ManualTrainSummary;
  formatModeBadgeText(
    tr: SimulationState["trains"][number],
    nowSec: number,
  ): { mode: ManualDriveMode; text: string; cls: string };
  getSimSnapshots(): readonly SimSnapshotEntry[];
  canUndo(): boolean;
  canRedo(): boolean;
  isTrackEditingLocked(): boolean;
  isViewVisible(view: WorkspaceView): boolean;
  getPanelEl(view: PanelView): HTMLElement;
  queryRoot<T extends Element = HTMLElement>(selector: string): T | null;

  // 統一ライフサイクル・コミット操作
  commitDocumentEdit(label: string, mutate: () => void, opts?: CommitEditOptions): void;
  pushUndoSnapshot(label: string): void;
  undo(): void;
  redo(): void;
  saveLocalDraft(): void;
  saveUiPrefs(): void;
  saveBaselineSnapshot(): void;
  clearBaselineSnapshot(): void;
  captureSimSnapshot(label: string): void;
  rewindToSnapshot(snapshotId: string): void;
  resetSimulation(): void;
  applyAction(action: DispatchAction): void;
  setBanner(msg: string, kind?: BannerKind): void;

  // UI更新・画面遷移操作
  preservePanelScrollAndFocus(panelEl: HTMLElement, renderFn: () => void): void;
  markPanelsDirty(tabs?: PanelView[]): void;
  clearPanelDirty(tab: PanelView): void;
  scheduleAfterPaint(v: PanelView, cb: () => void): void;
  refreshSelectedHighlightOnly(): void;
  syncToolStrip(): void;
  renderAll(): void;
  renderCanvas(): void;
  renderDiagramPane(): void;
  refreshDiagramSvgOnly(): void;
  renderTimetablePane(): void;
  renderDispatchPane(): void;
  renderTrackEditorPane(): void;
  scrollDiagramToTrain(trainId: string): void;
  scrollDispatchToTrain(trainId: string): void;
  openReachabilityView(fromGroupId: string | null, toGroupId?: string | null): void;
  parseWaypointRaw(raw: string): RouteWaypoint | null;
  handlePickWaypoint(wpRaw: Omit<RouteWaypoint, "id">): void;
  handleDeleteGroup(groupId: string): void;
  handleDeleteTarget(kind: "node" | "edge" | "signal", id: string): void;
  setLayoutMode(mode: LayoutMode): void;
  applyWorkflowPreset(preset: WorkflowPreset): void;
  toggleShortcutsModal(open?: boolean): void;
  toggleMapSetupModal(open?: boolean): void;
  toggleReportModal(open?: boolean): void;
  togglePlay(): void;
  cycleFpsMode(): void;
  fpsButtonLabel(): string;
  createRandomNewMap(): void;
  exportTnetFile(): Promise<void>;
  openCloudSaveModal(): void;
  openAuthDialog(): void;
}

/**
 * テキストまたはバイナリのダウンロードを共通化する。
 */
export function triggerFileDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
