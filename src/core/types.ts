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
export type TrackNodeKind = "station" | "junction" | "depot" | "crossover";
export type TrackCount = 1 | 2 | 4;
export type StationLayout = "1p1t" | "2p2t" | "1p2t" | "2p4t" | "3p6t";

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
}

export type TrainClass = "local" | "rapid" | "express" | "deadhead";

export interface TrainStop {
  nodeId: string;
  arrivalSec: number;
  departureSec: number;
  pass: boolean;
  platform: number;
  overtakeWait?: boolean;
  turnback?: boolean;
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
  /** ダイヤ作成時に明示する予備編成 */
  isSpare?: boolean;
}

export interface Timetable {
  startSec: number;
  endSec: number;
  trains: TrainSchedule[];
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
  targetTrainId?: string;
  targetCrossoverId?: string;
  slowLimitKmh?: number;
  requiresManualConfirm?: boolean;
}

export type DispatchAction =
  | { type: "HOLD_TRAIN"; trainId: string; reason?: string }
  | { type: "RELEASE_HOLD"; trainId: string }
  | { type: "CHANGE_PASSING_STATION"; trainId: string; stationNodeId: string }
  | { type: "REORDER_TRAINS"; stationNodeId: string; leadTrainId: string; yieldTrainId: string }
  | { type: "SHORT_TURN"; trainId: string; turnbackNodeId: string }
  | { type: "CANCEL_TRAIN"; trainId: string }
  | { type: "SWAP_VEHICLE"; trainId: string }
  | { type: "CONFIRM_SAFETY_CLEAR"; incidentId?: string };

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
  position: Point2D;
  headingRad: number;
  passengers: number;
}

export interface DepotRuntimeState {
  depotNodeId: string;
  capacity: number;
  stabledTrainsetIds: string[];
  overflow: boolean;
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
    | "depot_capacity";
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
  demandMap: DemandMap;
  timetable: Timetable;
  trains: TrainRuntimeState[];
  depots: DepotRuntimeState[];
  blocks: BlockOccupancy[];
  incidents: Incident[];
  kpi: SimulationKpi;
  phase2Complete: boolean;
  phase2Reason: "recovered" | "all_returned" | null;
  recoveryHoldSec: number;
  nextIncidentSeq: number;
  logs: SimulationLogEntry[];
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
