import {
  assignTrainToTrainset,
  autoFillTrainFromStop,
  changeTrainStopPlatform,
  computeTrainLegMargins,
  updateTrainIdentity,
  updateTrainStopTimes,
  updateTrainWaypoints,
} from "../../core/timetable";
import { getNodeGroupId } from "../../core/topology";
import type { RouteWaypoint, TrackNode, TrainSchedule } from "../../core/types";
import { escapeHtml, formatHmsInput, tryParseTimeToSec } from "../format";
import type { ViewHost } from "./viewHost";

export function buildStopRowsHtml(
  host: ViewHost,
  selectedTrain: TrainSchedule,
  nodeById: Map<string, TrackNode>,
): string {
  const legMargins = computeTrainLegMargins(host.trackGraph, selectedTrain);
  return selectedTrain.stops
    .map((s, idx) => {
      const node = nodeById.get(s.nodeId);
      const isEnd = idx === selectedTrain.stops.length - 1;
      const isStart = idx === 0;
      const maxPlat = node?.kind === "depot" ? 16 : 12;
      const arrCell = s.pass
        ? `<span class="pass-mark" title="通過駅（着時刻なし）">レ</span>`
        : `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="arr" value="${formatHmsInput(s.arrivalSec)}" aria-label="${escapeHtml(node?.name ?? "")}着時刻" ${isStart ? "disabled" : ""}/>`;
      const depCell = s.pass
        ? `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="passTime" value="${s.passTimeSpecified ? formatHmsInput(s.departureSec) : ""}" placeholder="通過(任意)" title="空欄で通過時刻未設定（自動計算）。時刻を入力すると通過時刻を指定します" aria-label="${escapeHtml(node?.name ?? "")}通過時刻"/>`
        : `<input type="text" class="inline-time-input" data-stop-idx="${idx}" data-field="dep" value="${formatHmsInput(s.departureSec)}" aria-label="${escapeHtml(node?.name ?? "")}発時刻" ${isEnd ? "disabled" : ""}/>`;
      let marginCell = "-";
      if (idx > 0 && legMargins[idx - 1]) {
        const m = legMargins[idx - 1];
        const col =
          m.marginSec < -5
            ? "var(--danger)"
            : m.marginPct < 5 || m.marginPct > 30
              ? "var(--warn)"
              : "var(--ok)";
        const sign = m.marginSec >= 0 ? "+" : "";
        marginCell = `<span class="num" style="color:${col};font-size:0.7rem" title="前駅からの設定所要 ${m.scheduledSec}秒 / 物理基準 ${m.basePhysicsSec}秒">${sign}${m.marginSec}s (${sign}${m.marginPct}%)</span>`;
      }
      return `<tr>
        <td>${escapeHtml(node?.name ?? s.nodeId)}${s.switchback ? ` <span class="status-tag warn" title="スイッチバック折返し停車（通過不可）">[SB⇄]</span>` : ""}${s.platformUncertain ? ` <span class="status-tag warn" data-uncertain-plat="1" title="OuDia取込時は番線情報がないため仮割当です">未確定番線</span>` : ""}${s.manuallyPinned ? ` <span title="手入力固定時刻（手入力・SB保護ON時は以降自動で維持）" style="font-size:0.68rem;color:var(--accent)">📌</span>` : ""}${node?.kind === "depot" ? ` [車庫${node.stablingSlot ? ` ${node.stablingSlot}番` : ""}]` : ""}</td>
        <td>${arrCell}</td>
        <td>${depCell}</td>
        <td style="text-align:center">${marginCell}</td>
        <td style="text-align:center"><input type="checkbox" data-stop-idx="${idx}" data-field="pass" ${s.pass ? "checked" : ""} ${isStart || isEnd || s.switchback ? "disabled" : ""}/></td>
        <td><input type="number" min="1" max="${maxPlat}" value="${s.platform}" data-stop-idx="${idx}" data-field="platform" style="width:46px;min-height:24px;padding:1px 4px" title="${node?.kind === "depot" ? "留置線番線" : "駅番線"}"/></td>
        <td style="text-align:center">${isEnd ? "-" : `<button type="button" data-autofill-from="${idx}" style="min-height:22px;padding:1px 5px;font-size:0.68rem" title="この駅の時刻を起点に以降の時刻と空きホームを自動入力">以降自動</button>`}</td>
      </tr>`;
    })
    .join("");
}


export function bindSelectedTrainStopEvents(
  host: ViewHost,
  el: HTMLElement,
  selectedTrain: TrainSchedule,
  idDraft: { number: string; trainsetId: string },
  failingLeg: { fromNodeId: string; toNodeId: string; label: string } | null,
) {
  const editNumInp = el.querySelector("#inp-edit-tr-num") as HTMLInputElement | null;
  const editSetSel = el.querySelector("#sel-edit-tr-set") as HTMLSelectElement | null;
  if (editNumInp && editSetSel) {
    editSetSel.value = idDraft.trainsetId;
    editNumInp.addEventListener("input", () => {
      const d = host.trainIdentityDraftById.get(selectedTrain.id) ?? {
        number: selectedTrain.number,
        trainsetId: selectedTrain.trainsetId ?? "",
      };
      d.number = editNumInp.value;
      host.trainIdentityDraftById.set(selectedTrain.id, d);
    });
    editNumInp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        (el.querySelector("#btn-apply-tr-id") as HTMLButtonElement | null)?.click();
      }
    });
    editSetSel.addEventListener("change", () => {
      const d = host.trainIdentityDraftById.get(selectedTrain.id) ?? {
        number: selectedTrain.number,
        trainsetId: selectedTrain.trainsetId ?? "",
      };
      d.trainsetId = editSetSel.value;
      host.trainIdentityDraftById.set(selectedTrain.id, d);
    });
  }

  const selAddWp = el.querySelector("#sel-add-wp") as HTMLSelectElement | null;
  if (selAddWp) {
    if (host.selectedAddWpValue && Array.from(selAddWp.options).some((o) => o.value === host.selectedAddWpValue)) {
      selAddWp.value = host.selectedAddWpValue;
    }
    selAddWp.addEventListener("change", () => {
      host.selectedAddWpValue = selAddWp.value;
    });
  }

  el.querySelector("#btn-recalc-train-times")?.addEventListener("click", () => {
    const res = autoFillTrainFromStop(host.trackGraph, host.timetable, selectedTrain.id, 0, {
      platformPolicy: host.autoFillPlatformPolicy,
      preserveManualAndSwitchback: host.autoFillPreserveManual,
      autoPairTurnback: host.autoFillAutoPairTurnback,
    });
    const pairNote = res.pairedTrainNumber ? `／折返し編成自動ペア: ${res.pairedTrainNumber}` : "";
    host.commitDocumentEdit(
      `時刻・ホーム自動入力（${selectedTrain.number}）`,
      () => {
        host.timetable = res.timetable;
      },
      {
        banner: {
          message: `列車 ${selectedTrain.number} の発着・通過時刻（${res.updatedStops}駅）とホーム（変更${res.reassignedPlatforms}件）を自動入力しました${pairNote}。`,
          kind: "ok",
        },
      },
    );
  });

  el.querySelectorAll<HTMLButtonElement>("[data-autofill-from]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.autofillFrom);
      const res = autoFillTrainFromStop(host.trackGraph, host.timetable, selectedTrain.id, idx, {
        platformPolicy: host.autoFillPlatformPolicy,
        preserveManualAndSwitchback: host.autoFillPreserveManual,
        autoPairTurnback: host.autoFillAutoPairTurnback,
      });
      const pairNote = res.pairedTrainNumber ? `／折返し編成自動ペア: ${res.pairedTrainNumber}` : "";
      host.commitDocumentEdit(
        `途中駅以降自動入力（${selectedTrain.number}）`,
        () => {
          host.timetable = res.timetable;
        },
        {
          banner: {
            message: `列車 ${selectedTrain.number} の${idx + 1}駅目以降 ${res.updatedStops} 駅の時刻とホーム（変更${res.reassignedPlatforms}件）を自動入力しました${pairNote}。`,
            kind: "ok",
          },
        },
      );
    });
  });

  el.querySelector("#btn-tr-open-reach")?.addEventListener("click", () => {
    const fromId = failingLeg?.fromNodeId ?? selectedTrain.stops[0]?.nodeId ?? null;
    const toId = failingLeg?.toNodeId ?? selectedTrain.stops[selectedTrain.stops.length - 1]?.nodeId ?? null;
    host.openReachabilityView(
      fromId ? getNodeGroupId(host.trackGraph, fromId) : null,
      toId ? getNodeGroupId(host.trackGraph, toId) : null,
    );
  });

  el.querySelector("#btn-apply-tr-id")?.addEventListener("click", () => {
    const num = (el.querySelector("#inp-edit-tr-num") as HTMLInputElement).value;
    const nextSetId = (el.querySelector("#sel-edit-tr-set") as HTMLSelectElement).value || null;
    host.commitDocumentEdit(
      `列車番号・割当変更（${selectedTrain.number}）`,
      () => {
        let nextTt = updateTrainIdentity(host.timetable, selectedTrain.id, { number: num });
        nextTt = assignTrainToTrainset(host.trackGraph, nextTt, selectedTrain.id, nextSetId);
        host.timetable = nextTt;
        host.trainIdentityDraftById.delete(selectedTrain.id);
      },
      { banner: { message: `列車 ${num} を更新しました（編成: ${nextSetId ?? "未割当（スジのみ）"}）。`, kind: "ok" } },
    );
  });

  el.querySelector("#chk-cascade-time")?.addEventListener("change", (e) => {
    host.cascadeTimeEdit = (e.target as HTMLInputElement).checked;
  });

  el.querySelector("#btn-del-train")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      `列車削除（${selectedTrain.number}）`,
      () => {
        host.trainIdentityDraftById.delete(selectedTrain.id);
        host.timetable = {
          ...host.timetable,
          trains: host.timetable.trains.filter((t) => t.id !== selectedTrain.id),
        };
        host.selectedTrainId = host.timetable.trains[0]?.id ?? null;
      },
      { banner: { message: `列車 ${selectedTrain.number} を削除しました（上部「元に戻す」で復元可）。`, kind: "info" } },
    );
  });

  el.querySelector("#btn-add-wp")?.addEventListener("click", () => {
    const raw = (el.querySelector("#sel-add-wp") as HTMLSelectElement).value;
    const [kind, refId, ...lblParts] = raw.split(":");
    if (!kind || !refId) return;
    host.handlePickWaypoint({
      kind: kind as RouteWaypoint["kind"],
      refId,
      label: lblParts.join(":") || refId,
    });
  });

  el.querySelector("#btn-pick-wp-map")?.addEventListener("click", () => {
    if (host.tool === "pick-waypoint") {
      host.tool = "select";
      host.syncToolStrip();
      host.renderTimetablePane();
      host.setBanner("経由地の地図選択を終了しました。", "info");
    } else {
      host.tool = "pick-waypoint";
      host.syncToolStrip();
      host.renderTimetablePane();
      host.setBanner("地図上で駅・信号・線路をクリックして経由地を追加してください（Escで終了）。", "info");
    }
  });

  el.querySelectorAll<HTMLButtonElement>("[data-del-wp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.delWp!;
      const nextWps = (selectedTrain.waypoints ?? []).filter((w) => w.id !== id);
      host.commitDocumentEdit("経由地削除", () => {
        host.timetable = updateTrainWaypoints(host.timetable, selectedTrain.id, nextWps);
      });
    });
  });

  el.querySelectorAll<HTMLInputElement>("[data-stop-idx]").forEach((inp) => {
    if (inp.type === "text" && (inp.dataset.field === "arr" || inp.dataset.field === "dep" || inp.dataset.field === "passTime")) {
      inp.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        const curIdx = Number(inp.dataset.stopIdx);
        const fld = inp.dataset.field!;
        let nextSel: string | null = null;
        for (let j = curIdx + 1; j < selectedTrain.stops.length; j++) {
          const cand = el.querySelector<HTMLInputElement>(`[data-stop-idx="${j}"][data-field="${fld}"]:not(:disabled)`);
          if (cand) {
            nextSel = `[data-stop-idx="${j}"][data-field="${fld}"]`;
            break;
          }
        }
        host.pendingFocusSelector = nextSel;
        inp.dispatchEvent(new Event("change"));
        if (host.pendingFocusSelector) {
          const target = el.querySelector<HTMLElement>(host.pendingFocusSelector);
          if (target) {
            target.focus();
            if (target.tagName === "INPUT" && (target as HTMLInputElement).type === "text") {
              (target as HTMLInputElement).select();
            }
          }
          host.pendingFocusSelector = null;
        }
      });
    }

    inp.addEventListener("change", () => {
      const idx = Number(inp.dataset.stopIdx);
      const field = inp.dataset.field!;
      const oldStop = selectedTrain.stops[idx];
      if (!oldStop) return;

      if (field === "platform") {
        const curNode = host.trackGraph.nodes.find((n) => n.id === oldStop.nodeId);
        const maxPlat = curNode?.kind === "depot" ? 16 : 12;
        const pNum = Math.max(1, Math.min(maxPlat, Number(inp.value) || 1));
        host.commitDocumentEdit(
          `番線変更（${selectedTrain.number}）`,
          () => {
            host.timetable = changeTrainStopPlatform(host.trackGraph, host.timetable, selectedTrain.id, idx, pNum);
          },
          {
            banner: {
              message: `列車 ${selectedTrain.number} の${curNode?.kind === "depot" ? "留置番線" : "番線"}を ${pNum}番線 へ変更しました。`,
              kind: "ok",
            },
          },
        );
        return;
      }

      let patch: Parameters<typeof updateTrainStopTimes>[3] = {};
      if (field === "arr") {
        const parsed = tryParseTimeToSec(inp.value);
        if (parsed === null) {
          inp.value = formatHmsInput(oldStop.arrivalSec);
          host.setBanner("時刻は「07:15」または「07:15:00」形式で入力してください。", "warn");
          return;
        }
        patch = { arrivalSec: parsed };
      } else if (field === "dep") {
        const parsed = tryParseTimeToSec(inp.value);
        if (parsed === null) {
          inp.value = formatHmsInput(oldStop.departureSec);
          host.setBanner("時刻は「07:15」または「07:15:00」形式で入力してください。", "warn");
          return;
        }
        patch = { departureSec: parsed };
      } else if (field === "passTime") {
        const raw = inp.value.trim();
        if (raw === "") {
          patch = { pass: true, passTimeSpecified: false };
        } else {
          const parsed = tryParseTimeToSec(raw);
          if (parsed === null) {
            inp.value = oldStop.passTimeSpecified ? formatHmsInput(oldStop.departureSec) : "";
            host.setBanner("通過時刻は「07:15」または「07:15:00」形式で入力してください（空欄で自動計算）。", "warn");
            return;
          }
          patch = { pass: true, passTimeSpecified: true, arrivalSec: parsed, departureSec: parsed };
        }
      } else if (field === "pass") {
        patch = { pass: inp.checked, passTimeSpecified: inp.checked ? false : undefined };
      } else if (field === "overtake") {
        patch = { overtakeWait: inp.checked };
      }

      host.commitDocumentEdit(
        `時刻・停車編集（${selectedTrain.number}）`,
        () => {
          host.timetable = updateTrainStopTimes(
            host.timetable,
            selectedTrain.id,
            idx,
            patch,
            field === "dep" || field === "pass" ? host.cascadeTimeEdit : false,
          );
        },
        { banner: { message: `列車 ${selectedTrain.number} の時刻・停車設定を更新しました。`, kind: "ok" } },
      );
    });
  });
}

