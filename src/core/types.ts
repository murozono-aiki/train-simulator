export interface Point2D {
  x: number;
  y: number;
}

export type DemandCategory = "residential" | "office" | "tourism" | "hub";

export interface DemandZone {
  id: string;
  name: string;
  position: Point2D;
  radiusM: number;
  originWeight: number;
  destWeight: number;
  category: DemandCategory;
}

export interface OdPair {
  id: string;
  fromZoneId: string;
  toZoneId: string;
  passengersPerHour: number;
  targetTravelTimeSec: number;
}

export interface TownLabel {
  id: string;
  name: string;
  position: Point2D;
  kind: "cbd" | "city" | "suburb" | "port" | "resort";
  population: number;
}

export interface DemandNucleus {
  id: string;
  name: string;
  x: number;
  y: number;
  sigmaO: number;
  sigmaD: number;
  ampO: number;
  ampD: number;
  kind: TownLabel["kind"];
}

export interface DemandTerrainEdit {
  idx: number;
  deltaElev: number;
  deltaO?: number;
  deltaD?: number;
}

/**
 * マップ全体にわたって連続的に変化する 2D 需要・地形グリッド（Simutrans 的な面的分布）
 * originGrid / destGrid / elevationGrid は 0〜100 の整数配列（row-major: y * gridCols + x）
 */
export interface DemandField {
  seed: number;
  gridCols: number;
  gridRows: number;
  cellSizeM: number;
  originGrid: number[];
  destGrid: number[];
  elevationGrid: number[];
  towns: TownLabel[];
  /** パラメトリック保存・カスタム需要編集用メタデータ */
  nuclei?: DemandNucleus[];
  riverConfig?: { phase: number; xBase: number; amp: number };
  terrainStrength?: number;
  terrainEdits?: DemandTerrainEdit[];
  parametricOnly?: boolean;
}

export interface DemandMap {
  id: string;
  name: string;
  description: string;
  widthMeters: number;
  heightMeters: number;
  zones: DemandZone[];
  odPairs: OdPair[];
  targetTransportRate: number;
  targetTravelTimeRate: number;
  seed?: number;
  demandField?: DemandField;
}

export type ControlSystem = "ATS" | "ATC" | "CBTC";
export type TurnoutNumber = 8 | 10 | 12 | 16;
export type CrossoverKind = "single" | "scissors";
export type TrackNodeKind = "station" | "junction" | "depot" | "crossover" | "bumper" | "stop_marker";
export type TrackCount = number;
export type StationLayout = "1p1t" | "2p2t" | "1p2t" | "2p4t" | "3p6t";
export type EdgeRole = "mainline" | "platform" | "turnout" | "crossover" | "depot_lead" | "stabling";
export type SignalAspectCode = "R" | "YY" | "Y" | "YG" | "G";
export type SignalAspectPreset = "3-aspect" | "4-aspect" | "5-aspect" | "custom";

export interface SignalAspectConfig {
  preset: SignalAspectPreset;
  enabledAspects: SignalAspectCode[];
  /** 現示ごとの制限速度 [km/h]。null は線区最高速度まで許容、0 は停止（R） */
  speedLimitsKmh: Record<SignalAspectCode, number | null>;
}

export interface TrackSignal {
  id: string;
  name: string;
  edgeId: string;
  t: number;
  direction: "forward" | "backward";
  aspectConfig: SignalAspectConfig;
  /** 背面側からの進入（到着・入庫等）を許可するか。true の場合は地図上で両方向に矢印を描画 */
  allowBackEntry?: boolean;
  kind?: "block" | "home" | "starter" | "shunt";
}

export interface PlatformDeck {
  id: string;
  stationGroupId: string;
  servedPlatforms: number[];
  start: Point2D;
  end: Point2D;
  widthM: number;
}

export interface StationGroup {
  id: string;
  name: string;
  kind: "station" | "depot";
  position: Point2D;
  orientationRad: number;
  km: number;
  trackCount: number;
  stablingCapacity?: number;
  platformArrangement?: "island" | "side" | "none";
}

export type RouteWaypointKind = "station" | "signal" | "node" | "edge";

export interface RouteWaypoint {
  id: string;
  kind: RouteWaypointKind;
  refId: string;
  edgeT?: number;
  label: string;
}

export interface TrackNode {
  id: string;
  name: string;
  kind: TrackNodeKind;
  position: Point2D;
  tracks: number;
  hasPassingSiding: boolean;
  canTurnback: boolean;
  km: number;
  platformLayout?: StationLayout;
  platformCount?: number;
  orientationRad?: number;
  /** 車庫の最大留置編成数 */
  stablingCapacity?: number;
  /** 物理1線トポロジでの所属駅グループID */
  stationGroupId?: string;
  /** 物理1線トポロジでの所属車庫グループID */
  depotGroupId?: string;
  /** 番線番号（1始まり） */
  platformNumber?: number;
  /** 車庫留置スロット番号（1始まり） */
  stablingSlot?: number;
}

export interface TrackEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  p0: Point2D;
  p1: Point2D;
  p2: Point2D;
  p3: Point2D;
  tracks: TrackCount;
  gradePermille: number;
  controlSystem: ControlSystem;
  maxSpeedKmh: number;
  minCurveRadiusM: number;
  lengthM: number;
  blockCount: number;
  tempSlowLimitKmh?: number;
  edgeRole?: EdgeRole;
  stationGroupId?: string;
  platformNumber?: number;
  depotGroupId?: string;
  stablingSlot?: number;
  turnoutNumber?: TurnoutNumber;
}

export interface Crossover {
  id: string;
  nodeId: string;
  edgeId?: string;
  kind: CrossoverKind;
  turnoutNumber: TurnoutNumber;
  /** 片渡り時の許容移動方向（両渡りは双方許可） */
  allowedDirection?: "up-to-down" | "down-to-up";
  lockedByTrainId?: string;
  faulted?: boolean;
}

export interface TrackGraph {
  nodes: TrackNode[];
  edges: TrackEdge[];
  crossovers: Crossover[];
  signals?: TrackSignal[];
  stationGroups?: StationGroup[];
  platforms?: PlatformDeck[];
}

export type TrainClass = "local" | "rapid" | "express" | "deadhead";

export interface TrainStop {
  nodeId: string;
  arrivalSec: number;
  departureSec: number;
  pass: boolean;
  /** 通過駅で通過時刻を明示指定しているか（既定 false = 自動補間・時刻未設定） */
  passTimeSpecified?: boolean;
  platform: number;
  overtakeWait?: boolean;
  turnback?: boolean;
  /** スイッチバック（進行方向反転）を伴う停車駅。通過不可 */
  switchback?: boolean;
  /** 指定駅到着時に自動抑止する予約フラグ（運行整理） */
  holdOnArrival?: boolean;
  /** 接続待ち設定（Phase 6） */
  connectionWait?: { waitForTrainId: string; maxWaitSec: number };
  viaWaypoints?: RouteWaypoint[];
  /** 外部インポート（.oud/.oud2等）で番線未確定のため仮割当になっているフラグ */
  platformUncertain?: boolean;
  /** ユーザーが時刻を手動入力・固定したフラグ（自動補完時の上書き保護用） */
  manuallyPinned?: boolean;
}

export interface TrainClassStationRule {
  /** true = 停車, false = 通過（始発・終着駅は常に停車扱い） */
  stop: boolean;
  /** 下り（outbound）任意到着番線（1始まり、未指定時は自動最適） */
  outboundPlatform?: number;
  /** 上り（inbound）任意到着番線（1始まり、未指定時は自動最適） */
  inboundPlatform?: number;
}

export interface TrainClassPreset {
  trainClass: TrainClass;
  /** stationGroupId -> 停車・到着番線設定 */
  stationRules: Record<string, TrainClassStationRule>;
}

export interface TrainSchedule {
  id: string;
  number: string;
  name: string;
  trainClass: TrainClass;
  direction: "outbound" | "inbound";
  cars: number;
  capacity: number;
  originDepotNodeId?: string;
  returnDepotNodeId?: string;
  /** 車両編成ID（車庫留置・回送管理用） */
  trainsetId?: string;
  /** 回送列車フラグ（需要輸送のカウント対象外） */
  isDeadhead?: boolean;
  stops: TrainStop[];
  /** 支線・環状線等の経路を一意に定めるための経由地リスト */
  waypoints?: RouteWaypoint[];
  /** ダイヤ作成時に明示する予備編成 */
  isSpare?: boolean;
  /** 編成の終日運用番号（例: "01運用", "11運用", "21運用"） */
  dutyNumber?: string;
  /** 同一編成内での運用順序（1始まり） */
  dutyOrder?: number;
  /** パターンダイヤ展開由来のグループ識別子（一括修正・削除用） */
  patternGroupId?: string;
}

/**
 * 車両編成（物理的な車両の独立エンティティ）。
 * 列車ダイヤ（スジ: TrainSchedule）と分離管理し、assignedTrainIds で担当スジを割り当てる。
 */
export interface TrainsetSpec {
  id: string;
  name: string;
  dutyNumber: string;
  cars: number;
  capacity: number;
  homeNodeId: string;
  assignedTrainIds: string[];
}

export interface Timetable {
  startSec: number;
  endSec: number;
  trains: TrainSchedule[];
  /** 独立管理する車両編成リスト（未定義時は後方互換のため trains から導出） */
  trainsets?: TrainsetSpec[];
  /** 列車種別ごとの停車駅・任意到着番線プリセット */
  classPresets?: Partial<Record<TrainClass, TrainClassPreset>>;
}

export type IncidentType =
  | "PASSENGER_SURGE"
  | "VEHICLE_FAULT"
  | "EMERGENCY_STOP"
  | "SIGNAL_POINT_FAULT"
  | "LINE_SUSPENSION";

export interface Incident {
  id: string;
  type: IncidentType;
  title: string;
  description: string;
  startedAtSec: number;
  estimatedClearAtSec: number;
  resolved: boolean;
  targetNodeId?: string;
  targetEdgeId?: string;
  affectedEdgeIds?: string[];
  affectedZone?: {
    center: Point2D;
    radiusM: number;
    label?: string;
  };
  targetTrainId?: string;
  targetCrossoverId?: string;
  slowLimitKmh?: number;
  requiresManualConfirm?: boolean;
  /** 非常停止ボタン等で「安全確認・抑止解除」が可能になる時刻（秒） */
  confirmAvailableAtSec?: number;
}

export type TurnbackAssignmentOption =
  | { mode: "none" }
  | {
      mode: "takeover";
      /** 引き継ぐ既存列車ID（本来別編成が担当予定だった列車） */
      targetTrainId: string;
      /** 出発番線を到着番線へ自動変更するか（既定 true） */
      overrideDeparturePlatform?: boolean;
    }
  | {
      mode: "create_new";
      /** 折返し後の終着駅ノードID */
      destinationNodeId: string;
      /** 折返し列車の発車時刻 [秒] */
      departureSec: number;
      /** 折返し列車の種別（省略時は元列車と同じ） */
      trainClass?: TrainClass;
      /** 任意列車番号（省略時は臨時番号を自動採番） */
      number?: string;
    };

export type ManualDriveMode = "auto" | "manual_route" | "non_block";

export type ManualOperationScope = "train" | "until_turnback" | "next_station" | "timed";

export type DispatchAction =
  | { type: "HOLD_TRAIN"; trainId: string; reason?: string }
  | { type: "RELEASE_HOLD"; trainId: string }
  | { type: "HOLD_AT_STATION"; trainId: string; stopIndex: number; reason?: string }
  | { type: "CANCEL_HOLD_AT_STATION"; trainId: string; stopIndex: number }
  | { type: "CHANGE_PASSING_STATION"; trainId: string; stationNodeId: string }
  | { type: "REORDER_TRAINS"; stationNodeId: string; leadTrainId: string; yieldTrainId: string }
  | {
      type: "SHORT_TURN";
      trainId: string;
      turnbackNodeId: string;
      stopIndex?: number;
      /** 停止目標を経由して折り返す場合の停止目標ノードID */
      stopMarkerNodeId?: string;
      assignment?: TurnbackAssignmentOption;
    }
  | {
      type: "ASSIGN_TURNBACK_DUTY";
      trainId: string;
      assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }>;
    }
  | { type: "CANCEL_TRAIN"; trainId: string }
  | { type: "SWAP_VEHICLE"; trainId: string }
  | { type: "CONFIRM_SAFETY_CLEAR"; incidentId?: string }
  | { type: "EXTRA_STOP"; trainId: string; stopIndex: number; dwellSec?: number }
  | { type: "SKIP_STOP"; trainId: string; stopIndex: number }
  | { type: "DELAY_DEPARTURE"; trainId: string; stopIndex: number; delaySec: number }
  | { type: "CHANGE_PLATFORM_LIVE"; trainId: string; stopIndex: number; platform: number }
  | {
      type: "SET_TRAIN_MANUAL_DRIVE_MODE";
      trainId: string;
      mode: ManualDriveMode;
      scope?: ManualOperationScope;
      durationSec?: number;
      reason?: string;
      confirmed?: boolean;
    }
  | { type: "CLEAR_ALL_NON_BLOCK" }
  | { type: "REVERT_ALL_MANUAL_TO_AUTO" }
  | { type: "TOGGLE_MANUAL_MODE"; trainId: string; enabled: boolean }
  | { type: "MANUAL_REVERSE_DIRECTION"; trainId: string }
  | { type: "MANUAL_DRIVE_COMMAND"; trainId: string; command: "proceed" | "stop" }
  | { type: "TOGGLE_SIGNAL_OVERRIDE"; trainId: string; enabled: boolean }
  | { type: "TOGGLE_MANUAL_AUTO_DOCK"; trainId: string; enabled: boolean }
  | { type: "MANUAL_PASSENGER_SERVICE"; trainId: string; action: "open" | "close" }
  | { type: "PARK_MANUAL_TRAIN"; trainId: string }
  | { type: "START_MANUAL_FOR_PARKED_TRAINSET"; trainsetId: string }
  | {
      type: "ASSIGN_PARKED_TRAINSET_DUTY";
      trainsetId: string;
      assignment: Exclude<TurnbackAssignmentOption, { mode: "none" }>;
    }
  | { type: "SET_MANUAL_SIGNAL"; signalId: string; mode: "auto" | "R" | "YY" | "G" }
  | { type: "SET_MANUAL_SWITCH"; nodeId: string; targetEdgeId: string | null };

export type TrainRuntimeStatus =
  | "scheduled"
  | "running"
  | "stopped"
  | "held"
  | "faulted"
  | "turning"
  | "cancelled"
  | "returned";

export interface TrainActualPoint {
  timeSec: number;
  km: number;
  nodeId?: string;
}

export interface TrainRuntimeState {
  trainId: string;
  number: string;
  trainClass: TrainClass;
  direction: "outbound" | "inbound";
  cars: number;
  trainsetId?: string;
  isDeadhead?: boolean;
  originDepotNodeId?: string;
  returnDepotNodeId?: string;
  status: TrainRuntimeStatus;
  edgeId: string | null;
  edgeReversed: boolean;
  edgeT: number;
  distanceOnEdgeM: number;
  km: number;
  speedKmh: number;
  targetSpeedKmh: number;
  delaySec: number;
  currentStopIndex: number;
  arrivedAtSec?: number;
  dwellRemainingSec: number;
  pacingActive: boolean;
  heldByUser: boolean;
  /** 手動運転整理（先発指示・抑止解除）により、この時刻まで自動追抜き待ちを無効化する */
  autoOvertakeBypassUntilSec?: number;
  faulted: boolean;
  cancelled: boolean;
  shortTurnNodeId?: string;
  effectiveStops: TrainStop[];
  /** 運行した区間履歴（スジ図実績線用） */
  actualTrail: TrainActualPoint[];
  /** 制御方式由来の現在の許容上限速度 */
  signalLimitKmh: number;
  /** 速度制限の主要因 */
  limitReason: string;
  /** 進行方向の前方座標（描画用） */
  /** 時間帯需要・間隔・編成定員から算出した推定混雑率（%） */
  congestionPct?: number;
  position: Point2D;
  headingRad: number;
  passengers: number;
  /** 複数エッジにまたがる区間ごとの解決済み経路 */
  legPaths?: Array<Array<{ edgeId: string; reversed: boolean; fromNodeId: string; toNodeId: string; stopAtProgressM?: number }>>;
  /** 現在区間経路内のエッジインデックス */
  currentLegStepIndex?: number;
  /** 後続車両の跨ぎ描画用に直近通過エッジ履歴を保持（先頭が直前） */
  traveledEdges?: Array<{ edgeId: string; reversed: boolean; lengthM: number }>;
  /** 現在の制御対象信号現示 */
  activeSignalAspect?: SignalAspectCode;
  /** 出発・始発から進行方向信号を通過済みか（未設置の対向分岐進入ガード用） */
  passedSignalSinceStation?: boolean;
  /** 通過時にラッチした直近信号の制限速度 [km/h] と現示（次信号通過・停車まで保持） */
  lastPassedSignalSpeedKmh?: number;
  lastPassedSignalAspect?: SignalAspectCode;
  /** 編成の終日運用番号 */
  dutyNumber?: string;
  /** 同一編成チェーンの前列車・次列車ID（ワープ防止・折返し連続性管理） */
  previousTrainId?: string;
  nextTrainId?: string;
  /** 停車中に要求される動的必要停車時分 [秒]（時間帯需要・間隔拡大バンチング・支障反映） */
  requiredDwellSec?: number;
  dwellDelayReason?: "normal" | "rush" | "bunching" | "surge";
  /** 終着駅での物理ホーム停車位置（次列車の無ワープ折返し出発に引継ぎ） */
  arrivedPlatformEdgeId?: string;
  arrivedPlatformReversed?: boolean;
  arrivedPlatformProgM?: number;
  /** 手動特殊運転モード（退行運転・無閉塞運転・手動進路制御） */
  manualMode?: boolean;
  /** 退行運転（逆走）フラグ。true 時は自動で 25km/h 速度制限を強制適用 */
  manualReverse?: boolean;
  /** 信号無視（無閉塞・代用閉塞）許可フラグ。true 時は自動で 25km/h 速度制限を強制適用 */
  manualSignalOverride?: boolean;
  /** 手動運転時の発車／停止指令 */
  manualCommand?: "stop" | "proceed";
  /** 退行運転・手動運転で駅ホームまたは車庫へ帰着停車した物理ノードID */
  manualArrivedNodeId?: string;
  /** 列車番号未割当の留置・待機編成から手動運転へ起動した入換・臨時編成か */
  isUnassignedConsist?: boolean;
  /** 充当編成が山切り・振替等で切り離され、別編成の充当待ち状態か（物理編成なしのため単独出庫・留置描画しない） */
  awaitingTrainset?: boolean;
  /** 手動運転時に次の駅ホーム進入で自動減速停車するか（客扱い・運用割当向け） */
  manualAutoDockNextStation?: boolean;
  /** 手動運転中の駅客扱い（ドア開閉）状態 */
  manualDoorState?: "closed" | "open";
  /** 手動客扱いの自動ドア閉予定時刻 [秒] */
  manualDoorCloseAtSec?: number;
  /** 手動客扱いを最後に実施した駅ホームノードID */
  manualLastServedNodeId?: string;
  /** 特定列車の手動操作モード（AUTO / 手動進路 / 無閉塞運転） */
  manualDriveMode?: ManualDriveMode;
  /** 手動操作の有効スコープ（列車全体 / 次の折返しまで / 次駅到着まで / 時限指定） */
  manualScope?: ManualOperationScope;
  /** 時限手動／無閉塞モードの自動失効時刻 [秒] */
  manualOverrideUntilSec?: number;
  /** 手動モード適用の理由（監査タイムライン用） */
  manualOverrideReason?: string;
}

export interface DepotRuntimeState {
  depotNodeId: string;
  capacity: number;
  stabledTrainsetIds: string[];
  overflow: boolean;
}

export interface ParkedTrainset {
  trainsetId: string;
  nodeId: string;
  cars: number;
  trainClass: TrainClass;
  depotGroupId?: string;
  stablingSlot?: number;
  /** 駅待機・滞泊時の先頭向き（+1: 東向き/順方向, -1: 西向き/逆方向） */
  facingSign?: 1 | -1;
  /** 駅到着時に停車したホーム端（facingSign !== arrivedEndSign なら折返し向き反転済み） */
  arrivedEndSign?: 1 | -1;
}

export interface BlockOccupancy {
  blockId: string;
  edgeId: string;
  blockIndex: number;
  direction:
    | "outbound"
    | "inbound"
    | "both"
    | "express-outbound"
    | "express-inbound"
    | "local-outbound"
    | "local-inbound";
  occupiedByTrainId: string | null;
  aspectKmh: number;
}

export interface NetworkConflict {
  id: string;
  severity: "warning" | "fatal";
  kind:
    | "single_track_collision"
    | "platform_conflict"
    | "circular_deadlock"
    | "curve_radius"
    | "depot_capacity"
    | "route_unreachable"
    | "route_ambiguous"
    | "depot_slot_overlap"
    | "trainset_warp"
    | "fleet_balance_mismatch"
    | "crossing_collision";
  message: string;
  nodeIds: string[];
  edgeIds: string[];
  trainIds: string[];
}

export interface TimetableEvaluation {
  transportAchievementRate: number;
  travelTimeAchievementRate: number;
  servedOdPairs: number;
  totalOdPairs: number;
  conflicts: NetworkConflict[];
  isPhase1Complete: boolean;
  odDetails: Array<{
    odId: string;
    fromZoneName: string;
    toZoneName: string;
    demandPph: number;
    capacityPph: number;
    targetTravelTimeSec: number;
    bestTravelTimeSec: number | null;
    transportRatio: number;
    travelTimeMet: boolean;
  }>;
}

export interface SimulationKpi {
  onTimeRate: number;
  avgDelaySec: number;
  maxDelaySec: number;
  activeTrainCount: number;
  completedTrainCount: number;
  cancelledTrainCount: number;
  transportAchievementRate: number;
  travelTimeAchievementRate: number;
  activeIncidentCount: number;
  totalIncidentsTriggered: number;
}

export interface SimulationLogEntry {
  timeSec: number;
  level: "info" | "warn" | "ok";
  message: string;
}

export interface SimulationState {
  timeSec: number;
  /** 駅グループ・方向ごとの直前営業列車発車時刻 [秒]（間隔拡大・乗降集中計算用） */
  lastStationDepartureSec?: Record<string, number>;
  demandMap: DemandMap;
  timetable: Timetable;
  trains: TrainRuntimeState[];
  depots: DepotRuntimeState[];
  parkedTrainsets?: ParkedTrainset[];
  blocks: BlockOccupancy[];
  signalAspects?: Record<string, { aspect: SignalAspectCode; speedLimitKmh: number; clearBlocks: number }>;
  incidents: Incident[];
  kpi: SimulationKpi;
  phase2Complete: boolean;
  phase2Reason: "recovered" | "all_returned" | null;
  recoveryHoldSec: number;
  nextIncidentSeq: number;
  logs: SimulationLogEntry[];
  /** 接続待ち成功/打切り集計（Phase 6） */
  connectionStats?: { met: number; missed: number };
  /** 手動信号機現示オーバーライド（signalId -> "R" | "YY" | "G"） */
  manualSignalOverrides?: Record<string, "R" | "YY" | "G">;
  /** 手動分岐器開通方向オーバーライド（junctionNodeId -> targetEdgeId） */
  manualSwitchOverrides?: Record<string, string>;
  /** トラブル再現用シード（Phase 6） */
  incidentSeed?: number;
  /** 単調増加の乱数ステート（決定論的シミュレーション） */
  rngState: number;
}

export interface TnetDocument {
  format: "tnet";
  version: 1;
  savedAt: string;
  name: string;
  demandMap: DemandMap;
  trackGraph: TrackGraph;
  timetable: Timetable;
}

export interface TnetSummary {
  stationCount: number;
  edgeCount: number;
  crossoverCount: number;
  trainCount: number;
  totalLengthKm: number;
  scenarioName: string;
}

/** パターンダイヤ作成ルール */
export interface PatternTimetableRule {
  id: string;
  name: string;
  trainClass: TrainClass;
  startNodeId: string;
  endNodeId: string;
  waypoints?: RouteWaypoint[];
  firstDepSec: number;
  lastDepSec: number;
  headwaySec: number;
  roundTrip?: boolean;
  turnbackDwellSec?: number;
}

/** ダイヤ編集中のリアルタイム診断結果（編集は阻害しない） */
export type TimetableDiagnosticKind =
  | "headway"
  | "platform"
  | "turnback"
  | "physics_speed"
  | "duty_continuity"
  | "uncertain_platform";

export interface TimetableDiagnostic {
  id: string;
  kind: TimetableDiagnosticKind;
  severity: "warn" | "error";
  trainIds: string[];
  stationGroupId?: string;
  message: string;
}

export interface StationTimetableEntry {
  trainId: string;
  number: string;
  trainClass: TrainClass;
  direction: "outbound" | "inbound";
  departureSec: number;
  hour: number;
  minute: number;
  second: number;
  destinationName: string;
  platform: number;
  isDeadhead: boolean;
}

export interface StationTimetableView {
  stationGroupId: string;
  stationName: string;
  outboundByHour: Record<number, StationTimetableEntry[]>;
  inboundByHour: Record<number, StationTimetableEntry[]>;
  allEntries: StationTimetableEntry[];
}

export interface TrainLegMargin {
  fromStopIndex: number;
  toStopIndex: number;
  scheduledSec: number;
  basePhysicsSec: number;
  marginSec: number;
  marginPct: number;
}

/** スジ図上の待避・緩急接続候補 */
export interface OvertakeConnectionCandidate {
  id: string;
  slowTrainId: string;
  fastTrainId: string;
  slowNumber: string;
  fastNumber: string;
  slowClass: TrainClass;
  fastClass: TrainClass;
  direction: "outbound" | "inbound";
  /** 接近・交差が発生する区間の直前駅グループID */
  precedeStationGroupId: string;
  precedeStationName: string;
  /** 接近・交差が発生する区間の次駅グループID */
  nextStationGroupId: string;
  nextStationName: string;
  /** スジ図上の代表時刻（秒） */
  timeSec: number;
  /** 交差または追い上げ接近 */
  kind: "overtake" | "connection";
  canOvertakeAtPrecede: boolean;
  canConnectAtNext: boolean;
}

/** ダイヤ案比較（Before / After スナップショット）用メトリクス */
export interface TimetableComparisonMetrics {
  trainCount: number;
  assignedTrainsetCount: number;
  unassignedTrainCount: number;
  maxSimultaneousTrains: number;
  requiredFleetCount: number;
  warnings: {
    total: number;
    headway: number;
    platform: number;
    turnback: number;
    physics: number;
    dutyContinuity: number;
    uncertainPlatform: number;
  };
  travelTimeAchieveRate: number;
  transportAchieveRate: number;
  missingOutboundDepotIds: string[];
  missingInboundDepotIds: string[];
}
