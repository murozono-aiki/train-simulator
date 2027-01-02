import { autoGenerateTimetable, autoGenerateTrackNetwork } from "../../core/autogen";
import {
  DEFAULT_MIN_ALLOWED_RADIUS_M,
  evaluateEdgeCurvatureCorrection,
  refreshEdgeGeometry,
} from "../../core/bezier";
import { createSignalAspectConfig, isSignalBackEntryAllowed } from "../../core/control";
import { autoResolveDepotSlotOverlaps } from "../../core/timetable";
import {
  getStationDisplayGroups,
  renameStationOrDepot,
  resizeDepotTracks,
  resizeStationTracks,
} from "../../core/topology";
import type {
  ControlSystem,
  EdgeRole,
  SignalAspectCode,
  SignalAspectPreset,
  TrackEdge,
  TrackSignal,
  TurnoutNumber,
} from "../../core/types";
import { controlLabel, escapeHtml, signalAspectLabel, trackCountLabel } from "../format";
import type { EdgeDraft, GroupDraft, SignalDraft, ViewHost } from "./viewHost";

type StationDisplayGroup = ReturnType<typeof getStationDisplayGroups>[number];

function buildEdgeEditorHtml(
  selectedEdge: TrackEdge | undefined,
  edDraft: EdgeDraft | null,
  edgeOptions: string,
  lockAttr: string,
): string {
  const curveCheck = selectedEdge
    ? evaluateEdgeCurvatureCorrection(selectedEdge, DEFAULT_MIN_ALLOWED_RADIUS_M)
    : null;

  return `
    <div class="panel-section">
      <h3>区間・3次ベジェ曲線（1単位線路数）</h3>
      <div class="field" style="margin-bottom:5px">
        <label for="sel-edge">編集対象区間</label>
        <select id="sel-edge">${edgeOptions}</select>
      </div>
      ${
        selectedEdge && edDraft
          ? `<div class="field-grid">
              <div class="field"><label for="ed-tracks">線路数 (1〜12)</label>
                <input id="ed-tracks" type="number" min="1" max="12" step="1" value="${escapeHtml(edDraft.tracks)}" ${lockAttr}/>
              </div>
              <div class="field"><label for="ed-role">役割</label>
                <select id="ed-role" ${lockAttr}>
                  <option value="mainline" ${edDraft.edgeRole === "mainline" ? "selected" : ""}>本線/支線</option>
                  <option value="crossover" ${edDraft.edgeRole === "crossover" ? "selected" : ""}>渡り線</option>
                  <option value="turnout" ${edDraft.edgeRole === "turnout" ? "selected" : ""}>分岐器側線</option>
                  <option value="platform" ${edDraft.edgeRole === "platform" ? "selected" : ""}>駅番線</option>
                  <option value="depot_lead" ${edDraft.edgeRole === "depot_lead" ? "selected" : ""}>車庫引込</option>
                  <option value="stabling" ${edDraft.edgeRole === "stabling" ? "selected" : ""}>留置線</option>
                </select>
              </div>
              <div class="field"><label for="ed-control">制御方式</label>
                <select id="ed-control" ${lockAttr}>
                  ${(["ATS", "ATC", "CBTC"] as ControlSystem[]).map((c) => `<option value="${c}" ${edDraft.controlSystem === c ? "selected" : ""}>${controlLabel(c)}</option>`).join("")}
                </select>
              </div>
              <div class="field"><label for="ed-maxspd">最高速度 (km/h)</label><input id="ed-maxspd" type="number" min="15" max="160" value="${escapeHtml(edDraft.maxSpeedKmh)}" ${lockAttr}/></div>
              <div class="field"><label for="ed-turnout">分岐器番数</label>
                <select id="ed-turnout" ${lockAttr}>
                  <option value="" ${edDraft.turnoutNumber === "" ? "selected" : ""}>なし</option>
                  ${([8, 10, 12, 16] as TurnoutNumber[]).map((n) => `<option value="${n}" ${edDraft.turnoutNumber === String(n) ? "selected" : ""}>#${n}</option>`).join("")}
                </select>
              </div>
              <div class="field"><label for="ed-slow">臨時徐行 (km/h)</label><input id="ed-slow" type="number" min="15" max="130" value="${escapeHtml(edDraft.tempSlowLimitKmh)}" ${lockAttr}/></div>
              <div class="field"><label for="ed-p1x">P1.x (m)</label><input id="ed-p1x" type="number" step="50" value="${escapeHtml(edDraft.p1x)}" ${lockAttr}/></div>
              <div class="field"><label for="ed-p1y">P1.y (m)</label><input id="ed-p1y" type="number" step="50" value="${escapeHtml(edDraft.p1y)}" ${lockAttr}/></div>
              <div class="field"><label for="ed-p2x">P2.x (m)</label><input id="ed-p2x" type="number" step="50" value="${escapeHtml(edDraft.p2x)}" ${lockAttr}/></div>
              <div class="field"><label for="ed-p2y">P2.y (m)</label><input id="ed-p2y" type="number" step="50" value="${escapeHtml(edDraft.p2y)}" ${lockAttr}/></div>
            </div>
            <div class="btn-row">
              <button type="button" id="btn-apply-edge" class="primary" ${lockAttr}>反映</button>
              <button type="button" id="btn-test-tight" ${lockAttr}>急曲線テスト</button>
            </div>
            ${
              curveCheck?.warning && curveCheck.suggestedCorrection
                ? `<div class="warning-box">${escapeHtml(curveCheck.warning.message)} ${escapeHtml(curveCheck.suggestedCorrection.description)} <button type="button" id="btn-apply-correction" class="primary" ${lockAttr}>補正案を適用</button></div>`
                : `<div class="info-box">最小半径 R=${Number.isFinite(selectedEdge.minCurveRadiusM) && selectedEdge.minCurveRadiusM < 20000 ? `${Math.round(selectedEdge.minCurveRadiusM)}m` : "直線"} / 全長 ${selectedEdge.lengthM}m</div>`
            }`
          : ""
      }
    </div>
  `;
}

function buildGroupEditorHtml(
  selectedGroup: StationDisplayGroup | undefined,
  grpDraft: GroupDraft | null,
  groupOptions: string,
  lockAttr: string,
): string {
  const bodyHtml =
    selectedGroup?.kind === "station" && grpDraft
      ? `<div class="field-grid">
           <div class="field"><label for="ed-group-name">駅名</label><input id="ed-group-name" type="text" value="${escapeHtml(grpDraft.name)}" ${lockAttr}/></div>
           <div class="field"><label for="ed-group-tracks">番線数 (1〜12)</label><input id="ed-group-tracks" type="number" min="1" max="12" step="1" value="${escapeHtml(grpDraft.tracks)}" ${lockAttr}/></div>
           <div class="field"><label for="ed-group-arr">ホーム配置</label>
             <select id="ed-group-arr" ${lockAttr}>
               <option value="island" ${grpDraft.arrangement === "island" ? "selected" : ""}>島式優先</option>
               <option value="side" ${grpDraft.arrangement === "side" ? "selected" : ""}>相対式</option>
               <option value="none" ${grpDraft.arrangement === "none" ? "selected" : ""}>ホーム無（操車場）</option>
             </select>
           </div>
           <div class="field" style="grid-column:span 2"><label class="tool-label"><input type="checkbox" id="ed-group-turnback" ${selectedGroup.canTurnback ? "checked" : ""} ${lockAttr}/>折返し／スイッチバック可能駅</label></div>
         </div>
         <div class="btn-row">
           <button type="button" id="btn-rename-group" ${lockAttr}>名称変更</button>
           <button type="button" id="btn-apply-group" class="primary" ${lockAttr}>名称・番線を反映</button>
           <button type="button" id="btn-focus-group">拡大表示</button>
           <button type="button" id="btn-del-group" class="danger" ${lockAttr}>駅を削除</button>
         </div>`
      : selectedGroup?.kind === "depot" && grpDraft
        ? `<div class="field-grid">
             <div class="field"><label for="ed-group-name">車庫名</label><input id="ed-group-name" type="text" value="${escapeHtml(grpDraft.name)}" ${lockAttr}/></div>
             <div class="field"><label for="ed-group-tracks">留置線数 (1〜16)</label><input id="ed-group-tracks" type="number" min="1" max="16" step="1" value="${escapeHtml(grpDraft.tracks)}" ${lockAttr}/></div>
           </div>
           <div class="btn-row">
             <button type="button" id="btn-rename-group" ${lockAttr}>名称変更</button>
             <button type="button" id="btn-apply-group" class="primary" ${lockAttr}>名称・留置線を反映</button>
             <button type="button" id="btn-focus-group">拡大表示</button>
             <button type="button" id="btn-del-group" class="danger" ${lockAttr}>車庫を削除</button>
           </div>`
        : `<div class="info-box">駅または車庫を選択してください。</div>`;

  return `
    <div class="panel-section">
      <h3>駅番線・車庫留置線（1単位変更）</h3>
      <div class="field" style="margin-bottom:5px">
        <label for="ed-group">対象駅・車庫</label>
        <select id="ed-group">${groupOptions}</select>
      </div>
      ${bodyHtml}
    </div>
  `;
}

function buildSignalEditorHtml(
  host: ViewHost,
  signals: TrackSignal[],
  selectedSignal: TrackSignal | undefined,
  sigDraft: SignalDraft | null,
  sigOptions: string,
  selectedSignalInDepot: boolean,
): string {
  if (signals.length === 0 || !selectedSignal || !sigDraft) {
    return `
      <div class="panel-section">
        <h3>信号機（位置・向き・現示・制限速度）</h3>
        <div class="info-box">信号機が未配置です。上部の「信号設置」ツールで線路をクリックして配置できます。</div>
      </div>
    `;
  }
  const pairEdge = host.trackGraph.edges.find((e) => e.id === selectedSignal.edgeId);
  const partner = pairEdge
    ? signals.find(
        (s) =>
          s.id !== selectedSignal.id &&
          s.edgeId === selectedSignal.edgeId &&
          s.direction !== selectedSignal.direction &&
          Math.abs(s.t - selectedSignal.t) <= 0.05 &&
          Math.abs(s.t - selectedSignal.t) * pairEdge.lengthM <= 80,
      )
    : undefined;

  return `
    <div class="panel-section">
      <h3>信号機（位置・向き・現示・制限速度）</h3>
      <div class="field" style="margin-bottom:5px">
        <label for="ed-signal">対象信号機</label>
        <select id="ed-signal">${sigOptions}</select>
      </div>
      <div class="field-grid">
        <div class="field"><label for="sig-name">名称</label><input id="sig-name" type="text" value="${escapeHtml(sigDraft.name)}"/></div>
        <div class="field"><label for="sig-t">位置 (0.05〜0.95)</label><input id="sig-t" type="number" min="0.05" max="0.95" step="0.05" value="${escapeHtml(sigDraft.t)}"/></div>
        <div class="field" style="grid-column:span 2"><label class="tool-label"><input type="checkbox" id="sig-back-entry" ${sigDraft.allowBackEntry ? "checked" : ""}/>背面進入可（地図上に両方向矢印を表示。分岐を含む閉塞は自動で場内相当として動作）</label></div>
        <div class="field"><label for="sig-dir">進行方向</label>
          <select id="sig-dir">
            <option value="forward" ${sigDraft.direction === "forward" ? "selected" : ""}>順方向（from→to）</option>
            <option value="backward" ${sigDraft.direction === "backward" ? "selected" : ""}>逆方向（to→from）</option>
          </select>
        </div>
        <div class="field"><label for="sig-preset">現示体系</label>
          <select id="sig-preset">
            <option value="3-aspect" ${sigDraft.preset === "3-aspect" ? "selected" : ""}>3現示（進・注・停）</option>
            <option value="4-aspect" ${sigDraft.preset === "4-aspect" ? "selected" : ""}>4現示（+減速）</option>
            <option value="5-aspect" ${sigDraft.preset === "5-aspect" ? "selected" : ""}>5現示（+警戒）</option>
            <option value="custom" ${sigDraft.preset === "custom" ? "selected" : ""}>カスタム</option>
          </select>
        </div>
      </div>
      <div class="signal-aspect-grid">
        ${(["YY", "Y", "YG"] as SignalAspectCode[])
          .map((code) => {
            const checked = code === "YY" ? sigDraft.enYY : code === "Y" ? sigDraft.enY : sigDraft.enYG;
            const spd = code === "YY" ? sigDraft.spdYY : code === "Y" ? sigDraft.spdY : sigDraft.spdYG;
            return `
              <label class="signal-aspect-row">
                <span><input type="checkbox" id="sig-en-${code}" ${checked ? "checked" : ""}/> ${signalAspectLabel(code)}(${code})</span>
                <input type="number" id="sig-spd-${code}" min="10" max="130" step="5" value="${escapeHtml(spd)}" aria-label="${signalAspectLabel(code)}制限速度"/>
              </label>`;
          })
          .join("")}
        <label class="signal-aspect-row">
          <span>進行(G)上限</span>
          <input type="number" id="sig-spd-G" min="15" max="160" step="5" placeholder="線区" value="${escapeHtml(sigDraft.spdG)}" aria-label="進行制限速度"/>
        </label>
      </div>
      <div class="btn-row">
        <button type="button" id="btn-apply-signal" class="primary">信号設定を反映</button>
        <button type="button" id="btn-flip-signal">向き反転</button>
        ${partner ? `<button type="button" id="btn-switch-paired-signal" data-partner-id="${escapeHtml(partner.id)}">反対側(${escapeHtml(partner.name)})へ</button>` : ""}
        <button type="button" id="btn-del-signal" class="danger">${selectedSignalInDepot ? "車庫ごと削除" : "削除"}</button>
      </div>
    </div>
  `;
}

export function renderTrackEditorView(host: ViewHost) {
  const el = host.getPanelEl("track");
  if (!el) return;
  host.preservePanelScrollAndFocus(el, () => {
    const selectedEdge =
      host.trackGraph.edges.find((e) => e.id === host.selectedEdgeId) ?? host.trackGraph.edges[0];
    const groups = getStationDisplayGroups(host.trackGraph);
    const selectedGroup =
      groups.find((g) => g.id === host.selectedStationGroupId) ?? groups[0];
    const rawGroupMeta = selectedGroup
      ? host.trackGraph.stationGroups?.find((g) => g.id === selectedGroup.id)
      : undefined;
    const signals = host.trackGraph.signals ?? [];
    const selectedSignal =
      signals.find((s) => s.id === host.selectedSignalId) ?? signals[0];
    const evalRes = host.getEval();

    const curveCheck = selectedEdge
      ? evaluateEdgeCurvatureCorrection(selectedEdge, DEFAULT_MIN_ALLOWED_RADIUS_M)
      : null;

    const edDraft: EdgeDraft | null = selectedEdge
      ? host.edgeDraftById.get(selectedEdge.id) ?? {
          tracks: String(selectedEdge.tracks),
          edgeRole: selectedEdge.edgeRole ?? "mainline",
          controlSystem: selectedEdge.controlSystem,
          maxSpeedKmh: String(selectedEdge.maxSpeedKmh),
          turnoutNumber: selectedEdge.turnoutNumber ? String(selectedEdge.turnoutNumber) : "",
          tempSlowLimitKmh: selectedEdge.tempSlowLimitKmh ? String(selectedEdge.tempSlowLimitKmh) : "",
          p1x: String(Math.round(selectedEdge.p1.x)),
          p1y: String(Math.round(selectedEdge.p1.y)),
          p2x: String(Math.round(selectedEdge.p2.x)),
          p2y: String(Math.round(selectedEdge.p2.y)),
        }
      : null;

    const grpDraft: GroupDraft | null = selectedGroup
      ? host.groupDraftById.get(selectedGroup.id) ?? {
          name: selectedGroup.name,
          tracks: String(
            selectedGroup.kind === "depot"
              ? (selectedGroup.stablingCapacity ?? selectedGroup.trackCount)
              : selectedGroup.trackCount,
          ),
          arrangement: (rawGroupMeta?.platformArrangement ?? "island") as "island" | "side" | "none",
        }
      : null;

    const selectedSignalEdge = selectedSignal
      ? host.trackGraph.edges.find((e) => e.id === selectedSignal.edgeId)
      : undefined;
    const sigDraft: SignalDraft | null = selectedSignal
      ? host.signalDraftById.get(selectedSignal.id) ?? {
          name: selectedSignal.name,
          t: String(selectedSignal.t),
          direction: selectedSignal.direction,
          allowBackEntry: isSignalBackEntryAllowed(selectedSignal, selectedSignalEdge),
          preset: selectedSignal.aspectConfig.preset,
          enYY: selectedSignal.aspectConfig.enabledAspects.includes("YY"),
          enY: selectedSignal.aspectConfig.enabledAspects.includes("Y"),
          enYG: selectedSignal.aspectConfig.enabledAspects.includes("YG"),
          spdYY: String(selectedSignal.aspectConfig.speedLimitsKmh.YY ?? 25),
          spdY: String(selectedSignal.aspectConfig.speedLimitsKmh.Y ?? 45),
          spdYG: String(selectedSignal.aspectConfig.speedLimitsKmh.YG ?? 70),
          spdG: selectedSignal.aspectConfig.speedLimitsKmh.G ? String(selectedSignal.aspectConfig.speedLimitsKmh.G) : "",
        }
      : null;
    const selectedSignalInDepot = Boolean(selectedSignalEdge?.depotGroupId);

    const edgeOptions = host.trackGraph.edges
      .map(
        (e) =>
          `<option value="${escapeHtml(e.id)}" ${e.id === selectedEdge?.id ? "selected" : ""}>${escapeHtml(e.id)}（${trackCountLabel(e.tracks)}${e.edgeRole === "crossover" ? "・渡り" : ""} / R=${Number.isFinite(e.minCurveRadiusM) && e.minCurveRadiusM < 20000 ? `${Math.round(e.minCurveRadiusM)}m` : "直線"}）</option>`,
      )
      .join("");

    const groupOptions = groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}" ${g.id === selectedGroup?.id ? "selected" : ""}>${escapeHtml(g.name)}（${g.kind === "depot" ? `車庫 ${g.stablingCapacity ?? g.trackCount}線` : `駅 ${g.trackCount}線`}）</option>`,
      )
      .join("");

    const sigOptions = signals
      .map(
        (s) =>
          `<option value="${escapeHtml(s.id)}" ${s.id === selectedSignal?.id ? "selected" : ""}>${escapeHtml(s.name)}（${s.direction === "forward" ? "順→" : "逆←"} / ${s.edgeId}）</option>`,
      )
      .join("");

    const conflictHtml = evalRes.conflicts.length
      ? evalRes.conflicts
          .slice(0, 4)
          .map((c) => {
            const fixBtn =
              c.kind === "depot_slot_overlap"
                ? ` <button type="button" data-track-resolve-slots="1" class="primary" style="min-height:20px;padding:0 6px;margin-left:4px">留置番線を自動解消</button>`
                : "";
            return `<div class="warning-box">${escapeHtml(c.message)}${fixBtn}</div>`;
          })
          .join("")
      : `<div class="info-box">配線・車庫容量・経路・ダイヤの致命的競合はありません。</div>`;

    const xoCount =
      host.trackGraph.edges.filter((e) => e.edgeRole === "crossover").length +
      host.trackGraph.crossovers.length;
    const trackLocked = host.isTrackEditingLocked();
    const lockAttr = trackLocked ? "disabled" : "";
    const trackLockBannerHtml = trackLocked
      ? `<div id="track-edit-lock-banner" class="warning-box" style="margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
           <span><strong>路線編集ロック中</strong>:「選択・編集」が「線路以外」のため、マップ上のドラッグおよび配線形状の変更は無効化されています。</span>
           <button type="button" id="btn-unlock-track-edit" class="primary">ロック解除（対象: すべて）</button>
         </div>`
      : "";

    el.innerHTML = `
      <div class="desktop-rec-note">
        精密なベジェ制御点調整・自由配線・信号機設置はデスクトップ画面での操作を推奨します。
      </div>
      ${trackLockBannerHtml}
      <div class="edit-grid">
        <div class="panel-section">
          <h3>自動生成・初期化</h3>
          <div class="btn-row" style="margin-bottom:6px">
            <button type="button" id="btn-auto-track" class="primary" ${lockAttr}>路線を自動生成</button>
            <button type="button" id="btn-auto-timetable">ダイヤを自動生成</button>
            <button type="button" id="btn-clear-timetable">ダイヤ初期化</button>
          </div>
          <div class="info-box" style="margin-bottom:4px">
            駅 ${groups.filter((g) => g.kind === "station").length} / 車庫 ${groups.filter((g) => g.kind === "depot").length} / 線路 ${host.trackGraph.edges.length}本 / 渡り線 ${xoCount} / 信号 ${signals.length}基
          </div>
          ${conflictHtml}
        </div>
        ${buildEdgeEditorHtml(selectedEdge, edDraft, edgeOptions, lockAttr)}
        ${buildGroupEditorHtml(selectedGroup, grpDraft, groupOptions, lockAttr)}
        ${buildSignalEditorHtml(host, signals, selectedSignal, sigDraft, sigOptions, selectedSignalInDepot)}
      </div>
    `;

    bindTrackEditorEvents(host, el, {
      selectedEdge,
      edDraft,
      curveCheck,
      selectedGroup,
      grpDraft,
      rawGroupMeta,
      selectedSignal,
      sigDraft,
    });
  });
}

function bindTrackEditorEvents(
  host: ViewHost,
  el: HTMLElement,
  ctx: {
    selectedEdge: TrackEdge | undefined;
    edDraft: EdgeDraft | null;
    curveCheck: ReturnType<typeof evaluateEdgeCurvatureCorrection> | null;
    selectedGroup: StationDisplayGroup | undefined;
    grpDraft: GroupDraft | null;
    rawGroupMeta: NonNullable<ViewHost["trackGraph"]["stationGroups"]>[number] | undefined;
    selectedSignal: TrackSignal | undefined;
    sigDraft: SignalDraft | null;
  },
) {
  const { selectedEdge, edDraft, curveCheck, selectedGroup, grpDraft, rawGroupMeta, selectedSignal, sigDraft } = ctx;

  el.querySelectorAll<HTMLButtonElement>("[data-track-resolve-slots]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const res = autoResolveDepotSlotOverlaps(host.trackGraph, host.timetable);
      if (res.movedCount === 0) {
        host.setBanner("空き留置線がなく自動解消できませんでした。車庫留置線数を増設してください。", "warn");
        return;
      }
      host.commitDocumentEdit(
        "留置番線重複の自動解消",
        () => {
          host.timetable = res.timetable;
          host.dutyEditDraftById.clear();
        },
        { banner: { message: `${res.movedCount} 編成を空き留置番線へ再配置しました。`, kind: "ok" } },
      );
    });
  });

  el.querySelector("#btn-unlock-track-edit")?.addEventListener("click", () => {
    host.selectFilter = "all";
    host.tool = "select";
    host.canvasRenderer?.updateOptions({ selectFilter: "all", tool: "select" });
    host.saveUiPrefs();
    host.syncToolStrip();
    renderTrackEditorView(host);
    host.renderCanvas();
    host.setBanner("選択対象を「すべて」へ切替え、路線編集ロックを解除しました。", "info");
  });

  el.querySelector("#btn-auto-track")?.addEventListener("click", () => {
    if (host.isTrackEditingLocked()) return;
    host.commitDocumentEdit(
      "路線自動生成",
      () => {
        host.trackGraph = autoGenerateTrackNetwork(host.demandMap);
        host.edgeDraftById.clear();
        host.groupDraftById.clear();
        host.signalDraftById.clear();
        host.selectedEdgeId =
          host.trackGraph.edges.find((e) => e.edgeRole === "mainline")?.id ?? host.trackGraph.edges[0]?.id ?? null;
      },
      {
        banner: {
          message: "広域マップ上に物理1線トポロジ（複々線・駅・車庫・単線支線・信号）を自動生成しました。",
          kind: "ok",
        },
      },
    );
  });

  el.querySelector("#btn-auto-timetable")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      "ダイヤ自動生成",
      () => {
        host.timetable = autoGenerateTimetable(host.demandMap, host.trackGraph);
        host.trainIdentityDraftById.clear();
        host.selectedTrainId = host.timetable.trains[0]?.id ?? null;
      },
      { banner: { message: "ダイヤを自動生成しました。", kind: "ok" } },
    );
  });

  el.querySelector("#btn-clear-timetable")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      "ダイヤ初期化",
      () => {
        host.timetable = { startSec: 7 * 3600, endSec: 9 * 3600 + 30 * 60, trains: [] };
        host.trainIdentityDraftById.clear();
        host.selectedTrainId = null;
      },
      { banner: { message: "ダイヤを初期化しました（上部「元に戻す」で復元可）。", kind: "info" } },
    );
  });

  el.querySelector("#sel-edge")?.addEventListener("change", (e) => {
    host.selectedEdgeId = (e.target as HTMLSelectElement).value;
    host.renderCanvas();
    renderTrackEditorView(host);
  });
  el.querySelector("#ed-group")?.addEventListener("change", (e) => {
    host.selectedStationGroupId = (e.target as HTMLSelectElement).value;
    host.renderCanvas();
    renderTrackEditorView(host);
  });
  el.querySelector("#btn-focus-group")?.addEventListener("click", () => {
    if (selectedGroup) host.canvasRenderer?.focusWorldPoint(selectedGroup.position, 0.34);
  });
  el.querySelector("#ed-signal")?.addEventListener("change", (e) => {
    host.selectedSignalId = (e.target as HTMLSelectElement).value;
    host.renderCanvas();
    renderTrackEditorView(host);
  });
  el.querySelector<HTMLButtonElement>("#btn-switch-paired-signal")?.addEventListener("click", (e) => {
    const pid = (e.currentTarget as HTMLButtonElement).dataset.partnerId;
    if (pid) {
      host.selectedSignalId = pid;
      host.renderCanvas();
      renderTrackEditorView(host);
    }
  });

  if (selectedEdge && edDraft) {
    const syncEdgeDraft = () => {
      host.edgeDraftById.set(selectedEdge.id, {
        tracks: (el.querySelector("#ed-tracks") as HTMLInputElement).value,
        edgeRole: (el.querySelector("#ed-role") as HTMLSelectElement).value as EdgeRole,
        controlSystem: (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem,
        maxSpeedKmh: (el.querySelector("#ed-maxspd") as HTMLInputElement).value,
        turnoutNumber: (el.querySelector("#ed-turnout") as HTMLSelectElement).value,
        tempSlowLimitKmh: (el.querySelector("#ed-slow") as HTMLInputElement).value,
        p1x: (el.querySelector("#ed-p1x") as HTMLInputElement).value,
        p1y: (el.querySelector("#ed-p1y") as HTMLInputElement).value,
        p2x: (el.querySelector("#ed-p2x") as HTMLInputElement).value,
        p2y: (el.querySelector("#ed-p2y") as HTMLInputElement).value,
      });
    };
    ["#ed-tracks", "#ed-role", "#ed-control", "#ed-maxspd", "#ed-turnout", "#ed-slow", "#ed-p1x", "#ed-p1y", "#ed-p2x", "#ed-p2y"].forEach((sel) => {
      const inp = el.querySelector(sel);
      inp?.addEventListener("input", syncEdgeDraft);
      inp?.addEventListener("change", syncEdgeDraft);
    });
  }

  if (selectedGroup && grpDraft) {
    const syncGroupDraft = () => {
      const arrEl = el.querySelector("#ed-group-arr") as HTMLSelectElement | null;
      host.groupDraftById.set(selectedGroup.id, {
        name: (el.querySelector("#ed-group-name") as HTMLInputElement).value,
        tracks: (el.querySelector("#ed-group-tracks") as HTMLInputElement).value,
        arrangement: (arrEl?.value ?? grpDraft.arrangement) as "island" | "side" | "none",
      });
    };
    ["#ed-group-name", "#ed-group-tracks", "#ed-group-arr"].forEach((sel) => {
      const inp = el.querySelector(sel);
      inp?.addEventListener("input", syncGroupDraft);
      inp?.addEventListener("change", syncGroupDraft);
    });
    el.querySelector("#ed-group-name")?.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") {
        e.preventDefault();
        (el.querySelector("#btn-rename-group") as HTMLButtonElement | null)?.click();
      }
    });
  }

  if (selectedSignal && sigDraft) {
    const syncSigDraft = () => {
      host.signalDraftById.set(selectedSignal.id, {
        name: (el.querySelector("#sig-name") as HTMLInputElement).value,
        t: (el.querySelector("#sig-t") as HTMLInputElement).value,
        direction: (el.querySelector("#sig-dir") as HTMLSelectElement).value as "forward" | "backward",
        allowBackEntry: (el.querySelector("#sig-back-entry") as HTMLInputElement).checked,
        preset: (el.querySelector("#sig-preset") as HTMLSelectElement).value as SignalAspectPreset,
        enYY: (el.querySelector("#sig-en-YY") as HTMLInputElement).checked,
        enY: (el.querySelector("#sig-en-Y") as HTMLInputElement).checked,
        enYG: (el.querySelector("#sig-en-YG") as HTMLInputElement).checked,
        spdYY: (el.querySelector("#sig-spd-YY") as HTMLInputElement).value,
        spdY: (el.querySelector("#sig-spd-Y") as HTMLInputElement).value,
        spdYG: (el.querySelector("#sig-spd-YG") as HTMLInputElement).value,
        spdG: (el.querySelector("#sig-spd-G") as HTMLInputElement).value,
      });
    };
    el.querySelector("#sig-preset")?.addEventListener("change", (e) => {
      const val = (e.target as HTMLSelectElement).value as SignalAspectPreset;
      const enYY = el.querySelector("#sig-en-YY") as HTMLInputElement;
      const enY = el.querySelector("#sig-en-Y") as HTMLInputElement;
      const enYG = el.querySelector("#sig-en-YG") as HTMLInputElement;
      if (val === "3-aspect") {
        enYY.checked = false;
        enY.checked = true;
        enYG.checked = false;
      } else if (val === "4-aspect") {
        enYY.checked = false;
        enY.checked = true;
        enYG.checked = true;
      } else if (val === "5-aspect") {
        enYY.checked = true;
        enY.checked = true;
        enYG.checked = true;
      }
      syncSigDraft();
    });
    ["#sig-en-YY", "#sig-en-Y", "#sig-en-YG"].forEach((sel) => {
      el.querySelector(sel)?.addEventListener("change", () => {
        const pSel = el.querySelector("#sig-preset") as HTMLSelectElement;
        if (pSel) pSel.value = "custom";
        syncSigDraft();
      });
    });
    ["#sig-name", "#sig-back-entry", "#sig-t", "#sig-dir", "#sig-spd-YY", "#sig-spd-Y", "#sig-spd-YG", "#sig-spd-G"].forEach((sel) => {
      const inp = el.querySelector(sel);
      inp?.addEventListener("input", syncSigDraft);
      inp?.addEventListener("change", syncSigDraft);
    });
  }

  el.querySelector("#btn-apply-edge")?.addEventListener("click", () => {
    if (!selectedEdge) return;
    const tracks = Math.max(1, Math.min(12, Math.round(Number((el.querySelector("#ed-tracks") as HTMLInputElement).value) || 1)));
    const edgeRole = (el.querySelector("#ed-role") as HTMLSelectElement).value as EdgeRole;
    const controlSystem = (el.querySelector("#ed-control") as HTMLSelectElement).value as ControlSystem;
    const maxSpeedKmh = Math.max(15, Math.min(160, Number((el.querySelector("#ed-maxspd") as HTMLInputElement).value) || 100));
    const tOutRaw = (el.querySelector("#ed-turnout") as HTMLSelectElement).value;
    const turnoutNumber = tOutRaw ? (Number(tOutRaw) as TurnoutNumber) : undefined;
    const slowRaw = (el.querySelector("#ed-slow") as HTMLInputElement).value.trim();
    const tempSlowLimitKmh = slowRaw ? Number(slowRaw) : undefined;
    const p1 = {
      x: Number((el.querySelector("#ed-p1x") as HTMLInputElement).value),
      y: Number((el.querySelector("#ed-p1y") as HTMLInputElement).value),
    };
    const p2 = {
      x: Number((el.querySelector("#ed-p2x") as HTMLInputElement).value),
      y: Number((el.querySelector("#ed-p2y") as HTMLInputElement).value),
    };
    host.commitDocumentEdit(
      `区間編集（${selectedEdge.id}）`,
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          edges: host.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id
              ? refreshEdgeGeometry({ ...e, tracks, edgeRole, controlSystem, maxSpeedKmh, turnoutNumber, tempSlowLimitKmh, p1, p2 })
              : e,
          ),
        };
        host.edgeDraftById.delete(selectedEdge.id);
      },
      { resetSim: false, banner: { message: `区間 ${selectedEdge.id} を更新しました（${trackCountLabel(tracks)}）。`, kind: "ok" } },
    );
  });

  el.querySelector("#btn-test-tight")?.addEventListener("click", () => {
    if (!selectedEdge) return;
    const dx = selectedEdge.p3.x - selectedEdge.p0.x;
    const dy = selectedEdge.p3.y - selectedEdge.p0.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    const nx = -dy / len;
    const ny = dx / len;
    const p1 = { x: selectedEdge.p0.x + ux * 80 + nx * 120, y: selectedEdge.p0.y + uy * 80 + ny * 120 };
    const p2 = { x: selectedEdge.p0.x + ux * 400 - nx * 700, y: selectedEdge.p0.y + uy * 400 - ny * 700 };
    host.commitDocumentEdit(
      `急曲線テスト（${selectedEdge.id}）`,
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          edges: host.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1, p2 }) : e,
          ),
        };
        host.edgeDraftById.delete(selectedEdge.id);
      },
      { resetSim: false, banner: { message: "急曲線（基準下回り）を適用しました。警告と破線補正案を確認できます。", kind: "warn" } },
    );
  });

  el.querySelector("#btn-apply-correction")?.addEventListener("click", () => {
    if (!selectedEdge || !curveCheck?.suggestedCorrection) return;
    const corr = curveCheck.suggestedCorrection;
    host.commitDocumentEdit(
      `曲率補正適用（${selectedEdge.id}）`,
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          edges: host.trackGraph.edges.map((e) =>
            e.id === selectedEdge.id ? refreshEdgeGeometry({ ...e, p1: corr.p1, p2: corr.p2 }) : e,
          ),
        };
        host.edgeDraftById.delete(selectedEdge.id);
      },
      { resetSim: false, banner: { message: "曲率補正案を適用しました。", kind: "ok" } },
    );
  });

  el.querySelector("#btn-rename-group")?.addEventListener("click", () => {
    if (!selectedGroup) return;
    const name = (el.querySelector("#ed-group-name") as HTMLInputElement)?.value.trim();
    if (!name) {
      host.setBanner("名称を入力してください。", "warn");
      return;
    }
    const kindLbl = selectedGroup.kind === "depot" ? "車庫" : "駅";
    host.commitDocumentEdit(
      `${kindLbl}名変更（${selectedGroup.name}→${name}）`,
      () => {
        host.trackGraph = renameStationOrDepot(host.trackGraph, selectedGroup.id, name);
        host.groupDraftById.delete(selectedGroup.id);
      },
      { resetSim: false, banner: { message: `${kindLbl}名を「${name}」に変更しました。`, kind: "ok" } },
    );
  });

  el.querySelector("#btn-del-group")?.addEventListener("click", () => {
    if (!selectedGroup) return;
    host.handleDeleteGroup(selectedGroup.id);
  });

  el.querySelector("#btn-apply-group")?.addEventListener("click", () => {
    if (!selectedGroup) return;
    const name = (el.querySelector("#ed-group-name") as HTMLInputElement)?.value.trim() || selectedGroup.name;
    const countVal = Math.max(
      1,
      Math.min(
        selectedGroup.kind === "depot" ? 16 : 12,
        Math.round(Number((el.querySelector("#ed-group-tracks") as HTMLInputElement).value) || 2),
      ),
    );
    const curCount =
      selectedGroup.kind === "depot"
        ? (selectedGroup.stablingCapacity ?? selectedGroup.trackCount)
        : selectedGroup.trackCount;
    const arrEl = el.querySelector("#ed-group-arr") as HTMLSelectElement | null;
    const turnbackEl = el.querySelector("#ed-group-turnback") as HTMLInputElement | null;
    const nextArr = (arrEl?.value ?? rawGroupMeta?.platformArrangement ?? "island") as "island" | "side" | "none";
    const nextTurnback = turnbackEl ? turnbackEl.checked : selectedGroup.canTurnback;
    const needsRebuild =
      countVal !== curCount ||
      (selectedGroup.kind === "station" && nextArr !== (rawGroupMeta?.platformArrangement ?? "island"));

    host.commitDocumentEdit(
      `駅/車庫更新（${selectedGroup.name}）`,
      () => {
        let g = host.trackGraph;
        if (needsRebuild) {
          g =
            selectedGroup.kind === "station"
              ? resizeStationTracks(g, selectedGroup.id, countVal, nextArr)
              : resizeDepotTracks(g, selectedGroup.id, countVal);
        }
        g = renameStationOrDepot(g, selectedGroup.id, name);
        if (selectedGroup.kind === "station" && turnbackEl) {
          g = {
            ...g,
            nodes: g.nodes.map((n) =>
              n.stationGroupId === selectedGroup.id || n.id === selectedGroup.id
                ? { ...n, canTurnback: nextTurnback }
                : n,
            ),
          };
        }
        host.trackGraph = g;
        host.groupDraftById.delete(selectedGroup.id);
      },
      {
        resetSim: needsRebuild,
        banner: {
          message: needsRebuild
            ? `「${name}」を ${countVal}線 に再構成しました。`
            : `「${name}」の設定を更新しました。`,
          kind: "ok",
        },
      },
    );
  });

  el.querySelector("#btn-apply-signal")?.addEventListener("click", () => {
    if (!selectedSignal) return;
    const name = (el.querySelector("#sig-name") as HTMLInputElement).value.trim() || selectedSignal.name;
    const allowBackEntry = (el.querySelector("#sig-back-entry") as HTMLInputElement).checked;
    const t = Math.max(0.05, Math.min(0.95, Number((el.querySelector("#sig-t") as HTMLInputElement).value) || 0.5));
    const direction = (el.querySelector("#sig-dir") as HTMLSelectElement).value as "forward" | "backward";
    const preset = (el.querySelector("#sig-preset") as HTMLSelectElement).value as SignalAspectPreset;
    const enabledAspects: SignalAspectCode[] = ["R", "G"];
    if ((el.querySelector("#sig-en-YY") as HTMLInputElement).checked) enabledAspects.push("YY");
    if ((el.querySelector("#sig-en-Y") as HTMLInputElement).checked) enabledAspects.push("Y");
    if ((el.querySelector("#sig-en-YG") as HTMLInputElement).checked) enabledAspects.push("YG");
    const gRaw = (el.querySelector("#sig-spd-G") as HTMLInputElement).value.trim();
    const cfg = createSignalAspectConfig(preset, {
      enabledAspects,
      speedLimitsKmh: {
        R: 0,
        YY: Number((el.querySelector("#sig-spd-YY") as HTMLInputElement).value) || 25,
        Y: Number((el.querySelector("#sig-spd-Y") as HTMLInputElement).value) || 45,
        YG: Number((el.querySelector("#sig-spd-YG") as HTMLInputElement).value) || 70,
        G: gRaw ? Number(gRaw) : null,
      },
    });
    host.commitDocumentEdit(
      `信号設定更新（${selectedSignal.name}）`,
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          signals: (host.trackGraph.signals ?? []).map((s) =>
            s.id === selectedSignal.id ? { ...s, name, allowBackEntry, t, direction, aspectConfig: cfg } : s,
          ),
        };
        host.signalDraftById.delete(selectedSignal.id);
      },
      { banner: { message: `信号機「${name}」の設定を更新しました（Y=${cfg.speedLimitsKmh.Y}km/h 等）。`, kind: "ok" } },
    );
  });

  el.querySelector("#btn-flip-signal")?.addEventListener("click", () => {
    if (!selectedSignal) return;
    host.commitDocumentEdit(
      `信号向き反転（${selectedSignal.name}）`,
      () => {
        host.trackGraph = {
          ...host.trackGraph,
          signals: (host.trackGraph.signals ?? []).map((s) =>
            s.id === selectedSignal.id
              ? { ...s, direction: s.direction === "forward" ? "backward" : "forward" }
              : s,
          ),
        };
        host.signalDraftById.delete(selectedSignal.id);
      },
      { banner: { message: `信号機「${selectedSignal.name}」の進行方向を反転しました。`, kind: "ok" } },
    );
  });

  el.querySelector("#btn-del-signal")?.addEventListener("click", () => {
    if (!selectedSignal) return;
    host.signalDraftById.delete(selectedSignal.id);
    host.handleDeleteTarget("signal", selectedSignal.id);
  });
}
