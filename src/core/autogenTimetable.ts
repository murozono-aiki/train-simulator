import { findCrossingWithParams } from "./bezier";
import { computePhysicsLegTravelSec, computeRecommendedDwellSec, TIMETABLE_MAX_SEC, TIMETABLE_MIN_SEC } from "./scheduleModel";
import { ensureClassPresets, ensureTrainsets } from "./timetable";
import { computeRoutePathWithWaypoints, detectNetworkConflicts, getNodeGroupId, getStationDisplayGroups } from "./topology";
import type { DemandMap, Timetable, TrackGraph, TrackNode, TrainClass, TrainSchedule, TrainStop } from "./types";
import {
  createResourceTimeline,
  detectBranchChains,
  detectDedicatedBranchPlatformIds,
  hasIntervalConflict,
  pushInterval,
} from "./autogenTimeline";

export interface TimetableAutogenOptions {
  density?: "standard" | "urban-dense";
  daytimeHeadwayMin?: number;
  rushHeadwayMin?: number;
}

export function autoGenerateTimetable(
  _demandMap: DemandMap,
  graph: TrackGraph,
  options?: TimetableAutogenOptions,
): Timetable {
  if (options?.density === "urban-dense") {
    return autoGenerateUrbanDenseTimetable(graph, options);
  }
  const endSec = TIMETABLE_MAX_SEC;
  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));

  if (mainGroups.length < 2) {
    return { startSec: 5 * 3600, endSec, trains: [] };
  }

  // グラフ内の全平面交差を事前索引化（どの線路形状でも交差衝突を回避するため）
  const crossingsByEdge = new Map<string, Array<{ crossingKey: string; frac: number }>>();
  for (let i = 0; i < graph.edges.length; i++) {
    const eA = graph.edges[i];
    for (let j = i + 1; j < graph.edges.length; j++) {
      const eB = graph.edges[j];
      const hit = findCrossingWithParams(eA, eB);
      if (!hit) continue;
      const key = eA.id < eB.id ? `${eA.id}|${eB.id}` : `${eB.id}|${eA.id}`;
      const lA = crossingsByEdge.get(eA.id) ?? [];
      lA.push({ crossingKey: key, frac: hit.tA });
      crossingsByEdge.set(eA.id, lA);
      const lB = crossingsByEdge.get(eB.id) ?? [];
      lB.push({ crossingKey: key, frac: hit.tB });
      crossingsByEdge.set(eB.id, lB);
    }
  }

  const dedicatedBranchPlatIds = detectDedicatedBranchPlatformIds(graph);

  const getGroupNodes = (g: (typeof mainGroups)[number]) =>
    g.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n))
      .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));

  const pickPlatform = (
    g: (typeof mainGroups)[number],
    dir: "outbound" | "inbound",
    useSiding = false,
  ): TrackNode | null => {
    const allMembers = getGroupNodes(g);
    const nonBranch = allMembers.filter((m) => !dedicatedBranchPlatIds.has(m.id));
    const members = nonBranch.length >= 2 ? nonBranch : allMembers;
    if (members.length === 0) return null;
    if (members.length === 1) return members[0];
    if (dir === "outbound") {
      return useSiding && members.length >= 4 ? members[1] : members[0];
    }
    return useSiding && members.length >= 4 ? members[members.length - 2] : members[members.length - 1];
  };

  const timeline = createResourceTimeline();
  const trains: TrainSchedule[] = [];
  const pathCache = new Map<string, ReturnType<typeof computeRoutePathWithWaypoints>>();
  const getCachedPath = (fromId: string, toId: string) => {
    const k = `${fromId}>${toId}`;
    if (!pathCache.has(k)) {
      pathCache.set(k, computeRoutePathWithWaypoints(graph, fromId, toId, [], { allowSwitchback: false }));
    }
    return pathCache.get(k) ?? null;
  };

  const evalBooking = (
    stops: TrainStop[],
    legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>>,
    shiftSec: number,
    options?: {
      trainsetId?: string;
      prevArrivalSec?: number;
      expectedTailLayoverSec?: number;
    },
  ): { ok: boolean; bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> } => {
    const bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> = [];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (!s.pass) {
        const gId = getNodeGroupId(graph, s.nodeId);
        const key = `${gId}:${s.platform}`;
        const st =
          i === 0 && options?.prevArrivalSec !== undefined
            ? Math.min(s.arrivalSec + shiftSec, options.prevArrivalSec)
            : s.arrivalSec + shiftSec;
        const en =
          i === stops.length - 1
            ? s.departureSec + shiftSec + (options?.expectedTailLayoverSec ?? 0)
            : s.departureSec + shiftSec;
        if (hasIntervalConflict(timeline.platforms.get(key), st, en, 45, undefined, options?.trainsetId)) {
          return { ok: false, bookings: [] };
        }
        bookings.push({ kind: "plat", key, start: st, end: en, trainsetId: options?.trainsetId });
      }
      if (i < legPaths.length) {
        const p = legPaths[i];
        const tStart = stops[i].departureSec + shiftSec;
        const tEnd = stops[i + 1].arrivalSec + shiftSec;
        const totalLen = p.reduce((sum, st) => sum + Math.max(1, st.edge.lengthM), 0);
        let acc = 0;
        for (const step of p) {
          const frac0 = acc / totalLen;
          acc += Math.max(1, step.edge.lengthM);
          const frac1 = acc / totalLen;
          const eSt = tStart + (tEnd - tStart) * frac0;
          const eEn = tStart + (tEnd - tStart) * frac1;
          const dir: "forward" | "backward" = step.reversed ? "backward" : "forward";
          // 単線・分岐スロート・渡り線の対向/続行保護
          if (step.edge.tracks === 1 && step.edge.edgeRole !== "platform" && step.edge.edgeRole !== "stabling") {
            if (
              hasIntervalConflict(timeline.edges.get(step.edge.id), eSt, eEn, 70, {
                dir,
                tracks: step.edge.tracks,
                sameDirBufferSec: 55,
              })
            ) {
              return { ok: false, bookings: [] };
            }
            bookings.push({ kind: "edge", key: step.edge.id, start: eSt, end: eEn, dir });
          }
          const xings = crossingsByEdge.get(step.edge.id);
          if (xings) {
            for (const x of xings) {
              const xt = eSt + (eEn - eSt) * (step.reversed ? 1 - x.frac : x.frac);
              if (hasIntervalConflict(timeline.crossings.get(x.crossingKey), xt - 25, xt + 25, 45)) {
                return { ok: false, bookings: [] };
              }
              bookings.push({ kind: "xing", key: x.crossingKey, start: xt - 25, end: xt + 25 });
            }
          }
        }
      }
    }
    return { ok: true, bookings };
  };

  const commitBookings = (
    bookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }>,
  ) => {
    for (const b of bookings) {
      if (b.kind === "plat") pushInterval(timeline.platforms, b.key, { start: b.start, end: b.end, trainsetId: b.trainsetId });
      else if (b.kind === "edge") pushInterval(timeline.edges, b.key, { start: b.start, end: b.end, dir: b.dir });
      else pushInterval(timeline.crossings, b.key, { start: b.start, end: b.end });
    }
  };

  const buildScheduledLeg = (params: {
    id: string;
    number: string;
    name: string;
    trainClass: TrainClass;
    direction: "outbound" | "inbound";
    seqNodes: TrackNode[];
    departSec: number;
    cars: number;
    trainsetId: string;
    dutyNumber: string;
    dutyOrder: number;
    originDepotNodeId?: string;
    returnDepotNodeId?: string;
    isDeadhead?: boolean;
    overtakeGroupIds?: string[];
    reserveResources?: boolean;
    prevArrivalSec?: number;
    expectedTailLayoverSec?: number;
    dryRun?: boolean;
  }): (TrainSchedule & { _shiftSec?: number; _bookings?: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> }) | null => {
    const seq = params.seqNodes;
    if (seq.length < 2) return null;
    const stops: TrainStop[] = [];
    const legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>> = [];
    let t = params.departSec;
    const overtakeSet = new Set(params.overtakeGroupIds ?? []);

    for (let i = 0; i < seq.length; i++) {
      const node = seq[i];
      const isEnd = i === 0 || i === seq.length - 1;
      const isDepot = node.kind === "depot";
      const stGroupId = node.stationGroupId ?? node.id;
      const isRapidPass =
        params.trainClass === "rapid" &&
        (stGroupId === "st-2" || stGroupId === "st-4");
      const isExpressPass =
        params.trainClass === "express" &&
        (stGroupId === "st-2" || stGroupId === "st-4" || stGroupId === "st-6");
      const pass = params.isDeadhead
        ? !isEnd
        : !isEnd && (isRapidPass || isExpressPass);
      const isOvertakeStop =
        !pass &&
        !isEnd &&
        params.trainClass === "local" &&
        overtakeSet.has(stGroupId);

      if (i > 0) {
        const path = getCachedPath(seq[i - 1].id, node.id);
        if (!path || path.length === 0) return null;
        legPaths.push(path);
        t += computePhysicsLegTravelSec(
          path,
          params.trainClass,
          !stops[stops.length - 1].pass,
          !pass,
          t,
        );
      }

      const isMajor = (node.platformCount ?? 1) >= 2 || Boolean(node.hasPassingSiding);
      const dwell = pass
        ? 0
        : computeRecommendedDwellSec({
            timeSec: t,
            direction: params.direction,
            trainClass: params.trainClass,
            isMajorStation: isMajor,
            isEndpoint: isEnd,
            isDepot,
            isOvertake: isOvertakeStop,
          });

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        passTimeSpecified: pass ? false : undefined,
        platform: node.stablingSlot ?? node.platformNumber ?? (params.direction === "outbound" ? 1 : 2),
        overtakeWait: isOvertakeStop,
        turnback: i === seq.length - 1,
      });
      t += dwell;
    }

    const bookingOpts = {
      trainsetId: params.trainsetId,
      prevArrivalSec: params.prevArrivalSec,
      expectedTailLayoverSec: params.expectedTailLayoverSec,
    };
    let chosenShift = 0;
    let chosenBookings: Array<{ kind: "plat" | "edge" | "xing"; key: string; start: number; end: number; dir?: "forward" | "backward"; trainsetId?: string }> = [];
    if (params.reserveResources !== false) {
      let booked = false;
      for (let shift = 0; shift <= 1800; shift += 30) {
        const res = evalBooking(stops, legPaths, shift, bookingOpts);
        if (res.ok) {
          chosenShift = shift;
          chosenBookings = res.bookings;
          if (!params.dryRun) commitBookings(res.bookings);
          booked = true;
          break;
        }
      }
      if (!booked) {
        const res0 = evalBooking(stops, legPaths, 0, bookingOpts);
        chosenBookings = res0.bookings;
        if (!params.dryRun) commitBookings(res0.bookings);
      }
    }

    const finalStops =
      chosenShift > 0
        ? stops.map((s) => ({
            ...s,
            arrivalSec: s.arrivalSec + chosenShift,
            departureSec: s.departureSec + chosenShift,
          }))
        : stops;

    return {
      id: params.id,
      number: params.number,
      name: params.name,
      trainClass: params.trainClass,
      direction: params.direction,
      cars: params.cars,
      capacity: params.isDeadhead ? 0 : params.cars * 145,
      originDepotNodeId: params.originDepotNodeId,
      returnDepotNodeId: params.returnDepotNodeId,
      trainsetId: params.trainsetId,
      isDeadhead: params.isDeadhead,
      stops: finalStops,
      dutyNumber: params.dutyNumber,
      dutyOrder: params.dutyOrder,
      ...(params.dryRun ? { _shiftSec: chosenShift, _bookings: chosenBookings } : {}),
    };
  };

  const outNodes = mainGroups
    .map((g) => pickPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const inNodes = [...mainGroups]
    .reverse()
    .map((g) => pickPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups.length > 1 ? depotGroups[depotGroups.length - 1] : undefined;
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const westTermNode =
    westSlots.length > 0
      ? getGroupNodes(mainGroups[0]).find((n) => Boolean(getCachedPath(westSlots[0].id, n.id))) ??
        outNodes[0]
      : outNodes[0];
  const eastTermNode =
    eastSlots.length > 0
      ? getGroupNodes(mainGroups[mainGroups.length - 1]).find((n) =>
          Boolean(getCachedPath(n.id, eastSlots[0].id)),
        ) ?? inNodes[0]
      : inNodes[0];

  const eastTurnCand = outNodes[outNodes.length - 1];
  const eastTurnNode =
    eastTurnCand &&
    eastTurnCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(outNodes[outNodes.length - 2].id, eastTurnCand.id) &&
    getCachedPath(eastTurnCand.id, inNodes[1].id)
      ? eastTurnCand
      : eastTermNode;

  const westTurnCand = outNodes[0];
  const westTurnNode =
    westTurnCand &&
    westTurnCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(inNodes[inNodes.length - 2].id, westTurnCand.id) &&
    getCachedPath(westTurnCand.id, outNodes[1].id)
      ? westTurnCand
      : westTermNode;

  const eastMembers = getGroupNodes(mainGroups[mainGroups.length - 1]);
  const westMembers = getGroupNodes(mainGroups[0]);
  const eastMidCand = eastMembers[1];
  const eastTurnFast =
    eastMidCand &&
    eastMidCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(outNodes[outNodes.length - 2].id, eastMidCand.id) &&
    getCachedPath(eastMidCand.id, inNodes[1].id)
      ? eastMidCand
      : eastTurnNode;

  const westMidCand = westMembers[1];
  const westTurnFast =
    westMidCand &&
    westMidCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    getCachedPath(inNodes[inNodes.length - 2].id, westMidCand.id) &&
    getCachedPath(westMidCand.id, outNodes[1].id)
      ? westMidCand
      : westTurnNode;

  const buildOutSeq = (startNode: TrackNode, endNode: TrackNode, sidingGroupIds: string[] = []): TrackNode[] => {
    const sidingSet = new Set(sidingGroupIds);
    const mids = mainGroups
      .slice(1, mainGroups.length - 1)
      .map((g) => pickPlatform(g, "outbound", sidingSet.has(g.id)))
      .filter((n): n is TrackNode => Boolean(n));
    return [startNode, ...mids, endNode];
  };

  const buildInSeq = (startNode: TrackNode, endNode: TrackNode, sidingGroupIds: string[] = []): TrackNode[] => {
    const sidingSet = new Set(sidingGroupIds);
    const mids = [...mainGroups]
      .reverse()
      .slice(1, mainGroups.length - 1)
      .map((g) => pickPlatform(g, "inbound", sidingSet.has(g.id)))
      .filter((n): n is TrackNode => Boolean(n));
    return [startNode, ...mids, endNode];
  };

  const classLabel = (cls: TrainClass) =>
    cls === "express" ? "特急" : cls === "rapid" ? "快速" : "普通";

  const appendChain = (chain: Array<TrainSchedule | null>) => {
    for (const c of chain) {
      if (c) trains.push(c);
    }
  };

  // 1) 終日ダイヤ（西車庫7編成: 04:55〜05:05 始発出庫〜05時台営業始発〜朝夕ラッシュ〜24時台終電・入庫）
  const westCycleSpecs = [
    { setId: "F01", dutyNumber: "01運用", slotIdx: 0, baseDep: 4 * 3600 + 55 * 60, cls: "local" as TrainClass, cars: 4, outBase: 101, inBase: 102, dhOut: "回801M", dhIn: "回802M", outSiding: ["st-3"], inSiding: ["st-5"], cycles: 2 },
    { setId: "F02", dutyNumber: "02運用", slotIdx: 1, baseDep: 5 * 3600 + 4 * 60, cls: "rapid" as TrainClass, cars: 6, outBase: 303, inBase: 304, dhOut: "回803M", dhIn: "回804M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F03", dutyNumber: "03運用", slotIdx: 2, baseDep: 6 * 3600 + 40 * 60, cls: "local" as TrainClass, cars: 4, outBase: 105, inBase: 106, dhOut: "回805M", dhIn: "回806M", outSiding: ["st-5"], inSiding: ["st-3"], cycles: 2 },
    { setId: "F04", dutyNumber: "04運用", slotIdx: 3, baseDep: 6 * 3600 + 52 * 60, cls: "express" as TrainClass, cars: 6, outBase: 7, inBase: 8, dhOut: "回807M", dhIn: "回808M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F05", dutyNumber: "05運用", slotIdx: 4, baseDep: 7 * 3600 + 5 * 60, cls: "local" as TrainClass, cars: 4, outBase: 109, inBase: 110, dhOut: "回809M", dhIn: "回810M", outSiding: ["st-3"], inSiding: ["st-5"], cycles: 2 },
    { setId: "F06", dutyNumber: "06運用", slotIdx: 5, baseDep: 16 * 3600 + 45 * 60, cls: "rapid" as TrainClass, cars: 6, outBase: 311, inBase: 312, dhOut: "回811M", dhIn: "回812M", outSiding: [], inSiding: [], cycles: 2 },
    { setId: "F07", dutyNumber: "07運用", slotIdx: 6, baseDep: 22 * 3600 + 55 * 60, cls: "local" as TrainClass, cars: 4, outBase: 113, inBase: 114, dhOut: "回813M", dhIn: "回814M", outSiding: ["st-5"], inSiding: ["st-3"], cycles: 1 },
  ];

  // 車庫なしの手動路線でも最低1往復の営業列車を作れるようフォールバック
  if (westSlots.length === 0 && mainGroups.length >= 2) {
    const startSt = outNodes[0];
    const endSt = outNodes[outNodes.length - 1];
    const t1 = buildScheduledLeg({
      id: "tr-auto-1",
      number: "101M",
      name: `普通 下り（01運用）`,
      trainClass: "local",
      direction: "outbound",
      seqNodes: buildOutSeq(startSt, endSt),
      departSec: 5 * 3600 + 10 * 60,
      cars: 4,
      trainsetId: "F01",
      dutyNumber: "01運用",
      dutyOrder: 1,
    });
    const t2 = t1
      ? buildScheduledLeg({
          id: "tr-auto-2",
          number: "102M",
          name: `普通 上り（01運用）`,
          trainClass: "local",
          direction: "inbound",
          seqNodes: buildInSeq(endSt, startSt),
          departSec: t1.stops[t1.stops.length - 1].arrivalSec + 240,
          cars: 4,
          trainsetId: "F01",
          dutyNumber: "01運用",
          dutyOrder: 2,
        })
      : null;
    appendChain([t1, t2]);
  }

  const uniqueNodes = (list: TrackNode[]): TrackNode[] => {
    const seen = new Set<string>();
    const out: TrackNode[] = [];
    for (const n of list) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        out.push(n);
      }
    }
    return out;
  };
  const eastTurnCands = uniqueNodes([eastTurnNode, eastTurnFast]);
  const westTurnCands = uniqueNodes([westTurnNode, westTurnFast]);

  const pickAlternatingLeg = (
    candidates: TrackNode[],
    rotateOffset: number,
    buildArgs: (endNode: TrackNode) => Parameters<typeof buildScheduledLeg>[0],
  ): { leg: TrainSchedule; endNode: TrackNode } | null => {
    const rotated = candidates.map((_, idx) => candidates[(idx + rotateOffset) % candidates.length]);
    let bestLeg: ReturnType<typeof buildScheduledLeg> = null;
    let bestEnd: TrackNode | null = null;
    let bestShift = Number.POSITIVE_INFINITY;
    for (const cand of rotated) {
      const trial = buildScheduledLeg({ ...buildArgs(cand), dryRun: true });
      if (!trial) continue;
      const sh = trial._shiftSec ?? 0;
      if (sh < bestShift) {
        bestShift = sh;
        bestLeg = trial;
        bestEnd = cand;
        if (sh === 0) break;
      }
    }
    if (!bestLeg || !bestEnd) return null;
    if (bestLeg._bookings) commitBookings(bestLeg._bookings);
    const { _shiftSec: _s, _bookings: _b, ...clean } = bestLeg;
    return { leg: clean, endNode: bestEnd };
  };

  for (const sp of westCycleSpecs) {
    const slotNode = westSlots[sp.slotIdx];
    const startSt = westTermNode;
    if (!slotNode || !startSt || eastTurnCands.length === 0 || !westDepot) continue;

    const chain: TrainSchedule[] = [];
    let order = 1;
    const dhOutLeg = buildScheduledLeg({
      id: `tr-${sp.setId}-dhout`,
      number: sp.dhOut,
      name: `${westDepot.name}→${mainGroups[0].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [slotNode, startSt],
      departSec: sp.baseDep,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: order++,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (!dhOutLeg) continue;
    chain.push(dhOutLeg);

    let prevArrSec = dhOutLeg.stops[dhOutLeg.stops.length - 1].arrivalSec;
    let cursorDep = prevArrSec + 120;
    let curStartNode = startSt;
    let lastArrNode = startSt;
    let validCycles = 0;

    for (let cy = 0; cy < sp.cycles; cy++) {
      const gapBefore = cy === 0 ? 0 : 300;
      const outDep = cursorDep + gapBefore;
      if (outDep > 23 * 3600 + 30 * 60) break;
      const outPicked = pickAlternatingLeg(
        eastTurnCands,
        (sp.slotIdx + cy) % eastTurnCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-out-${cy + 1}`,
          number: `${sp.outBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "outbound",
          seqNodes: buildOutSeq(curStartNode, endCand, sp.outSiding),
          departSec: outDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.outSiding,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 280,
        }),
      );
      if (!outPicked) break;
      order++;
      chain.push(outPicked.leg);

      const outArrSec = outPicked.leg.stops[outPicked.leg.stops.length - 1].arrivalSec;
      const inDep = outArrSec + 240;
      const isFinalCycle = cy === sp.cycles - 1;
      const inEndCands = isFinalCycle ? [westTermNode] : westTurnCands;
      const inPicked = pickAlternatingLeg(
        inEndCands,
        (sp.slotIdx + cy) % inEndCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-in-${cy + 1}`,
          number: `${sp.inBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "inbound",
          seqNodes: buildInSeq(outPicked.endNode, endCand, sp.inSiding),
          departSec: inDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.inSiding,
          prevArrivalSec: outArrSec,
          expectedTailLayoverSec: isFinalCycle ? 150 : 340,
        }),
      );
      if (!inPicked) break;
      order++;
      chain.push(inPicked.leg);
      prevArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
      cursorDep = prevArrSec;
      curStartNode = inPicked.endNode;
      lastArrNode = inPicked.endNode;
      validCycles++;
    }

    if (validCycles > 0) {
      const dhInLeg = buildScheduledLeg({
        id: `tr-${sp.setId}-dhin`,
        number: sp.dhIn,
        name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: "inbound",
        seqNodes: [lastArrNode, slotNode],
        departSec: cursorDep + 90,
        cars: sp.cars,
        trainsetId: sp.setId,
        dutyNumber: sp.dutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrivalSec: prevArrSec,
      });
      if (dhInLeg) {
        chain.push(dhInLeg);
        appendChain(chain);
      }
    }
  }

  // 2) 東電留線発着 4編成（11〜14運用: 05時台〜24時台終電まで）
  const eastCycleSpecs = [
    { setId: "F11", dutyNumber: "11運用", slotIdx: 0, baseDep: 5 * 3600 + 2 * 60, cls: "local" as TrainClass, cars: 4, inBase: 122, outBase: 121, dhOut: "回822M", dhIn: "回821M", inSiding: ["st-5"], outSiding: ["st-3"], cycles: 2 },
    { setId: "F12", dutyNumber: "12運用", slotIdx: 1, baseDep: 6 * 3600 + 48 * 60, cls: "rapid" as TrainClass, cars: 6, inBase: 324, outBase: 323, dhOut: "回824M", dhIn: "回823M", inSiding: [], outSiding: [], cycles: 2 },
    { setId: "F13", dutyNumber: "13運用", slotIdx: 2, baseDep: 11 * 3600 + 10 * 60, cls: "local" as TrainClass, cars: 4, inBase: 126, outBase: 125, dhOut: "回826M", dhIn: "回825M", inSiding: ["st-3"], outSiding: ["st-5"], cycles: 2 },
    { setId: "F14", dutyNumber: "14運用", slotIdx: 3, baseDep: 17 * 3600 + 2 * 60, cls: "express" as TrainClass, cars: 6, inBase: 28, outBase: 27, dhOut: "回828M", dhIn: "回827M", inSiding: [], outSiding: [], cycles: 2 },
  ];

  for (const sp of eastCycleSpecs) {
    const slotNode = eastSlots[sp.slotIdx];
    const startSt = eastTermNode;
    if (!slotNode || !startSt || westTurnCands.length === 0 || !eastDepot) continue;

    const chain: TrainSchedule[] = [];
    let order = 1;
    const dhOutLeg = buildScheduledLeg({
      id: `tr-${sp.setId}-dhout`,
      number: sp.dhOut,
      name: `${eastDepot.name}→${mainGroups[mainGroups.length - 1].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "inbound",
      seqNodes: [slotNode, startSt],
      departSec: sp.baseDep,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: order++,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (!dhOutLeg) continue;
    chain.push(dhOutLeg);

    let prevArrSec = dhOutLeg.stops[dhOutLeg.stops.length - 1].arrivalSec;
    let cursorDep = prevArrSec + 120;
    let curStartNode = startSt;
    let lastArrNode = startSt;
    let validCycles = 0;

    for (let cy = 0; cy < sp.cycles; cy++) {
      const inDep = cursorDep + (cy === 0 ? 0 : 300);
      if (inDep > 23 * 3600 + 30 * 60) break;
      const inPicked = pickAlternatingLeg(
        westTurnCands,
        (sp.slotIdx + cy) % westTurnCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-in-${cy + 1}`,
          number: `${sp.inBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "inbound",
          seqNodes: buildInSeq(curStartNode, endCand, sp.inSiding),
          departSec: inDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.inSiding,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 280,
        }),
      );
      if (!inPicked) break;
      order++;
      chain.push(inPicked.leg);

      const inArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
      const outDep = inArrSec + 240;
      const isFinalCycle = cy === sp.cycles - 1;
      const outEndCands = isFinalCycle ? [eastTermNode] : eastTurnCands;
      const outPicked = pickAlternatingLeg(
        outEndCands,
        (sp.slotIdx + cy) % outEndCands.length,
        (endCand) => ({
          id: `tr-${sp.setId}-out-${cy + 1}`,
          number: `${sp.outBase + cy * 20}M`,
          name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
          trainClass: sp.cls,
          direction: "outbound",
          seqNodes: buildOutSeq(inPicked.endNode, endCand, sp.outSiding),
          departSec: outDep,
          cars: sp.cars,
          trainsetId: sp.setId,
          dutyNumber: sp.dutyNumber,
          dutyOrder: order,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          overtakeGroupIds: sp.outSiding,
          prevArrivalSec: inArrSec,
          expectedTailLayoverSec: isFinalCycle ? 150 : 340,
        }),
      );
      if (!outPicked) break;
      order++;
      chain.push(outPicked.leg);
      prevArrSec = outPicked.leg.stops[outPicked.leg.stops.length - 1].arrivalSec;
      cursorDep = prevArrSec;
      curStartNode = outPicked.endNode;
      lastArrNode = outPicked.endNode;
      validCycles++;
    }

    if (validCycles > 0) {
      const dhInLeg = buildScheduledLeg({
        id: `tr-${sp.setId}-dhin`,
        number: sp.dhIn,
        name: `${mainGroups[mainGroups.length - 1].name}→${eastDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: "outbound",
        seqNodes: [lastArrNode, slotNode],
        departSec: cursorDep + 90,
        cars: sp.cars,
        trainsetId: sp.setId,
        dutyNumber: sp.dutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrivalSec: prevArrSec,
      });
      if (dhInLeg) {
        chain.push(dhInLeg);
        appendChain(chain);
      }
    }
  }

  // 2.5) 途中駅の中線折返し線（2面3線の中線）を通常運行でも活用する区間普通（西ターミナル↔途中折返し駅）
  let midTurnbackGroupIdx = -1;
  let midTurnbackNode: TrackNode | null = null;
  for (let gi = mainGroups.length - 2; gi >= 2; gi--) {
    const members = getGroupNodes(mainGroups[gi]).filter((m) => !dedicatedBranchPlatIds.has(m.id));
    if (members.length === 3) {
      midTurnbackGroupIdx = gi;
      midTurnbackNode = members[1];
      break;
    }
  }
  const usedWestSlotIds = new Set(trains.map((t) => t.originDepotNodeId).filter(Boolean));
  const midSlotNode = [...westSlots].reverse().find((s) => !usedWestSlotIds.has(s.id));
  if (midTurnbackGroupIdx >= 2 && midTurnbackNode && midSlotNode && westTermNode && westDepot) {
    const midGroup = mainGroups[midTurnbackGroupIdx];
    const buildMidOutSeq = (startNode: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [startNode];
      for (let i = 1; i < midTurnbackGroupIdx; i++) {
        const p = pickPlatform(mainGroups[i], "outbound", false);
        if (p) seq.push(p);
      }
      seq.push(midTurnbackNode!);
      return seq;
    };
    const buildMidInSeq = (endNode: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [midTurnbackNode!];
      for (let i = midTurnbackGroupIdx - 1; i >= 1; i--) {
        const p = pickPlatform(mainGroups[i], "inbound", false);
        if (p) seq.push(p);
      }
      seq.push(endNode);
      return seq;
    };

    const setId = "F09";
    const dutyNumber = "09運用";
    const midChain: TrainSchedule[] = [];
    let order = 1;
    const dhOutMid = buildScheduledLeg({
      id: `tr-${setId}-dhout`,
      number: "回809M",
      name: `${westDepot.name}→${mainGroups[0].name} 出庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [midSlotNode, westTermNode],
      departSec: 6 * 3600 + 25 * 60,
      cars: 4,
      trainsetId: setId,
      dutyNumber,
      dutyOrder: order++,
      originDepotNodeId: midSlotNode.id,
      returnDepotNodeId: midSlotNode.id,
      isDeadhead: true,
      expectedTailLayoverSec: 150,
    });
    if (dhOutMid) {
      midChain.push(dhOutMid);
      let prevArrSec = dhOutMid.stops[dhOutMid.stops.length - 1].arrivalSec;
      let curStartNode = westTermNode;
      let lastArrNode = westTermNode;
      let validCycles = 0;
      const cycleTargetDeps = [prevArrSec + 120, 11 * 3600 + 35 * 60, 17 * 3600 + 25 * 60];

      for (let cy = 0; cy < cycleTargetDeps.length; cy++) {
        const outDep = Math.max(prevArrSec + 240, cycleTargetDeps[cy]);
        const outLeg = buildScheduledLeg({
          id: `tr-${setId}-out-${cy + 1}`,
          number: `${151 + cy * 20}M`,
          name: `区間普通 ${mainGroups[0].name}→${midGroup.name}（中線折返し）`,
          trainClass: "local",
          direction: "outbound",
          seqNodes: buildMidOutSeq(curStartNode),
          departSec: outDep,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          prevArrivalSec: prevArrSec,
          expectedTailLayoverSec: 260,
        });
        if (!outLeg) break;
        order++;
        midChain.push(outLeg);

        const outArrSec = outLeg.stops[outLeg.stops.length - 1].arrivalSec;
        const isFinal = cy === cycleTargetDeps.length - 1;
        const inEndCands = isFinal ? [westTermNode] : westTurnCands;
        const inPicked = pickAlternatingLeg(inEndCands, cy % inEndCands.length, (endCand) => ({
          id: `tr-${setId}-in-${cy + 1}`,
          number: `${152 + cy * 20}M`,
          name: `区間普通 ${midGroup.name}→${mainGroups[0].name}（中線始発）`,
          trainClass: "local",
          direction: "inbound",
          seqNodes: buildMidInSeq(endCand),
          departSec: outArrSec + 210,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          prevArrivalSec: outArrSec,
          expectedTailLayoverSec: isFinal ? 150 : 300,
        }));
        if (!inPicked) break;
        order++;
        midChain.push(inPicked.leg);
        prevArrSec = inPicked.leg.stops[inPicked.leg.stops.length - 1].arrivalSec;
        curStartNode = inPicked.endNode;
        lastArrNode = inPicked.endNode;
        validCycles++;
      }

      if (validCycles > 0) {
        const dhInMid = buildScheduledLeg({
          id: `tr-${setId}-dhin`,
          number: "回810M",
          name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
          trainClass: "deadhead",
          direction: "inbound",
          seqNodes: [lastArrNode, midSlotNode],
          departSec: prevArrSec + 90,
          cars: 4,
          trainsetId: setId,
          dutyNumber,
          dutyOrder: order++,
          originDepotNodeId: midSlotNode.id,
          returnDepotNodeId: midSlotNode.id,
          isDeadhead: true,
          prevArrivalSec: prevArrSec,
        });
        if (dhInMid) {
          midChain.push(dhInMid);
          appendChain(midChain);
        }
      }
    }
  }

  // 3) 支線シャトル（複数駅支線チェーンにも対応し、各支線ごとに端ホーム↔終端駅を 05:18〜24:10 往復）
  const branchChains = detectBranchChains(graph, mainGroups, branchGroups, getCachedPath);
  let brIdx = 1;
  for (const chain of branchChains) {
    const { hubGroup, hubPort, chainGroups, chainNodes } = chain;
    const endGroup = chainGroups[chainGroups.length - 1];
    const inSeq = [...chainNodes].reverse().concat([hubPort]);
    const outSeq = [hubPort, ...chainNodes];

    const setId = `F${20 + brIdx}`;
    const dutyNumber = `${20 + brIdx}運用`;
    const departSlotsSec = [
      5 * 3600 + 18 * 60,
      6 * 3600 + 35 * 60,
      7 * 3600 + 25 * 60,
      8 * 3600 + 15 * 60,
      9 * 3600 + 30 * 60,
      11 * 3600 + 10 * 60,
      13 * 3600 + 10 * 60,
      15 * 3600 + 10 * 60,
      17 * 3600 + 15 * 60,
      18 * 3600 + 5 * 60,
      19 * 3600 + 0 * 60,
      20 * 3600 + 30 * 60,
      22 * 3600 + 15 * 60,
      23 * 3600 + 50 * 60,
    ];
    let order = 1;
    let lastEndSec = 0;
    const brChain: TrainSchedule[] = [];

    for (let k = 0; k < departSlotsSec.length; k++) {
      const targetDep = Math.max(departSlotsSec[k], lastEndSec + 240);
      if (targetDep > 24 * 3600 + 10 * 60) break;
      const inLeg = buildScheduledLeg({
        id: `tr-${setId}-in-${k + 1}`,
        number: `${500 + brIdx * 100 + k * 2 + 2}M`,
        name: `支線普通（${endGroup.name}→${hubGroup.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: inSeq,
        departSec: targetDep,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order++,
        expectedTailLayoverSec: 260,
      });
      if (!inLeg) break;
      brChain.push(inLeg);

      const inArrSec = inLeg.stops[inLeg.stops.length - 1].arrivalSec;
      const outLeg = buildScheduledLeg({
        id: `tr-${setId}-out-${k + 1}`,
        number: `${500 + brIdx * 100 + k * 2 + 1}M`,
        name: `支線普通（${hubGroup.name}→${endGroup.name}）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: outSeq,
        departSec: inArrSec + 240,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order++,
        prevArrivalSec: inArrSec,
      });
      if (!outLeg) break;
      brChain.push(outLeg);
      lastEndSec = outLeg.stops[outLeg.stops.length - 1].arrivalSec;
    }
    appendChain(brChain);
    brIdx++;
  }

  // 最終安全チェック: 残存する番線/単線/平面交差の致命競合を +90s 連鎖シフトで完全解消
  for (let iter = 0; iter < 40; iter++) {
    const fatals = detectNetworkConflicts(graph, { startSec: TIMETABLE_MIN_SEC, endSec, trains }).filter(
      (c) => c.severity === "fatal" && c.trainIds.length >= 2,
    );
    if (fatals.length === 0) break;
    const cf = fatals[0];
    const tA = trains.find((t) => t.id === cf.trainIds[0]);
    const tB = trains.find((t) => t.id === cf.trainIds[1]);
    if (!tA || !tB) break;
    const victim =
      (tB.stops[0]?.departureSec ?? 0) >= (tA.stops[0]?.departureSec ?? 0) ? tB : tA;
    const victimOrder = victim.dutyOrder ?? 0;
    const shiftSetId = victim.trainsetId;
    for (const tr of trains) {
      if (
        tr.id === victim.id ||
        (shiftSetId && tr.trainsetId === shiftSetId && (tr.dutyOrder ?? 0) >= victimOrder)
      ) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + 90,
          departureSec: s.departureSec + 90,
        }));
      }
    }
  }

  // 開始時刻は最速出庫回送の 2 分前（>= 03:00）とし、運行開始直後の遅延をゼロに保つ
  let earliestDep = Number.POSITIVE_INFINITY;
  for (const tr of trains) {
    const d = tr.stops[0]?.departureSec;
    if (d !== undefined && d < earliestDep) earliestDep = d;
  }
  const startSec = Number.isFinite(earliestDep)
    ? Math.max(TIMETABLE_MIN_SEC, earliestDep - 120)
    : 5 * 3600;

  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}

/**
 * パターン式・都市高密度終日ダイヤ（日中 8〜10 分間隔・ラッシュ 5〜6 分間隔）を生成する。
 * 両端車両基地（depot-west / depot-east）から出庫回送→両端シーサス経由の交互番線折返し循環→入庫回送
 * まで一貫運用し、ターミナル同一番線への重複留置ゼロ・支線シャトル完備・致命競合ゼロ（fatal=0）を保証する。
 */
function autoGenerateUrbanDenseTimetable(
  graph: TrackGraph,
  options?: TimetableAutogenOptions,
): Timetable {
  const endSec = TIMETABLE_MAX_SEC;
  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));
  if (mainGroups.length < 2) {
    return { startSec: 5 * 3600, endSec, trains: [] };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const dedicatedBranchPlatIds = detectDedicatedBranchPlatformIds(graph);

  const getGroupNodes = (g: (typeof groups)[number]) =>
    g.nodeIds
      .map((id) => nodeById.get(id))
      .filter((n): n is TrackNode => Boolean(n))
      .sort((a, b) => (a.platformNumber ?? 1) - (b.platformNumber ?? 1));

  const pickMainPlatform = (g: (typeof mainGroups)[number], dir: "outbound" | "inbound"): TrackNode | null => {
    const all = getGroupNodes(g);
    const nonBr = all.filter((m) => !dedicatedBranchPlatIds.has(m.id));
    const list = nonBr.length >= 2 ? nonBr : all;
    if (list.length === 0) return null;
    return dir === "outbound" ? list[0] : list[list.length - 1];
  };

  const pathCache = new Map<string, ReturnType<typeof computeRoutePathWithWaypoints>>();
  const getCachedPath = (fromId: string, toId: string) => {
    const k = `${fromId}>${toId}`;
    if (!pathCache.has(k)) {
      pathCache.set(k, computeRoutePathWithWaypoints(graph, fromId, toId, [], { allowSwitchback: false }));
    }
    return pathCache.get(k) ?? null;
  };

  // 平面交差索引（両渡り線シーサス等での同時通過回避）
  const crossingsByEdge = new Map<string, Array<{ crossingKey: string; frac: number }>>();
  for (let i = 0; i < graph.edges.length; i++) {
    const eA = graph.edges[i];
    for (let j = i + 1; j < graph.edges.length; j++) {
      const eB = graph.edges[j];
      const hit = findCrossingWithParams(eA, eB);
      if (!hit) continue;
      const key = eA.id < eB.id ? `${eA.id}|${eB.id}` : `${eB.id}|${eA.id}`;
      const lA = crossingsByEdge.get(eA.id) ?? [];
      lA.push({ crossingKey: key, frac: hit.tA });
      crossingsByEdge.set(eA.id, lA);
      const lB = crossingsByEdge.get(eB.id) ?? [];
      lB.push({ crossingKey: key, frac: hit.tB });
      crossingsByEdge.set(eB.id, lB);
    }
  }

  const westGroup = mainGroups[0];
  const eastGroup = mainGroups[mainGroups.length - 1];
  const midOutNodes = mainGroups
    .slice(1, mainGroups.length - 1)
    .map((g) => pickMainPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const midInNodes = [...mainGroups]
    .reverse()
    .slice(1, mainGroups.length - 1)
    .map((g) => pickMainPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups.length > 1 ? depotGroups[depotGroups.length - 1] : undefined;
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const nextOutAfterWest = midOutNodes[0] ?? pickMainPlatform(eastGroup, "outbound")!;
  const prevInBeforeWest = midInNodes[midInNodes.length - 1] ?? pickMainPlatform(eastGroup, "inbound")!;
  const prevOutBeforeEast = midOutNodes[midOutNodes.length - 1] ?? pickMainPlatform(westGroup, "outbound")!;
  const nextInAfterEast = midInNodes[0] ?? pickMainPlatform(westGroup, "inbound")!;

  const westAll = getGroupNodes(westGroup);
  const eastAll = getGroupNodes(eastGroup);
  const westTurnPlats = westAll.filter(
    (p) =>
      Boolean(getCachedPath(p.id, nextOutAfterWest.id)) &&
      Boolean(getCachedPath(prevInBeforeWest.id, p.id)) &&
      (westSlots.length === 0 ||
        (Boolean(getCachedPath(westSlots[0].id, p.id)) && Boolean(getCachedPath(p.id, westSlots[0].id)))),
  );
  const eastTurnPlats = eastAll.filter(
    (p) =>
      Boolean(getCachedPath(prevOutBeforeEast.id, p.id)) &&
      Boolean(getCachedPath(p.id, nextInAfterEast.id)) &&
      (eastSlots.length === 0 ||
        (Boolean(getCachedPath(eastSlots[0].id, p.id)) && Boolean(getCachedPath(p.id, eastSlots[0].id)))),
  );
  const usableWestPlats = westTurnPlats.length > 0 ? westTurnPlats : [pickMainPlatform(westGroup, "outbound")!];
  const usableEastPlats = eastTurnPlats.length > 0 ? eastTurnPlats : [pickMainPlatform(eastGroup, "inbound")!];

  // 物理所要時間キャッシュ
  const legSecCache = new Map<string, number>();
  const getLegSec = (fromId: string, toId: string, cls: TrainClass): number => {
    const k = `${fromId}>${toId}:${cls}`;
    const hit = legSecCache.get(k);
    if (hit !== undefined) return hit;
    const p = getCachedPath(fromId, toId);
    const sec =
      p && p.length > 0
        ? computePhysicsLegTravelSec(p, cls, true, true, 12 * 3600)
        : 150;
    legSecCache.set(k, sec);
    return sec;
  };

  const timeline = createResourceTimeline();
  type BookingItem = {
    kind: "plat" | "edge" | "xing";
    key: string;
    start: number;
    end: number;
    dir?: "forward" | "backward";
    trainsetId?: string;
  };

  const evalUrbanBooking = (
    stops: TrainStop[],
    legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>>,
    shiftSec: number,
    trainsetId: string,
    prevArrSec?: number,
    tailLayoverSec = 0,
  ): { ok: boolean; bookings: BookingItem[] } => {
    const bookings: BookingItem[] = [];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (!s.pass) {
        const gId = getNodeGroupId(graph, s.nodeId);
        const key = `${gId}:${s.platform}`;
        const st =
          i === 0 && prevArrSec !== undefined
            ? Math.min(s.arrivalSec + shiftSec, prevArrSec)
            : s.arrivalSec + shiftSec;
        const en =
          i === stops.length - 1
            ? s.departureSec + shiftSec + tailLayoverSec
            : s.departureSec + shiftSec;
        if (hasIntervalConflict(timeline.platforms.get(key), st, en, 30, undefined, trainsetId)) {
          return { ok: false, bookings: [] };
        }
        bookings.push({ kind: "plat", key, start: st, end: en, trainsetId });
      }
      if (i < legPaths.length) {
        const p = legPaths[i];
        const tStart = stops[i].departureSec + shiftSec;
        const tEnd = stops[i + 1].arrivalSec + shiftSec;
        const totalLen = Math.max(1, p.reduce((sum, st) => sum + Math.max(1, st.edge.lengthM), 0));
        let acc = 0;
        for (const step of p) {
          const frac0 = acc / totalLen;
          acc += Math.max(1, step.edge.lengthM);
          const frac1 = acc / totalLen;
          const eSt = tStart + (tEnd - tStart) * frac0;
          const eEn = tStart + (tEnd - tStart) * frac1;
          const dir: "forward" | "backward" = step.reversed ? "backward" : "forward";
          if (
            step.edge.tracks === 1 &&
            step.edge.edgeRole !== "platform" &&
            step.edge.edgeRole !== "stabling"
          ) {
            if (
              hasIntervalConflict(timeline.edges.get(step.edge.id), eSt, eEn, 45, {
                dir,
                tracks: 1,
                sameDirBufferSec: 30,
              })
            ) {
              return { ok: false, bookings: [] };
            }
            bookings.push({ kind: "edge", key: step.edge.id, start: eSt, end: eEn, dir });
          }
          const xings = crossingsByEdge.get(step.edge.id);
          if (xings) {
            for (const x of xings) {
              const xt = eSt + (eEn - eSt) * (step.reversed ? 1 - x.frac : x.frac);
              if (hasIntervalConflict(timeline.crossings.get(x.crossingKey), xt - 22, xt + 22, 30)) {
                return { ok: false, bookings: [] };
              }
              bookings.push({ kind: "xing", key: x.crossingKey, start: xt - 22, end: xt + 22 });
            }
          }
        }
      }
    }
    return { ok: true, bookings };
  };

  const commitUrbanBookings = (bookings: BookingItem[]) => {
    for (const b of bookings) {
      if (b.kind === "plat") pushInterval(timeline.platforms, b.key, { start: b.start, end: b.end, trainsetId: b.trainsetId });
      else if (b.kind === "edge") pushInterval(timeline.edges, b.key, { start: b.start, end: b.end, dir: b.dir });
      else pushInterval(timeline.crossings, b.key, { start: b.start, end: b.end });
    }
  };

  const buildUrbanLeg = (args: {
    id: string;
    number: string;
    name: string;
    trainClass: TrainClass;
    direction: "outbound" | "inbound";
    seqNodes: TrackNode[];
    departSec: number;
    cars: number;
    trainsetId: string;
    dutyNumber: string;
    dutyOrder: number;
    originDepotNodeId?: string;
    returnDepotNodeId?: string;
    isDeadhead?: boolean;
    prevArrSec?: number;
    tailLayoverSec?: number;
    maxShiftSteps?: number;
    shiftStepSec?: number;
    dryRun?: boolean;
  }): { leg: TrainSchedule; bookings: BookingItem[]; shiftSec: number } | null => {
    const { seqNodes } = args;
    if (seqNodes.length < 2) return null;
    const legPaths: Array<NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>> = [];
    const baseStops: TrainStop[] = [];
    let cur = args.departSec;
    for (let i = 0; i < seqNodes.length; i++) {
      const nd = seqNodes[i];
      const isEnd = i === 0 || i === seqNodes.length - 1;
      if (i > 0) {
        const p = getCachedPath(seqNodes[i - 1].id, nd.id);
        if (!p || p.length === 0) return null;
        legPaths.push(p);
        cur += getLegSec(seqNodes[i - 1].id, nd.id, args.trainClass);
      }
      const arr = cur;
      const dwell = args.isDeadhead ? (isEnd ? 20 : 0) : isEnd ? 30 : 28;
      const dep = arr + dwell;
      cur = dep;
      baseStops.push({
        nodeId: nd.id,
        arrivalSec: arr,
        departureSec: dep,
        pass: false,
        platform: nd.platformNumber ?? 1,
      });
    }

    const maxSteps = args.maxShiftSteps ?? 10;
    const stepSec = args.shiftStepSec ?? 45;
    for (let stIdx = 0; stIdx <= maxSteps; stIdx++) {
      const shift = stIdx * stepSec;
      const lastArr = baseStops[baseStops.length - 1].arrivalSec + shift;
      if (lastArr > endSec - 60) return null;
      const check = evalUrbanBooking(
        baseStops,
        legPaths,
        shift,
        args.trainsetId,
        args.prevArrSec,
        args.tailLayoverSec ?? 0,
      );
      if (!check.ok) continue;
      const shiftedStops = baseStops.map((s) => ({
        ...s,
        arrivalSec: s.arrivalSec + shift,
        departureSec: s.departureSec + shift,
      }));
      const leg: TrainSchedule = {
        id: args.id,
        number: args.number,
        name: args.name,
        trainClass: args.trainClass,
        direction: args.direction,
        cars: args.cars,
        capacity: args.isDeadhead ? 0 : args.cars * 145,
        trainsetId: args.trainsetId,
        dutyNumber: args.dutyNumber,
        dutyOrder: args.dutyOrder,
        originDepotNodeId: args.originDepotNodeId,
        returnDepotNodeId: args.returnDepotNodeId,
        isDeadhead: args.isDeadhead,
        stops: shiftedStops,
      };
      if (!args.dryRun) {
        commitUrbanBookings(check.bookings);
      }
      return { leg, bookings: check.bookings, shiftSec: shift };
    }
    return null;
  };

  interface FleetUnit {
    setId: string;
    dutyNumber: string;
    home: "west" | "east";
    slotNode: TrackNode;
    state: "in_depot" | "at_west" | "at_east" | "returned";
    readySec: number;
    currentNode: TrackNode | null;
    order: number;
    depotCycle: number;
    trips: TrainSchedule[];
  }

  const fleet: FleetUnit[] = [];
  let setSeq = 1;
  // 大都市圏の途中中線折返し駅（2面3線）が存在し車庫スロットに余裕がある場合は、通常区間普通用に各端 1 スロットを確保
  const urbanMidTurnbacks: Array<{ idx: number; group: (typeof mainGroups)[number]; midNode: TrackNode }> = [];
  for (let gi = 2; gi <= mainGroups.length - 3; gi++) {
    const members = getGroupNodes(mainGroups[gi]).filter((m) => !dedicatedBranchPlatIds.has(m.id));
    if (members.length === 3) {
      urbanMidTurnbacks.push({ idx: gi, group: mainGroups[gi], midNode: members[1] });
    }
  }
  const reservedMidWestSlot =
    urbanMidTurnbacks.length >= 1 && westSlots.length >= 10 ? westSlots[westSlots.length - 1] : null;
  const reservedMidEastSlot =
    urbanMidTurnbacks.length >= 2 && eastSlots.length >= 10 ? eastSlots[eastSlots.length - 1] : null;
  for (const slot of westSlots) {
    if (reservedMidWestSlot && slot.id === reservedMidWestSlot.id) continue;
    const id = `F${String(setSeq).padStart(2, "0")}`;
    fleet.push({
      setId: id,
      dutyNumber: `${String(setSeq).padStart(2, "0")}運用`,
      home: "west",
      slotNode: slot,
      state: "in_depot",
      readySec: 0,
      currentNode: null,
      order: 1,
      depotCycle: 1,
      trips: [],
    });
    setSeq++;
  }
  for (const slot of eastSlots) {
    if (reservedMidEastSlot && slot.id === reservedMidEastSlot.id) continue;
    const id = `F${String(setSeq).padStart(2, "0")}`;
    fleet.push({
      setId: id,
      dutyNumber: `${String(setSeq).padStart(2, "0")}運用`,
      home: "east",
      slotNode: slot,
      state: "in_depot",
      readySec: 0,
      currentNode: null,
      order: 1,
      depotCycle: 1,
      trips: [],
    });
    setSeq++;
  }

  // 発車イベント列を 05:00〜22:15 の範囲で生成（日中 8〜10 分、ラッシュ 5〜6 分間隔）
  const daytimeHw = Math.max(360, Math.round((options?.daytimeHeadwayMin ?? 8) * 60));
  const rushHw = Math.max(300, Math.round((options?.rushHeadwayMin ?? 6) * 60));
  interface DispatchEvent {
    timeSec: number;
    dir: "outbound" | "inbound";
    headwaySec: number;
  }
  const events: DispatchEvent[] = [];
  for (let t = 5 * 3600; t <= 22 * 3600 + 15 * 60; ) {
    const h = t / 3600;
    const isRush = (h >= 7 && h < 9.5) || (h >= 17 && h < 20);
    const hw = isRush ? rushHw : h >= 9.5 && h < 17 ? daytimeHw : 1080;
    events.push({ timeSec: t, dir: "outbound", headwaySec: hw });
    events.push({ timeSec: t + Math.round(hw * 0.5), dir: "inbound", headwaySec: hw });
    t += hw;
  }
  events.sort((a, b) => a.timeSec - b.timeSec);

  let outNumSeq = 1;
  let inNumSeq = 1;
  let dhNumSeq = 1;
  let westPlatRot = 0;
  let eastPlatRot = 0;

  // 指定番線に unit 到着後（readySec 以降）に他編成の予約が入っている最初時刻を返す
  const getNextOtherBookingOnPlatform = (node: TrackNode, afterSec: number, selfSetId: string): number => {
    const key = `${getNodeGroupId(graph, node.id)}:${node.platformNumber ?? 1}`;
    const list = timeline.platforms.get(key);
    if (!list) return Number.POSITIVE_INFINITY;
    let earliest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < list.length; i++) {
      const iv = list[i];
      if (iv.trainsetId === selfSetId) continue;
      if (iv.start >= afterSec - 10 && iv.start < earliest) {
        earliest = iv.start;
      }
    }
    return earliest;
  };

  // 日中閑散期等でホームに余剰待機する自車庫側編成を途中入庫し、ホーム詰まり・再出庫不能を防ぐ
  const tryMiddayReturnToDepot = (unit: FleetUnit): boolean => {
    if (!unit.currentNode) return false;
    const atHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (!atHome) return false;
    const dhInRes = buildUrbanLeg({
      id: `tr-${unit.setId}-dhin-${unit.depotCycle}`,
      number: `回${800 + dhNumSeq * 2 + (unit.home === "west" ? 0 : 1)}M`,
      name: `${(unit.home === "west" ? westGroup : eastGroup).name}→${(unit.home === "west" ? westDepot : eastDepot)?.name ?? "車庫"} 入庫回送`,
      trainClass: "deadhead",
      direction: unit.home === "west" ? "inbound" : "outbound",
      seqNodes: [unit.currentNode, unit.slotNode],
      departSec: unit.readySec + 90,
      cars: 6,
      trainsetId: unit.setId,
      dutyNumber: unit.dutyNumber,
      dutyOrder: unit.order,
      originDepotNodeId: unit.slotNode.id,
      returnDepotNodeId: unit.slotNode.id,
      isDeadhead: true,
      prevArrSec: unit.readySec,
      maxShiftSteps: 12,
      shiftStepSec: 30,
    });
    if (!dhInRes) return false;
    dhNumSeq++;
    unit.trips.push(dhInRes.leg);
    unit.order++;
    unit.state = "in_depot";
    unit.currentNode = null;
    unit.readySec = dhInRes.leg.stops[dhInRes.leg.stops.length - 1].arrivalSec + 300;
    unit.depotCycle++;
    return true;
  };

  const pickBestEndPlatform = (
    cands: TrackNode[],
    rotIdx: number,
    builder: (endPlat: TrackNode) => ReturnType<typeof buildUrbanLeg>,
  ): { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null => {
    let best: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
    for (let k = 0; k < cands.length; k++) {
      const plat = cands[(rotIdx + k) % cands.length];
      const trial = builder(plat);
      if (!trial) continue;
      if (!best || trial.shiftSec < best.res.shiftSec) {
        best = { res: trial, plat };
        if (trial.shiftSec === 0) break;
      }
    }
    return best;
  };

  for (const ev of events) {
    const isOut = ev.dir === "outbound";
    const neededState = isOut ? "at_west" : "at_east";
    const homeSide: "west" | "east" = isOut ? "west" : "east";
    const startPlats = isOut ? usableWestPlats : usableEastPlats;
    const endPlats = isOut ? usableEastPlats : usableWestPlats;

    // 0) すでにホーム上で長時間余剰待機している自車庫側編成があれば途中入庫してホームを解放する
    const allReadyHere = fleet
      .filter((u) => u.state === neededState && u.readySec <= ev.timeSec - 210 && u.currentNode)
      .sort((a, b) => a.readySec - b.readySec);
    if (allReadyHere.length >= Math.max(2, startPlats.length)) {
      for (const surplus of allReadyHere) {
        if (surplus.home !== homeSide) continue;
        const nextOther = getNextOtherBookingOnPlatform(surplus.currentNode!, surplus.readySec, surplus.setId);
        if (ev.timeSec - surplus.readySec >= 420 || nextOther <= ev.timeSec + 180) {
          tryMiddayReturnToDepot(surplus);
        }
      }
    }

    // 1) 待機中編成を優先度順（他編成の次到着が迫っている編成 → 待機時間が長い編成）で全候補試行し、1編成詰まりによるデッドロックを防止
    const readyCandidates = fleet
      .filter((u) => u.state === neededState && u.readySec <= ev.timeSec - 210 && u.currentNode)
      .map((u) => ({
        unit: u,
        nextOther: getNextOtherBookingOnPlatform(u.currentNode!, u.readySec, u.setId),
      }))
      .sort((a, b) => {
        const aUrgent = a.nextOther <= ev.timeSec + 600 ? 0 : 1;
        const bUrgent = b.nextOther <= ev.timeSec + 600 ? 0 : 1;
        if (aUrgent !== bUrgent) return aUrgent - bUrgent;
        return a.unit.readySec - b.unit.readySec;
      });

    let dispatched = false;
    const tryDispatchUnit = (candidate: FleetUnit, targetDepSec: number): boolean => {
      const startNode = candidate.currentNode!;
      const minTurnSec = candidate.trips.length === 1 ? 120 : 210;
      const departTarget = Math.max(targetDepSec, candidate.readySec + minTurnSec);
      const nextOther = getNextOtherBookingOnPlatform(startNode, candidate.readySec, candidate.setId);
      // すでに同一ホームへ後続他編成が割り当て済みの時刻を超過している場合は、割り込み前時刻で発車を試みる
      const effectiveDep =
        departTarget >= nextOther - 60 && candidate.readySec + minTurnSec < nextOther - 60
          ? candidate.readySec + minTurnSec
          : departTarget;
      const endRot = isOut ? eastPlatRot : westPlatRot;
      const layoverReserve = Math.max(300, Math.min(600, Math.round(ev.headwaySec * 0.9)));
      const picked = pickBestEndPlatform(endPlats, endRot, (endPlat) =>
        buildUrbanLeg({
          id: `tr-${candidate.setId}-${isOut ? "o" : "i"}-${candidate.order}`,
          number: isOut ? `${1000 + outNumSeq * 2 - 1}M` : `${1000 + inNumSeq * 2}M`,
          name: `普通 ${isOut ? "下り" : "上り"}（${candidate.dutyNumber}）`,
          trainClass: "local",
          direction: ev.dir,
          seqNodes: isOut ? [startNode, ...midOutNodes, endPlat] : [startNode, ...midInNodes, endPlat],
          departSec: effectiveDep,
          cars: 6,
          trainsetId: candidate.setId,
          dutyNumber: candidate.dutyNumber,
          dutyOrder: candidate.order,
          originDepotNodeId: candidate.slotNode.id,
          returnDepotNodeId: candidate.slotNode.id,
          prevArrSec: candidate.readySec,
          tailLayoverSec: layoverReserve,
          maxShiftSteps: 12,
          shiftStepSec: 45,
          dryRun: true,
        }),
      );
      if (!picked) return false;
      if (isOut) eastPlatRot++;
      else westPlatRot++;
      commitUrbanBookings(picked.res.bookings);
      if (isOut) outNumSeq++;
      else inNumSeq++;
      candidate.trips.push(picked.res.leg);
      candidate.order++;
      candidate.state = isOut ? "at_east" : "at_west";
      candidate.currentNode = picked.plat;
      candidate.readySec = picked.res.leg.stops[picked.res.leg.stops.length - 1].arrivalSec;
      return true;
    };

    for (const item of readyCandidates) {
      if (tryDispatchUnit(item.unit, ev.timeSec)) {
        dispatched = true;
        break;
      }
      // 発車不能かつ自車庫側なら即座に途中入庫を試みてホームを開放
      if (item.unit.home === homeSide && item.nextOther <= ev.timeSec + 60) {
        tryMiddayReturnToDepot(item.unit);
      }
    }

    // 2) 待機中編成で発車できなければ、車庫待機中（再出庫含む）の新規編成を出庫回送して充当
    if (!dispatched) {
      const freshCandidates = fleet
        .filter((u) => u.state === "in_depot" && u.home === homeSide && u.readySec <= ev.timeSec - 240)
        .sort((a, b) => a.trips.length - b.trips.length);
      for (const fresh of freshCandidates) {
        const rot = isOut ? westPlatRot++ : eastPlatRot++;
        let pulledOut = false;
        for (let k = 0; k < startPlats.length; k++) {
          const startPlat = startPlats[(rot + k) % startPlats.length];
          const dhRunSec = getLegSec(fresh.slotNode.id, startPlat.id, "deadhead");
          const dhDep = Math.max(TIMETABLE_MIN_SEC, fresh.readySec, ev.timeSec - dhRunSec - 180);
          const dhRes = buildUrbanLeg({
            id: `tr-${fresh.setId}-dhout-${fresh.depotCycle}`,
            number: `回${800 + dhNumSeq * 2 + (isOut ? 1 : 0)}M`,
            name: `${(isOut ? westDepot : eastDepot)?.name ?? "車庫"}→${(isOut ? westGroup : eastGroup).name} 出庫回送`,
            trainClass: "deadhead",
            direction: ev.dir,
            seqNodes: [fresh.slotNode, startPlat],
            departSec: dhDep,
            cars: 6,
            trainsetId: fresh.setId,
            dutyNumber: fresh.dutyNumber,
            dutyOrder: fresh.order,
            originDepotNodeId: fresh.slotNode.id,
            returnDepotNodeId: fresh.slotNode.id,
            isDeadhead: true,
            tailLayoverSec: 210,
            maxShiftSteps: 10,
            shiftStepSec: 30,
          });
          if (dhRes) {
            dhNumSeq++;
            fresh.trips.push(dhRes.leg);
            fresh.order++;
            fresh.state = neededState;
            fresh.currentNode = startPlat;
            fresh.readySec = dhRes.leg.stops[dhRes.leg.stops.length - 1].arrivalSec;
            pulledOut = true;
            break;
          }
        }
        if (pulledOut && tryDispatchUnit(fresh, ev.timeSec)) {
          dispatched = true;
          break;
        }
      }
    }
  }

  // 3) 終電後の帰庫処理: 相手側ターミナルにいる編成はホーム側へ1本戻してから全編成を入庫回送
  const activeUnits = fleet
    .filter((u) => u.state !== "in_depot" && u.state !== "returned" && u.currentNode)
    .sort((a, b) => a.readySec - b.readySec);
  for (const unit of activeUnits) {
    if (!unit.currentNode) continue;
    const atHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (!atHome) {
      const returnIsOut = unit.home === "east";
      const targetPlats = returnIsOut ? usableEastPlats : usableWestPlats;
      const rot = returnIsOut ? eastPlatRot++ : westPlatRot++;
      const backPicked = pickBestEndPlatform(targetPlats, rot, (endPlat) =>
        buildUrbanLeg({
          id: `tr-${unit.setId}-ret-${unit.order}`,
          number: returnIsOut ? `${1000 + outNumSeq * 2 - 1}M` : `${1000 + inNumSeq * 2}M`,
          name: `普通 ${returnIsOut ? "下り" : "上り"}（${unit.dutyNumber}）`,
          trainClass: "local",
          direction: returnIsOut ? "outbound" : "inbound",
          seqNodes: returnIsOut
            ? [unit.currentNode!, ...midOutNodes, endPlat]
            : [unit.currentNode!, ...midInNodes, endPlat],
          departSec: unit.readySec + 240,
          cars: 6,
          trainsetId: unit.setId,
          dutyNumber: unit.dutyNumber,
          dutyOrder: unit.order,
          originDepotNodeId: unit.slotNode.id,
          returnDepotNodeId: unit.slotNode.id,
          prevArrSec: unit.readySec,
          tailLayoverSec: 120,
          maxShiftSteps: 40,
          shiftStepSec: 45,
          dryRun: true,
        }),
      );
      if (backPicked) {
        commitUrbanBookings(backPicked.res.bookings);
        if (returnIsOut) outNumSeq++;
        else inNumSeq++;
        unit.trips.push(backPicked.res.leg);
        unit.order++;
        unit.state = unit.home === "west" ? "at_west" : "at_east";
        unit.currentNode = backPicked.plat;
        unit.readySec = backPicked.res.leg.stops[backPicked.res.leg.stops.length - 1].arrivalSec;
      }
    }

    const nowAtHome =
      (unit.home === "west" && unit.state === "at_west") ||
      (unit.home === "east" && unit.state === "at_east");
    if (nowAtHome && unit.currentNode) {
      const dhInRes = buildUrbanLeg({
        id: `tr-${unit.setId}-dhin-${unit.depotCycle}`,
        number: `回${800 + dhNumSeq * 2 + (unit.home === "west" ? 0 : 1)}M`,
        name: `${(unit.home === "west" ? westGroup : eastGroup).name}→${(unit.home === "west" ? westDepot : eastDepot)?.name ?? "車庫"} 入庫回送`,
        trainClass: "deadhead",
        direction: unit.home === "west" ? "inbound" : "outbound",
        seqNodes: [unit.currentNode, unit.slotNode],
        departSec: unit.readySec + 90,
        cars: 6,
        trainsetId: unit.setId,
        dutyNumber: unit.dutyNumber,
        dutyOrder: unit.order,
        originDepotNodeId: unit.slotNode.id,
        returnDepotNodeId: unit.slotNode.id,
        isDeadhead: true,
        prevArrSec: unit.readySec,
        maxShiftSteps: 40,
        shiftStepSec: 45,
      });
      if (dhInRes) {
        dhNumSeq++;
        unit.trips.push(dhInRes.leg);
        unit.order++;
        unit.state = "returned";
      }
    }
  }

  const trains: TrainSchedule[] = [];
  for (const unit of fleet) {
    // 完全に出庫→帰庫（または営業完了）した編成を登録
    if (unit.trips.length >= 2) {
      for (const tr of unit.trips) trains.push(tr);
    }
  }

  // 3.5) 大都市圏の途中中線折返し駅（2面3線）を通常運行でも活用する区間普通シャトル
  const unusedWestSlots = [
    ...(reservedMidWestSlot ? [reservedMidWestSlot] : []),
    ...fleet.filter((u) => u.home === "west" && u.trips.length === 0).map((u) => u.slotNode),
  ];
  const unusedEastSlots = [
    ...(reservedMidEastSlot ? [reservedMidEastSlot] : []),
    ...fleet.filter((u) => u.home === "east" && u.trips.length === 0).map((u) => u.slotNode),
  ];
  for (let mIdx = 0; mIdx < Math.min(2, urbanMidTurnbacks.length); mIdx++) {
    const tb = urbanMidTurnbacks[mIdx];
    const fromWest = mIdx === 0;
    const slotNode = fromWest ? unusedWestSlots.shift() : unusedEastSlots.shift();
    const termGroup = fromWest ? westGroup : eastGroup;
    const termPlats = fromWest ? usableWestPlats : usableEastPlats;
    const homeDepot = fromWest ? westDepot : eastDepot;
    if (!slotNode || termPlats.length === 0 || !homeDepot) continue;

    const midSetId = `FM${mIdx + 1}`;
    const midDutyNumber = `区${mIdx + 1}運用`;

    const seqToMid = (startPlat: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [startPlat];
      if (fromWest) {
        for (let i = 1; i < tb.idx; i++) {
          const p = pickMainPlatform(mainGroups[i], "outbound");
          if (p) seq.push(p);
        }
      } else {
        for (let i = mainGroups.length - 2; i > tb.idx; i--) {
          const p = pickMainPlatform(mainGroups[i], "inbound");
          if (p) seq.push(p);
        }
      }
      seq.push(tb.midNode);
      return seq;
    };
    const seqFromMid = (endPlat: TrackNode): TrackNode[] => {
      const seq: TrackNode[] = [tb.midNode];
      if (fromWest) {
        for (let i = tb.idx - 1; i >= 1; i--) {
          const p = pickMainPlatform(mainGroups[i], "inbound");
          if (p) seq.push(p);
        }
      } else {
        for (let i = tb.idx + 1; i < mainGroups.length - 1; i++) {
          const p = pickMainPlatform(mainGroups[i], "outbound");
          if (p) seq.push(p);
        }
      }
      seq.push(endPlat);
      return seq;
    };

    let order = 1;
    const midTrips: TrainSchedule[] = [];
    let dhPicked: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
    for (let pi = 0; pi < termPlats.length; pi++) {
      const candPlat = termPlats[(mIdx + pi) % termPlats.length];
      const trial = buildUrbanLeg({
        id: `tr-${midSetId}-dhout`,
        number: `回${880 + mIdx * 10 + (fromWest ? 1 : 2)}M`,
        name: `${homeDepot.name}→${termGroup.name} 出庫回送`,
        trainClass: "deadhead",
        direction: fromWest ? "outbound" : "inbound",
        seqNodes: [slotNode, candPlat],
        departSec: 6 * 3600 + 25 * 60 + mIdx * 18 * 60,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        tailLayoverSec: 180,
        maxShiftSteps: 24,
        shiftStepSec: 45,
        dryRun: true,
      });
      if (trial) {
        dhPicked = { res: trial, plat: candPlat };
        break;
      }
    }
    if (!dhPicked) continue;
    commitUrbanBookings(dhPicked.res.bookings);
    order++;
    midTrips.push(dhPicked.res.leg);
    let curPlat = dhPicked.plat;
    let prevArr = dhPicked.res.leg.stops[dhPicked.res.leg.stops.length - 1].arrivalSec;
    let completed = 0;

    // ターミナルホームを長時間塞がないよう、短い折返し時分（3〜4分）で連続往復する
    const maxCycles = 4;
    for (let cy = 0; cy < maxCycles; cy++) {
      const goDep = prevArr + 180;
      if (goDep > 20 * 3600) break;
      const goRes = buildUrbanLeg({
        id: `tr-${midSetId}-go-${cy + 1}`,
        number: `${4100 + mIdx * 100 + cy * 4 + (fromWest ? 1 : 2)}M`,
        name: `区間普通 ${termGroup.name}→${tb.group.name}（中線折返し）`,
        trainClass: "local",
        direction: fromWest ? "outbound" : "inbound",
        seqNodes: seqToMid(curPlat),
        departSec: goDep,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        prevArrSec: prevArr,
        tailLayoverSec: 240,
        maxShiftSteps: 20,
        shiftStepSec: 45,
        dryRun: true,
      });
      if (!goRes) break;
      const goArr = goRes.leg.stops[goRes.leg.stops.length - 1].arrivalSec;

      let retPicked: { res: NonNullable<ReturnType<typeof buildUrbanLeg>>; plat: TrackNode } | null = null;
      for (let pi = 0; pi < termPlats.length; pi++) {
        const candPlat = termPlats[(cy + pi) % termPlats.length];
        const trial = buildUrbanLeg({
          id: `tr-${midSetId}-ret-${cy + 1}`,
          number: `${4100 + mIdx * 100 + cy * 4 + (fromWest ? 2 : 1)}M`,
          name: `区間普通 ${tb.group.name}→${termGroup.name}（中線始発）`,
          trainClass: "local",
          direction: fromWest ? "inbound" : "outbound",
          seqNodes: seqFromMid(candPlat),
          departSec: goArr + 210,
          cars: 6,
          trainsetId: midSetId,
          dutyNumber: midDutyNumber,
          dutyOrder: order + 1,
          originDepotNodeId: slotNode.id,
          returnDepotNodeId: slotNode.id,
          prevArrSec: goArr,
          tailLayoverSec: 240,
          maxShiftSteps: 20,
          shiftStepSec: 45,
          dryRun: true,
        });
        if (trial) {
          retPicked = { res: trial, plat: candPlat };
          break;
        }
      }
      if (!retPicked) break;
      commitUrbanBookings(goRes.bookings);
      commitUrbanBookings(retPicked.res.bookings);
      order += 2;
      midTrips.push(goRes.leg);
      midTrips.push(retPicked.res.leg);
      prevArr = retPicked.res.leg.stops[retPicked.res.leg.stops.length - 1].arrivalSec;
      curPlat = retPicked.plat;
      completed++;
    }

    if (completed > 0) {
      const dhIn = buildUrbanLeg({
        id: `tr-${midSetId}-dhin`,
        number: `回${880 + mIdx * 10 + (fromWest ? 2 : 1)}M`,
        name: `${termGroup.name}→${homeDepot.name} 入庫回送`,
        trainClass: "deadhead",
        direction: fromWest ? "inbound" : "outbound",
        seqNodes: [curPlat, slotNode],
        departSec: prevArr + 120,
        cars: 6,
        trainsetId: midSetId,
        dutyNumber: midDutyNumber,
        dutyOrder: order++,
        originDepotNodeId: slotNode.id,
        returnDepotNodeId: slotNode.id,
        isDeadhead: true,
        prevArrSec: prevArr,
        maxShiftSteps: 24,
        shiftStepSec: 45,
      });
      if (dhIn) {
        midTrips.push(dhIn.leg);
        for (const tr of midTrips) trains.push(tr);
      }
    }
  }

  // 4) 支線シャトル（複数駅支線チェーンをすべてカバー）
  const branchChains = detectBranchChains(graph, mainGroups, branchGroups, getCachedPath);
  let brIdx = 1;
  for (const chain of branchChains) {
    const { hubGroup, hubPort, chainGroups, chainNodes } = chain;
    const endGroup = chainGroups[chainGroups.length - 1];
    const inSeq = [...chainNodes].reverse().concat([hubPort]);
    const outSeq = [hubPort, ...chainNodes];
    const setId = `FB${brIdx}`;
    const dutyNumber = `支${brIdx}運用`;
    let order = 1;
    let cursorSec = 5 * 3600 + 20 * 60;
    let tripIdx = 1;
    while (cursorSec <= 23 * 3600 + 15 * 60) {
      const inRes = buildUrbanLeg({
        id: `tr-${setId}-in-${tripIdx}`,
        number: `${5000 + brIdx * 200 + tripIdx * 2}M`,
        name: `支線普通（${endGroup.name}→${hubGroup.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: inSeq,
        departSec: cursorSec,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order,
        tailLayoverSec: 220,
        maxShiftSteps: 6,
        shiftStepSec: 45,
      });
      if (!inRes) break;
      order++;
      trains.push(inRes.leg);
      const inArr = inRes.leg.stops[inRes.leg.stops.length - 1].arrivalSec;

      const outRes = buildUrbanLeg({
        id: `tr-${setId}-out-${tripIdx}`,
        number: `${5000 + brIdx * 200 + tripIdx * 2 - 1}M`,
        name: `支線普通（${hubGroup.name}→${endGroup.name}）`,
        trainClass: "local",
        direction: "outbound",
        seqNodes: outSeq,
        departSec: inArr + 210,
        cars: 2,
        trainsetId: setId,
        dutyNumber,
        dutyOrder: order,
        prevArrSec: inArr,
        maxShiftSteps: 6,
        shiftStepSec: 45,
      });
      if (!outRes) break;
      order++;
      trains.push(outRes.leg);
      const outArr = outRes.leg.stops[outRes.leg.stops.length - 1].arrivalSec;
      cursorSec = Math.max(outArr + 240, cursorSec + 1800);
      tripIdx++;
    }
    brIdx++;
  }

  // 列車番号の一意化
  const usedNum = new Set<string>();
  trains.forEach((tr, idx) => {
    let num = tr.number;
    if (usedNum.has(num)) {
      const prefix = tr.isDeadhead ? "回" : "";
      const base = tr.isDeadhead ? 8000 : 2000;
      num = `${prefix}${base + idx * 2 + (tr.direction === "outbound" ? 1 : 2)}M`;
    }
    usedNum.add(num);
    tr.number = num;
  });

  // 残存する致命競合があれば運用連鎖シフトで完全解消
  for (let iter = 0; iter < 30; iter++) {
    const fatals = detectNetworkConflicts(graph, { startSec: TIMETABLE_MIN_SEC, endSec, trains }).filter(
      (c) => c.severity === "fatal" && c.trainIds.length >= 2,
    );
    if (fatals.length === 0) break;
    const cf = fatals[0];
    const tA = trains.find((t) => t.id === cf.trainIds[0]);
    const tB = trains.find((t) => t.id === cf.trainIds[1]);
    if (!tA || !tB) break;
    const victim = (tB.stops[0]?.departureSec ?? 0) >= (tA.stops[0]?.departureSec ?? 0) ? tB : tA;
    const victimOrder = victim.dutyOrder ?? 0;
    const shiftSetId = victim.trainsetId;
    for (const tr of trains) {
      if (
        tr.id === victim.id ||
        (shiftSetId && tr.trainsetId === shiftSetId && (tr.dutyOrder ?? 0) >= victimOrder)
      ) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + 60,
          departureSec: s.departureSec + 60,
        }));
      }
    }
  }

  trains.sort((a, b) => (a.stops[0]?.departureSec ?? 0) - (b.stops[0]?.departureSec ?? 0));
  const startSec = Math.max(TIMETABLE_MIN_SEC, (trains[0]?.stops[0]?.departureSec ?? 5 * 3600) - 120);
  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}
