import { curveSpeedLimitKmh, refreshEdgeGeometry, solveCubicConnection } from "./bezier";
import { createSignalAspectConfig, getEdgeAllowedDirections } from "./control";
import { ensureClassPresets, ensureTrainsets } from "./timetable";
import {
  buildDepotTopology,
  buildStationTopology,
  computeRoutePathWithWaypoints,
  detectNetworkConflicts,
  getStationDisplayGroups,
  splitEdgeAtPoint,
} from "./topology";
import type {
  DemandMap,
  Timetable,
  TrackEdge,
  TrackGraph,
  TrackNode,
  TrackSignal,
  TrainClass,
  TrainSchedule,
  TrainStop,
} from "./types";

/**
 * 広域連続需要マップ（25.2km × 15.75km）から、物理1線エッジを基本単位とする
 * 真の配線トポロジ（複線・複々線・1単位番線数の駅・梯子分岐車庫・両渡りシーサス・単線支線・信号機）を自動生成する。
 */
export function autoGenerateTrackNetwork(demandMap: DemandMap): TrackGraph {
  const sourcePoints = demandMap.demandField?.towns?.length
    ? demandMap.demandField.towns.map((t) => ({
        name: t.name,
        position: t.position,
        isMajor: t.kind === "cbd" || t.kind === "city",
        isCbd: t.kind === "cbd",
        kind: t.kind,
      }))
    : demandMap.zones.map((z) => ({
        name: z.name,
        position: z.position,
        isMajor: z.category === "hub" || z.category === "office",
        isCbd: z.category === "office",
        kind: z.category === "office" ? ("cbd" as const) : ("city" as const),
      }));

  const midY = demandMap.heightMeters * 0.5;
  const byCorridor = [...sourcePoints].sort(
    (a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY),
  );
  const mainTowns = byCorridor
    .slice(0, Math.min(8, sourcePoints.length))
    .sort((a, b) => a.position.x - b.position.x);
  const branchCandidates = byCorridor
    .slice(mainTowns.length)
    .sort((a, b) => Math.abs(a.position.y - midY) - Math.abs(b.position.y - midY));

  let graph: TrackGraph = { nodes: [], edges: [], crossovers: [], signals: [], stationGroups: [], platforms: [] };

  const mainStations: ReturnType<typeof buildStationTopology>[] = [];
  // 8駅幹線: 2面4線/5線の待避・緩急接続駅（st-3, st-5, st-7）＋3線中線駅（st-6）＋2線通過駅（st-2, st-4）
  const mainTrackCounts = [3, 2, 5, 2, 4, 3, 4, 3];

  let cumulativeKm = 0;
  for (let i = 0; i < mainTowns.length; i++) {
    const pt = mainTowns[i];
    const prev = i > 0 ? mainTowns[i - 1] : null;
    const next = i < mainTowns.length - 1 ? mainTowns[i + 1] : null;
    const tx = (next?.position.x ?? pt.position.x) - (prev?.position.x ?? pt.position.x);
    const ty = (next?.position.y ?? pt.position.y) - (prev?.position.y ?? pt.position.y);
    let angle = Math.atan2(ty, tx);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
    angle = Math.max(-0.28, Math.min(0.28, angle));

    if (i > 0) {
      cumulativeKm +=
        Math.hypot(pt.position.x - mainTowns[i - 1].position.x, pt.position.y - mainTowns[i - 1].position.y) / 1000;
    }

    const tc = mainTrackCounts[i] ?? 2;
    const stRes = buildStationTopology(graph, {
      id: `st-${i + 1}`,
      name: pt.name,
      position: { ...pt.position },
      orientationRad: angle,
      trackCount: tc,
      arrangement: "island",
      km: Number(cumulativeKm.toFixed(2)),
      maxSpeedKmh: 110,
      controlSystem: i >= 2 ? "ATC" : "ATS",
    });
    graph = stRes.graph;
    mainStations.push(stRes);
  }

  let edgeSeq = 1;
  let sigSeq = 1;

  // どのシード・接続位置でも基準 R >= 160m を下回らない 3次ベジェ幾何ソルバ
  const solveSafeEdgeGeometry = (
    p0: { x: number; y: number },
    startTan: { x: number; y: number },
    p3: { x: number; y: number },
    endTan: { x: number; y: number },
    minR = 175,
  ) => {
    const solved = solveCubicConnection({
      start: p0,
      startTangent: startTan,
      end: p3,
      endTangent: endTan,
      minAllowedRadiusM: minR,
    });
    if (solved.minRadiusM >= 165) {
      return solved;
    }
    if (solved.suggestedCorrection && solved.suggestedCorrection.minRadiusM >= 165) {
      const checked = refreshEdgeGeometry({
        id: "tmp",
        fromNodeId: "a",
        toNodeId: "b",
        p0,
        p1: solved.suggestedCorrection.p1,
        p2: solved.suggestedCorrection.p2,
        p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 100,
        minCurveRadiusM: solved.suggestedCorrection.minRadiusM,
        lengthM: solved.lengthM,
        blockCount: 1,
      });
      if (checked.minCurveRadiusM >= 165) {
        return {
          ...solved,
          p1: checked.p1,
          p2: checked.p2,
          lengthM: checked.lengthM,
          minRadiusM: checked.minCurveRadiusM,
        };
      }
    }
    // フォールバック: 弦方向へ制御点を寄せて確実に緩曲線化する
    const dx = p3.x - p0.x;
    const dy = p3.y - p0.y;
    const chord = Math.max(1, Math.hypot(dx, dy));
    const ux = dx / chord;
    const uy = dy / chord;
    const t0Len = Math.hypot(startTan.x, startTan.y) || 1;
    const t1Len = Math.hypot(endTan.x, endTan.y) || 1;
    const s0 = { x: startTan.x / t0Len, y: startTan.y / t0Len };
    const s1 = { x: endTan.x / t1Len, y: endTan.y / t1Len };
    for (const blend of [0.35, 0.6, 0.8, 1.0]) {
      const d0x = s0.x * (1 - blend) + ux * blend;
      const d0y = s0.y * (1 - blend) + uy * blend;
      const d1x = s1.x * (1 - blend) + ux * blend;
      const d1y = s1.y * (1 - blend) + uy * blend;
      const d0n = Math.hypot(d0x, d0y) || 1;
      const d1n = Math.hypot(d1x, d1y) || 1;
      const h = chord * 0.33;
      const cand = refreshEdgeGeometry({
        id: "tmp",
        fromNodeId: "a",
        toNodeId: "b",
        p0,
        p1: { x: p0.x + (d0x / d0n) * h, y: p0.y + (d0y / d0n) * h },
        p2: { x: p3.x - (d1x / d1n) * h, y: p3.y - (d1y / d1n) * h },
        p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 100,
        minCurveRadiusM: 999999,
        lengthM: chord,
        blockCount: 1,
      });
      if (cand.minCurveRadiusM >= 165 || blend === 1.0) {
        return {
          ...solved,
          p1: cand.p1,
          p2: cand.p2,
          lengthM: cand.lengthM,
          minRadiusM: cand.minCurveRadiusM,
        };
      }
    }
    return solved;
  };

  const connectPair = (
    fromNode: TrackNode,
    toNode: TrackNode,
    opts: {
      maxSpeedKmh: number;
      controlSystem: TrackEdge["controlSystem"];
      dir: "forward" | "backward" | "both";
      preset: "3-aspect" | "4-aspect";
      leaveTerminalThroatFree?: "start" | "end" | "none";
    },
  ): TrackEdge => {
    const startTan = { x: Math.cos(fromNode.orientationRad ?? 0), y: Math.sin(fromNode.orientationRad ?? 0) };
    const endTan = { x: Math.cos(toNode.orientationRad ?? 0), y: Math.sin(toNode.orientationRad ?? 0) };
    const solved = solveSafeEdgeGeometry(fromNode.position, startTan, toNode.position, endTan, 175);
    const eid = `e-m-${edgeSeq++}`;
    const edge = refreshEdgeGeometry({
      id: eid,
      fromNodeId: fromNode.id,
      toNodeId: toNode.id,
      p0: solved.p0,
      p1: solved.p1,
      p2: solved.p2,
      p3: solved.p3,
      tracks: 1,
      gradePermille: 4,
      controlSystem: opts.controlSystem,
      maxSpeedKmh: opts.maxSpeedKmh,
      minCurveRadiusM: solved.minRadiusM,
      lengthM: solved.lengthM,
      blockCount: 2,
      edgeRole: "mainline",
    });

    // 両端シーサス渡り線の外側に信号を置く（スロート区間を双方向フリーにして折返し進入を可能にする）
    const isLongCore = edge.lengthM > 2600 && opts.leaveTerminalThroatFree === "none";
    const tFwdStarter = opts.leaveTerminalThroatFree === "start" ? 0.34 : 0.16;
    const tFwdBlock = 0.46;
    const tFwdHome1 = isLongCore ? 0.74 : 0.70;
    const tFwdHome2 = 0.90;

    const tBwdStarter = opts.leaveTerminalThroatFree === "end" ? 0.62 : 0.84;
    const tBwdBlock = 0.54;
    const tBwdHome1 = isLongCore ? 0.26 : 0.30;
    const tBwdHome2 = 0.10;

    const newSigs: TrackSignal[] = [];
    if (opts.dir === "forward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: tFwdStarter,
        direction: "forward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdBlock,
          direction: "forward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
      if (isLongCore) {
        // 第1場内（5現示: R/YY/Y/YG/G）→ 第2場内（短閉塞で YY 警戒を現示）
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `1場${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdHome1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: eid,
          t: tFwdHome2,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 1800 && opts.leaveTerminalThroatFree !== "end") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: eid,
          t: opts.leaveTerminalThroatFree === "start" ? 0.86 : tFwdHome1,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      }
    }
    if (opts.dir === "backward" || opts.dir === "both") {
      newSigs.push({
        id: `sig-${sigSeq++}`,
        name: `S${sigSeq - 1}`,
        edgeId: eid,
        t: tBwdStarter,
        direction: "backward",
        aspectConfig: createSignalAspectConfig(opts.preset),
        kind: "starter",
      });
      if (edge.lengthM > 2000) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `S${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdBlock,
          direction: "backward",
          aspectConfig: createSignalAspectConfig(opts.preset),
          kind: "block",
        });
      }
      if (isLongCore) {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `1場${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("5-aspect"),
          kind: "home",
        });
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `2場${sigSeq - 1}`,
          edgeId: eid,
          t: tBwdHome2,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      } else if (edge.lengthM > 1800 && opts.leaveTerminalThroatFree !== "start") {
        newSigs.push({
          id: `sig-${sigSeq++}`,
          name: `場${sigSeq - 1}`,
          edgeId: eid,
          t: opts.leaveTerminalThroatFree === "end" ? 0.14 : tBwdHome1,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("4-aspect"),
          kind: "home",
        });
      }
    }
    graph = {
      ...graph,
      edges: [...graph.edges, edge],
      signals: [...(graph.signals ?? []), ...newSigs],
    };
    return edge;
  };

  // 3番線以上の駅は直前・直後に複線↔複数ホームの分岐/合流スロートを挟み、駅間は常に複線に統一する
  const stationPorts: Array<{
    westOut: TrackNode;
    westIn: TrackNode;
    eastOut: TrackNode;
    eastIn: TrackNode;
  }> = [];

  for (let i = 0; i < mainStations.length; i++) {
    const st = mainStations[i];
    const k = st.westNodes.length;
    if (k <= 2) {
      stationPorts.push({
        westOut: st.westNodes[0],
        westIn: st.westNodes[k - 1],
        eastOut: st.eastNodes[0],
        eastIn: st.eastNodes[k - 1],
      });
      continue;
    }

    const ang = st.group.orientationRad;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const spanDy = Math.hypot(
      st.westNodes[k - 1].position.x - st.westNodes[0].position.x,
      st.westNodes[k - 1].position.y - st.westNodes[0].position.y,
    );
    // S字分岐で R >= 220m を十分確保できるスロート長
    const throatLenM = Math.max(420, Math.ceil(34 * Math.sqrt(spanDy)));

    const offsetAlong = (n: TrackNode, dist: number) => ({
      x: Math.round((n.position.x + c * dist) * 10) / 10,
      y: Math.round((n.position.y + s * dist) * 10) / 10,
    });

    const twOut: TrackNode = {
      id: `${st.group.id}-tw-out`,
      name: `${st.group.name}西分岐(下)`,
      kind: "junction",
      position: offsetAlong(st.westNodes[0], -throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const twIn: TrackNode = {
      id: `${st.group.id}-tw-in`,
      name: `${st.group.name}西分岐(上)`,
      kind: "junction",
      position: offsetAlong(st.westNodes[k - 1], -throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const teOut: TrackNode = {
      id: `${st.group.id}-te-out`,
      name: `${st.group.name}東分岐(下)`,
      kind: "junction",
      position: offsetAlong(st.eastNodes[0], throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };
    const teIn: TrackNode = {
      id: `${st.group.id}-te-in`,
      name: `${st.group.name}東分岐(上)`,
      kind: "junction",
      position: offsetAlong(st.eastNodes[k - 1], throatLenM),
      tracks: 1,
      hasPassingSiding: false,
      canTurnback: false,
      km: st.group.km,
      orientationRad: ang,
      stationGroupId: st.group.id,
    };

    const throatNodes = [twOut, twIn, teOut, teIn];
    const throatEdges: TrackEdge[] = [];
    const tan = { x: c, y: s };
    const mkThroatEdge = (
      id: string,
      fromN: TrackNode,
      toN: TrackNode,
      role: "mainline" | "turnout",
    ) => {
      const solved = solveSafeEdgeGeometry(fromN.position, tan, toN.position, tan, 180);
      throatEdges.push(
        refreshEdgeGeometry({
          id,
          fromNodeId: fromN.id,
          toNodeId: toN.id,
          p0: solved.p0,
          p1: solved.p1,
          p2: solved.p2,
          p3: solved.p3,
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: role === "mainline" ? 110 : 55,
          minCurveRadiusM: solved.minRadiusM,
          lengthM: solved.lengthM,
          blockCount: 1,
          edgeRole: role,
          stationGroupId: st.group.id,
          turnoutNumber: role === "turnout" ? 12 : undefined,
        }),
      );
    };

    // 主本線（外側1番線・k番線）は直線通過
    mkThroatEdge(`${st.group.id}-thw-out-0`, twOut, st.westNodes[0], "mainline");
    mkThroatEdge(`${st.group.id}-the-out-0`, st.eastNodes[0], teOut, "mainline");
    mkThroatEdge(`${st.group.id}-thw-in-${k - 1}`, twIn, st.westNodes[k - 1], "mainline");
    mkThroatEdge(`${st.group.id}-the-in-${k - 1}`, st.eastNodes[k - 1], teIn, "mainline");

    // 副本線・中線（内側番線）は複線スロートから分岐・合流（奇数の真ん中は上下共用）
    const outMaxIdx = Math.floor((k - 1) / 2);
    const inMinIdx = Math.ceil((k - 1) / 2);
    for (let idx = 1; idx < k - 1; idx++) {
      if (idx <= outMaxIdx) {
        mkThroatEdge(`${st.group.id}-thw-out-${idx}`, twOut, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-out-${idx}`, st.eastNodes[idx], teOut, "turnout");
      }
      if (idx >= inMinIdx) {
        mkThroatEdge(`${st.group.id}-thw-in-${idx}`, twIn, st.westNodes[idx], "turnout");
        mkThroatEdge(`${st.group.id}-the-in-${idx}`, st.eastNodes[idx], teIn, "turnout");
      }
    }

    graph = {
      ...graph,
      nodes: [...graph.nodes, ...throatNodes],
      edges: [...graph.edges, ...throatEdges],
    };

    stationPorts.push({
      westOut: twOut,
      westIn: twIn,
      eastOut: teOut,
      eastIn: teIn,
    });
  }

  for (let i = 0; i < mainStations.length - 1; i++) {
    const a = mainStations[i];
    const pA = stationPorts[i];
    const pB = stationPorts[i + 1];
    const isFirstSeg = i === 0;
    const isLastSeg = i === mainStations.length - 2;
    const throatFree = isFirstSeg ? "start" : isLastSeg ? "end" : "none";
    const ctrl: TrackEdge["controlSystem"] = i === 1 || i === 2 ? "ATC" : "ATS";

    // 駅間は常に複線（下り1本・上り1本）に統一
    const fwdEdge = connectPair(pA.eastOut, pB.westOut, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "forward",
      preset: "4-aspect",
      leaveTerminalThroatFree: throatFree,
    });
    const bwdEdge = connectPair(pA.eastIn, pB.westIn, {
      maxSpeedKmh: 110,
      controlSystem: ctrl,
      dir: "backward",
      preset: "4-aspect",
      leaveTerminalThroatFree: throatFree,
    });

    // 両端駅外側に実シーサスクロッシング（両渡り線 2 本交差・スパン>=520m で R>=160m 保証）
    if ((isFirstSeg || isLastSeg) && fwdEdge.lengthM > 1600 && bwdEdge.lengthM > 1600) {
      const evalPt = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        return {
          x: u * u * u * e.p0.x + 3 * u * u * t * e.p1.x + 3 * u * t * t * e.p2.x + t * t * t * e.p3.x,
          y: u * u * u * e.p0.y + 3 * u * u * t * e.p1.y + 3 * u * t * t * e.p2.y + t * t * t * e.p3.y,
        };
      };
      const evalTan = (e: TrackEdge, t: number) => {
        const u = 1 - t;
        const dx =
          3 * u * u * (e.p1.x - e.p0.x) +
          6 * u * t * (e.p2.x - e.p1.x) +
          3 * t * t * (e.p3.x - e.p2.x);
        const dy =
          3 * u * u * (e.p1.y - e.p0.y) +
          6 * u * t * (e.p2.y - e.p1.y) +
          3 * t * t * (e.p3.y - e.p2.y);
        const len = Math.hypot(dx, dy) || 1;
        return { x: dx / len, y: dy / len };
      };
      const spanDist = Math.max(540, Math.min(820, fwdEdge.lengthM * 0.22));
      const t1 = isFirstSeg ? 0.06 : Math.max(0.55, 0.92 - spanDist / fwdEdge.lengthM);
      const t2Adj = isFirstSeg
        ? Math.min(0.32, t1 + spanDist / fwdEdge.lengthM)
        : 0.92;

      const nF1: TrackNode = { id: `n-xo-${edgeSeq}-f1`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nF2: TrackNode = { id: `n-xo-${edgeSeq}-f2`, name: "渡り分岐", kind: "junction", position: evalPt(fwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB1: TrackNode = { id: `n-xo-${edgeSeq}-b1`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t1), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };
      const nB2: TrackNode = { id: `n-xo-${edgeSeq}-b2`, name: "渡り分岐", kind: "junction", position: evalPt(bwdEdge, t2Adj), tracks: 1, hasPassingSiding: false, canTurnback: false, km: a.group.km };

      const tanF1 = evalTan(fwdEdge, t1);
      const tanF2 = evalTan(fwdEdge, t2Adj);
      const tanB1 = evalTan(bwdEdge, t1);
      const tanB2 = evalTan(bwdEdge, t2Adj);

      const t2Rel = (t2Adj - t1) / (1 - t1);
      graph = splitEdgeAtPoint(graph, fwdEdge.id, t1, nF1);
      graph = splitEdgeAtPoint(graph, `${fwdEdge.id}-b`, t2Rel, nF2);
      graph = splitEdgeAtPoint(graph, bwdEdge.id, t1, nB1);
      graph = splitEdgeAtPoint(graph, `${bwdEdge.id}-b`, t2Rel, nB2);

      const realF1 = graph.nodes.find((n) => n.id === nF1.id)!;
      const realF2 = graph.nodes.find((n) => n.id === nF2.id)!;
      const realB1 = graph.nodes.find((n) => n.id === nB1.id)!;
      const realB2 = graph.nodes.find((n) => n.id === nB2.id)!;

      const xo1Id = `e-xo-${edgeSeq++}`;
      const xo2Id = `e-xo-${edgeSeq++}`;
      const sXo1 = solveSafeEdgeGeometry(realF1.position, tanF1, realB2.position, tanB2, 175);
      const sXo2 = solveSafeEdgeGeometry(realB1.position, tanB1, realF2.position, tanF2, 175);
      const xo1 = refreshEdgeGeometry({
        id: xo1Id,
        fromNodeId: realF1.id,
        toNodeId: realB2.id,
        p0: sXo1.p0,
        p1: sXo1.p1,
        p2: sXo1.p2,
        p3: sXo1.p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 55,
        minCurveRadiusM: sXo1.minRadiusM,
        lengthM: sXo1.lengthM,
        blockCount: 1,
        edgeRole: "crossover",
        turnoutNumber: 12,
      });
      const xo2 = refreshEdgeGeometry({
        id: xo2Id,
        fromNodeId: realB1.id,
        toNodeId: realF2.id,
        p0: sXo2.p0,
        p1: sXo2.p1,
        p2: sXo2.p2,
        p3: sXo2.p3,
        tracks: 1,
        gradePermille: 0,
        controlSystem: "ATS",
        maxSpeedKmh: 55,
        minCurveRadiusM: sXo2.minRadiusM,
        lengthM: sXo2.lengthM,
        blockCount: 1,
        edgeRole: "crossover",
        turnoutNumber: 12,
      });
      graph = {
        ...graph,
        edges: [...graph.edges, xo1, xo2],
        crossovers: [
          ...graph.crossovers,
          { id: `xo-sc-${xo1Id}`, nodeId: realF1.id, edgeId: xo1Id, kind: "scissors", turnoutNumber: 12 },
          { id: `xo-sc-${xo2Id}`, nodeId: realB1.id, edgeId: xo2Id, kind: "scissors", turnoutNumber: 12 },
        ],
      };
    }
  }

  // 両端駅（始端・終端）に実車庫ヤード（西6線・東3線）を構築し、緩曲線の入出庫線で接続
  const firstSt = mainStations[0];
  const lastSt = mainStations[mainStations.length - 1];
  if (firstSt) {
    const targetPort = firstSt.westNodes[firstSt.westNodes.length - 1];
    const entryX = Math.max(2800, targetPort.position.x - 1400);
    const dx = Math.abs(targetPort.position.x - entryX);
    const dy = Math.min(380, Math.max(240, dx * 0.3));
    const entryY = Math.min(demandMap.heightMeters - 1800, targetPort.position.y + dy);
    const westDepot = buildDepotTopology(graph, {
      id: "depot-west",
      name: `${firstSt.group.name}車両基地`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: Math.PI,
      stablingCapacity: 8,
      km: 0,
    });
    graph = westDepot.graph;
    const sLead = solveSafeEdgeGeometry(
      westDepot.entryNode.position,
      { x: 1, y: 0 },
      targetPort.position,
      { x: Math.cos(firstSt.group.orientationRad), y: Math.sin(firstSt.group.orientationRad) },
      175,
    );
    const leadEdge = refreshEdgeGeometry({
      id: `e-depot-west-lead`,
      fromNodeId: westDepot.entryNode.id,
      toNodeId: targetPort.id,
      p0: sLead.p0,
      p1: sLead.p1,
      p2: sLead.p2,
      p3: sLead.p3,
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 45,
      minCurveRadiusM: sLead.minRadiusM,
      lengthM: sLead.lengthM,
      blockCount: 1,
      edgeRole: "depot_lead",
      turnoutNumber: 10,
    });
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  if (lastSt) {
    const targetPort = lastSt.eastNodes[lastSt.eastNodes.length - 1];
    const entryX = Math.min(demandMap.widthMeters - 2300, targetPort.position.x + 1400);
    const dx = Math.abs(entryX - targetPort.position.x);
    const dy = Math.min(380, Math.max(240, dx * 0.3));
    const entryY = Math.min(demandMap.heightMeters - 1800, targetPort.position.y + dy);
    const eastDepot = buildDepotTopology(graph, {
      id: "depot-east",
      name: `${lastSt.group.name}電留線`,
      entryPosition: { x: entryX, y: entryY },
      orientationRad: 0,
      stablingCapacity: 6,
      km: Number((lastSt.group.km + 1.2).toFixed(2)),
    });
    graph = eastDepot.graph;
    const sLead = solveSafeEdgeGeometry(
      targetPort.position,
      { x: Math.cos(lastSt.group.orientationRad), y: Math.sin(lastSt.group.orientationRad) },
      eastDepot.entryNode.position,
      { x: 1, y: 0 },
      175,
    );
    const leadEdge = refreshEdgeGeometry({
      id: `e-depot-east-lead`,
      fromNodeId: targetPort.id,
      toNodeId: eastDepot.entryNode.id,
      p0: sLead.p0,
      p1: sLead.p1,
      p2: sLead.p2,
      p3: sLead.p3,
      tracks: 1,
      gradePermille: 0,
      controlSystem: "ATS",
      maxSpeedKmh: 45,
      minCurveRadiusM: sLead.minRadiusM,
      lengthM: sLead.lengthM,
      blockCount: 1,
      edgeRole: "depot_lead",
      turnoutNumber: 10,
    });
    graph = { ...graph, edges: [...graph.edges, leadEdge] };
  }

  // 単線支線を1本自動生成（st-3 の中線 p3 から十分な距離の都市へ接続し R >= 160m を保証）
  if (mainStations.length >= 3 && branchCandidates.length >= 1) {
    const hub = mainStations[2];
    const brTown =
      branchCandidates.find(
        (t) => Math.hypot(t.position.x - hub.group.position.x, t.position.y - hub.group.position.y) >= 3200,
      ) ?? branchCandidates[0];
    const brAngle = Math.atan2(
      brTown.position.y - hub.group.position.y,
      brTown.position.x - hub.group.position.x,
    );
    let normAngle = brAngle;
    if (normAngle > Math.PI / 2) normAngle -= Math.PI;
    if (normAngle < -Math.PI / 2) normAngle += Math.PI;
    normAngle = Math.max(-0.42, Math.min(0.42, normAngle));
    const brDistKm = Math.hypot(
      brTown.position.x - hub.group.position.x,
      brTown.position.y - hub.group.position.y,
    ) / 1000;

    const brStation = buildStationTopology(graph, {
      id: "st-branch-1",
      name: brTown.name,
      position: { ...brTown.position },
      orientationRad: normAngle,
      trackCount: 2,
      arrangement: "island",
      km: Number((hub.group.km + brDistKm).toFixed(2)),
      maxSpeedKmh: 85,
      controlSystem: "ATS",
    });
    graph = brStation.graph;

    const midIdx = Math.floor(hub.eastNodes.length / 2);
    const hubBranchPort =
      brTown.position.x >= hub.group.position.x
        ? hub.eastNodes[midIdx]
        : hub.westNodes[midIdx];
    const brTargetPort =
      brTown.position.x >= hub.group.position.x ? brStation.westNodes[0] : brStation.eastNodes[0];

    const brSolved = solveSafeEdgeGeometry(
      hubBranchPort.position,
      {
        x: brTown.position.x >= hub.group.position.x ? Math.cos(hub.group.orientationRad) : -Math.cos(hub.group.orientationRad),
        y: brTown.position.x >= hub.group.position.x ? Math.sin(hub.group.orientationRad) : -Math.sin(hub.group.orientationRad),
      },
      brTargetPort.position,
      {
        x: brTown.position.x >= hub.group.position.x ? Math.cos(normAngle) : -Math.cos(normAngle),
        y: brTown.position.x >= hub.group.position.x ? Math.sin(normAngle) : -Math.sin(normAngle),
      },
      175,
    );
    const brEdgeId = `e-branch-1`;
    graph = {
      ...graph,
      edges: [
        ...graph.edges,
        refreshEdgeGeometry({
          id: brEdgeId,
          fromNodeId: hubBranchPort.id,
          toNodeId: brTargetPort.id,
          p0: brSolved.p0,
          p1: brSolved.p1,
          p2: brSolved.p2,
          p3: brSolved.p3,
          tracks: 1,
          gradePermille: 8,
          controlSystem: "ATS",
          maxSpeedKmh: 85,
          minCurveRadiusM: brSolved.minRadiusM,
          lengthM: brSolved.lengthM,
          blockCount: 2,
          edgeRole: "mainline",
        }),
      ],
      signals: [
        ...(graph.signals ?? []),
        {
          id: `sig-${sigSeq++}`,
          name: `支1`,
          edgeId: brEdgeId,
          t: 0.25,
          direction: "forward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "block",
        },
        {
          id: `sig-${sigSeq++}`,
          name: `支2`,
          edgeId: brEdgeId,
          t: 0.75,
          direction: "backward",
          aspectConfig: createSignalAspectConfig("3-aspect"),
          kind: "block",
        },
      ],
    };
  }

  // 複数番線駅の各ホーム出口（epe / epw）に、外部接続方向を保持する出発信号機を自動設置する
  const starterSignals: TrackSignal[] = [];
  const existingSigKey = new Set(
    (graph.signals ?? []).map((s) => `${s.edgeId}|${s.direction}`),
  );
  const platEdges = graph.edges.filter((e) => e.edgeRole === "platform" && e.stationGroupId);
  for (const pe of platEdges) {
    const isEastHalf = pe.id.includes("-epe");
    const isWestHalf = pe.id.includes("-epw");
    if (!isEastHalf && !isWestHalf) continue;
    const outerNodeId = isEastHalf ? pe.toNodeId : pe.fromNodeId;
    const extEdges = graph.edges.filter(
      (e) => e.id !== pe.id && (e.fromNodeId === outerNodeId || e.toNodeId === outerNodeId),
    );
    if (extEdges.length === 0) continue;

    let canExit = false;
    for (const ext of extEdges) {
      const al = getEdgeAllowedDirections(ext, graph.signals);
      if (ext.fromNodeId === outerNodeId) {
        if (al.forward) canExit = true;
      } else {
        if (al.backward) canExit = true;
      }
    }

    const exitDir: "forward" | "backward" = isEastHalf ? "forward" : "backward";
    const sigT = isEastHalf ? 0.96 : 0.04;
    const pNum = pe.platformNumber ?? 1;

    // 実物と同様、出発信号機は発車方向のみの単方向信号（背面進入可・両方向矢印表示）として設置する
    if (canExit && !existingSigKey.has(`${pe.id}|${exitDir}`)) {
      starterSignals.push({
        id: `sig-${sigSeq++}`,
        name: `出${pNum}${isEastHalf ? "E" : "W"}`,
        edgeId: pe.id,
        t: sigT,
        direction: exitDir,
        allowBackEntry: true,
        aspectConfig: createSignalAspectConfig("3-aspect"),
        kind: "starter",
      });
      existingSigKey.add(`${pe.id}|${exitDir}`);
    }
  }
  if (starterSignals.length > 0) {
    graph = {
      ...graph,
      signals: [...(graph.signals ?? []), ...starterSignals],
    };
  }

  return graph;
}

function estimateTravelSecFromPath(
  path: NonNullable<ReturnType<typeof computeRoutePathWithWaypoints>>,
  trainClass: TrainClass,
  isStopStart: boolean,
  isStopEnd: boolean,
): number {
  let total = 0;
  for (const step of path) {
    const edge = step.edge;
    const curveCap = curveSpeedLimitKmh(edge.minCurveRadiusM, edge.maxSpeedKmh);
    const classFactor =
      trainClass === "express" ? 0.84 : trainClass === "rapid" ? 0.79 : trainClass === "deadhead" ? 0.75 : 0.72;
    const cruiseKmh = Math.max(25, Math.min(edge.maxSpeedKmh, curveCap) * classFactor);
    const baseSec = edge.lengthM / (cruiseKmh / 3.6);
    total += baseSec * 1.13;
  }
  return Math.max(50, Math.round(total + (isStopStart ? 18 : 0) + (isStopEnd ? 18 : 0)));
}

/**
 * 既存路線網に対して、重複なし車庫出庫・ワープなし連続運用・運行開始時＝終了時車両配置一致の
 * ダイヤを自動生成する。
 */
export function autoGenerateTimetable(_demandMap: DemandMap, graph: TrackGraph): Timetable {
  const startSec = 7 * 3600;
  const endSec = 11 * 3600;

  const groups = getStationDisplayGroups(graph);
  const stationGroups = groups.filter((g) => g.kind === "station");
  const depotGroups = groups.filter((g) => g.kind === "depot");

  const mainGroups = stationGroups
    .filter((g) => !g.id.startsWith("st-branch"))
    .sort((a, b) => a.km - b.km);
  const branchGroups = stationGroups.filter((g) => g.id.startsWith("st-branch"));

  if (mainGroups.length < 2) {
    return { startSec, endSec, trains: [] };
  }

  const getGroupNodes = (g: (typeof mainGroups)[number]) =>
    g.nodeIds
      .map((id) => graph.nodes.find((n) => n.id === id))
      .filter((n): n is TrackNode => Boolean(n));

  const pickPlatform = (
    g: (typeof mainGroups)[number],
    dir: "outbound" | "inbound",
    useSiding = false,
  ): TrackNode | null => {
    const members = getGroupNodes(g);
    if (members.length === 0) return null;
    if (members.length === 1) return members[0];
    if (dir === "outbound") {
      return useSiding && members.length >= 4 ? members[1] : members[0];
    }
    return useSiding && members.length >= 4 ? members[members.length - 2] : members[members.length - 1];
  };

  const westDepot = depotGroups[0];
  const eastDepot = depotGroups[depotGroups.length - 1] ?? depotGroups[0];
  const westSlots = westDepot ? getGroupNodes(westDepot) : [];
  const eastSlots = eastDepot ? getGroupNodes(eastDepot) : [];

  const trains: TrainSchedule[] = [];

  const buildLeg = (params: {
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
  }): TrainSchedule | null => {
    const seq = params.seqNodes;
    if (seq.length < 2) return null;
    const stops: TrainStop[] = [];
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
      const dwell = pass
        ? 0
        : isDepot
          ? 20
          : isEnd
            ? 40
            : isOvertakeStop
              ? 180
              : params.trainClass === "express"
                ? 30
                : 35;

      if (i > 0) {
        const path = computeRoutePathWithWaypoints(graph, seq[i - 1].id, node.id, []);
        if (!path || path.length === 0) return null;
        t += estimateTravelSecFromPath(path, params.trainClass, !stops[stops.length - 1].pass, !pass) + 15;
      }

      stops.push({
        nodeId: node.id,
        arrivalSec: t,
        departureSec: t + dwell,
        pass,
        passTimeSpecified: pass ? false : undefined,
        platform: node.platformNumber ?? (params.direction === "outbound" ? 1 : 2),
        overtakeWait: isOvertakeStop,
        turnback: i === seq.length - 1,
      });
      t += dwell;
    }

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
      stops,
      dutyNumber: params.dutyNumber,
      dutyOrder: params.dutyOrder,
    };
  };

  // 到達可能な駅番線シーケンス（終端折返しで渡り線を通れるよう、両端駅は発着同一ノードを優先）
  const outNodes = mainGroups
    .map((g) => pickPlatform(g, "outbound"))
    .filter((n): n is TrackNode => Boolean(n));
  const inNodes = [...mainGroups]
    .reverse()
    .map((g) => pickPlatform(g, "inbound"))
    .filter((n): n is TrackNode => Boolean(n));

  // 西終端の車庫接続側ノード（depot-west と直結する番線）
  const westTermNode =
    westSlots.length > 0
      ? getGroupNodes(mainGroups[0]).find((n) => computeRoutePathWithWaypoints(graph, westSlots[0].id, n.id, [])) ??
        outNodes[0]
      : outNodes[0];
  // 東終端の車庫接続側ノード（depot-east と直結する番線）
  const eastTermNode =
    eastSlots.length > 0
      ? getGroupNodes(mainGroups[mainGroups.length - 1]).find((n) =>
          computeRoutePathWithWaypoints(graph, n.id, eastSlots[0].id, []),
        ) ?? inNodes[0]
      : inNodes[0];

  // 反対側から来て終端折返しする編成用の別番線（出庫列車との単線スロート競合を回避）
  const eastTurnCand = outNodes[outNodes.length - 1];
  const eastTurnNode =
    eastTurnCand &&
    eastTurnCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    computeRoutePathWithWaypoints(graph, outNodes[outNodes.length - 2].id, eastTurnCand.id, []) &&
    computeRoutePathWithWaypoints(graph, eastTurnCand.id, inNodes[1].id, [])
      ? eastTurnCand
      : eastTermNode;

  const westTurnCand = outNodes[0];
  const westTurnNode =
    westTurnCand &&
    westTurnCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    computeRoutePathWithWaypoints(graph, inNodes[inNodes.length - 2].id, westTurnCand.id, []) &&
    computeRoutePathWithWaypoints(graph, westTurnCand.id, outNodes[1].id, [])
      ? westTurnCand
      : westTermNode;

  const eastMembers = getGroupNodes(mainGroups[mainGroups.length - 1]);
  const westMembers = getGroupNodes(mainGroups[0]);
  const eastTurnLocal = eastTurnNode;
  const eastMidCand = eastMembers[1];
  const eastTurnFast =
    eastMidCand &&
    eastMidCand.id !== eastTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    computeRoutePathWithWaypoints(graph, outNodes[outNodes.length - 2].id, eastMidCand.id, []) &&
    computeRoutePathWithWaypoints(graph, eastMidCand.id, inNodes[1].id, [])
      ? eastMidCand
      : eastTurnLocal;

  const westTurnLocal = westTurnNode;
  const westMidCand = westMembers[1];
  const westTurnFast =
    westMidCand &&
    westMidCand.id !== westTermNode.id &&
    outNodes.length >= 2 &&
    inNodes.length >= 2 &&
    computeRoutePathWithWaypoints(graph, inNodes[inNodes.length - 2].id, westMidCand.id, []) &&
    computeRoutePathWithWaypoints(graph, westMidCand.id, outNodes[1].id, [])
      ? westMidCand
      : westTurnLocal;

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
    const valid = chain.filter((c): c is TrainSchedule => Boolean(c));
    for (const c of valid) trains.push(c);
  };

  // 1) 西車両基地発着 7編成（01〜07運用・各4スジ = 28本。普通・快速・特急＋待避/緩急接続）
  const westSpecs = [
    { setId: "F01", dutyNumber: "01運用", slotIdx: 0, baseDep: startSec - 420, cls: "local" as TrainClass, cars: 4, outNum: "101M", inNum: "102M", dhOut: "回801M", dhIn: "回802M", outSiding: ["st-3"], inSiding: ["st-5"] },
    { setId: "F02", dutyNumber: "02運用", slotIdx: 1, baseDep: startSec + 60, cls: "rapid" as TrainClass, cars: 6, outNum: "303M", inNum: "304M", dhOut: "回803M", dhIn: "回804M", outSiding: [], inSiding: [] },
    { setId: "F03", dutyNumber: "03運用", slotIdx: 2, baseDep: startSec + 420, cls: "local" as TrainClass, cars: 4, outNum: "105M", inNum: "106M", dhOut: "回805M", dhIn: "回806M", outSiding: ["st-5"], inSiding: ["st-3"] },
    { setId: "F04", dutyNumber: "04運用", slotIdx: 3, baseDep: startSec + 840, cls: "express" as TrainClass, cars: 6, outNum: "7M", inNum: "8M", dhOut: "回807M", dhIn: "回808M", outSiding: [], inSiding: [] },
    { setId: "F05", dutyNumber: "05運用", slotIdx: 4, baseDep: startSec + 1260, cls: "local" as TrainClass, cars: 4, outNum: "109M", inNum: "110M", dhOut: "回809M", dhIn: "回810M", outSiding: ["st-3"], inSiding: ["st-5"] },
    { setId: "F06", dutyNumber: "06運用", slotIdx: 5, baseDep: startSec + 1680, cls: "rapid" as TrainClass, cars: 6, outNum: "311M", inNum: "312M", dhOut: "回811M", dhIn: "回812M", outSiding: [], inSiding: [] },
    { setId: "F07", dutyNumber: "07運用", slotIdx: 6, baseDep: startSec + 2100, cls: "local" as TrainClass, cars: 4, outNum: "113M", inNum: "114M", dhOut: "回813M", dhIn: "回814M", outSiding: ["st-5"], inSiding: ["st-3"] },
  ];

  for (const sp of westSpecs) {
    const slotNode = westSlots[sp.slotIdx];
    const startSt = westTermNode;
    const endSt = sp.cls === "local" ? eastTurnLocal : eastTurnFast;
    if (!slotNode || !startSt || !endSt) continue;

    const leg1 = buildLeg({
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
      dutyOrder: 1,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (!leg1) continue;

    const leg2 = buildLeg({
      id: `tr-${sp.setId}-out`,
      number: sp.outNum,
      name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "outbound",
      seqNodes: buildOutSeq(startSt, endSt, sp.outSiding),
      departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 90,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 2,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      overtakeGroupIds: sp.outSiding,
    });
    if (!leg2) continue;

    const leg3 = buildLeg({
      id: `tr-${sp.setId}-in`,
      number: sp.inNum,
      name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "inbound",
      seqNodes: buildInSeq(endSt, startSt, sp.inSiding),
      departSec: leg2.stops[leg2.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 3,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      overtakeGroupIds: sp.inSiding,
    });
    if (!leg3) continue;

    const leg4 = buildLeg({
      id: `tr-${sp.setId}-dhin`,
      number: sp.dhIn,
      name: `${mainGroups[0].name}→${westDepot.name} 入庫回送`,
      trainClass: "deadhead",
      direction: "inbound",
      seqNodes: [startSt, slotNode],
      departSec: leg3.stops[leg3.stops.length - 1].arrivalSec + 90,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 4,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (leg4) appendChain([leg1, leg2, leg3, leg4]);
  }

  // 2) 東電留線発着 4編成（11〜14運用・各4スジ = 16本。普通・快速・特急＋待避/緩急接続）
  const eastSpecs = [
    { setId: "F11", dutyNumber: "11運用", slotIdx: 0, baseDep: startSec - 180, cls: "local" as TrainClass, cars: 4, inNum: "122M", outNum: "121M", dhOut: "回822M", dhIn: "回821M", inSiding: ["st-5"], outSiding: ["st-3"] },
    { setId: "F12", dutyNumber: "12運用", slotIdx: 1, baseDep: startSec + 300, cls: "rapid" as TrainClass, cars: 6, inNum: "324M", outNum: "323M", dhOut: "回824M", dhIn: "回823M", inSiding: [], outSiding: [] },
    { setId: "F13", dutyNumber: "13運用", slotIdx: 2, baseDep: startSec + 780, cls: "local" as TrainClass, cars: 4, inNum: "126M", outNum: "125M", dhOut: "回826M", dhIn: "回825M", inSiding: ["st-3"], outSiding: ["st-5"] },
    { setId: "F14", dutyNumber: "14運用", slotIdx: 3, baseDep: startSec + 1200, cls: "express" as TrainClass, cars: 6, inNum: "28M", outNum: "27M", dhOut: "回828M", dhIn: "回827M", inSiding: [], outSiding: [] },
  ];

  for (const sp of eastSpecs) {
    const slotNode = eastSlots[sp.slotIdx];
    const startSt = eastTermNode;
    const endSt = sp.cls === "local" ? westTurnLocal : westTurnFast;
    if (!slotNode || !startSt || !endSt) continue;

    const leg1 = buildLeg({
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
      dutyOrder: 1,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (!leg1) continue;

    const leg2 = buildLeg({
      id: `tr-${sp.setId}-in`,
      number: sp.inNum,
      name: `${classLabel(sp.cls)} 上り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "inbound",
      seqNodes: buildInSeq(startSt, endSt, sp.inSiding),
      departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 90,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 2,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      overtakeGroupIds: sp.inSiding,
    });
    if (!leg2) continue;

    const leg3 = buildLeg({
      id: `tr-${sp.setId}-out`,
      number: sp.outNum,
      name: `${classLabel(sp.cls)} 下り（${sp.dutyNumber}）`,
      trainClass: sp.cls,
      direction: "outbound",
      seqNodes: buildOutSeq(endSt, startSt, sp.outSiding),
      departSec: leg2.stops[leg2.stops.length - 1].arrivalSec + 180,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 3,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      overtakeGroupIds: sp.outSiding,
    });
    if (!leg3) continue;

    const leg4 = buildLeg({
      id: `tr-${sp.setId}-dhin`,
      number: sp.dhIn,
      name: `${mainGroups[mainGroups.length - 1].name}→${eastDepot.name} 入庫回送`,
      trainClass: "deadhead",
      direction: "outbound",
      seqNodes: [startSt, slotNode],
      departSec: leg3.stops[leg3.stops.length - 1].arrivalSec + 90,
      cars: sp.cars,
      trainsetId: sp.setId,
      dutyNumber: sp.dutyNumber,
      dutyOrder: 4,
      originDepotNodeId: slotNode.id,
      returnDepotNodeId: slotNode.id,
      isDeadhead: true,
    });
    if (leg4) appendChain([leg1, leg2, leg3, leg4]);
  }

  // 3) 支線駅夜間滞泊 1編成（2往復4本: 502M → 501M → 504M → 503M, 21運用）
  if (branchGroups.length > 0 && mainGroups.length >= 3) {
    const hub = mainGroups[2];
    const br = branchGroups[0];
    const brHome = graph.nodes.find((n) => n.id === br.representativeNodeId);
    const hubPort = getGroupNodes(hub).find(
      (n) =>
        brHome &&
        computeRoutePathWithWaypoints(graph, brHome.id, n.id, []) &&
        computeRoutePathWithWaypoints(graph, n.id, brHome.id, []),
    );
    if (brHome && hubPort) {
      const leg1 = buildLeg({
        id: "tr-F21-1",
        number: "502M",
        name: `支線普通（${br.name}→${hub.name}）`,
        trainClass: "local",
        direction: "inbound",
        seqNodes: [brHome, hubPort],
        departSec: startSec + 300,
        cars: 2,
        trainsetId: "F21",
        dutyNumber: "21運用",
        dutyOrder: 1,
      });
      const leg2 = leg1
        ? buildLeg({
            id: "tr-F21-2",
            number: "501M",
            name: `支線普通（${hub.name}→${br.name}）`,
            trainClass: "local",
            direction: "outbound",
            seqNodes: [hubPort, brHome],
            departSec: leg1.stops[leg1.stops.length - 1].arrivalSec + 240,
            cars: 2,
            trainsetId: "F21",
            dutyNumber: "21運用",
            dutyOrder: 2,
          })
        : null;
      const leg3 = leg2
        ? buildLeg({
            id: "tr-F21-3",
            number: "504M",
            name: `支線普通（${br.name}→${hub.name}）`,
            trainClass: "local",
            direction: "inbound",
            seqNodes: [brHome, hubPort],
            departSec: leg2.stops[leg2.stops.length - 1].arrivalSec + 360,
            cars: 2,
            trainsetId: "F21",
            dutyNumber: "21運用",
            dutyOrder: 3,
          })
        : null;
      const leg4 = leg3
        ? buildLeg({
            id: "tr-F21-4",
            number: "503M",
            name: `支線普通（${hub.name}→${br.name}）`,
            trainClass: "local",
            direction: "outbound",
            seqNodes: [hubPort, brHome],
            departSec: leg3.stops[leg3.stops.length - 1].arrivalSec + 240,
            cars: 2,
            trainsetId: "F21",
            dutyNumber: "21運用",
            dutyOrder: 4,
          })
        : null;
      if (leg1 && leg2 && leg3 && leg4) appendChain([leg1, leg2, leg3, leg4]);
      else if (leg1 && leg2) appendChain([leg1, leg2]);
    }
  }

  // 番線重複解消（同一 trainsetId の後続列車にも同じシフト量を連動適用しチェーン整合性を維持）
  const used = new Map<string, Array<{ start: number; end: number }>>();
  const grouped = new Map<string, TrainSchedule[]>();
  for (const tr of trains) {
    const key = tr.trainsetId ?? tr.id;
    const list = grouped.get(key) ?? [];
    list.push(tr);
    grouped.set(key, list);
  }
  for (const list of grouped.values()) {
    let chainShift = 0;
    for (const tr of list) {
      if (chainShift > 0) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + chainShift,
          departureSec: s.departureSec + chainShift,
        }));
      }
      let extraShift = 0;
      for (const s of tr.stops) {
        if (s.pass) continue;
        const key = `${s.nodeId}:${s.platform}`;
        const occs = used.get(key) ?? [];
        for (const occ of occs) {
          if (s.arrivalSec + extraShift < occ.end + 25 && occ.start - 25 < s.departureSec + extraShift) {
            extraShift = Math.max(extraShift, occ.end + 30 - s.arrivalSec);
          }
        }
      }
      if (extraShift > 0) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + extraShift,
          departureSec: s.departureSec + extraShift,
        }));
        chainShift += extraShift;
      }
      for (const s of tr.stops) {
        if (s.pass) continue;
        const key = `${s.nodeId}:${s.platform}`;
        const occs = used.get(key) ?? [];
        occs.push({ start: s.arrivalSec, end: s.departureSec });
        used.set(key, occs);
      }
    }
  }

  // 単線スロート・平面交差の致命競合を自動シフトで解消（最大12反復）
  for (let iter = 0; iter < 12; iter++) {
    const fatals = detectNetworkConflicts(graph, { startSec, endSec, trains }).filter(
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
      if (tr.id === victim.id || (shiftSetId && tr.trainsetId === shiftSetId && (tr.dutyOrder ?? 0) >= victimOrder)) {
        tr.stops = tr.stops.map((s) => ({
          ...s,
          arrivalSec: s.arrivalSec + 90,
          departureSec: s.departureSec + 90,
        }));
      }
    }
  }

  const baseTt: Timetable = { startSec, endSec, trains };
  return {
    ...baseTt,
    trainsets: ensureTrainsets(graph, baseTt),
    classPresets: ensureClassPresets(graph, baseTt),
  };
}
