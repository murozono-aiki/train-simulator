import {
  applyClassPresetsToTrains,
  applyPatternToTimetable,
  deletePatternGroup,
  ensureClassPresets,
  fadePatternGroupBoundaries,
  generatePatternPreviewTrains,
  replacePatternGroupClass,
  thinPatternGroup,
  updateClassStationRule,
} from "../../core/timetable";
import { getStationDisplayGroups } from "../../core/topology";
import type { TrainClass } from "../../core/types";
import { escapeHtml, formatHm, trainClassLabel, tryParseTimeToSec } from "../format";
import {
  bindTimetableCompareBar,
  bindTimetableSubTabButtons,
  buildTimetableCompareBarHtml,
} from "./timetableCompareBar";
import type { ViewHost } from "./viewHost";

export function renderPatternSubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const groups = getStationDisplayGroups(host.trackGraph);
  const stationOpts = groups
    .map(
      (g) =>
        `<option value="${escapeHtml(g.representativeNodeId)}">${escapeHtml(g.name)}${g.kind === "depot" ? " [車庫]" : ` (${g.trackCount}線)`}</option>`,
    )
    .join("");
  const validIds = new Set(host.trackGraph.nodes.map((n) => n.id));
  if (!validIds.has(host.patternDraft.startNodeId)) {
    host.patternDraft.startNodeId = groups.find((g) => g.kind === "station")?.representativeNodeId ?? groups[0]?.representativeNodeId ?? "";
  }
  if (!validIds.has(host.patternDraft.endNodeId)) {
    const stGroups = groups.filter((g) => g.kind === "station");
    host.patternDraft.endNodeId = stGroups[stGroups.length - 1]?.representativeNodeId ?? host.patternDraft.startNodeId;
  }

  const patMap = new Map<
    string,
    { id: string; name: string; count: number; minDep: number; maxDep: number; cls: TrainClass; startNodeId: string; endNodeId: string }
  >();
  for (const tr of host.timetable.trains) {
    if (!tr.patternGroupId || tr.stops.length < 2) continue;
    const dep = tr.stops[0].departureSec;
    const cur = patMap.get(tr.patternGroupId);
    if (cur) {
      cur.count++;
      cur.minDep = Math.min(cur.minDep, dep);
      cur.maxDep = Math.max(cur.maxDep, dep);
    } else {
      patMap.set(tr.patternGroupId, {
        id: tr.patternGroupId,
        name: tr.name || tr.patternGroupId,
        count: 1,
        minDep: dep,
        maxDep: dep,
        cls: tr.trainClass,
        startNodeId: tr.stops[0].nodeId,
        endNodeId: tr.stops[tr.stops.length - 1].nodeId,
      });
    }
  }

  const patRows = Array.from(patMap.values())
    .map(
      (p) => `<tr>
        <td class="num">${escapeHtml(p.id)}</td>
        <td>${escapeHtml(p.name)}（${trainClassLabel(p.cls)}）</td>
        <td class="num">${p.count}本</td>
        <td class="num">${formatHm(p.minDep)}〜${formatHm(p.maxDep)}</td>
        <td class="action-cell">
          <button type="button" data-pat-edit="${escapeHtml(p.id)}">再読込</button>
          <button type="button" data-pat-thin="${escapeHtml(p.id)}" title="2本に1本を残して間引き">2本に1本間引き</button>
          <select data-pat-cls-sel="${escapeHtml(p.id)}" aria-label="置換先種別" style="min-height:22px;padding:1px 3px;font-size:0.7rem">
            <option value="local" ${p.cls === "local" ? "selected" : ""}>普通</option>
            <option value="rapid" ${p.cls === "rapid" ? "selected" : ""}>快速</option>
            <option value="express" ${p.cls === "express" ? "selected" : ""}>特急</option>
          </select>
          <button type="button" data-pat-cls-apply="${escapeHtml(p.id)}">種別置換</button>
          <button type="button" data-pat-fade="${escapeHtml(p.id)}" title="フォームの初回〜最終発車時刻外を整理">境界整理</button>
          <button type="button" data-pat-del="${escapeHtml(p.id)}" class="danger">グループ削除</button>
        </td>
      </tr>`,
    )
    .join("");

  const headMin = Math.max(2, Math.round(host.patternDraft.headwaySec / 60));
  const turnMin = Math.max(1, Math.round((host.patternDraft.turnbackDwellSec ?? 240) / 60));

  el.innerHTML = `
    ${subtabHtml}
    ${buildTimetableCompareBarHtml(host)}
    <div class="stack-split">
      <div class="panel-section">
        <h3>パターンダイヤ生成・一括展開</h3>
        <div class="field-grid" style="grid-template-columns:repeat(auto-fill,minmax(150px,1fr))">
          <div class="field"><label for="pat-id">グループID（同一で一括更新）</label><input id="pat-id" type="text" value="${escapeHtml(host.patternDraft.id)}"/></div>
          <div class="field"><label for="pat-name">パターン名</label><input id="pat-name" type="text" value="${escapeHtml(host.patternDraft.name)}"/></div>
          <div class="field"><label for="pat-class">種別</label>
            <select id="pat-class">
              <option value="local" ${host.patternDraft.trainClass === "local" ? "selected" : ""}>普通</option>
              <option value="rapid" ${host.patternDraft.trainClass === "rapid" ? "selected" : ""}>快速</option>
              <option value="express" ${host.patternDraft.trainClass === "express" ? "selected" : ""}>特急</option>
              <option value="deadhead" ${host.patternDraft.trainClass === "deadhead" ? "selected" : ""}>回送</option>
            </select>
          </div>
          <div class="field"><label for="pat-start">始発駅</label><select id="pat-start">${stationOpts}</select></div>
          <div class="field"><label for="pat-end">終着駅</label><select id="pat-end">${stationOpts}</select></div>
          <div class="field"><label for="pat-first">初回発車時刻</label><input id="pat-first" type="text" value="${formatHm(host.patternDraft.firstDepSec)}"/></div>
          <div class="field"><label for="pat-last">最終発車時刻</label><input id="pat-last" type="text" value="${formatHm(host.patternDraft.lastDepSec)}"/></div>
          <div class="field"><label for="pat-headway">運転間隔（分）</label><input id="pat-headway" type="number" min="2" max="120" value="${headMin}"/></div>
          <div class="field"><label for="pat-turn">折返し時分（分）</label><input id="pat-turn" type="number" min="1" max="60" value="${turnMin}"/></div>
        </div>
        <div class="btn-row" style="margin-bottom:6px">
          <label class="tool-label"><input type="checkbox" id="pat-roundtrip" ${host.patternDraft.roundTrip ? "checked" : ""}/>往復を同時展開</label>
          <button type="button" data-pat-preset="am">朝ラッシュ(06:30-09:30/6分)</button>
          <button type="button" data-pat-preset="day">日中(10:00-16:00/10分)</button>
          <button type="button" data-pat-preset="pm">夕ラッシュ(17:00-20:00/6分)</button>
          <button type="button" data-pat-preset="all">終日(05:00-24:00/15分)</button>
        </div>
        <div class="btn-row">
          <button type="button" id="btn-pat-preview">スジ図でプレビュー</button>
          <button type="button" id="btn-pat-apply" class="primary">ダイヤへ一括展開</button>
          ${host.patternPreviewTrains.length > 0 ? `<button type="button" id="btn-pat-clear-preview">プレビュー解除</button>` : ""}
        </div>
        ${
          host.patternPreviewMeta
            ? `<div class="info-box" style="margin-top:6px">
                 プレビュー中: <strong>${host.patternPreviewTrains.length}本</strong> ／ 概算必要編成数: <strong>${host.patternPreviewMeta.requiredFleetCount}編成</strong>
                 ${host.patternPreviewMeta.warnings.length > 0 ? `<div style="color:var(--warn)">${escapeHtml(host.patternPreviewMeta.warnings.join(" / "))}</div>` : ""}
               </div>`
            : ""
        }
      </div>
      <div class="panel-section">
        <h3>登録済みパターングループ（${patMap.size}件）</h3>
        <div data-scroll-key="pattern-group-list" class="panel-scroll-box">
          <table class="ledger-table">
            <thead><tr><th>ID</th><th>名前（種別）</th><th>本数</th><th>時間帯</th><th>操作</th></tr></thead>
            <tbody>${patRows || `<tr><td colspan="5">まだパターンダイヤは展開されていません。</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);
  bindTimetableCompareBar(host, el);
  const startSel = el.querySelector("#pat-start") as HTMLSelectElement;
  const endSel = el.querySelector("#pat-end") as HTMLSelectElement;
  startSel.value = host.patternDraft.startNodeId;
  endSel.value = host.patternDraft.endNodeId;

  const readDraft = () => {
    const id = (el.querySelector("#pat-id") as HTMLInputElement).value.trim() || "pat-1";
    const name = (el.querySelector("#pat-name") as HTMLInputElement).value.trim() || "パターン";
    const trainClass = (el.querySelector("#pat-class") as HTMLSelectElement).value as TrainClass;
    const startNodeId = startSel.value;
    const endNodeId = endSel.value;
    const firstDepSec = tryParseTimeToSec((el.querySelector("#pat-first") as HTMLInputElement).value) ?? host.patternDraft.firstDepSec;
    const lastDepSec = tryParseTimeToSec((el.querySelector("#pat-last") as HTMLInputElement).value) ?? host.patternDraft.lastDepSec;
    const headwaySec = Math.max(120, (Number((el.querySelector("#pat-headway") as HTMLInputElement).value) || 10) * 60);
    const turnbackDwellSec = Math.max(60, (Number((el.querySelector("#pat-turn") as HTMLInputElement).value) || 4) * 60);
    const roundTrip = (el.querySelector("#pat-roundtrip") as HTMLInputElement).checked;
    host.patternDraft = { id, name, trainClass, startNodeId, endNodeId, firstDepSec, lastDepSec, headwaySec, roundTrip, turnbackDwellSec };
    return host.patternDraft;
  };

  el.querySelectorAll<HTMLButtonElement>("[data-pat-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      readDraft();
      const k = btn.dataset.patPreset;
      if (k === "am") host.patternDraft = { ...host.patternDraft, firstDepSec: 6.5 * 3600, lastDepSec: 9.5 * 3600, headwaySec: 360 };
      else if (k === "day") host.patternDraft = { ...host.patternDraft, firstDepSec: 10 * 3600, lastDepSec: 16 * 3600, headwaySec: 600 };
      else if (k === "pm") host.patternDraft = { ...host.patternDraft, firstDepSec: 17 * 3600, lastDepSec: 20 * 3600, headwaySec: 360 };
      else host.patternDraft = { ...host.patternDraft, firstDepSec: 5 * 3600, lastDepSec: 24 * 3600, headwaySec: 900 };
      host.renderTimetablePane();
    });
  });

  el.querySelector("#btn-pat-preview")?.addEventListener("click", () => {
    const rule = readDraft();
    const res = generatePatternPreviewTrains(host.trackGraph, host.timetable, rule);
    host.patternPreviewTrains = res.trains;
    host.patternPreviewMeta = { requiredFleetCount: res.requiredFleetCount, warnings: res.warnings };
    host.markPanelsDirty(["diagram"]);
    if (host.isViewVisible("diagram")) host.renderDiagramPane();
    host.renderTimetablePane();
    host.setBanner(`パターンプレビューをスジ図へ表示しました（${res.trains.length}本・必要目安 ${res.requiredFleetCount}編成）。`, "info");
  });

  el.querySelector("#btn-pat-clear-preview")?.addEventListener("click", () => {
    host.patternPreviewTrains = [];
    host.patternPreviewMeta = null;
    host.markPanelsDirty(["diagram"]);
    if (host.isViewVisible("diagram")) host.renderDiagramPane();
    host.renderTimetablePane();
  });

  el.querySelector("#btn-pat-apply")?.addEventListener("click", () => {
    const rule = readDraft();
    const res = applyPatternToTimetable(host.trackGraph, host.timetable, rule);
    if (res.addedCount === 0) {
      host.setBanner(res.warnings[0] ?? "パターンを展開できませんでした。", "warn");
      return;
    }
    host.commitDocumentEdit(
      `パターンダイヤ展開（${rule.name}）`,
      () => {
        host.timetable = res.timetable;
        host.patternPreviewTrains = [];
        host.patternPreviewMeta = null;
      },
      { banner: { message: `パターン「${rule.name}」を展開しました（${res.addedCount}本・概算必要編成 ${res.requiredFleetCount}編成）。`, kind: "ok" } },
    );
  });

  el.querySelectorAll<HTMLButtonElement>("[data-pat-edit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const info = patMap.get(btn.dataset.patEdit!);
      if (!info) return;
      host.patternDraft = {
        ...host.patternDraft,
        id: info.id,
        name: info.name,
        trainClass: info.cls,
        startNodeId: info.startNodeId,
        endNodeId: info.endNodeId,
        firstDepSec: info.minDep,
        lastDepSec: info.maxDep,
      };
      host.renderTimetablePane();
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-pat-thin]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.patThin!;
      const res = thinPatternGroup(host.timetable, pid, 2);
      host.commitDocumentEdit(
        `パターン間引き（${pid}）`,
        () => {
          host.timetable = res.timetable;
        },
        { banner: { message: `パターングループ「${pid}」を2本に1本間引きしました（${res.removedCount}本削減）。`, kind: "ok" } },
      );
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-pat-cls-apply]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.patClsApply!;
      const sel = el.querySelector<HTMLSelectElement>(`[data-pat-cls-sel="${CSS.escape(pid)}"]`);
      const nextCls = (sel?.value ?? "rapid") as TrainClass;
      const res = replacePatternGroupClass(host.trackGraph, host.timetable, pid, nextCls);
      host.commitDocumentEdit(
        `パターン種別置換（${pid}→${trainClassLabel(nextCls)}）`,
        () => {
          host.timetable = res.timetable;
        },
        { banner: { message: `パターングループ「${pid}」の ${res.updatedCount} 本を「${trainClassLabel(nextCls)}」へ一括置換しました。`, kind: "ok" } },
      );
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-pat-fade]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.patFade!;
      const rule = readDraft();
      const res = fadePatternGroupBoundaries(host.timetable, pid, rule.firstDepSec, rule.lastDepSec);
      host.commitDocumentEdit(
        `パターン境界整理（${pid}）`,
        () => {
          host.timetable = res.timetable;
        },
        {
          banner: {
            message: `パターングループ「${pid}」の ${formatHm(rule.firstDepSec)}〜${formatHm(rule.lastDepSec)} 境界外列車 ${res.removedCount} 本を整理しました。`,
            kind: "ok",
          },
        },
      );
    });
  });

  el.querySelectorAll<HTMLButtonElement>("[data-pat-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.patDel!;
      host.commitDocumentEdit(
        `パターングループ削除（${pid}）`,
        () => {
          host.timetable = deletePatternGroup(host.timetable, pid);
        },
        { banner: { message: `パターングループ「${pid}」を削除しました（元に戻すで復元可）。`, kind: "info" } },
      );
    });
  });
}

export function renderClassPresetsSubPane(host: ViewHost, el: HTMLElement, subtabHtml: string) {
  const presets = ensureClassPresets(host.trackGraph, host.timetable);
  const activeClass = host.selectedPresetClass;
  const preset = presets[activeClass];
  const stations = getStationDisplayGroups(host.trackGraph).filter((g) => g.kind === "station");

  const classBtns = (["local", "rapid", "express", "deadhead"] as TrainClass[])
    .map(
      (tc) =>
        `<button type="button" data-preset-class="${tc}" class="${activeClass === tc ? "active" : ""}">${trainClassLabel(tc)}</button>`,
    )
    .join("");

  const rows = stations
    .map((st) => {
      const rule = preset.stationRules[st.id] ?? { stop: true };
      const platOpts = (selected?: number) =>
        `<option value="" ${selected === undefined ? "selected" : ""}>自動</option>` +
        Array.from({ length: Math.max(1, st.trackCount) }, (_, i) => {
          const p = i + 1;
          return `<option value="${p}" ${selected === p ? "selected" : ""}>${p}番線</option>`;
        }).join("");
      return `<tr>
        <td><strong>${escapeHtml(st.name)}</strong></td>
        <td class="num">${st.trackCount}線</td>
        <td>
          <label class="tool-label" style="margin:0;cursor:pointer">
            <input type="checkbox" data-class-stop="${escapeHtml(st.id)}" ${rule.stop ? "checked" : ""}/>
            <span>${rule.stop ? "停車" : "通過"}</span>
          </label>
        </td>
        <td><select data-class-plat-out="${escapeHtml(st.id)}" aria-label="${escapeHtml(st.name)}下り到着番線">${platOpts(rule.outboundPlatform)}</select></td>
        <td><select data-class-plat-in="${escapeHtml(st.id)}" aria-label="${escapeHtml(st.name)}上り到着番線">${platOpts(rule.inboundPlatform)}</select></td>
      </tr>`;
    })
    .join("");

  el.innerHTML = `
    ${subtabHtml}
    <div class="class-preset-wrap">
      <div class="diagram-toolbar" style="margin-bottom:0">
        <div class="btn-row">
          <span style="font-size:0.72rem;color:var(--ink-muted)">対象種別:</span>
          ${classBtns}
        </div>
        <div class="btn-row">
          <span style="font-size:0.7rem;color:var(--ink-muted)">※スジ新規作成時に停車駅・通過による時刻短縮・任意到着番線が自動適用されます（始発/終着駅は常に停車）。</span>
          <button type="button" id="btn-apply-class-preset" class="primary">既存の${trainClassLabel(activeClass)}列車へ反映</button>
        </div>
      </div>
      <div class="panel-section" style="flex:1 1 auto;display:flex;flex-direction:column;min-height:0;overflow:hidden">
        <div data-scroll-key="class-preset-table" class="panel-scroll-box">
          <table class="ledger-table">
            <thead><tr><th>駅名</th><th>番線数</th><th>停車 / 通過</th><th>下り到着番線（任意）</th><th>上り到着番線（任意）</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="5">駅がありません</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  bindTimetableSubTabButtons(host, el);

  el.querySelectorAll<HTMLButtonElement>("[data-preset-class]").forEach((btn) => {
    btn.addEventListener("click", () => {
      host.selectedPresetClass = btn.dataset.presetClass as TrainClass;
      host.renderTimetablePane();
    });
  });

  el.querySelectorAll<HTMLInputElement>("[data-class-stop]").forEach((chk) => {
    chk.addEventListener("change", () => {
      const gid = chk.dataset.classStop!;
      host.commitDocumentEdit(
        `種別停車設定変更（${trainClassLabel(activeClass)}）`,
        () => {
          host.timetable = updateClassStationRule(host.trackGraph, host.timetable, activeClass, gid, {
            stop: chk.checked,
          });
        },
        { resetSim: false, dirtyPanels: ["timetable"] },
      );
    });
  });

  el.querySelectorAll<HTMLSelectElement>("[data-class-plat-out]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const gid = sel.dataset.classPlatOut!;
      const v = sel.value ? Number(sel.value) : undefined;
      host.commitDocumentEdit(
        `下り到着番線設定（${trainClassLabel(activeClass)}）`,
        () => {
          host.timetable = updateClassStationRule(host.trackGraph, host.timetable, activeClass, gid, {
            outboundPlatform: v,
          });
        },
        { resetSim: false, dirtyPanels: [] },
      );
    });
  });

  el.querySelectorAll<HTMLSelectElement>("[data-class-plat-in]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const gid = sel.dataset.classPlatIn!;
      const v = sel.value ? Number(sel.value) : undefined;
      host.commitDocumentEdit(
        `上り到着番線設定（${trainClassLabel(activeClass)}）`,
        () => {
          host.timetable = updateClassStationRule(host.trackGraph, host.timetable, activeClass, gid, {
            inboundPlatform: v,
          });
        },
        { resetSim: false, dirtyPanels: [] },
      );
    });
  });

  el.querySelector("#btn-apply-class-preset")?.addEventListener("click", () => {
    host.commitDocumentEdit(
      `種別設定を一括反映（${trainClassLabel(activeClass)}）`,
      () => {
        host.timetable = applyClassPresetsToTrains(host.trackGraph, host.timetable, activeClass);
      },
      {
        banner: {
          message: `既存の「${trainClassLabel(activeClass)}」列車へ停車駅・到着番線を反映し、通過・停車時刻を自動再計算しました。`,
          kind: "ok",
        },
      },
    );
  });
}
