import { computeRoutePathWithWaypoints, getStationDisplayGroups } from "./topology";
import type { TrackGraph, TrackNode } from "./types";

export interface TimeInterval {
  start: number;
  end: number;
  dir?: "forward" | "backward";
  trainsetId?: string;
}

export interface ResourceTimeline {
  platforms: Map<string, TimeInterval[]>;
  edges: Map<string, TimeInterval[]>;
  crossings: Map<string, TimeInterval[]>;
}

export function createResourceTimeline(): ResourceTimeline {
  return {
    platforms: new Map(),
    edges: new Map(),
    crossings: new Map(),
  };
}

export function pushInterval(map: Map<string, TimeInterval[]>, key: string, item: TimeInterval) {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

export function hasIntervalConflict(
  list: TimeInterval[] | undefined,
  start: number,
  end: number,
  bufferSec: number,
  checkDir?: { dir: "forward" | "backward"; tracks: number; sameDirBufferSec: number },
  ignoreTrainsetId?: string,
): boolean {
  if (!list || list.length === 0) return false;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (ignoreTrainsetId && it.trainsetId === ignoreTrainsetId) continue;
    if (checkDir) {
      if (checkDir.tracks >= 2 && it.dir === checkDir.dir) {
        if (start < it.end + checkDir.sameDirBufferSec && it.start < end + checkDir.sameDirBufferSec) {
          return true;
        }
        continue;
      }
      if (checkDir.tracks >= 2 && it.dir !== checkDir.dir) {
        continue;
      }
      const buf = it.dir === checkDir.dir ? checkDir.sameDirBufferSec : bufferSec;
      if (start < it.end + buf && it.start < end + buf) return true;
      continue;
    }
    if (start < it.end + bufferSec && it.start < end + bufferSec) {
      return true;
    }
  }
  return false;
}

/**
 * 支線専用端ホーム（e-branch-* が直接接続するハブ駅番線ノード ID）を抽出する。
 * 本線列車の番線選定から除外することで、支線シャトルと本線列車の番線競合を防止する。
 */
export function detectDedicatedBranchPlatformIds(graph: TrackGraph): Set<string> {
  const result = new Set<string>();
  const branchPortIds = new Set<string>();
  for (const e of graph.edges) {
    if (e.id.startsWith("e-branch-")) {
      branchPortIds.add(e.fromNodeId);
      branchPortIds.add(e.toNodeId);
    }
  }
  if (branchPortIds.size === 0) return result;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const portId of branchPortIds) {
    const port = nodeById.get(portId);
    if (!port || !port.stationGroupId || port.stationGroupId.startsWith("st-branch")) continue;
    const platNum = port.platformNumber;
    if (!platNum) continue;
    const center = graph.nodes.find(
      (n) =>
        n.stationGroupId === port.stationGroupId &&
        n.kind === "station" &&
        n.platformNumber === platNum,
    );
    if (center) result.add(center.id);
  }
  return result;
}

interface BranchChainInfo {
  hubGroup: ReturnType<typeof getStationDisplayGroups>[number];
  hubPort: TrackNode;
  chainGroups: Array<ReturnType<typeof getStationDisplayGroups>[number]>;
  chainNodes: TrackNode[];
}

/**
 * 複数の支線・複数駅の支線（hub → br1 → br2 → ...）を連結鎖として検出し、
 * ハブ駅の接続端ホームと各支線駅の代表ホーム列を返す。
 */
export function detectBranchChains(
  graph: TrackGraph,
  mainGroups: ReturnType<typeof getStationDisplayGroups>,
  branchGroups: ReturnType<typeof getStationDisplayGroups>,
  getCachedPath: (fromId: string, toId: string) => ReturnType<typeof computeRoutePathWithWaypoints>,
): BranchChainInfo[] {
  if (branchGroups.length === 0 || mainGroups.length === 0) return [];
  const mainGroupIds = new Set(mainGroups.map((g) => g.id));
  const branchGroupById = new Map(branchGroups.map((g) => [g.id, g]));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  // 駅グループ間の直接隣接関係（支線駅↔支線駅、本線ハブ↔支線駅）を構築
  const adjBranch = new Map<string, Set<string>>();
  const hubCandidatesForBranch = new Map<string, Array<{ hubGroupId: string; hubPortNodeId: string }>>();

  const groupOfNode = (nodeId: string): string | null => {
    const nd = nodeById.get(nodeId);
    return nd?.stationGroupId ?? null;
  };

  for (const e of graph.edges) {
    if (e.edgeRole === "platform" || e.edgeRole === "stabling") continue;
    const gA = groupOfNode(e.fromNodeId);
    const gB = groupOfNode(e.toNodeId);
    if (!gA || !gB || gA === gB) continue;
    const aIsBr = branchGroupById.has(gA);
    const bIsBr = branchGroupById.has(gB);
    if (aIsBr && bIsBr) {
      if (!adjBranch.has(gA)) adjBranch.set(gA, new Set());
      if (!adjBranch.has(gB)) adjBranch.set(gB, new Set());
      adjBranch.get(gA)!.add(gB);
      adjBranch.get(gB)!.add(gA);
    } else if (aIsBr && mainGroupIds.has(gB)) {
      const port = nodeById.get(e.toNodeId);
      const center = port?.platformNumber
        ? graph.nodes.find((n) => n.stationGroupId === gB && n.kind === "station" && n.platformNumber === port.platformNumber)
        : undefined;
      const list = hubCandidatesForBranch.get(gA) ?? [];
      list.push({ hubGroupId: gB, hubPortNodeId: center?.id ?? mainGroups.find((m) => m.id === gB)!.representativeNodeId });
      hubCandidatesForBranch.set(gA, list);
    } else if (bIsBr && mainGroupIds.has(gA)) {
      const port = nodeById.get(e.fromNodeId);
      const center = port?.platformNumber
        ? graph.nodes.find((n) => n.stationGroupId === gA && n.kind === "station" && n.platformNumber === port.platformNumber)
        : undefined;
      const list = hubCandidatesForBranch.get(gB) ?? [];
      list.push({ hubGroupId: gA, hubPortNodeId: center?.id ?? mainGroups.find((m) => m.id === gA)!.representativeNodeId });
      hubCandidatesForBranch.set(gB, list);
    }
  }

  const visited = new Set<string>();
  const chains: BranchChainInfo[] = [];

  for (const br of branchGroups) {
    if (visited.has(br.id)) continue;
    // BFS で連結成分を収集
    const comp: string[] = [];
    const q = [br.id];
    visited.add(br.id);
    while (q.length > 0) {
      const cur = q.shift()!;
      comp.push(cur);
      for (const nxt of adjBranch.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }

    // ハブに直結している支線入口駅を探す
    let entryBrId = comp.find((id) => (hubCandidatesForBranch.get(id)?.length ?? 0) > 0);
    let hubGroup: ReturnType<typeof getStationDisplayGroups>[number] | null = null;
    let hubPort: TrackNode | null = null;

    if (entryBrId) {
      const cand = hubCandidatesForBranch.get(entryBrId)![0];
      hubGroup = mainGroups.find((g) => g.id === cand.hubGroupId) ?? null;
      hubPort = nodeById.get(cand.hubPortNodeId) ?? null;
    }

    // 手動配線などで中間ジャンクションを挟んでいる場合のフォールバック: 最短往復経路のハブを探索
    if (!hubGroup || !hubPort) {
      let bestRoundTripM = Number.POSITIVE_INFINITY;
      for (const brId of comp) {
        const bg = branchGroupById.get(brId)!;
        const brHome = nodeById.get(bg.representativeNodeId);
        if (!brHome) continue;
        for (const mg of mainGroups) {
          for (const nid of mg.nodeIds) {
            const pOut = getCachedPath(brHome.id, nid);
            const pIn = getCachedPath(nid, brHome.id);
            if (!pOut || !pIn) continue;
            const totalM =
              pOut.reduce((s, st) => s + st.edge.lengthM, 0) +
              pIn.reduce((s, st) => s + st.edge.lengthM, 0);
            if (totalM < bestRoundTripM) {
              bestRoundTripM = totalM;
              entryBrId = brId;
              hubGroup = mg;
              hubPort = nodeById.get(nid) ?? null;
            }
          }
        }
      }
    }
    if (!entryBrId || !hubGroup || !hubPort) continue;

    // entryBrId から奥側終端まで BFS 順に並べる
    const orderedIds: string[] = [];
    const seenOrder = new Set<string>([entryBrId]);
    const oq = [entryBrId];
    while (oq.length > 0) {
      const cur = oq.shift()!;
      orderedIds.push(cur);
      for (const nxt of adjBranch.get(cur) ?? []) {
        if (!seenOrder.has(nxt)) {
          seenOrder.add(nxt);
          oq.push(nxt);
        }
      }
    }
    const chainGroups = orderedIds
      .map((id) => branchGroupById.get(id))
      .filter((g): g is ReturnType<typeof getStationDisplayGroups>[number] => Boolean(g));
    const chainNodes = chainGroups
      .map((g) => nodeById.get(g.representativeNodeId))
      .filter((n): n is TrackNode => Boolean(n));
    if (chainNodes.length === 0) continue;

    chains.push({ hubGroup, hubPort, chainGroups, chainNodes });
  }

  return chains;
}

/**
 * 既存路線網（任意の手動編集・単線・平面交差・複数支線を含む）に対して、
 * 資源予約型スケジューラで 03:00〜26:00 終日ダイヤ（始発05時台〜終電24時台、支線増発、
 * ラッシュ停車時分延長・交互発着・待避/緩急接続・開始遅延ゼロ・fatal競合ゼロ）を自動生成する。
 */
