import { describe, expect, it } from "vitest";
import {
  detectNetworkConflicts,
  turnoutSpeedLimitKmh,
  verifyCrossoverRoute,
} from "../../src/core/topology";
import type { Crossover, Timetable, TrackGraph } from "../../src/core/types";

describe("渡り線・分岐器・トポロジ競合検出", () => {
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

  it("単線行き違い不能と番線競合を検出する", () => {
    const graph: TrackGraph = {
      nodes: [
        { id: "a", name: "甲駅", kind: "station", position: { x: 0, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 0 },
        { id: "b", name: "乙駅", kind: "station", position: { x: 1000, y: 0 }, tracks: 2, hasPassingSiding: false, canTurnback: true, km: 1 },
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
  });
});
