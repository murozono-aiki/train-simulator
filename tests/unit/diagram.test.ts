import { describe, expect, it } from "vitest";
import {
  renderDiagramDynamicLayerHtml,
  renderDiagramStickyAxisSvg,
  renderDiagramSvg,
} from "../../src/client/canvas/diagramSvg";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { generateProceduralDemandMap } from "../../src/core/demand";
import { createInitialSimulationState, stepSimulation } from "../../src/core/simulation";

describe("diagramSvg optimization", () => {
  it("separates static and dynamic layers and culls trains outside the time window", () => {
    const dm = generateProceduralDemandMap(20261230);
    const graph = autoGenerateTrackNetwork(dm);
    const tt = autoGenerateTimetable(dm, graph);
    let sim = createInitialSimulationState(dm, graph, tt, 20261230);
    sim = stepSimulation(sim, graph, 600);

    const fullSvg = renderDiagramSvg({
      graph,
      timetable: tt,
      sim,
      conflicts: [],
      selectedTrainId: null,
      lineMode: "all",
      viewRange: { minT: 3 * 3600, maxT: 26 * 3600 },
    });

    expect(fullSvg).toContain('<g id="diagram-static-layer">');
    expect(fullSvg).toContain('<g id="diagram-dynamic-layer">');
    expect(fullSvg).toContain('id="diagram-now-line"');

    const winSvg = renderDiagramSvg({
      graph,
      timetable: tt,
      sim,
      conflicts: [],
      selectedTrainId: null,
      lineMode: "all",
      viewRange: { minT: 7 * 3600, maxT: 10 * 3600 },
    });

    const fullCount = (fullSvg.match(/data-train-id=/g) ?? []).length;
    const winCount = (winSvg.match(/data-train-id=/g) ?? []).length;
    expect(winCount).toBeGreaterThan(0);
    expect(winCount).toBeLessThan(fullCount);

    const dynHtml = renderDiagramDynamicLayerHtml({
      graph,
      timetable: tt,
      sim,
      conflicts: [],
      selectedTrainId: null,
      lineMode: "all",
      viewRange: { minT: 3 * 3600, maxT: 26 * 3600 },
    });
    expect(typeof dynHtml).toBe("string");
    expect(dynHtml).not.toContain("<svg");

    const axisSvg = renderDiagramStickyAxisSvg({
      graph,
      timetable: tt,
      sim,
      conflicts: [],
      selectedTrainId: null,
      lineMode: "all",
      viewRange: { minT: 3 * 3600, maxT: 26 * 3600 },
    });
    expect(axisSvg).toContain('id="diagram-axis-svg"');
    expect(axisSvg).toContain('width="148"');
    const mainHeightMatch = fullSvg.match(/height="(\d+)"/);
    const axisHeightMatch = axisSvg.match(/height="(\d+)"/);
    expect(mainHeightMatch && axisHeightMatch && mainHeightMatch[1]).toBe(axisHeightMatch?.[1]);
  });
});
