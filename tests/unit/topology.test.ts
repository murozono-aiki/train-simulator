import { describe, expect, it } from "vitest";
import { evaluateCubic } from "../../src/core/bezier";
import {
  detectNetworkConflicts,
  splitEdgeAtPoint,
  turnoutSpeedLimitKmh,
  verifyCrossoverRoute,
} from "../../src/core/topology";
import type { Crossover, Timetable, TrackGraph } from "../../src/core/types";

describe("渡り線・分岐器・トポロジ競合検出・De Casteljau 分割", () => {
  it("分岐器番数に応じた制限速度を返す", () => {
    expect(turnoutSpeedLimitKmh(8)).toBe(35);
    expect(turnoutSpeedLimitKmh(10)).toBe(45);
    expect(turnoutSpeedLimitKmh(12)).toBe(55);
    expect(turnoutSpeedLimitKmh(16)).toBe(70);
  });

  it("片渡りは逆方向進路を拒否し、両渡りは競合鎖錠時に拒否する", () => {
    const single: Crossover = {
      id: "xo-s",
      nodeId: "n1",
      kind: "single",
      turnoutNumber: 10,
      allowedDirection: "up-to-down",
    };
    expect(verifyCrossoverRoute(single, "up-to-down").allowed).toBe(true);
    expect(verifyCrossoverRoute(single, "up-to-down").speedLimitKmh).toBe(45);
    expect(verifyCrossoverRoute(single, "down-to-up").allowed).toBe(false);

    const scissors: Crossover = {
      id: "xo-x",
      nodeId: "n2",
      kind: "scissors",
      turnoutNumber: 12,
    };
    expect(verifyCrossoverRoute(scissors, "down-to-up", []).allowed).toBe(true);
    expect(verifyCrossoverRoute(scissors, "down-to-up", ["up-to-down"]).allowed).toBe(false);

    const faulted: Crossover = { ...scissors, faulted: true };
    expect(verifyCrossoverRoute(faulted, "up-to-down", [], false).allowed).toBe(false);
    expect(verifyCrossoverRoute(faulted, "up-to-down", [], true).speedLimitKmh).toBe(25);
  });

  it("単線行き違い不能・番線競合・車庫留置容量超過を検出する", () => {
    const graph: TrackGraph = {
      nodes: [
        { id: "d1", name: "甲車庫", kind: "depot", position: { x: -300, y: 0 }, tracks: 1, stablingCapacity: 1, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "a", name: "甲駅", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0.3 },
        { id: "b", name: "乙駅", kind: "station", position: { x: 1000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 1.3 },
      ],
      edges: [
        {
          id: "e1",
          fromNodeId: "a",
          toNodeId: "b",
          p0: { x: 0, y: 0 },
          p1: { x: 300, y: 0 },
          p2: { x: 700, y: 0 },
          p3: { x: 1000, y: 0 },
          tracks: 1,
          gradePermille: 0,
          controlSystem: "ATS",
          maxSpeedKmh: 90,
          minCurveRadiusM: 999999,
          lengthM: 1000,
          blockCount: 2,
        },
      ],
      crossovers: [],
    };
    const tt: Timetable = {
      startSec: 0,
      endSec: 3600,
      trains: [
        {
          id: "t1",
          number: "1M",
          name: "下り1",
          trainClass: "local",
          direction: "outbound",
          cars: 2,
          capacity: 250,
          trainsetId: "F1",
          originDepotNodeId: "d1",
          stops: [
            { nodeId: "a", arrivalSec: 100, departureSec: 120, pass: false, platform: 1 },
            { nodeId: "b", arrivalSec: 220, departureSec: 260, pass: false, platform: 1 },
          ],
        },
        {
          id: "t2",
          number: "2M",
          name: "上り2",
          trainClass: "local",
          direction: "inbound",
          cars: 2,
          capacity: 250,
          trainsetId: "F2",
          originDepotNodeId: "d1",
          stops: [
            { nodeId: "b", arrivalSec: 100, departureSec: 140, pass: false, platform: 1 },
            { nodeId: "a", arrivalSec: 260, departureSec: 300, pass: false, platform: 1 },
          ],
        },
        {
          id: "t3",
          number: "3M",
          name: "上り3（番線競合）",
          trainClass: "local",
          direction: "inbound",
          cars: 2,
          capacity: 250,
          stops: [
            { nodeId: "b", arrivalSec: 230, departureSec: 280, pass: false, platform: 1 },
            { nodeId: "a", arrivalSec: 380, departureSec: 420, pass: false, platform: 2 },
          ],
        },
      ],
    };
    const conflicts = detectNetworkConflicts(graph, tt);
    expect(conflicts.some((c) => c.kind === "single_track_collision")).toBe(true);
    expect(conflicts.some((c) => c.kind === "platform_conflict")).toBe(true);
    expect(conflicts.some((c) => c.kind === "depot_capacity")).toBe(true);
  });

  it("splitEdgeAtPoint が De Casteljau 分割で曲線形状を厳密に保持する", () => {
    const p0 = { x: 0, y: 0 };
    const p1 = { x: 400, y: 600 };
    const p2 = { x: 800, y: -400 };
    const p3 = { x: 1200, y: 200 };
    const graph: TrackGraph = {
      nodes: [
        { id: "n1", name: "始", kind: "station", position: p0, tracks: 4, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "n2", name: "終", kind: "station", position: p3, tracks: 4, hasPassingSiding: false, canTurnback: true, km: 1.5 },
      ],
      edges: [
        {
          id: "e-quad",
          fromNodeId: "n1",
          toNodeId: "n2",
          p0,
          p1,
          p2,
          p3,
          tracks: 4,
          gradePermille: 0,
          controlSystem: "CBTC",
          maxSpeedKmh: 120,
          minCurveRadiusM: 500,
          lengthM: 1500,
          blockCount: 4,
        },
      ],
      crossovers: [],
    };

    const split = splitEdgeAtPoint(graph, "e-quad", 0.5, {
      id: "n-mid",
      name: "中間駅",
      kind: "station",
      position: { x: 0, y: 0 },
      tracks: 4,
      platformLayout: "2p4t",
      hasPassingSiding: true,
      canTurnback: true,
      km: 0,
    });

    expect(split.edges).toHaveLength(2);
    expect(split.edges.every((e) => e.tracks === 4)).toBe(true);
    const midPt = evaluateCubic(p0, p1, p2, p3, 0.5);
    const midNode = split.nodes.find((n) => n.id === "n-mid")!;
    expect(midNode.position.x).toBeCloseTo(midPt.x, 3);
    expect(midNode.position.y).toBeCloseTo(midPt.y, 3);
  });
});
