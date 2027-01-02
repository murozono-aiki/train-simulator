import {
  canChangePlatformLive,
  getTrainEffectiveManualMode,
  getTrainTurnbackStopCandidates,
  getTurnbackDestinationCandidates,
  getTurnbackTakeoverCandidates,
  getUpcomingSignalsForTrain,
  getUpcomingSwitchesForTrain,
  resolveManualTrainStationOrDepotNode,
  type ParkedConsistDetail,
} from "../../core/simulation";
import { formatNodeDisplayName, getStationDisplayGroups } from "../../core/topology";
import type {
  ManualOperationScope,
  SimulationState,
  TrackNode,
  TrainClass,
  TrainRuntimeState,
  TurnbackAssignmentOption,
} from "../../core/types";
import { escapeHtml, formatHm, statusLabel, trainClassLabel, tryParseTimeToSec } from "../format";
import type { ViewHost } from "./viewHost";

type StationDisplayGroup = ReturnType<typeof getStationDisplayGroups>[number];

export interface DispatchCardBuildResult {
  html: string;
  defaultDepSec: number;
}

export function buildDispatchCommandCardHtml(
  host: ViewHost,
  sim: SimulationState,
  tr: TrainRuntimeState,
  groups: StationDisplayGroup[],
  passingGroups: StationDisplayGroup[],
  nodeById: Map<string, TrackNode>,
  formatStatusCell: (t: TrainRuntimeState) => string,
  parkedConsists: ParkedConsistDetail[] = [],
): DispatchCardBuildResult {
  const trainOpts = sim.trains
    .map(
      (t) =>
        `<option value="${escapeHtml(t.trainId)}" ${t.trainId === tr.trainId ? "selected" : ""}>${escapeHtml(t.number)}${t.dutyNumber ? ` [${escapeHtml(t.dutyNumber)}]` : ""} ${trainClassLabel(t.trainClass)}（${statusLabel(t.status)}）</option>`,
    )
    .join("");
  const parkedOpts = parkedConsists
    .map(
      (p) =>
        `<option value="parked:${escapeHtml(p.trainsetId)}">${escapeHtml(p.label)}（${escapeHtml(p.kindLabel)}）</option>`,
    )
    .join("");
  const trainSelectOpts = parkedOpts
    ? `<optgroup label="列車ダイヤ">${trainOpts}</optgroup><optgroup label="待機・留置編成（無番号 / 折返し待機 / 車庫）">${parkedOpts}</optgroup>`
    : trainOpts;

  const formatStopShortLabel = (nodeId: string) => formatNodeDisplayName(host.trackGraph, nodeId);

  // ① 先の駅での抑止予約候補
  const minHoldIdx =
    tr.status === "stopped"
      ? Math.max(0, tr.currentStopIndex)
      : tr.status === "scheduled"
        ? 1
        : Math.min(tr.effectiveStops.length, tr.currentStopIndex + 1);
  const holdStopOptions = tr.effectiveStops
    .map((st, idx) => ({ st, idx }))
    .filter(({ idx }) => idx >= minHoldIdx);
  const activeHoldIdx =
    host.dispatchHoldStopIdx !== null && holdStopOptions.some((o) => o.idx === host.dispatchHoldStopIdx)
      ? host.dispatchHoldStopIdx
      : (holdStopOptions[0]?.idx ?? -1);
  host.dispatchHoldStopIdx = activeHoldIdx >= 0 ? activeHoldIdx : null;

  const holdStopOptHtml = holdStopOptions.length
    ? holdStopOptions
        .map(
          ({ st, idx }) =>
            `<option value="${idx}" ${idx === activeHoldIdx ? "selected" : ""}>${escapeHtml(formatStopShortLabel(st.nodeId))}（${formatHm(st.arrivalSec)}着${st.pass ? "・通過" : ""}）</option>`,
        )
        .join("")
    : `<option value="">対象駅なし</option>`;

  const scheduledHoldChips = tr.effectiveStops
    .map((st, idx) => ({ st, idx }))
    .filter(({ st, idx }) => idx >= tr.currentStopIndex && st.holdOnArrival)
    .map(
      ({ st, idx }) =>
        `<span class="dispatch-hold-chip">${escapeHtml(formatStopShortLabel(st.nodeId))} 到着抑止 <button type="button" data-cancel-hold-stop="${idx}" title="予約解除" style="min-height:16px;padding:0 4px">×</button></span>`,
    )
    .join("");

  // ④ 折り返し・山切り候補（物理的に進入かつ元来た方面へ折り返し可能な駅・番線のみ。2面3線の中線2番線も自動検出）
  const tbStopCandidates = getTrainTurnbackStopCandidates(host.trackGraph, tr);
  const activeTbCand =
    (host.dispatchTurnbackStopIdx !== null
      ? tbStopCandidates.find((c) => c.stopIndex === host.dispatchTurnbackStopIdx)
      : undefined) ??
    tbStopCandidates.find((c) => c.stopIndex < tr.effectiveStops.length - 1) ??
    tbStopCandidates[0] ??
    null;
  host.dispatchTurnbackStopIdx = activeTbCand ? activeTbCand.stopIndex : null;

  const tbStopOptHtml = tbStopCandidates.length
    ? tbStopCandidates
        .map((c) => {
          const val = `${c.stopIndex}|${c.turnbackNodeId}|${c.stopMarkerNodeId ?? ""}`;
          const isSel = activeTbCand?.stopIndex === c.stopIndex;
          const platStr = `${c.turnbackPlatform}番線`;
          return `<option value="${escapeHtml(val)}" ${isSel ? "selected" : ""}>${escapeHtml(c.stationName)} ${platStr} [${escapeHtml(c.reasonLabel)}]（${formatHm(c.arrivalSec)}着）</option>`;
        })
        .join("")
    : `<option value="">折返可能な駅なし</option>`;

  const selectedTbStop = activeTbCand ? tr.effectiveStops[activeTbCand.stopIndex] : undefined;
  const liveManualLoc =
    tr.manualMode && tr.speedKmh <= 0.5 ? resolveManualTrainStationOrDepotNode(host.trackGraph, tr) : null;
  const dutyAnchorNodeId =
    liveManualLoc?.node.id ??
    tr.manualArrivedNodeId ??
    activeTbCand?.stopMarkerNodeId ??
    activeTbCand?.turnbackNodeId ??
    tr.effectiveStops[tr.effectiveStops.length - 1]?.nodeId ??
    "";
  const dutyAnchorGroupId =
    !liveManualLoc && !tr.manualArrivedNodeId && activeTbCand?.stopMarkerNodeId
      ? activeTbCand.stationGroupId
      : undefined;
  const takeoverCandidates = dutyAnchorNodeId
    ? getTurnbackTakeoverCandidates(sim, host.trackGraph, tr.trainId, dutyAnchorNodeId, dutyAnchorGroupId)
    : [];
  if (
    host.dispatchTurnbackMode === "takeover" &&
    takeoverCandidates.length > 0 &&
    !takeoverCandidates.some((c) => c.trainId === host.dispatchTurnbackTakeoverId)
  ) {
    host.dispatchTurnbackTakeoverId = takeoverCandidates[0].trainId;
  }
  const takeoverOptsHtml = takeoverCandidates.length
    ? takeoverCandidates
        .map((c) => {
          const platNote = c.willChangePlatform ? ` → 番線自動変更` : "";
          return `<option value="${escapeHtml(c.trainId)}" ${c.trainId === host.dispatchTurnbackTakeoverId ? "selected" : ""}>${escapeHtml(c.number)} ${trainClassLabel(c.trainClass)} ${formatHm(c.departureSec)}発 → ${escapeHtml(c.destinationName)}${c.originalDutyNumber ? `（元:${escapeHtml(c.originalDutyNumber)}）` : ""}${platNote}</option>`;
        })
        .join("")
    : `<option value="">充当可能な既存列車なし</option>`;

  const destCandidates = dutyAnchorNodeId
    ? getTurnbackDestinationCandidates(host.trackGraph, dutyAnchorNodeId, tr.direction, dutyAnchorGroupId)
    : [];
  if (destCandidates.length > 0 && !destCandidates.some((d) => d.nodeId === host.dispatchTurnbackDestNodeId)) {
    host.dispatchTurnbackDestNodeId = destCandidates[0].nodeId;
  }
  const hasBothDirDests =
    destCandidates.some((d) => d.isReverseDirection) && destCandidates.some((d) => !d.isReverseDirection);
  const destOptsHtml = destCandidates.length
    ? destCandidates
        .map((d) => {
          const dirMark = hasBothDirDests ? (d.isReverseDirection ? "[折返] " : "[進行先] ") : "";
          return `<option value="${escapeHtml(d.nodeId)}" ${d.nodeId === host.dispatchTurnbackDestNodeId ? "selected" : ""}>${dirMark}${escapeHtml(d.name)} (${d.km.toFixed(1)}k)</option>`;
        })
        .join("")
    : `<option value="">到達可能な行先なし</option>`;

  const defaultDepSec =
    liveManualLoc || tr.manualArrivedNodeId
      ? Math.ceil((sim.timeSec + 60) / 60) * 60
      : Math.ceil(((selectedTbStop?.arrivalSec ?? sim.timeSec) + 120) / 60) * 60;
  const depHmVal = host.dispatchTurnbackDepHm || formatHm(defaultDepSec);

  const isActiveTrain = !tr.cancelled && tr.status !== "returned";
  const canDirectAssignAtStation =
    isActiveTrain &&
    (Boolean(liveManualLoc) ||
      Boolean(tr.manualArrivedNodeId) ||
      (tr.status === "stopped" && tr.currentStopIndex >= tr.effectiveStops.length - 1));
  const doorsOpen = tr.manualDoorState === "open";
  const canOpenManualDoors =
    Boolean(tr.manualMode) &&
    isActiveTrain &&
    !doorsOpen &&
    tr.speedKmh <= 0.5 &&
    Boolean(liveManualLoc?.isStationPlatform);
  const canParkManual = Boolean(tr.manualMode) && isActiveTrain && tr.speedKmh <= 0.5 && Boolean(liveManualLoc);

  // ③ 現在の進路上で前方に通過する分岐器・信号機（通過順・進行方向から見た左右表記）
  const upcomingSwitches = getUpcomingSwitchesForTrain(host.trackGraph, tr, sim.manualSwitchOverrides, 6);
  const formatAheadDist = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`);

  const manualSwitchHtml = upcomingSwitches.length
    ? upcomingSwitches
        .map((sw) => {
          const curLocked = sim.manualSwitchOverrides?.[sw.nodeId] ?? "";
          const plannedOpt = sw.options.find((o) => o.isPlanned);
          const autoLabel = plannedOpt ? `自動（${plannedOpt.directionLabel}）` : "自動";
          const optsHtml =
            `<option value="">${escapeHtml(autoLabel)}</option>` +
            sw.options
              .map(
                (o) =>
                  `<option value="${escapeHtml(o.edgeId)}" ${curLocked === o.edgeId ? "selected" : ""}>${escapeHtml(o.label)}</option>`,
              )
              .join("");
          const selectedOptLabel =
            sw.options.find((o) => o.edgeId === curLocked)?.label ?? autoLabel;
          const swTitle = `${sw.order}. ${sw.nodeName}（前方 ${formatAheadDist(sw.distanceAheadM)}）`;
          return `<label class="dispatch-manual-item"><span title="${escapeHtml(swTitle)}">${sw.order}. ${escapeHtml(sw.nodeName)} <small style="color:var(--ink-muted)">(${formatAheadDist(sw.distanceAheadM)})</small></span><select data-manual-switch-node="${escapeHtml(sw.nodeId)}" aria-label="${escapeHtml(sw.nodeName)}分岐" title="${escapeHtml(selectedOptLabel)}">${optsHtml}</select></label>`;
        })
        .join("")
    : `<span style="color:var(--ink-muted)">前方の進路上に分岐器なし</span>`;

  const upcomingSignals = getUpcomingSignalsForTrain(host.trackGraph, tr, sim.manualSwitchOverrides, 6);
  const manualSignalHtml = upcomingSignals.length
    ? upcomingSignals
        .map((sig, sIdx) => {
          const ov = sim.manualSignalOverrides?.[sig.id] ?? "";
          const aspect = sim.signalAspects?.[sig.id]?.aspect ?? "G";
          const sigLabel = `${sIdx + 1}. ${sig.name}(${aspect})`;
          return `<label class="dispatch-manual-item"><span title="${escapeHtml(sigLabel)}">${escapeHtml(sigLabel)}</span><select data-manual-signal-id="${escapeHtml(sig.id)}" aria-label="${escapeHtml(sig.name)}現示">
            <option value="auto" ${!ov ? "selected" : ""}>自動</option>
            <option value="R" ${ov === "R" ? "selected" : ""}>R 停止</option>
            <option value="YY" ${ov === "YY" ? "selected" : ""}>YY 25k</option>
            <option value="G" ${ov === "G" ? "selected" : ""}>G 進行</option>
          </select></label>`;
        })
        .join("")
    : `<span style="color:var(--ink-muted)">前方の進路上に信号機なし</span>`;

  const delayMin = Math.floor(tr.delaySec / 60);
  const canReverseNow = tr.speedKmh <= 0.5 && isActiveTrain;
  const modeInfo = host.formatModeBadgeText(tr, sim.timeSec);
  const nonBlockSpeedOk = tr.speedKmh <= 25.5;

  // ② 停車・通過系（次駅以降の途中駅候補）
  const minModIdx = Math.max(1, tr.currentStopIndex + 1);
  const stopModOptions = tr.effectiveStops
    .map((st, idx) => ({ st, idx }))
    .filter(({ idx }) => idx >= minModIdx && idx < tr.effectiveStops.length - 1);
  const activeStopModIdx =
    host.dispatchStopModIdx !== null && stopModOptions.some((o) => o.idx === host.dispatchStopModIdx)
      ? host.dispatchStopModIdx
      : (stopModOptions[0]?.idx ?? -1);
  host.dispatchStopModIdx = activeStopModIdx >= 0 ? activeStopModIdx : null;
  const selectedModStop = activeStopModIdx >= 0 ? tr.effectiveStops[activeStopModIdx] : undefined;
  const stopModOptHtml = stopModOptions.length
    ? stopModOptions
        .map(
          ({ st, idx }) =>
            `<option value="${idx}" ${idx === activeStopModIdx ? "selected" : ""}>${escapeHtml(formatStopShortLabel(st.nodeId))}（${formatHm(st.arrivalSec)}・${st.pass ? "現在:通過" : "現在:停車"}）</option>`,
        )
        .join("")
    : `<option value="">変更可能な次駅以降なし</option>`;

  const detailNextStopIdx = Math.min(
    tr.effectiveStops.length - 1,
    tr.status === "stopped" || tr.status === "scheduled"
      ? Math.max(0, tr.currentStopIndex)
      : tr.currentStopIndex + 1,
  );
  const detailNextStop = tr.effectiveStops[detailNextStopIdx];
  const detailNextNode = detailNextStop ? nodeById.get(detailNextStop.nodeId) : undefined;
  const detailNextGroup = detailNextNode?.stationGroupId
    ? groups.find((g) => g.id === detailNextNode.stationGroupId)
    : undefined;
  const detailPlatControlHtml =
    isActiveTrain && detailNextStop && detailNextGroup && detailNextGroup.trackCount > 1
      ? (() => {
          const isStoppedHere = tr.status === "stopped" && detailNextStopIdx === tr.currentStopIndex;
          const opts = Array.from({ length: detailNextGroup.trackCount }, (_, i) => {
            const pNum = i + 1;
            const chk = isStoppedHere
              ? { ok: false, reason: "すでにホームへ入線・停車中です。" }
              : canChangePlatformLive(sim, host.trackGraph, tr.trainId, detailNextStopIdx, pNum);
            return `<option value="${pNum}" ${detailNextStop.platform === pNum ? "selected" : ""} ${!chk.ok && detailNextStop.platform !== pNum ? `disabled title="${escapeHtml(chk.reason ?? "変更不可")}"` : ""}>${pNum}番線${!chk.ok && detailNextStop.platform !== pNum ? "×" : ""}</option>`;
          }).join("");
          return `<div class="btn-row" style="margin-top:2px">
            <span style="font-size:0.71rem;color:var(--ink-muted)">次駅番線（${escapeHtml(detailNextGroup.name)}）:</span>
            <select id="sel-detail-live-plat" data-stop-idx="${detailNextStopIdx}" ${isStoppedHere ? "disabled" : ""}>${opts}</select>
          </div>`;
        })()
      : "";

  const showNonBlockConfirm = host.dispatchNonBlockConfirmTrainId === tr.trainId && modeInfo.mode !== "non_block";
  const effectiveScope: ManualOperationScope =
    modeInfo.mode !== "auto" && tr.manualScope ? tr.manualScope : host.dispatchManualScope;

  const html = `
    <section id="dispatch-detail-card" class="dispatch-detail-card" aria-label="選択列車の詳細運転整理">
      <div class="dispatch-detail-head">
        <div class="btn-row">
          <strong>対象列車</strong>
          <select id="sel-dispatch-train" aria-label="運転整理対象列車">${trainSelectOpts}</select>
          <span id="dispatch-detail-mode-badge" class="status-tag ${modeInfo.cls}">${escapeHtml(modeInfo.text)}</span>
          <span id="dispatch-detail-status" data-train-id="${escapeHtml(tr.trainId)}" class="num" style="color:var(--ink-muted)">
            ${escapeHtml(formatStatusCell(tr))} / ${Math.round(tr.speedKmh)} km/h / ${delayMin >= 1 ? `+${delayMin}分` : "定時"}
          </span>
        </div>
        <div class="btn-row">
          ${
            modeInfo.mode !== "auto"
              ? `<button type="button" id="btn-dispatch-quick-auto" class="primary" title="この列車をAUTO（既定）へ戻し、待避バイパス等も解除">AUTOへ復帰</button>`
              : ""
          }
          <button type="button" id="btn-dispatch-focus-map" title="マップ上でこの列車を選択・強調">マップ強調</button>
        </div>
      </div>
      <div class="dispatch-detail-grid dispatch-4block-grid">
        <div class="dispatch-subbox" data-dispatch-block="depart-stop">
          <div class="dispatch-subbox-title">
            <span>① 発車・停止系（延発 / 抑止）</span>
            <button type="button" id="btn-dispatch-hold-now" class="${tr.heldByUser ? "primary" : ""}" ${!isActiveTrain ? "disabled" : ""}>${tr.heldByUser ? "抑止解除" : "抑止"}</button>
          </div>
          <div class="btn-row">
            <span style="font-size:0.71rem;color:var(--ink-muted)">延発:</span>
            <button type="button" data-detail-delay="60" ${!isActiveTrain ? "disabled" : ""}>+1分</button>
            <button type="button" data-detail-delay="120" ${!isActiveTrain ? "disabled" : ""}>+2分</button>
            <button type="button" data-detail-delay="180" ${!isActiveTrain ? "disabled" : ""}>+3分</button>
            <button type="button" data-detail-delay="300" ${!isActiveTrain ? "disabled" : ""}>+5分</button>
          </div>
          <div class="btn-row">
            <select id="sel-dispatch-hold-stop" aria-label="抑止予約駅" style="flex:1">${holdStopOptHtml}</select>
            <button type="button" id="btn-dispatch-hold-at-station" ${holdStopOptions.length === 0 || !isActiveTrain ? "disabled" : ""}>先駅抑止予約</button>
          </div>
          ${scheduledHoldChips ? `<div class="dispatch-chip-row">${scheduledHoldChips}</div>` : `<span style="color:var(--ink-muted);font-size:0.7rem">指定駅到着時に自動停止・抑止します。</span>`}
        </div>

        <div class="dispatch-subbox" data-dispatch-block="stop-pass">
          <div class="dispatch-subbox-title">
            <span>② 停車・通過系（次駅以降の臨時変更）</span>
          </div>
          <div class="btn-row">
            <select id="sel-dispatch-stop-mod" aria-label="臨時停車・通過の対象駅" style="flex:1">${stopModOptHtml}</select>
          </div>
          <div class="btn-row">
            <button type="button" id="btn-dispatch-extra-stop" ${!isActiveTrain || !selectedModStop || !selectedModStop.pass ? "disabled" : ""}>臨時停車</button>
            <button type="button" id="btn-dispatch-skip-stop" ${!isActiveTrain || !selectedModStop || selectedModStop.pass || selectedModStop.switchback ? "disabled" : ""}>臨時通過</button>
          </div>
          ${detailPlatControlHtml || `<span style="color:var(--ink-muted);font-size:0.7rem">変更はスジ図・時刻表へ即時反映されます。</span>`}
        </div>

        <div class="dispatch-subbox" data-dispatch-block="manual-mode">
          <div class="dispatch-subbox-title">
            <span>③ 運転モード・保安装置（特定列車手動）</span>
            <span class="status-tag ${modeInfo.cls}">${escapeHtml(modeInfo.text)}</span>
          </div>
          <div class="btn-row">
            <span class="mode-segment-group" role="group" aria-label="運転モード切替">
              <button type="button" id="btn-mode-auto" class="${modeInfo.mode === "auto" ? "active" : ""}" ${!isActiveTrain ? "disabled" : ""}>AUTO</button>
              <button type="button" id="btn-mode-manual-route" class="${modeInfo.mode === "manual_route" ? "active" : ""}" ${!isActiveTrain ? "disabled" : ""} title="閉塞遵守のまま手動進路・自動待避バイパス">手動進路</button>
              <button type="button" id="btn-mode-non-block" class="${modeInfo.mode === "non_block" ? "danger active" : ""}" ${!isActiveTrain ? "disabled" : ""} title="閉塞信号を無視して25km/h上限で進入（要確認）">無閉塞 25k</button>
            </span>
            <select id="sel-manual-scope" aria-label="手動適用スコープ" title="自動復帰のタイミング">
              <option value="until_turnback" ${effectiveScope === "until_turnback" ? "selected" : ""}>次の折返しまで</option>
              <option value="next_station" ${effectiveScope === "next_station" ? "selected" : ""}>次駅到着まで</option>
              <option value="timed" ${effectiveScope === "timed" ? "selected" : ""}>時限指定</option>
              <option value="train" ${effectiveScope === "train" ? "selected" : ""}>列車全体</option>
            </select>
            ${
              effectiveScope === "timed"
                ? `<select id="sel-manual-duration" aria-label="時限秒数">
                    <option value="60" ${host.dispatchManualDurationSec === 60 ? "selected" : ""}>60秒</option>
                    <option value="180" ${host.dispatchManualDurationSec === 180 ? "selected" : ""}>3分(180s)</option>
                    <option value="300" ${host.dispatchManualDurationSec === 300 ? "selected" : ""}>5分(300s)</option>
                  </select>`
                : ""
            }
          </div>
          ${
            showNonBlockConfirm
              ? `<div id="dispatch-nonblock-confirm" class="nonblock-confirm-box" role="alert">
                  <div><strong>⚠ 無閉塞運転（25km/h上限）の確認</strong>: 閉塞信号無視・衝突リスクあり。${!nonBlockSpeedOk ? `<span style="text-decoration:underline">現在 ${Math.round(tr.speedKmh)}km/h のため、25km/h以下または停車中に実行してください。</span>` : ""}</div>
                  <div class="btn-row" style="margin-top:4px">
                    <button type="button" id="btn-confirm-nonblock" class="danger" ${!nonBlockSpeedOk ? "disabled" : ""}>確認して無閉塞開始</button>
                    <button type="button" id="btn-cancel-nonblock">キャンセル</button>
                  </div>
                </div>`
              : ""
          }
          <div class="btn-row">
            <button type="button" id="btn-dispatch-manual-mode" class="${tr.manualMode ? "active" : ""}" title="自由操縦（退行・個別発停）のON/OFF">${tr.manualMode ? "自由操縦解除" : "自由操縦ON"}</button>
            <button type="button" id="btn-dispatch-manual-reverse" ${!canReverseNow ? `disabled title="停車中（0.5km/h以下）のみ進行方向を反転できます"` : ""} class="${tr.manualReverse ? "active" : ""}">${tr.manualReverse ? "前進へ復帰" : "進行方向反転(退行25k)"}</button>
            <button type="button" id="btn-dispatch-manual-drive" ${!isActiveTrain || doorsOpen ? "disabled" : ""} class="${tr.manualCommand === "proceed" ? "primary" : ""}">手動発車</button>
            <button type="button" id="btn-dispatch-manual-stop" ${!isActiveTrain ? "disabled" : ""}>手動停止</button>
            <button type="button" id="btn-dispatch-signal-override" ${!isActiveTrain ? "disabled" : ""} class="${tr.manualSignalOverride ? "danger" : ""}" title="自由操縦時の信号無視許可トグル">${tr.manualSignalOverride ? "信号無視ON" : "信号無視(自由)"}</button>
          </div>
          ${
            tr.manualMode && isActiveTrain
              ? `<div class="btn-row" style="margin-top:2px">
                  <label class="tool-label" title="手動走行中に駅ホームへ進入した際、停止目標で自動減速停車します"><input type="checkbox" id="chk-manual-auto-dock" ${tr.manualAutoDockNextStation ? "checked" : ""}/>次駅ホーム自動停車</label>
                  ${
                    doorsOpen
                      ? `<button type="button" id="btn-manual-door-close" class="primary">ドア閉（客扱い中 残${Math.max(0, Math.ceil(tr.dwellRemainingSec))}秒）</button>`
                      : `<button type="button" id="btn-manual-door-open" ${!canOpenManualDoors ? `disabled title="駅ホーム上に停車中（0.5km/h以下）のみ客扱いできます"` : "class=\"primary\""}>駅で客扱い（ドア開）</button>`
                  }
                  <button type="button" id="btn-manual-park-train" ${!canParkManual ? `disabled title="駅ホームまたは車庫留置線上で停車中のみ留置へ戻せます"` : ""}>留置へ戻す</button>
                </div>`
              : ""
          }
          <div class="dispatch-manual-grid">
            <div>
              <div style="font-size:0.7rem;color:var(--ink-muted);margin-bottom:2px">前方の分岐器（通過順・進行方向基準）</div>
              <div style="display:flex;flex-direction:column;gap:2px">${manualSwitchHtml}</div>
            </div>
            <div>
              <div style="font-size:0.7rem;color:var(--ink-muted);margin-bottom:2px">前方の信号機（通過順・手動現示）</div>
              <div style="display:flex;flex-direction:column;gap:2px">${manualSignalHtml}</div>
            </div>
          </div>
        </div>

        <div class="dispatch-subbox" data-dispatch-block="schedule-ops">
          <div class="dispatch-subbox-title">
            <span>④ ダイヤ変更・山切り・運用整理</span>
            ${
              liveManualLoc
                ? `<span class="status-tag ok">手動停車: ${escapeHtml(formatNodeDisplayName(host.trackGraph, liveManualLoc.node.id))}</span>`
                : tr.manualArrivedNodeId
                  ? `<span class="status-tag ok">停車位置: ${escapeHtml(formatNodeDisplayName(host.trackGraph, tr.manualArrivedNodeId))}</span>`
                  : ""
            }
          </div>
          <div class="btn-row">
            <select id="sel-dispatch-tb-stop" aria-label="山切り折り返し駅" style="flex:1">${tbStopOptHtml}</select>
            <select id="sel-dispatch-tb-mode" aria-label="折り返し後の運用">
              <option value="none" ${host.dispatchTurnbackMode === "none" ? "selected" : ""}>折返しのみ（留置）</option>
              <option value="takeover" ${host.dispatchTurnbackMode === "takeover" ? "selected" : ""}>既存運用を引継</option>
              <option value="create_new" ${host.dispatchTurnbackMode === "create_new" ? "selected" : ""}>新規列車を作成</option>
            </select>
          </div>
          ${
            host.dispatchTurnbackMode === "takeover"
              ? `<div class="btn-row"><select id="sel-dispatch-tb-takeover" aria-label="引継対象列車" style="flex:1">${takeoverOptsHtml}</select></div>`
              : host.dispatchTurnbackMode === "create_new"
                ? `<div class="btn-row">
                    <select id="sel-dispatch-tb-dest" aria-label="折返し行先" style="flex:1">${destOptsHtml}</select>
                    <input id="inp-dispatch-tb-dep" type="text" value="${escapeHtml(depHmVal)}" placeholder="HH:MM" style="width:62px" aria-label="折返し発車時刻"/>
                    <select id="sel-dispatch-tb-class" aria-label="折返し種別">
                      <option value="local" ${host.dispatchTurnbackClass === "local" ? "selected" : ""}>普通</option>
                      <option value="rapid" ${host.dispatchTurnbackClass === "rapid" ? "selected" : ""}>快速</option>
                      <option value="express" ${host.dispatchTurnbackClass === "express" ? "selected" : ""}>特急</option>
                      <option value="deadhead" ${host.dispatchTurnbackClass === "deadhead" ? "selected" : ""}>回送</option>
                    </select>
                  </div>`
                : ""
          }
          <div class="btn-row">
            <button type="button" class="primary" id="btn-dispatch-short-turn" ${tbStopCandidates.length === 0 || !isActiveTrain ? "disabled" : ""}>指定駅で山切り実行</button>
            ${
              canDirectAssignAtStation
                ? `<button type="button" id="btn-dispatch-assign-duty" class="${host.dispatchTurnbackMode !== "none" ? "primary" : ""}" ${host.dispatchTurnbackMode === "none" ? "disabled title='引継または新規作成を選択してください'" : ""}>現在駅から運用を割当</button>`
                : ""
            }
          </div>
          <div class="btn-row" style="margin-top:2px">
            ${passingGroups[0] ? `<button type="button" id="btn-detail-passing" ${!isActiveTrain ? "disabled" : ""}>待避変更</button>` : ""}
            <button type="button" id="btn-detail-reorder" ${!isActiveTrain ? "disabled" : ""}>先発順序</button>
            ${tr.faulted ? `<button type="button" class="primary" id="btn-detail-swap">車両差替</button>` : ""}
            <button type="button" class="danger" id="btn-detail-cancel" ${!isActiveTrain ? "disabled" : ""}>${tr.cancelled ? "運休済" : tr.status === "returned" ? "運転終了" : "全運休"}</button>
          </div>
        </div>
      </div>
    </section>
  `;

  return { html, defaultDepSec };
}

export function bindDispatchCommandCardEvents(
  host: ViewHost,
  el: HTMLElement,
  sim: SimulationState,
  selectedTrain: TrainRuntimeState,
  passingGroups: StationDisplayGroup[],
  defaultDepSec: number,
) {
  const buildTurnbackAssignment = (): TurnbackAssignmentOption => {
    if (host.dispatchTurnbackMode === "takeover") {
      const takeId = (el.querySelector("#sel-dispatch-tb-takeover") as HTMLSelectElement | null)?.value || host.dispatchTurnbackTakeoverId;
      return takeId ? { mode: "takeover", targetTrainId: takeId, overrideDeparturePlatform: true } : { mode: "none" };
    }
    if (host.dispatchTurnbackMode === "create_new") {
      const destId = (el.querySelector("#sel-dispatch-tb-dest") as HTMLSelectElement | null)?.value || host.dispatchTurnbackDestNodeId;
      const depRaw = (el.querySelector("#inp-dispatch-tb-dep") as HTMLInputElement | null)?.value || host.dispatchTurnbackDepHm;
      const parsedDep = tryParseTimeToSec(depRaw);
      const cls = ((el.querySelector("#sel-dispatch-tb-class") as HTMLSelectElement | null)?.value || host.dispatchTurnbackClass) as TrainClass;
      return destId
        ? {
            mode: "create_new",
            destinationNodeId: destId,
            departureSec: parsedDep ?? defaultDepSec,
            trainClass: cls,
          }
        : { mode: "none" };
    }
    return { mode: "none" };
  };

  el.querySelector("#sel-dispatch-train")?.addEventListener("change", (e) => {
    const nextId = (e.target as HTMLSelectElement).value;
    if (!nextId) return;
    if (nextId.startsWith("parked:")) {
      host.selectedParkedTrainsetId = nextId.slice("parked:".length);
      host.selectedTrainId = null;
    } else {
      host.selectedParkedTrainsetId = null;
      host.selectedTrainId = nextId;
    }
    host.dispatchHoldStopIdx = null;
    host.dispatchStopModIdx = null;
    host.dispatchTurnbackStopIdx = null;
    host.dispatchTurnbackDepHm = "";
    host.dispatchNonBlockConfirmTrainId = null;
    host.refreshSelectedHighlightOnly();
    if (host.isViewVisible("map")) host.renderCanvas();
    host.renderDispatchPane();
    if (!nextId.startsWith("parked:")) host.scrollDispatchToTrain(nextId);
  });

  el.querySelector("#btn-dispatch-quick-auto")?.addEventListener("click", () => {
    host.dispatchNonBlockConfirmTrainId = null;
    host.applyAction({
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: selectedTrain.trainId,
      mode: "auto",
      reason: "ワンクリック復帰",
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-detail-delay]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const delaySec = Number(btn.dataset.detailDelay);
      if (!Number.isFinite(delaySec) || delaySec <= 0) return;
      host.applyAction({
        type: "DELAY_DEPARTURE",
        trainId: selectedTrain.trainId,
        stopIndex: Math.max(0, selectedTrain.currentStopIndex),
        delaySec,
      });
    });
  });

  el.querySelector("#sel-dispatch-stop-mod")?.addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    host.dispatchStopModIdx = Number.isFinite(v) ? v : null;
    host.renderDispatchPane();
  });

  el.querySelector("#btn-dispatch-extra-stop")?.addEventListener("click", () => {
    const idx = Number((el.querySelector("#sel-dispatch-stop-mod") as HTMLSelectElement | null)?.value);
    if (!Number.isFinite(idx) || idx < 0) return;
    host.applyAction({ type: "EXTRA_STOP", trainId: selectedTrain.trainId, stopIndex: idx, dwellSec: 45 });
  });

  el.querySelector("#btn-dispatch-skip-stop")?.addEventListener("click", () => {
    const idx = Number((el.querySelector("#sel-dispatch-stop-mod") as HTMLSelectElement | null)?.value);
    if (!Number.isFinite(idx) || idx < 0) return;
    host.applyAction({ type: "SKIP_STOP", trainId: selectedTrain.trainId, stopIndex: idx });
  });

  el.querySelector("#sel-detail-live-plat")?.addEventListener("change", (e) => {
    const sel = e.target as HTMLSelectElement;
    const stopIndex = Number(sel.dataset.stopIdx);
    const platform = Number(sel.value);
    const chk = canChangePlatformLive(sim, host.trackGraph, selectedTrain.trainId, stopIndex, platform);
    if (!chk.ok) {
      host.setBanner(`番線変更不可: ${chk.reason ?? "条件未達"}`, "warn");
      host.renderDispatchPane();
      return;
    }
    host.captureSimSnapshot("番線変更前");
    host.applyAction({ type: "CHANGE_PLATFORM_LIVE", trainId: selectedTrain.trainId, stopIndex, platform });
  });

  el.querySelector("#sel-manual-scope")?.addEventListener("change", (e) => {
    const sc = (e.target as HTMLSelectElement).value as ManualOperationScope;
    host.dispatchManualScope = sc;
    const curMode = getTrainEffectiveManualMode(selectedTrain);
    if (curMode === "manual_route") {
      host.applyAction({
        type: "SET_TRAIN_MANUAL_DRIVE_MODE",
        trainId: selectedTrain.trainId,
        mode: "manual_route",
        scope: sc,
        durationSec: host.dispatchManualDurationSec,
      });
    } else if (curMode === "non_block") {
      host.applyAction({
        type: "SET_TRAIN_MANUAL_DRIVE_MODE",
        trainId: selectedTrain.trainId,
        mode: "non_block",
        scope: sc,
        durationSec: host.dispatchManualDurationSec,
        confirmed: true,
      });
    } else {
      host.renderDispatchPane();
    }
  });

  el.querySelector("#sel-manual-duration")?.addEventListener("change", (e) => {
    const dur = Number((e.target as HTMLSelectElement).value) || 180;
    host.dispatchManualDurationSec = dur;
    const curMode = getTrainEffectiveManualMode(selectedTrain);
    if (curMode === "manual_route" && selectedTrain.manualScope === "timed") {
      host.applyAction({
        type: "SET_TRAIN_MANUAL_DRIVE_MODE",
        trainId: selectedTrain.trainId,
        mode: "manual_route",
        scope: "timed",
        durationSec: dur,
      });
    } else if (curMode === "non_block" && selectedTrain.manualScope === "timed") {
      host.applyAction({
        type: "SET_TRAIN_MANUAL_DRIVE_MODE",
        trainId: selectedTrain.trainId,
        mode: "non_block",
        scope: "timed",
        durationSec: dur,
        confirmed: true,
      });
    }
  });

  el.querySelector("#btn-mode-auto")?.addEventListener("click", () => {
    host.dispatchNonBlockConfirmTrainId = null;
    host.applyAction({
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: selectedTrain.trainId,
      mode: "auto",
      reason: "モード切替",
    });
  });

  el.querySelector("#btn-mode-manual-route")?.addEventListener("click", () => {
    host.dispatchNonBlockConfirmTrainId = null;
    host.applyAction({
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: selectedTrain.trainId,
      mode: "manual_route",
      scope: host.dispatchManualScope,
      durationSec: host.dispatchManualDurationSec,
    });
  });

  el.querySelector("#btn-mode-non-block")?.addEventListener("click", () => {
    if (getTrainEffectiveManualMode(selectedTrain) === "non_block") return;
    host.dispatchNonBlockConfirmTrainId = selectedTrain.trainId;
    host.renderDispatchPane();
  });

  el.querySelector("#btn-confirm-nonblock")?.addEventListener("click", () => {
    host.dispatchNonBlockConfirmTrainId = null;
    host.applyAction({
      type: "SET_TRAIN_MANUAL_DRIVE_MODE",
      trainId: selectedTrain.trainId,
      mode: "non_block",
      scope: host.dispatchManualScope,
      durationSec: host.dispatchManualDurationSec,
      confirmed: true,
    });
  });

  el.querySelector("#btn-cancel-nonblock")?.addEventListener("click", () => {
    host.dispatchNonBlockConfirmTrainId = null;
    host.renderDispatchPane();
  });

  el.querySelector("#btn-detail-passing")?.addEventListener("click", () => {
    if (!passingGroups[0]) return;
    host.applyAction({
      type: "CHANGE_PASSING_STATION",
      trainId: selectedTrain.trainId,
      stationNodeId: passingGroups[0].representativeNodeId,
    });
  });

  el.querySelector("#btn-detail-reorder")?.addEventListener("click", () => {
    const other = sim.trains.find(
      (t) => t.trainId !== selectedTrain.trainId && !t.cancelled && t.status !== "returned",
    );
    if (!other) return;
    host.applyAction({
      type: "REORDER_TRAINS",
      stationNodeId: passingGroups[0]?.representativeNodeId ?? host.trackGraph.nodes[0].id,
      leadTrainId: selectedTrain.trainId,
      yieldTrainId: other.trainId,
    });
  });

  el.querySelector("#btn-detail-swap")?.addEventListener("click", () => {
    host.applyAction({ type: "SWAP_VEHICLE", trainId: selectedTrain.trainId });
  });
  el.querySelector("#btn-detail-cancel")?.addEventListener("click", () => {
    host.applyAction({ type: "CANCEL_TRAIN", trainId: selectedTrain.trainId });
  });

  el.querySelector("#btn-dispatch-focus-map")?.addEventListener("click", () => {
    host.selectedTrainId = selectedTrain.trainId;
    host.refreshSelectedHighlightOnly();
    if (host.isViewVisible("map")) host.renderCanvas();
    if (host.isViewVisible("diagram")) {
      host.renderDiagramPane();
      host.scrollDiagramToTrain(selectedTrain.trainId);
    }
  });

  el.querySelector("#btn-dispatch-hold-now")?.addEventListener("click", () => {
    host.applyAction(
      selectedTrain.heldByUser
        ? { type: "RELEASE_HOLD", trainId: selectedTrain.trainId }
        : { type: "HOLD_TRAIN", trainId: selectedTrain.trainId, reason: "運転整理" },
    );
  });

  el.querySelector("#sel-dispatch-hold-stop")?.addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    host.dispatchHoldStopIdx = Number.isFinite(v) ? v : null;
  });

  el.querySelector("#btn-dispatch-hold-at-station")?.addEventListener("click", () => {
    const idx = Number((el.querySelector("#sel-dispatch-hold-stop") as HTMLSelectElement | null)?.value);
    if (!Number.isFinite(idx) || idx < 0) return;
    host.applyAction({ type: "HOLD_AT_STATION", trainId: selectedTrain.trainId, stopIndex: idx, reason: "先駅抑止予約" });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-cancel-hold-stop]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.cancelHoldStop);
      if (!Number.isFinite(idx)) return;
      host.applyAction({ type: "CANCEL_HOLD_AT_STATION", trainId: selectedTrain.trainId, stopIndex: idx });
    });
  });

  el.querySelector("#sel-dispatch-tb-stop")?.addEventListener("change", (e) => {
    const raw = (e.target as HTMLSelectElement).value;
    const idxPart = raw.split("|")[0];
    const v = Number(idxPart);
    host.dispatchTurnbackStopIdx = Number.isFinite(v) ? v : null;
    host.dispatchTurnbackDepHm = "";
    host.renderDispatchPane();
  });
  el.querySelector("#sel-dispatch-tb-mode")?.addEventListener("change", (e) => {
    host.dispatchTurnbackMode = (e.target as HTMLSelectElement).value as "none" | "takeover" | "create_new";
    host.renderDispatchPane();
  });
  el.querySelector("#sel-dispatch-tb-takeover")?.addEventListener("change", (e) => {
    host.dispatchTurnbackTakeoverId = (e.target as HTMLSelectElement).value;
  });
  el.querySelector("#sel-dispatch-tb-dest")?.addEventListener("change", (e) => {
    host.dispatchTurnbackDestNodeId = (e.target as HTMLSelectElement).value;
  });
  el.querySelector("#inp-dispatch-tb-dep")?.addEventListener("input", (e) => {
    host.dispatchTurnbackDepHm = (e.target as HTMLInputElement).value;
  });
  el.querySelector("#sel-dispatch-tb-class")?.addEventListener("change", (e) => {
    host.dispatchTurnbackClass = (e.target as HTMLSelectElement).value as TrainClass;
  });

  el.querySelector("#btn-dispatch-short-turn")?.addEventListener("click", () => {
    const raw = (el.querySelector("#sel-dispatch-tb-stop") as HTMLSelectElement | null)?.value ?? "";
    const [idxPart, nodePart, markerPart] = raw.split("|");
    const idx = Number(idxPart);
    const stop = Number.isFinite(idx) ? selectedTrain.effectiveStops[idx] : undefined;
    if (!stop) return;
    host.applyAction({
      type: "SHORT_TURN",
      trainId: selectedTrain.trainId,
      stopIndex: idx,
      turnbackNodeId: nodePart || stop.nodeId,
      stopMarkerNodeId: markerPart || undefined,
      assignment: buildTurnbackAssignment(),
    });
  });

  el.querySelector("#btn-dispatch-assign-duty")?.addEventListener("click", () => {
    const assignment = buildTurnbackAssignment();
    if (assignment.mode === "none") {
      host.setBanner("折返し運用は「既存運用を引継」または「新規列車を作成」を選択してください。", "warn");
      return;
    }
    host.applyAction({ type: "ASSIGN_TURNBACK_DUTY", trainId: selectedTrain.trainId, assignment });
  });

  el.querySelector("#btn-dispatch-manual-mode")?.addEventListener("click", () => {
    host.applyAction({
      type: "TOGGLE_MANUAL_MODE",
      trainId: selectedTrain.trainId,
      enabled: !selectedTrain.manualMode,
    });
  });
  el.querySelector("#btn-dispatch-manual-reverse")?.addEventListener("click", () => {
    host.applyAction({ type: "MANUAL_REVERSE_DIRECTION", trainId: selectedTrain.trainId });
  });
  el.querySelector("#btn-dispatch-manual-drive")?.addEventListener("click", () => {
    host.applyAction({ type: "MANUAL_DRIVE_COMMAND", trainId: selectedTrain.trainId, command: "proceed" });
  });
  el.querySelector("#btn-dispatch-manual-stop")?.addEventListener("click", () => {
    host.applyAction({ type: "MANUAL_DRIVE_COMMAND", trainId: selectedTrain.trainId, command: "stop" });
  });
  el.querySelector("#btn-dispatch-signal-override")?.addEventListener("click", () => {
    host.applyAction({
      type: "TOGGLE_SIGNAL_OVERRIDE",
      trainId: selectedTrain.trainId,
      enabled: !selectedTrain.manualSignalOverride,
    });
  });
  el.querySelector("#chk-manual-auto-dock")?.addEventListener("change", (e) => {
    host.applyAction({
      type: "TOGGLE_MANUAL_AUTO_DOCK",
      trainId: selectedTrain.trainId,
      enabled: (e.target as HTMLInputElement).checked,
    });
  });
  el.querySelector("#btn-manual-door-open")?.addEventListener("click", () => {
    host.applyAction({
      type: "MANUAL_PASSENGER_SERVICE",
      trainId: selectedTrain.trainId,
      action: "open",
    });
  });
  el.querySelector("#btn-manual-door-close")?.addEventListener("click", () => {
    host.applyAction({
      type: "MANUAL_PASSENGER_SERVICE",
      trainId: selectedTrain.trainId,
      action: "close",
    });
  });
  el.querySelector("#btn-manual-park-train")?.addEventListener("click", () => {
    const tsId = selectedTrain.trainsetId;
    host.applyAction({ type: "PARK_MANUAL_TRAIN", trainId: selectedTrain.trainId });
    if (tsId && host.simState?.parkedTrainsets?.some((p) => p.trainsetId === tsId)) {
      host.selectedParkedTrainsetId = tsId;
      host.selectedTrainId = null;
      host.renderDispatchPane();
      if (host.isViewVisible("map")) host.renderCanvas();
    }
  });

  el.querySelectorAll<HTMLSelectElement>("[data-manual-switch-node]").forEach((sel) => {
    sel.addEventListener("change", () => {
      host.applyAction({ type: "SET_MANUAL_SWITCH", nodeId: sel.dataset.manualSwitchNode!, targetEdgeId: sel.value || null });
    });
  });
  el.querySelectorAll<HTMLSelectElement>("[data-manual-signal-id]").forEach((sel) => {
    sel.addEventListener("change", () => {
      host.applyAction({
        type: "SET_MANUAL_SIGNAL",
        signalId: sel.dataset.manualSignalId!,
        mode: sel.value as "auto" | "R" | "YY" | "G",
      });
    });
  });
}
