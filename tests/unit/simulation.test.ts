import { describe, expect, it } from "vitest";
import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../src/core/autogen";
import { getPresetDemandMaps } from "../../src/core/demand";
import {
  applyDispatchAction,
  createInitialSimulationState,
  stepSimulation,
  triggerRandomIncident,
} from "../../src/core/simulation";
import type { IncidentType } from "../../src/core/types";

describe("運行シミュレーション・支障5種・運行整理", () => {
  const demand = getPresetDemandMaps()[0];
  const graph = autoGenerateTrackNetwork(demand);
  const timetable = autoGenerateTimetable(demand, graph);

  it("5種類すべてのトラブルが発生でき、適切な解除・差替が可能", () => {
    let state = createInitialSimulationState(demand, graph, timetable, 42);
    state = stepSimulation(state, graph, 60);

    const types: IncidentType[] = [
      "PASSENGER_SURGE",
      "VEHICLE_FAULT",
      "EMERGENCY_STOP",
      "SIGNAL_POINT_FAULT",
      "LINE_SUSPENSION",
    ];
    for (const type of types) {
      const next = triggerRandomIncident(state, graph, type);
      expect(next.incidents[next.incidents.length - 1].type).toBe(type);

      if (type === "EMERGENCY_STOP") {
        const cleared = applyDispatchAction(next, graph, { type: "CONFIRM_SAFETY_CLEAR" });
        expect(cleared.kpi.activeIncidentCount).toBe(0);
      }
      if (type === "VEHICLE_FAULT") {
        const tid = next.incidents[next.incidents.length - 1].targetTrainId!;
        const swapped = applyDispatchAction(next, graph, { type: "SWAP_VEHICLE", trainId: tid });
        expect(swapped.trains.find((t) => t.trainId === tid)?.faulted).toBe(false);
      }
    }
  });

  it("山切り・抑止・待避変更・全運休により全列車終了時にフェーズ2完了となる", () => {
    let state = createInitialSimulationState(demand, graph, timetable, 100);
    state = triggerRandomIncident(state, graph, "LINE_SUSPENSION");

    const passingStation = graph.nodes.find((n) => n.hasPassingSiding)!;
    const tr0 = state.trains[0];

    state = applyDispatchAction(state, graph, { type: "HOLD_TRAIN", trainId: tr0.trainId });
    expect(state.trains[0].heldByUser).toBe(true);
    state = applyDispatchAction(state, graph, { type: "RELEASE_HOLD", trainId: tr0.trainId });
    expect(state.trains[0].heldByUser).toBe(false);
    state = applyDispatchAction(state, graph, {
      type: "CHANGE_PASSING_STATION",
      trainId: tr0.trainId,
      stationNodeId: passingStation.id,
    });
    state = applyDispatchAction(state, graph, {
      type: "SHORT_TURN",
      trainId: tr0.trainId,
      turnbackNodeId: passingStation.id,
    });
    expect(state.trains[0].shortTurnNodeId).toBe(passingStation.id);

    for (const tr of state.trains) {
      state = applyDispatchAction(state, graph, { type: "CANCEL_TRAIN", trainId: tr.trainId });
    }
    expect(state.phase2Complete).toBe(true);
    expect(state.phase2Reason).toBe("all_returned");
  });
});
