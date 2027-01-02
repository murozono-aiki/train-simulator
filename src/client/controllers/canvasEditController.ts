import { refreshEdgeGeometry, type SnapTarget } from "../../core/bezier";
import { createSignalAspectConfig } from "../../core/control";
import {
  addOrUpdateDemandNucleus,
  applyTerrainBrush,
  removeDemandNucleus,
} from "../../core/demand";
import { updateTrainWaypoints } from "../../core/timetable";
import {
  buildDepotTopology,
  buildParallelTrackBundle,
  buildStationTopology,
  computeNodeOrientation,
  deleteStationOrDepotGroup,
  deleteStopMarkerNode,
  getStationDisplayGroups,
  makeScurveEdge,
  placeStopMarkerOnEdge,
  splitEdgeAtPoint,
} from "../../core/topology";
import type {
  Point2D,
  RouteWaypoint,
  SignalAspectPreset,
  TrackGraph,
  TrackSignal,
} from "../../core/types";
import type { BuildTrackEvent } from "../canvas/mapCanvas";
import { trackCountLabel } from "../format";
import type { ViewHost } from "../views/viewHost";

export interface CanvasEditHost extends ViewHost {
  buildStationTrackCount: number;
  buildStationArrangement: "island" | "side" | "none";
  buildDepotCapacity: number;
  buildSignalPreset: SignalAspectPreset;
  buildSignalBackEntry: boolean;
  demandEditMode: "add-nucleus" | "remove-nucleus" | "river" | "hill";
  demandNucleusKind: "cbd" | "city" | "suburb" | "port" | "resort";
  demandNucleusName: string;
  nextSeq(): number;
}

export function handleEditDemandClickOp(host: CanvasEditHost, worldPos: Point2D) {
  if (!host.demandMap.demandField) {
    host.setBanner("需要グリッドがありません。", "warn");
    return;
  }
  if (host.demandEditMode === "add-nucleus") {
    const k = host.demandNucleusKind;
    const name = host.demandNucleusName.trim() || "新都心";
    host.commitDocumentEdit(
      "需要・地形編集",
      () => {
        host.demandMap = addOrUpdateDemandNucleus(host.demandMap, {
          id: `nuc-${Date.now().toString(36)}-${host.nextSeq()}`,
          name,
          kind: k,
          x: Math.round(worldPos.x),
          y: Math.round(worldPos.y),
          sigmaO: 2200,
          sigmaD: 2100,
          ampO: k === "suburb" ? 85 : k === "city" ? 68 : 48,
          ampD: k === "cbd" ? 95 : k === "city" ? 72 : 35,
        });
      },
      { resetSim: false, dirtyPanels: [], banner: { message: `都市核「${name}」を配置しました。`, kind: "ok" } },
    );
    host.renderCanvas();
  } else if (host.demandEditMode === "remove-nucleus") {
    const nuclei = host.demandMap.demandField.nuclei ?? [];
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
      host.setBanner("削除対象の都市核が近くに見つかりません。", "warn");
      return;
    }
    const targetId = bestId;
    host.commitDocumentEdit(
      "需要・地形編集",
      () => {
        host.demandMap = removeDemandNucleus(host.demandMap, targetId);
      },
      { resetSim: false, dirtyPanels: [], banner: { message: "都市核を削除しました。", kind: "info" } },
    );
    host.renderCanvas();
  } else {
    const isRiver = host.demandEditMode === "river";
    host.commitDocumentEdit(
      "需要・地形編集",
      () => {
        host.demandMap = applyTerrainBrush(host.demandMap, worldPos.x, worldPos.y, 2800, isRiver ? -28 : 28);
      },
      {
        resetSim: false,
        dirtyPanels: [],
        banner: {
          message: isRiver ? "河川・低地をペイントしました。" : "丘陵・高地をペイントしました。",
          kind: "ok",
        },
      },
    );
    host.renderCanvas();
  }
}

export function handleBuildTrackSegmentOp(host: CanvasEditHost, ev: BuildTrackEvent) {
  let graph = host.trackGraph;
  let startNodeId: string | undefined;
  const startIsExisting = Boolean(ev.startSnap);
  const endIsExisting = Boolean(ev.endSnap);

  if (ev.startSnap?.kind === "node" && ev.startSnap.nodeId) {
    startNodeId = ev.startSnap.nodeId;
  } else if (ev.startSnap?.kind === "edge" && ev.startSnap.edgeId && ev.startSnap.t !== undefined) {
    const seq = host.nextSeq();
    const jId = `n-jct-${seq}`;
    graph = splitEdgeAtPoint(graph, ev.startSnap.edgeId, ev.startSnap.t, {
      id: jId,
      name: `分岐${seq + 1}`,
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
    const seq = host.nextSeq();
    const jId = `n-jct-${seq}`;
    graph = splitEdgeAtPoint(graph, ev.endSnap.edgeId, ev.endSnap.t, {
      id: jId,
      name: `合流${seq + 1}`,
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
    idPrefix: `e-${Date.now().toString(36)}-${host.nextSeq()}`,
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

  const rTxt =
    Number.isFinite(bundle.minRadiusM) && bundle.minRadiusM < 20000
      ? `R=${Math.round(bundle.minRadiusM)}m`
      : "直線";
  const msg = bundle.isAutoCrossover
    ? `隣接線路を接続し、渡り線（#${bundle.estimatedTurnout} 推定 / ${rTxt}）を自動形成しました。`
    : `${trackCountLabel(ev.tracks)}（物理${ev.tracks}本）を敷設しました（最小${rTxt}）。`;

  host.commitDocumentEdit(
    "線路敷設",
    () => {
      host.trackGraph = bundle.graph;
      host.selectedEdgeId = bundle.createdEdgeIds[0] ?? null;
    },
    { resetSim: false, banner: { message: msg, kind: bundle.minRadiusM < 160 ? "warn" : "ok" } },
  );

  return {
    lastNodeId: bundle.lastNodeIds[0] ?? "",
    endPoint: ev.endPoint,
    endTangent: bundle.endTangent,
  };
}

export function handlePlaceStationOp(host: CanvasEditHost, point: Point2D, snap: SnapTarget | null) {
  const existingGroups = getStationDisplayGroups(host.trackGraph).filter((g) => g.kind === "station").length;
  const id = `st-${Date.now().toString(36)}-${host.nextSeq()}`;
  const name = `新駅${existingGroups + 1}`;
  let angle = 0;
  if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
    angle = Math.atan2(snap.tangent.y, snap.tangent.x);
    if (angle > Math.PI / 2) angle -= Math.PI;
    if (angle < -Math.PI / 2) angle += Math.PI;
  }

  host.commitDocumentEdit(
    "駅設置",
    () => {
      const built = buildStationTopology(host.trackGraph, {
        id,
        name,
        position: point,
        orientationRad: angle,
        trackCount: host.buildStationTrackCount,
        arrangement: host.buildStationArrangement,
      });
      let graph = built.graph;
      if (snap?.kind === "edge" && snap.edgeId && snap.t !== undefined) {
        const targetEdge = host.trackGraph.edges.find((e) => e.id === snap.edgeId);
        if (targetEdge) {
          const fromNode = graph.nodes.find((n) => n.id === targetEdge.fromNodeId);
          const toNode = graph.nodes.find((n) => n.id === targetEdge.toNodeId);
          if (fromNode && toNode) {
            graph = { ...graph, edges: graph.edges.filter((e) => e.id !== targetEdge.id) };
            for (let i = 0; i < built.westNodes.length; i++) {
              const wNode = built.westNodes[i];
              const eNode = built.eastNodes[i];
              graph = {
                ...graph,
                edges: [
                  ...graph.edges,
                  makeScurveEdge(`${id}-lw-${i + 1}`, fromNode.id, wNode.id, fromNode.position, wNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
                  makeScurveEdge(`${id}-le-${i + 1}`, eNode.id, toNode.id, eNode.position, toNode.position, angle, i === 0 ? "mainline" : "turnout", 12, targetEdge.maxSpeedKmh),
                ],
              };
            }
          }
        }
      }
      host.trackGraph = graph;
      host.selectedStationGroupId = id;
      host.selectedNodeId = built.centerNodes[0]?.id ?? null;
    },
    { banner: { message: `駅「${name}（${host.buildStationTrackCount}線・実番線配線）」を設置しました。`, kind: "ok" } },
  );
}

export function handlePlaceDepotOp(host: CanvasEditHost, point: Point2D, snap: SnapTarget | null) {
  const existingCount = getStationDisplayGroups(host.trackGraph).filter((g) => g.kind === "depot").length;
  const id = `depot-${Date.now().toString(36)}-${host.nextSeq()}`;
  const name = `車庫${existingCount + 1}`;
  host.commitDocumentEdit(
    "車庫設置",
    () => {
      const built = buildDepotTopology(host.trackGraph, {
        id,
        name,
        entryPosition: point,
        orientationRad: 0,
        stablingCapacity: host.buildDepotCapacity,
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
      host.trackGraph = graph;
      host.selectedStationGroupId = id;
      host.selectedNodeId = built.stablingNodes[0]?.id ?? null;
    },
    { banner: { message: `車庫「${name}（実留置${host.buildDepotCapacity}線・梯子分岐）」を設置しました。`, kind: "ok" } },
  );
}

export function handlePlaceStopMarkerOp(host: CanvasEditHost, edgeId: string, t: number) {
  const placed = placeStopMarkerOnEdge(host.trackGraph, edgeId, t);
  if (!placed) {
    host.setBanner("停止目標を設置できる線路エッジが見つかりません。", "warn");
    return;
  }
  host.commitDocumentEdit(
    "停止目標設置",
    () => {
      host.trackGraph = placed.graph;
      host.selectedNodeId = placed.node.id;
      host.selectedEdgeId = null;
      host.selectedSignalId = null;
    },
    { banner: { message: `停止目標「${placed.node.name}」を設置しました（入換・折返し経由地として利用可能）。`, kind: "ok" } },
  );
}

export function handlePlaceSignalOp(
  host: CanvasEditHost,
  edgeId: string,
  t: number,
  dir: "forward" | "backward" | "both",
) {
  const signals = [...(host.trackGraph.signals ?? [])];
  const preset = host.buildSignalPreset;
  const allowBackEntry = dir === "both" ? false : host.buildSignalBackEntry;
  const added: TrackSignal[] = [];

  if (dir === "forward" || dir === "both") {
    added.push({
      id: `sig-${Date.now().toString(36)}-${host.nextSeq()}`,
      name: `S${signals.length + added.length + 1}`,
      edgeId,
      t: Number(t.toFixed(2)),
      direction: "forward",
      allowBackEntry,
      aspectConfig: createSignalAspectConfig(preset),
    });
  }
  if (dir === "backward" || dir === "both") {
    added.push({
      id: `sig-${Date.now().toString(36)}-${host.nextSeq()}`,
      name: `S${signals.length + added.length + 1}`,
      edgeId,
      t: Number(t.toFixed(2)),
      direction: "backward",
      allowBackEntry,
      aspectConfig: createSignalAspectConfig(preset),
    });
  }

  host.commitDocumentEdit(
    "信号設置",
    () => {
      host.trackGraph = { ...host.trackGraph, signals: [...signals, ...added] };
      host.selectedSignalId = added[0]?.id ?? null;
    },
    {
      banner: {
        message: `信号機「${added.map((a) => a.name).join("・")}」を設置しました（${preset}）。配線・設備タブで現示・制限速度を自由に変更できます。`,
        kind: "ok",
      },
    },
  );
}

export function handlePickWaypointOp(host: CanvasEditHost, wpRaw: Omit<RouteWaypoint, "id">) {
  const tr = host.timetable.trains.find((t) => t.id === host.selectedTrainId);
  if (!tr) {
    host.setBanner("経由地を追加する対象列車を「時刻表・運用」タブで選択してください。", "warn");
    return;
  }
  const wp: RouteWaypoint = { ...wpRaw, id: `wp-${Date.now().toString(36)}-${host.nextSeq()}` };
  host.commitDocumentEdit(
    "経由地追加",
    () => {
      host.timetable = updateTrainWaypoints(host.timetable, tr.id, [...(tr.waypoints ?? []), wp]);
    },
    { banner: { message: `列車 ${tr.number} の経由地に「${wp.label}」を追加しました。`, kind: "ok" } },
  );
}

export function handleDeleteGroupOp(host: CanvasEditHost, groupId: string) {
  const res = deleteStationOrDepotGroup(host.trackGraph, groupId);
  if (!res) return;
  const kindLbl = res.kind === "depot" ? "車庫" : "駅";
  host.commitDocumentEdit(
    `${kindLbl}「${res.removedName}」全体を削除`,
    () => {
      host.trackGraph = res.graph;
      host.groupDraftById.delete(groupId);
      host.edgeDraftById.clear();
      host.signalDraftById.clear();
      if (host.selectedStationGroupId === groupId) {
        host.selectedStationGroupId = getStationDisplayGroups(host.trackGraph)[0]?.id ?? null;
      }
      if (host.selectedEdgeId && !host.trackGraph.edges.some((e) => e.id === host.selectedEdgeId)) {
        host.selectedEdgeId = host.trackGraph.edges[0]?.id ?? null;
      }
      if (host.selectedNodeId && !host.trackGraph.nodes.some((n) => n.id === host.selectedNodeId)) {
        host.selectedNodeId = host.trackGraph.nodes[0]?.id ?? null;
      }
      if (host.selectedSignalId && !(host.trackGraph.signals ?? []).some((s) => s.id === host.selectedSignalId)) {
        host.selectedSignalId = host.trackGraph.signals?.[0]?.id ?? null;
      }
    },
    { banner: { message: `${kindLbl}「${res.removedName}」全体を削除しました（元に戻すで復元可）。`, kind: "info" } },
  );
}

export function handleDeleteTargetOp(host: CanvasEditHost, kind: "edge" | "node" | "signal", id: string) {
  if (kind === "signal") {
    const sig = (host.trackGraph.signals ?? []).find((s) => s.id === id);
    const sigEdge = sig ? host.trackGraph.edges.find((e) => e.id === sig.edgeId) : undefined;
    if (sigEdge?.depotGroupId) {
      handleDeleteGroupOp(host, sigEdge.depotGroupId);
      return;
    }
    host.commitDocumentEdit(
      "信号削除",
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          signals: (host.trackGraph.signals ?? []).filter((s) => s.id !== id),
        };
        host.signalDraftById.delete(id);
        if (host.selectedSignalId === id) host.selectedSignalId = host.trackGraph.signals?.[0]?.id ?? null;
      },
      { banner: { message: `信号機「${sig?.name ?? id}」を削除しました（元に戻すで復元可）。`, kind: "info" } },
    );
    return;
  }

  if (kind === "edge") {
    const edge = host.trackGraph.edges.find((e) => e.id === id);
    if (edge?.stationGroupId) {
      handleDeleteGroupOp(host, edge.stationGroupId);
      return;
    }
    if (edge?.depotGroupId) {
      handleDeleteGroupOp(host, edge.depotGroupId);
      return;
    }
    host.commitDocumentEdit("線路削除", () => {
      host.trackGraph = {
        ...host.trackGraph,
        edges: host.trackGraph.edges.filter((e) => e.id !== id),
        signals: (host.trackGraph.signals ?? []).filter((s) => s.edgeId !== id),
        crossovers: host.trackGraph.crossovers.filter((x) => x.edgeId !== id),
      };
      host.edgeDraftById.delete(id);
      if (host.selectedEdgeId === id) host.selectedEdgeId = host.trackGraph.edges[0]?.id ?? null;
    });
    return;
  }

  const node = host.trackGraph.nodes.find((n) => n.id === id);
  if (node?.kind === "stop_marker") {
    host.commitDocumentEdit(
      "停止目標削除",
      () => {
        host.trackGraph = deleteStopMarkerNode(host.trackGraph, id);
        if (host.selectedNodeId === id) host.selectedNodeId = host.trackGraph.nodes[0]?.id ?? null;
      },
      { banner: { message: `停止目標「${node.name}」を削除し線路を復元しました。`, kind: "info" } },
    );
    return;
  }
  if (node?.stationGroupId) {
    handleDeleteGroupOp(host, node.stationGroupId);
    return;
  }
  if (node?.depotGroupId) {
    handleDeleteGroupOp(host, node.depotGroupId);
    return;
  }

  host.commitDocumentEdit("ノード削除", () => {
    const removedEdgeIds = new Set(
      host.trackGraph.edges.filter((e) => e.fromNodeId === id || e.toNodeId === id).map((e) => e.id),
    );
    host.trackGraph = {
      ...host.trackGraph,
      nodes: host.trackGraph.nodes.filter((n) => n.id !== id),
      edges: host.trackGraph.edges.filter((e) => !removedEdgeIds.has(e.id)),
      signals: (host.trackGraph.signals ?? []).filter((s) => !removedEdgeIds.has(s.edgeId)),
      crossovers: host.trackGraph.crossovers.filter(
        (x) => x.nodeId !== id && (!x.edgeId || !removedEdgeIds.has(x.edgeId)),
      ),
    };
    if (host.selectedNodeId === id) host.selectedNodeId = host.trackGraph.nodes[0]?.id ?? null;
  });
}

export function updateEdgeControlPointOp(
  host: CanvasEditHost,
  edgeId: string,
  which: "p1" | "p2",
  worldPos: Point2D,
) {
  if (host.isTrackEditingLocked()) return;
  host.trackGraph = {
    ...host.trackGraph,
    edges: host.trackGraph.edges.map((e) =>
      e.id === edgeId ? refreshEdgeGeometry({ ...e, [which]: worldPos }) : e,
    ),
  };
  const edDraft = host.edgeDraftById.get(edgeId);
  if (edDraft) {
    if (which === "p1") {
      edDraft.p1x = String(Math.round(worldPos.x));
      edDraft.p1y = String(Math.round(worldPos.y));
    } else {
      edDraft.p2x = String(Math.round(worldPos.x));
      edDraft.p2y = String(Math.round(worldPos.y));
    }
  }
  host.renderCanvas();
  if (host.isViewVisible("track")) {
    host.renderTrackEditorPane();
    host.clearPanelDirty("track");
  }
}

export function moveNodeAndEndpointsOp(host: CanvasEditHost, nodeId: string, worldPos: Point2D) {
  if (host.isTrackEditingLocked()) return;
  const oldNode = host.trackGraph.nodes.find((n) => n.id === nodeId);
  if (!oldNode) return;
  const dx = worldPos.x - oldNode.position.x;
  const dy = worldPos.y - oldNode.position.y;

  let graph: TrackGraph = {
    ...host.trackGraph,
    nodes: host.trackGraph.nodes.map((n) => (n.id === nodeId ? { ...n, position: worldPos } : n)),
    edges: host.trackGraph.edges.map((e) => {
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
  host.trackGraph = graph;
  host.renderCanvas();
}
