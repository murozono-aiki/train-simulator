import { buildCrewRosters, evaluateCrewWarnings } from "../../core/crew";
import {
  canChangePlatformLive,
  createInitialSimulationState,
  fastForwardSimulationTo,
  formatManualScopeLabel,
  getParkedConsistDetails,
  getTrainEffectiveManualMode,
  getTrainTurnbackStopCandidates,
} from "../../core/simulation";
import { formatNodeDisplayName, getStationDisplayGroups } from "../../core/topology";
import type { SimulationState, TrainRuntimeState } from "../../core/types";
import {
  escapeHtml,
  formatHm,
  incidentTypeLabel,
  statusLabel,
  trainClassLabel,
  tryParseTimeToSec,
} from "../format";
import {
  bindDispatchCommandCardEvents,
  buildDispatchCommandCardHtml,
} from "./dispatchCommandCard";
import {
  bindDispatchParkedCardEvents,
  buildDispatchParkedCardHtml,
} from "./dispatchParkedCard";
import type { ViewHost } from "./viewHost";

export function computeDispatchStructuralKey(
  sim: SimulationState,
  nonBlockConfirmTrainId: string | null,
  selectedTrainId?: string | null,
  selectedParkedTrainsetId?: string | null,
): string {
  const incKey = sim.incidents
    .map(
      (i) =>
        `${i.id}:${i.resolved ? 1 : 0}:${i.confirmAvailableAtSec !== undefined && sim.timeSec >= i.confirmAvailableAtSec ? 1 : 0}`,
    )
    .join(",");
  // 選択列車以外は状態遷移（運休/故障/抑止/終了/手動/ドア）だけを構造キーに含め、通常の駅発着ごとの全面DOM再構築を防止
  const trKey = sim.trains
    .map((t) => {
      const isSel = t.trainId === selectedTrainId;
      const base = `${t.trainId}:${t.cancelled ? 1 : 0}:${t.status === "returned" ? 1 : 0}:${t.heldByUser ? 1 : 0}:${t.faulted ? 1 : 0}:${t.manualDriveMode ?? "auto"}:${t.manualMode ? 1 : 0}:${t.manualDoorState ?? ""}`;
      if (!isSel) return base;
      return `${base}:${t.status}:${t.manualScope ?? ""}:${t.manualReverse ? 1 : 0}:${t.manualSignalOverride ? 1 : 0}:${t.manualCommand ?? ""}:${t.manualAutoDockNextStation ? 1 : 0}:${t.manualArrivedNodeId ?? ""}:${t.currentStopIndex}:${t.effectiveStops.length}:${t.effectiveStops.map((s) => `${s.holdOnArrival ? "H" : "."}${s.pass ? "P" : "S"}${s.platform ?? ""}`).join("")}`;
    })
    .join("|");
  const selTr = selectedTrainId ? sim.trains.find((t) => t.trainId === selectedTrainId) : undefined;
  const selEdgeKey = selTr ? `${selTr.edgeId ?? ""}:${selTr.edgeReversed ? 1 : 0}:${selTr.currentLegStepIndex ?? 0}:${selTr.speedKmh <= 0.5 ? 1 : 0}` : "";
  const parkedKey = (sim.parkedTrainsets ?? [])
    .map((p) => `${p.trainsetId}@${p.nodeId}`)
    .join(",");
  const sigKey = Object.entries(sim.manualSignalOverrides ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join(",");
  const swKey = Object.entries(sim.manualSwitchOverrides ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join(",");
  return `${sim.trains.length}#${nonBlockConfirmTrainId ?? ""}#${selectedParkedTrainsetId ?? ""}#${selEdgeKey}#${parkedKey}#${incKey}#${sigKey}#${swKey}#${trKey}`;
}

export function formatDispatchStatusCell(tr: TrainRuntimeState, nowSec: number): string {
  const flags: string[] = [];
  const mode = getTrainEffectiveManualMode(tr);
  if (mode === "non_block") {
    flags.push(`無閉塞:${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`);
  } else if (tr.manualReverse) {
    flags.push("退行25k");
  } else if (mode === "manual_route") {
    flags.push(`手動進路:${formatManualScopeLabel(tr.manualScope, tr.manualOverrideUntilSec, nowSec)}`);
  }
  if (tr.effectiveStops.some((s, idx) => idx >= tr.currentStopIndex && s.holdOnArrival)) {
    flags.push("先駅抑止");
  }
  const prefix = flags.length > 0 ? `[${flags.join("/")}] ` : "";
  return `${prefix}${statusLabel(tr.status)} / ${tr.limitReason}`;
}

export function updateDispatchLiveCellsView(host: ViewHost) {
  const el = host.getPanelEl("dispatch");
  const sim = host.simState;
  if (!el || !sim) return;
  if (!el.querySelector(".dispatch-table-wrap")) {
    renderDispatchView(host);
    return;
  }

  const nextKey = computeDispatchStructuralKey(
    sim,
    host.dispatchNonBlockConfirmTrainId,
    host.selectedTrainId,
    host.selectedParkedTrainsetId,
  );
  const ownerDoc = el.ownerDocument;
  const active = ownerDoc.activeElement as HTMLElement | null;
  const userInteracting =
    Boolean(active) &&
    el.contains(active) &&
    (active!.tagName === "SELECT" || active!.tagName === "INPUT");

  if (nextKey !== host.dispatchStructuralKey && !userInteracting) {
    renderDispatchView(host);
    return;
  }

  const byId = new Map(sim.trains.map((t) => [t.trainId, t]));
  el.querySelectorAll<HTMLTableRowElement>("tr[data-dispatch-pick-train]").forEach((row) => {
    const tid = row.dataset.dispatchPickTrain;
    if (!tid) return;
    const tr = byId.get(tid);
    if (!tr) return;
    const delayMin = Math.floor(tr.delaySec / 60);
    const stCell = row.querySelector<HTMLElement>('[data-dispatch-cell="status"]');
    if (stCell) stCell.textContent = formatDispatchStatusCell(tr, sim.timeSec);
    const spdCell = row.querySelector<HTMLElement>('[data-dispatch-cell="speed"]');
    if (spdCell) spdCell.textContent = `${Math.round(tr.speedKmh)} km/h`;
    const dlyCell = row.querySelector<HTMLElement>('[data-dispatch-cell="delay"]');
    if (dlyCell) dlyCell.textContent = delayMin >= 1 ? `+${delayMin}分` : "定時";
  });

  const detailStatus = el.querySelector<HTMLElement>("#dispatch-detail-status");
  const selId = detailStatus?.dataset.trainId;
  if (detailStatus && selId) {
    const tr = byId.get(selId);
    if (tr) {
      const delayMin = Math.floor(tr.delaySec / 60);
      detailStatus.textContent = `${formatDispatchStatusCell(tr, sim.timeSec)} / ${Math.round(tr.speedKmh)} km/h / ${delayMin >= 1 ? `+${delayMin}分` : "定時"}`;
      const modeBadge = el.querySelector<HTMLElement>("#dispatch-detail-mode-badge");
      if (modeBadge) {
        const mb = host.formatModeBadgeText(tr, sim.timeSec);
        modeBadge.textContent = mb.text;
        modeBadge.className = `status-tag ${mb.cls}`;
      }
      const doorCloseBtn = el.querySelector<HTMLButtonElement>("#btn-manual-door-close");
      if (doorCloseBtn && tr.manualDoorState === "open") {
        doorCloseBtn.textContent = `ドア閉（客扱い中 残${Math.max(0, Math.ceil(tr.dwellRemainingSec))}秒）`;
      }
    }
  }

  el.querySelectorAll<HTMLElement>("[data-manual-chip-badge]").forEach((badgeEl) => {
    const tid = badgeEl.dataset.manualChipBadge;
    if (!tid) return;
    const tr = byId.get(tid);
    if (!tr) return;
    badgeEl.textContent = host.formatModeBadgeText(tr, sim.timeSec).text;
  });

  const logList = el.querySelector<HTMLUListElement>("ul.log-list");
  if (logList && logList.dataset.logCount !== String(sim.logs.length)) {
    logList.dataset.logCount = String(sim.logs.length);
    logList.innerHTML = sim.logs
      .slice(-8)
      .reverse()
      .map(
        (l) => `<li><span class="num" style="color:var(--ink-muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
      )
      .join("");
  }

  el.querySelectorAll<HTMLButtonElement>("button[data-clear-inc][disabled]").forEach((btn) => {
    const inc = sim.incidents.find((i) => i.id === btn.dataset.clearInc);
    if (inc && !inc.resolved && inc.confirmAvailableAtSec !== undefined) {
      const rem = Math.max(0, Math.ceil(inc.confirmAvailableAtSec - sim.timeSec));
      btn.textContent = `安全確認中（あと ${Math.floor(rem / 60)}分${rem % 60}秒）`;
    }
  });
}

export function renderDispatchView(host: ViewHost) {
  const el = host.getPanelEl("dispatch");
  const sim = host.simState;
  if (!el || !sim) return;

  host.dispatchStructuralKey = computeDispatchStructuralKey(
    sim,
    host.dispatchNonBlockConfirmTrainId,
    host.selectedTrainId,
    host.selectedParkedTrainsetId,
  );

  host.preservePanelScrollAndFocus(el, () => {
    const groups = getStationDisplayGroups(host.trackGraph);
    const nodeById = new Map(host.trackGraph.nodes.map((n) => [n.id, n]));
    const parkedConsists = getParkedConsistDetails(sim, host.trackGraph);
    const selectedParked = host.selectedParkedTrainsetId
      ? parkedConsists.find((p) => p.trainsetId === host.selectedParkedTrainsetId) ?? null
      : null;
    if (host.selectedParkedTrainsetId && !selectedParked) {
      host.selectedParkedTrainsetId = null;
    }
    const depotChips = sim.depots
      .map((d) => {
        const name = groups.find((g) => g.id === d.depotNodeId)?.name ?? d.depotNodeId;
        return `<span class="depot-chip ${d.overflow ? "overflow" : ""}">${escapeHtml(name)}: 留置 <strong class="num">${d.stabledTrainsetIds.length}/${d.capacity}</strong>${d.overflow ? "（超過）" : ""}</span>`;
      })
      .join("");

    const passingGroups = groups.filter((g) => g.kind === "station" && g.hasPassingSiding);

    const formatRemainMinSec = (sec: number) => {
      const s = Math.max(0, Math.ceil(sec));
      return `${Math.floor(s / 60)}分${s % 60}秒`;
    };
    const incHtml = sim.incidents.length
      ? sim.incidents
          .slice()
          .reverse()
          .map((inc) => {
            let actionHtml = "";
            if (!inc.resolved && inc.type === "EMERGENCY_STOP") {
              const remConfirm = Math.max(0, Math.ceil((inc.confirmAvailableAtSec ?? 0) - sim.timeSec));
              actionHtml =
                remConfirm > 0
                  ? `<button type="button" disabled data-clear-inc="${escapeHtml(inc.id)}">安全確認中（あと ${formatRemainMinSec(remConfirm)}）</button>`
                  : `<button type="button" class="primary" data-clear-inc="${escapeHtml(inc.id)}">安全確認・抑止解除</button>`;
            } else if (!inc.resolved && inc.type === "LINE_SUSPENSION") {
              const remHours = Math.max(1, Math.round((inc.estimatedClearAtSec - sim.timeSec) / 3600));
              const edgeCount = inc.affectedEdgeIds?.length ?? (inc.targetEdgeId ? 1 : 0);
              actionHtml = `<span class="status-tag danger">天候回復見込 約${remHours}時間後（影響${edgeCount}線）</span>`;
            } else if (!inc.resolved) {
              const remSec = Math.max(0, Math.ceil(inc.estimatedClearAtSec - sim.timeSec));
              actionHtml = `<span class="status-tag warn">復旧見込 あと ${formatRemainMinSec(remSec)}</span>`;
            }
            return `<div class="incident-row ${inc.resolved ? "resolved" : ""}">
              <span><strong>${inc.resolved ? "【復旧】" : "【支障】"}${escapeHtml(inc.title)}</strong>（${incidentTypeLabel(inc.type)}）— ${escapeHtml(inc.description)}</span>
              ${actionHtml}
            </div>`;
          })
          .join("")
      : `<div class="info-box">現在有効なトラブルはありません。右上の「トラブル発生」から支障訓練を実行できます。</div>`;

    const selectedTrain =
      !selectedParked
        ? sim.trains.find((t) => t.trainId === host.selectedTrainId) ??
          sim.trains.find((t) => !t.cancelled && t.status !== "returned") ??
          sim.trains[0] ??
          null
        : null;

    const parkedCard = selectedParked
      ? buildDispatchParkedCardHtml(host, sim, selectedParked, parkedConsists)
      : null;

    const card = selectedTrain
      ? buildDispatchCommandCardHtml(
          host,
          sim,
          selectedTrain,
          groups,
          passingGroups,
          nodeById,
          (t) => formatDispatchStatusCell(t, sim.timeSec),
          parkedConsists,
        )
      : { html: parkedCard?.html ?? "", defaultDepSec: parkedCard?.defaultDepSec ?? Math.ceil((sim.timeSec + 120) / 60) * 60 };

    const parkedStripHtml =
      parkedConsists.length > 0
        ? `<div class="dispatch-parked-strip" data-scroll-key="dispatch-parked-strip" aria-label="待機・留置編成一覧">
             <span style="font-size:0.72rem;font-weight:700;color:var(--ink-muted);white-space:nowrap">待機・留置編成 (${parkedConsists.length}):</span>
             ${parkedConsists
               .map((p) => {
                 const isSelP = selectedParked?.trainsetId === p.trainsetId;
                 const tagCls = p.kind === "unassigned_spare" ? "warn" : "";
                 return `<button type="button" class="dispatch-parked-btn ${isSelP ? "active" : ""} ${tagCls}" data-pick-parked="${escapeHtml(p.trainsetId)}" title="${escapeHtml(`${p.label} / ${p.kindLabel}`)}">${escapeHtml(p.dutyNumber ?? p.trainsetId)}（${escapeHtml(p.locationLabel)}・${p.cars}両）</button>`;
               })
               .join("")}
           </div>`
        : "";

    const trainRows = sim.trains
      .map((tr) => {
        const delayMin = Math.floor(tr.delaySec / 60);
        const rowCls = [
          tr.cancelled
            ? "row-cancelled"
            : tr.faulted
              ? "row-danger"
              : tr.heldByUser || tr.manualMode || delayMin >= 2
                ? "row-warn"
                : "",
          tr.trainId === host.selectedTrainId ? "selected-row" : "",
        ]
          .filter(Boolean)
          .join(" ");

        const quickTbCand =
          !tr.cancelled && tr.status !== "returned" && tr.effectiveStops.length >= 2
            ? getTrainTurnbackStopCandidates(host.trackGraph, tr).find(
                (c) => c.stopIndex < tr.effectiveStops.length - 1,
              )
            : undefined;
        const quickTurnStopIdx = quickTbCand ? quickTbCand.stopIndex : -1;
        const quickTurnNodeId = quickTbCand ? quickTbCand.turnbackNodeId : "";
        const quickTurnMarkerId = quickTbCand?.stopMarkerNodeId ?? "";

        const passTarget = passingGroups[0];
        const nextStopIdx = Math.min(
          tr.effectiveStops.length - 1,
          tr.status === "stopped" || tr.status === "scheduled"
            ? Math.max(0, tr.currentStopIndex)
            : tr.currentStopIndex + 1,
        );
        const nextStop = tr.effectiveStops[nextStopIdx];
        const nextStopNode = nextStop ? nodeById.get(nextStop.nodeId) : undefined;
        const nextStopGroup = nextStopNode?.stationGroupId
          ? groups.find((g) => g.id === nextStopNode.stationGroupId)
          : undefined;
        const cong = tr.congestionPct ?? 0;
        const congBadge =
          cong >= 100
            ? `<span class="status-tag ${cong >= 150 ? "danger" : "warn"}" style="margin-left:3px">混${cong}%</span>`
            : cong > 0
              ? `<span style="color:var(--ink-muted);font-size:0.7rem;margin-left:3px">${cong}%</span>`
              : "";
        const platCheck =
          !tr.cancelled &&
          tr.status !== "returned" &&
          nextStop &&
          nextStopGroup &&
          nextStopGroup.trackCount > 1
            ? (() => {
                const isSel = tr.trainId === host.selectedTrainId;
                const isStopped = tr.status === "stopped";
                const opts = Array.from({ length: nextStopGroup.trackCount }, (_, i) => {
                  const pNum = i + 1;
                  if (!isSel || isStopped) {
                    return `<option value="${pNum}" ${nextStop.platform === pNum ? "selected" : ""}>${pNum}番</option>`;
                  }
                  const chk = canChangePlatformLive(sim, host.trackGraph, tr.trainId, nextStopIdx, pNum);
                  return `<option value="${pNum}" ${nextStop.platform === pNum ? "selected" : ""} ${!chk.ok && nextStop.platform !== pNum ? `disabled title="${escapeHtml(chk.reason ?? "変更不可")}"` : ""}>${pNum}番${!chk.ok && nextStop.platform !== pNum ? "×" : ""}</option>`;
                }).join("");
                return `<select data-live-plat-train="${escapeHtml(tr.trainId)}" data-live-plat-idx="${nextStopIdx}" aria-label="番線変更" ${isStopped ? `disabled title="すでにホームへ入線・停車中です。"` : `title="次停車駅の番線変更（不可時は変更時に理由表示）"`} style="min-height:22px;padding:0 2px;font-size:0.7rem">${opts}</select>`;
              })()
            : "";

        return `<tr class="${rowCls}" data-dispatch-pick-train="${escapeHtml(tr.trainId)}">
          <td class="num"><strong>${escapeHtml(tr.number)}</strong> ${tr.dutyNumber ? `<span style="color:var(--ink-muted)">[${escapeHtml(tr.dutyNumber)}]</span> ` : ""}${trainClassLabel(tr.trainClass)} ${tr.cars}両${congBadge}</td>
          <td data-dispatch-cell="status">${escapeHtml(formatDispatchStatusCell(tr, sim.timeSec))}</td>
          <td class="num" data-dispatch-cell="speed">${Math.round(tr.speedKmh)} km/h</td>
          <td class="num" data-dispatch-cell="delay">${delayMin >= 1 ? `+${delayMin}分` : "定時"}</td>
          <td class="action-cell">
            ${
              tr.cancelled || tr.status === "returned"
                ? `<span style="color:var(--ink-muted)">整理済</span>`
                : `
                <button type="button" data-dispatch="toggle-hold" data-train-id="${escapeHtml(tr.trainId)}">${tr.heldByUser ? "抑止解除" : "抑止"}</button>
                <button type="button" data-dispatch="delay-dep" data-train-id="${escapeHtml(tr.trainId)}" title="発車時刻を2分遅らせる">延発+2m</button>
                ${nextStop && nextStop.pass ? `<button type="button" data-dispatch="extra-stop" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${nextStopIdx}" title="次駅へ臨時停車">臨停</button>` : ""}
                ${nextStop && !nextStop.pass && !nextStop.switchback && nextStopIdx > 0 && nextStopIdx < tr.effectiveStops.length - 1 ? `<button type="button" data-dispatch="skip-stop" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${nextStopIdx}" title="次駅を臨時通過">臨通</button>` : ""}
                ${platCheck}
                ${passTarget ? `<button type="button" data-dispatch="passing" data-train-id="${escapeHtml(tr.trainId)}" data-node-id="${escapeHtml(passTarget.representativeNodeId)}">待避変更</button>` : ""}
                <button type="button" data-dispatch="reorder" data-train-id="${escapeHtml(tr.trainId)}">先発順序</button>
                ${quickTurnStopIdx >= 0 ? `<button type="button" data-dispatch="short-turn" data-train-id="${escapeHtml(tr.trainId)}" data-stop-idx="${quickTurnStopIdx}" data-node-id="${escapeHtml(quickTurnNodeId)}" data-stop-marker-id="${escapeHtml(quickTurnMarkerId)}" title="先の最寄り折返可能駅（${escapeHtml(formatNodeDisplayName(host.trackGraph, quickTurnNodeId))}${quickTbCand?.stopMarkerName ? ` / ${escapeHtml(quickTbCand.stopMarkerName)}` : ""}）で山切り">山切り</button>` : ""}
                ${tr.faulted ? `<button type="button" class="primary" data-dispatch="swap" data-train-id="${escapeHtml(tr.trainId)}">車両差替</button>` : ""}
                <button type="button" class="danger" data-dispatch="cancel" data-train-id="${escapeHtml(tr.trainId)}">全運休</button>
                `
            }
          </td>
        </tr>`;
      })
      .join("");

    const logsHtml = sim.logs
      .slice(-8)
      .reverse()
      .map(
        (l) => `<li><span class="num" style="color:var(--ink-muted)">[${formatHm(l.timeSec)}]</span> ${escapeHtml(l.message)}</li>`,
      )
      .join("");

    const crewCfg = {
      enabled: host.crewModeEnabled,
      reliefStationGroupIds: groups.filter((g) => g.kind === "station" && g.canTurnback).map((g) => g.id),
      maxContinuousDriveMin: 120,
      minRestMin: 15,
    };
    const crewRosters = host.crewModeEnabled ? buildCrewRosters(host.trackGraph, host.timetable, crewCfg) : [];
    const crewWarnings = host.crewModeEnabled ? evaluateCrewWarnings(sim, crewRosters, crewCfg) : [];
    const crewHtml = host.crewModeEnabled
      ? crewWarnings.length > 0
        ? `<div class="warning-box" style="margin-bottom:6px"><strong>乗務員運用警告（${crewWarnings.length}件・参考）:</strong> ${crewWarnings.slice(0, 3).map((w) => escapeHtml(w.message)).join(" / ")}</div>`
        : `<div class="info-box" style="margin-bottom:6px">乗務員運用: 警告なし</div>`
      : "";

    const snapshots = host.getSimSnapshots();
    const snapshotOpts = snapshots
      .slice()
      .reverse()
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`)
      .join("");

    const manualSummary = host.getManualTrainSummary(sim);
    const manualSummaryChipsHtml = manualSummary.manualTrains
      .map((mt) => {
        const mb = host.formatModeBadgeText(mt, sim.timeSec);
        return `<span class="dispatch-manual-chip ${mb.mode === "non_block" ? "is-danger" : "is-warn"}">
          <button type="button" class="link-like" data-manual-jump="${escapeHtml(mt.trainId)}"><strong>${escapeHtml(mt.number)}</strong></button>
          <span data-manual-chip-badge="${escapeHtml(mt.trainId)}">${escapeHtml(mb.text)}</span>
          <button type="button" data-manual-revert="${escapeHtml(mt.trainId)}" title="AUTOへ復帰">AUTO復帰</button>
        </span>`;
      })
      .join("");

    const manualSummaryBarHtml = `
      <div id="dispatch-manual-summary" class="dispatch-manual-summary ${manualSummary.nonBlockCount > 0 ? "is-danger" : manualSummary.total > 0 ? "is-warn" : ""}">
        <div class="btn-row" style="justify-content:space-between;width:100%">
          <div class="btn-row">
            <strong>運転モード管理:</strong>
            ${
              manualSummary.total === 0
                ? `<span class="status-tag ok">全列車 AUTO（既定）稼働中</span>`
                : `<span class="status-tag ${manualSummary.nonBlockCount > 0 ? "danger" : "warn"}">手動制御中 ${manualSummary.total}本（手動進路 ${manualSummary.manualRouteCount} / 無閉塞 ${manualSummary.nonBlockCount}）</span>`
            }
          </div>
          <div class="btn-row">
            <button type="button" id="btn-clear-all-nonblock" class="${manualSummary.nonBlockCount > 0 ? "danger" : ""}" ${manualSummary.nonBlockCount === 0 ? "disabled" : ""}>無閉塞のみ一括解除</button>
            <button type="button" id="btn-revert-all-manual" class="${manualSummary.total > 0 ? "primary" : ""}" ${manualSummary.total === 0 ? "disabled" : ""}>全自動復帰</button>
          </div>
        </div>
        ${manualSummaryChipsHtml ? `<div class="dispatch-chip-row" style="margin-top:4px">${manualSummaryChipsHtml}</div>` : ""}
      </div>
    `;

    el.innerHTML = `
      <div class="diagram-toolbar" style="margin-bottom:6px">
        <div class="btn-row">
          <label class="tool-label">時刻ジャンプ <input type="text" id="inp-jump-time" value="${escapeHtml(host.jumpTimeInput)}" style="width:58px;min-height:22px;padding:1px 4px"/></label>
          <button type="button" id="btn-jump-time">移動</button>
          <select id="sel-sim-snapshot" aria-label="巻戻しスナップショット" style="min-height:22px;max-width:160px">
            ${snapshotOpts || `<option value="">スナップショットなし</option>`}
          </select>
          <button type="button" id="btn-rewind-snapshot" ${snapshots.length === 0 ? "disabled" : ""}>巻戻し</button>
        </div>
        <div class="btn-row">
          <label class="tool-label">支障シード <input type="text" id="inp-incident-seed" value="${escapeHtml(host.incidentSeedInput)}" placeholder="任意" style="width:66px;min-height:22px;padding:1px 4px"/></label>
          <label class="tool-label" title="乗務員連続乗務・休憩チェック（警告のみ・既定OFF）"><input type="checkbox" id="chk-crew-mode" ${host.crewModeEnabled ? "checked" : ""}/>乗務員運用（警告）</label>
          <button type="button" id="btn-op-report">評価レポート</button>
        </div>
      </div>
      ${manualSummaryBarHtml}
      ${crewHtml}
      <div class="depot-strip">${depotChips}</div>
      ${parkedStripHtml}
      ${incHtml}
      ${card.html}
      <div class="dispatch-table-wrap" data-scroll-key="dispatch-table-wrap">
        <table class="ledger-table">
          <thead>
            <tr><th>列車</th><th>状態 / 速度制限要因</th><th>速度</th><th>遅延</th><th>運行整理</th></tr>
          </thead>
          <tbody>${trainRows}</tbody>
        </table>
      </div>
      <ul class="log-list" data-scroll-key="dispatch-logs" data-log-count="${sim.logs.length}" aria-label="指令ログ">${logsHtml}</ul>
    `;

    el.querySelector("#btn-clear-all-nonblock")?.addEventListener("click", () => {
      host.dispatchNonBlockConfirmTrainId = null;
      host.applyAction({ type: "CLEAR_ALL_NON_BLOCK" });
    });
    el.querySelector("#btn-revert-all-manual")?.addEventListener("click", () => {
      host.dispatchNonBlockConfirmTrainId = null;
      host.applyAction({ type: "REVERT_ALL_MANUAL_TO_AUTO" });
    });
    el.querySelectorAll<HTMLButtonElement>("[data-manual-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.dataset.manualJump;
        if (!tid) return;
        host.selectedTrainId = tid;
        host.dispatchNonBlockConfirmTrainId = null;
        host.refreshSelectedHighlightOnly();
        if (host.isViewVisible("map")) host.renderCanvas();
        renderDispatchView(host);
        host.scrollDispatchToTrain(tid);
      });
    });
    el.querySelectorAll<HTMLButtonElement>("[data-manual-revert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.dataset.manualRevert;
        if (!tid) return;
        host.dispatchNonBlockConfirmTrainId = null;
        host.applyAction({ type: "SET_TRAIN_MANUAL_DRIVE_MODE", trainId: tid, mode: "auto", reason: "一括バー解除" });
      });
    });

    if (selectedParked && parkedCard) {
      bindDispatchParkedCardEvents(host, el, selectedParked, parkedCard.defaultDepSec);
    } else if (selectedTrain) {
      bindDispatchCommandCardEvents(host, el, sim, selectedTrain, passingGroups, card.defaultDepSec);
    }

    el.querySelectorAll<HTMLButtonElement>("[data-pick-parked]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tsId = btn.dataset.pickParked;
        if (!tsId) return;
        host.selectedParkedTrainsetId = tsId;
        host.selectedTrainId = null;
        host.dispatchHoldStopIdx = null;
        host.dispatchStopModIdx = null;
        host.dispatchTurnbackStopIdx = null;
        host.dispatchTurnbackDepHm = "";
        host.dispatchNonBlockConfirmTrainId = null;
        host.refreshSelectedHighlightOnly();
        if (host.isViewVisible("map")) host.renderCanvas();
        renderDispatchView(host);
      });
    });

    el.querySelectorAll<HTMLTableRowElement>("tr[data-dispatch-pick-train]").forEach((row) => {
      row.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest("button, select, input, a")) return;
        const tid = row.dataset.dispatchPickTrain;
        if (!tid || (tid === host.selectedTrainId && !host.selectedParkedTrainsetId)) return;
        host.selectedParkedTrainsetId = null;
        host.selectedTrainId = tid;
        host.dispatchHoldStopIdx = null;
        host.dispatchTurnbackStopIdx = null;
        host.dispatchTurnbackDepHm = "";
        host.refreshSelectedHighlightOnly();
        if (host.isViewVisible("map")) host.renderCanvas();
        if (host.isViewVisible("diagram")) {
          host.refreshDiagramSvgOnly();
        }
        renderDispatchView(host);
      });
    });

    el.querySelector("#inp-jump-time")?.addEventListener("input", (e) => {
      host.jumpTimeInput = (e.target as HTMLInputElement).value;
    });
    el.querySelector("#btn-jump-time")?.addEventListener("click", () => {
      const target = tryParseTimeToSec(host.jumpTimeInput);
      if (target === null) {
        host.setBanner("時刻は HH:MM または HH:MM:SS 形式で入力してください。", "warn");
        return;
      }
      host.captureSimSnapshot("時刻ジャンプ前");
      host.playing = false;
      const base =
        host.simState && host.simState.timeSec <= target
          ? host.simState
          : createInitialSimulationState(host.demandMap, host.trackGraph, host.timetable);
      host.simState = fastForwardSimulationTo(base, host.trackGraph, target);
      host.markPanelsDirty(["dispatch", "diagram"]);
      host.renderAll();
      host.setBanner(`${formatHm(target)} まで早送りしました。`, "ok");
    });
    el.querySelector("#btn-rewind-snapshot")?.addEventListener("click", () => {
      const id = (el.querySelector("#sel-sim-snapshot") as HTMLSelectElement | null)?.value;
      if (id) host.rewindToSnapshot(id);
    });
    el.querySelector("#inp-incident-seed")?.addEventListener("input", (e) => {
      host.incidentSeedInput = (e.target as HTMLInputElement).value;
    });
    el.querySelector("#chk-crew-mode")?.addEventListener("change", (e) => {
      host.crewModeEnabled = (e.target as HTMLInputElement).checked;
      renderDispatchView(host);
    });
    el.querySelector("#btn-op-report")?.addEventListener("click", () => {
      host.toggleReportModal(true);
    });

    el.querySelectorAll<HTMLSelectElement>("[data-live-plat-train]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const trainId = sel.dataset.livePlatTrain!;
        const stopIndex = Number(sel.dataset.livePlatIdx);
        const platform = Number(sel.value);
        const chk = canChangePlatformLive(sim, host.trackGraph, trainId, stopIndex, platform);
        if (!chk.ok) {
          host.setBanner(`番線変更不可: ${chk.reason ?? "条件未達"}`, "warn");
          renderDispatchView(host);
          return;
        }
        host.captureSimSnapshot("番線変更前");
        host.applyAction({ type: "CHANGE_PLATFORM_LIVE", trainId, stopIndex, platform });
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-clear-inc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        host.applyAction({ type: "CONFIRM_SAFETY_CLEAR", incidentId: btn.dataset.clearInc });
      });
    });

    el.querySelectorAll<HTMLButtonElement>("[data-dispatch]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.dispatch!;
        const trainId = btn.dataset.trainId!;
        const nodeId = btn.dataset.nodeId;
        const tr = sim.trains.find((t) => t.trainId === trainId);
        if (!tr) return;
        if (kind === "toggle-hold") {
          host.applyAction(
            tr.heldByUser
              ? { type: "RELEASE_HOLD", trainId }
              : { type: "HOLD_TRAIN", trainId, reason: "運転整理" },
          );
        } else if (kind === "delay-dep") {
          host.applyAction({ type: "DELAY_DEPARTURE", trainId, stopIndex: Math.max(0, tr.currentStopIndex), delaySec: 120 });
        } else if (kind === "extra-stop") {
          host.applyAction({ type: "EXTRA_STOP", trainId, stopIndex: Number(btn.dataset.stopIdx), dwellSec: 45 });
        } else if (kind === "skip-stop") {
          host.applyAction({ type: "SKIP_STOP", trainId, stopIndex: Number(btn.dataset.stopIdx) });
        } else if (kind === "passing" && nodeId) {
          host.applyAction({ type: "CHANGE_PASSING_STATION", trainId, stationNodeId: nodeId });
        } else if (kind === "reorder") {
          const other = sim.trains.find((t) => t.trainId !== trainId && !t.cancelled && t.status !== "returned");
          if (other) {
            host.applyAction({
              type: "REORDER_TRAINS",
              stationNodeId: passingGroups[0]?.representativeNodeId ?? host.trackGraph.nodes[0].id,
              leadTrainId: trainId,
              yieldTrainId: other.trainId,
            });
          }
        } else if (kind === "short-turn" && nodeId) {
          const stopIndex = btn.dataset.stopIdx !== undefined ? Number(btn.dataset.stopIdx) : undefined;
          const stopMarkerNodeId = btn.dataset.stopMarkerId || undefined;
          host.applyAction({ type: "SHORT_TURN", trainId, stopIndex, turnbackNodeId: nodeId, stopMarkerNodeId });
        } else if (kind === "swap") {
          host.applyAction({ type: "SWAP_VEHICLE", trainId });
        } else if (kind === "cancel") {
          host.applyAction({ type: "CANCEL_TRAIN", trainId });
        }
      });
    });
  });
}
