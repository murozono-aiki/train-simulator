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
}

export type ControlSystem = "ATS" | "ATC" | "CBTC";
export type TurnoutNumber = 8 | 10 | 12 | 16;
export type CrossoverKind = "single" | "scissors";
export type TrackNodeKind = "station" | "junction" | "depot" | "crossover";

export interface TrackNode {
  id: string;
  name: string;
  kind: TrackNodeKind;
  position: Point2D;
  tracks: number;
  hasPassingSiding: boolean;
  canTurnback: boolean;
  km: number;
}

export interface TrackEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  p0: Point2D;
  p1: Point2D;
  p2: Point2D;
  p3: Point2D;
  tracks: 1 | 2;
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

export type TrainClass = "local" | "rapid" | "express";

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
  stops: TrainStop[];
  /** ダイヤ作成時に明示する回送/予備運用 */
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
  status: TrainRuntimeStatus;
  edgeId: string | null;
  edgeT: number;
  distanceOnEdgeM: number;
  km: number;
  speedKmh: number;
  targetSpeedKmh: number;
  delaySec: number;
  currentStopIndex: number;
  dwellRemainingSec: number;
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

export interface BlockOccupancy {
  blockId: string;
  edgeId: string;
  blockIndex: number;
  direction: "outbound" | "inbound" | "both";
  occupiedByTrainId: string | null;
  aspectKmh: number;
}

export interface NetworkConflict {
  id: string;
  severity: "warning" | "fatal";
  kind: "single_track_collision" | "platform_conflict" | "circular_deadlock" | "curve_radius";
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
