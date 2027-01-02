import type { SimulationState, Timetable } from "../../core/types";
import { computeOperationReport } from "../../core/simulation";
import { escapeHtml, formatClock } from "../format";

export interface ShellTemplateParams {
  isPipSupported: boolean;
  buildTrackCount: number;
  buildStationTrackCount: number;
  buildDepotCapacity: number;
  demandNucleusName: string;
}

export function buildAppShellHtml(params: ShellTemplateParams): string {
  const {
    isPipSupported,
    buildTrackCount,
    buildStationTrackCount,
    buildDepotCapacity,
    demandNucleusName,
  } = params;

  return `
    <div class="app-shell">
      <header id="topbar" class="topbar"></header>
      <div id="banner-area" class="banner-area" aria-live="polite"></div>

      <nav class="mobile-tabs" aria-label="画面切替">
        <button type="button" data-mobile-tab="map" class="active">地図</button>
        <button type="button" data-mobile-tab="diagram">スジ図</button>
        <button type="button" data-mobile-tab="timetable">時刻表</button>
        <button type="button" data-mobile-tab="dispatch">運行整理</button>
        <button type="button" data-mobile-tab="track">配線</button>
      </nav>

      <main class="workspace layout-horizontal">
        <section id="map-pane" class="pane map-pane mobile-visible" aria-label="主作業ペイン">
          <div class="pane-header primary-pane-header">
            <div class="bottom-tabs" role="group" aria-label="主ペイン表示">
              <button type="button" data-primary-view="map" class="active" aria-pressed="true">路線マップ</button>
              <button type="button" data-primary-view="diagram" aria-pressed="false">スジ図</button>
              <button type="button" data-primary-view="timetable" aria-pressed="false">時刻表・運用</button>
              <button type="button" data-primary-view="dispatch" aria-pressed="false">運行整理</button>
              <button type="button" data-primary-view="track" aria-pressed="false">配線・設備</button>
            </div>
            <div class="btn-row">
              <button type="button" id="btn-popout-primary" title="主ペインを別ウィンドウで開く">↗ 別窓</button>
              ${isPipSupported ? `<button type="button" id="btn-pip-primary" title="常時手前ウィンドウ（PiP）で開く">📌</button>` : ""}
              <button type="button" id="btn-swap-panes" title="主ペインと副ペインを入れ替え">⇄ 入替</button>
            </div>
          </div>
          <div id="primary-slot" class="primary-slot">
            <div id="view-map" class="view-panel">
              <div class="tool-strip" role="toolbar" aria-label="路線敷設・信号ツール">
                <div class="tool-group">
                  <button type="button" data-tool="select" class="active">選択・編集</button>
                  <button type="button" data-tool="build-track">線路敷設</button>
                  <button type="button" data-tool="place-station">駅設置</button>
                  <button type="button" data-tool="place-depot">車庫設置</button>
                  <button type="button" data-tool="place-signal">信号設置</button>
                  <button type="button" data-tool="place-stop-marker" title="先頭車両の停止位置目標を線路上に設置（入換・スイッチバック用）">停止目標</button>
                  <button type="button" data-tool="edit-demand">需要編集</button>
                  <button type="button" data-tool="delete">削除</button>

                  <span class="tool-opts" data-tool-opts="select">
                    <select id="sel-select-filter" aria-label="選択対象フィルタ">
                      <option value="all" selected>対象: すべて</option>
                      <option value="non-track">対象: 線路以外（路線編集ロック）</option>
                      <option value="track">対象: 線路</option>
                      <option value="station">対象: 駅・車庫</option>
                      <option value="signal">対象: 信号</option>
                      <option value="train">対象: 列車</option>
                    </select>
                  </span>

                  <span class="tool-opts hidden" data-tool-opts="build-track">
                    <span class="tool-label">本数</span>
                    <div class="stepper" title="並設する線路数（1単位・1〜12）">
                      <button type="button" id="btn-tr-dec" aria-label="敷設線路数を1減らす">−</button>
                      <input id="inp-build-tracks" type="number" min="1" max="12" step="1" value="${buildTrackCount}" aria-label="敷設線路数" />
                      <button type="button" id="btn-tr-inc" aria-label="敷設線路数を1増やす">＋</button>
                    </div>
                  </span>

                  <span class="tool-opts hidden" data-tool-opts="place-station">
                    <span class="tool-label">番線</span>
                    <div class="stepper" title="駅番線数（1単位・1〜12）">
                      <button type="button" id="btn-st-dec" aria-label="駅番線数を1減らす">−</button>
                      <input id="inp-build-station-tracks" type="number" min="1" max="12" step="1" value="${buildStationTrackCount}" aria-label="駅番線数" />
                      <button type="button" id="btn-st-inc" aria-label="駅番線数を1増やす">＋</button>
                    </div>
                    <select id="sel-station-arr" aria-label="駅ホーム配置">
                      <option value="island" selected>島式</option>
                      <option value="side">相対</option>
                      <option value="none">ホーム無</option>
                    </select>
                  </span>

                  <span class="tool-opts hidden" data-tool-opts="place-depot">
                    <span class="tool-label">留置</span>
                    <div class="stepper" title="車庫留置線数（1単位・1〜16）">
                      <button type="button" id="btn-dp-dec" aria-label="車庫留置線数を1減らす">−</button>
                      <input id="inp-build-depot-cap" type="number" min="1" max="16" step="1" value="${buildDepotCapacity}" aria-label="車庫留置線数" />
                      <button type="button" id="btn-dp-inc" aria-label="車庫留置線数を1増やす">＋</button>
                    </div>
                  </span>

                  <span class="tool-opts hidden" data-tool-opts="place-signal">
                    <select id="sel-signal-dir" aria-label="信号進行方向">
                      <option value="forward">順方向→</option>
                      <option value="backward">逆方向←</option>
                      <option value="both">双方向⇄</option>
                    </select>
                    <select id="sel-signal-preset" aria-label="信号現示体系">
                      <option value="3-aspect">3現示(進/注/停)</option>
                      <option value="4-aspect">4現示(+減速)</option>
                      <option value="5-aspect">5現示(+警戒)</option>
                    </select>
                    <label class="tool-label" title="背面側からの進入を許可（地図上に両方向矢印を表示）"><input type="checkbox" id="chk-signal-back-entry"/>背面進入可</label>
                  </span>

                  <span class="tool-opts hidden" data-tool-opts="edit-demand">
                    <select id="sel-demand-edit-mode" aria-label="需要編集モード">
                      <option value="add-nucleus">都市核配置</option>
                      <option value="river">河川</option>
                      <option value="hill">丘陵</option>
                      <option value="remove-nucleus">都市核削除</option>
                    </select>
                    <select id="sel-demand-nucleus-kind" aria-label="都市核種別">
                      <option value="suburb">住宅郊外</option>
                      <option value="cbd">都心業務</option>
                      <option value="city">拠点都市</option>
                      <option value="port">港湾工業</option>
                      <option value="resort">観光</option>
                    </select>
                    <input id="inp-demand-nucleus-name" type="text" value="${escapeHtml(demandNucleusName)}" placeholder="都市名" aria-label="都市核名称" style="width:92px" />
                  </span>
                </div>
                <div class="tool-group">
                  <label class="tool-label"><input type="checkbox" id="chk-demand" checked/>需要</label>
                  <label class="tool-label"><input type="checkbox" id="chk-signals" checked/>信号</label>
                  <label class="tool-label"><input type="checkbox" id="chk-guides" checked/>接円</label>
                  <label class="tool-label"><input type="checkbox" id="chk-blocks" checked/>閉塞</label>
                  <span class="label-toggle-group" role="group" aria-label="文字情報表示（表示／選択時のみ）">
                    <button type="button" id="btn-label-station" class="btn-label-toggle active" data-label-key="station" aria-pressed="true" title="駅名・地名の表示切替（クリックで「選択時のみ」へ）">駅名:表示</button>
                    <button type="button" id="btn-label-train" class="btn-label-toggle active" data-label-key="train" aria-pressed="true" title="列車情報の表示切替（クリックで「選択時のみ」へ）">列車:表示</button>
                    <button type="button" id="btn-label-signal" class="btn-label-toggle active" data-label-key="signal" aria-pressed="true" title="信号現示文字の表示切替（クリックで「選択時のみ」へ）">信号:表示</button>
                    <button type="button" id="btn-label-track" class="btn-label-toggle active" data-label-key="track" aria-pressed="true" title="線路・曲線情報の表示切替（クリックで「選択時のみ」へ）">線路:表示</button>
                  </span>
                  <button type="button" id="btn-zoom-in" aria-label="拡大">＋</button>
                  <button type="button" id="btn-zoom-out" aria-label="縮小">－</button>
                  <button type="button" id="btn-zoom-reset">全体</button>
                </div>
              </div>
              <div class="canvas-wrap">
                <canvas id="track-canvas" tabindex="0" aria-label="路線マップキャンバス。右ドラッグ/中ドラッグ/Shift+ドラッグ/WASD・矢印キーで移動、+/-で拡大縮小、0で全体表示、Escで敷設中断"></canvas>
                <div id="canvas-hint" class="canvas-hint">選択モード: 駅・車庫・信号クリック編集 / 右ドラッグ・中ドラッグ・Shift+ドラッグ・矢印/WASDキーで移動</div>
              </div>
            </div>
          </div>
        </section>

        <div id="pane-resizer" class="pane-resizer" role="separator" aria-orientation="vertical" aria-label="主ペインと副ペインのサイズ調整" tabindex="0"></div>

        <section id="bottom-pane" class="pane bottom-pane" aria-label="ダイヤ・時刻表・運行整理台帳">
          <div class="pane-header">
            <div class="bottom-tabs" role="tablist" aria-label="副ペイン表示">
              <button type="button" role="tab" data-bottom-tab="map">路線マップ</button>
              <button type="button" role="tab" data-bottom-tab="diagram" class="active">スジ図</button>
              <button type="button" role="tab" data-bottom-tab="timetable">時刻表・運用</button>
              <button type="button" role="tab" data-bottom-tab="dispatch">運行整理</button>
              <button type="button" role="tab" data-bottom-tab="track">配線・設備</button>
            </div>
            <div class="btn-row">
              <select id="sel-incident-type" aria-label="トラブル種別">
                <option value="RANDOM">ランダム支障</option>
                <option value="PASSENGER_SURGE">旅客集中</option>
                <option value="VEHICLE_FAULT">車両故障</option>
                <option value="EMERGENCY_STOP">非常停止ボタン</option>
                <option value="SIGNAL_POINT_FAULT">信号・ポイント故障</option>
                <option value="LINE_SUSPENSION">線区不通（強風規制）</option>
              </select>
              <button type="button" id="btn-trigger-incident" class="danger">トラブル発生</button>
              <button type="button" id="btn-popout-secondary" title="副ペインを別ウィンドウで開く">↗ 別窓</button>
              ${isPipSupported ? `<button type="button" id="btn-pip-secondary" title="常時手前ウィンドウ（PiP）で開く">📌</button>` : ""}
              <button type="button" id="btn-expand-bottom">拡大</button>
              <button type="button" id="btn-toggle-bottom">折りたたむ</button>
            </div>
          </div>
          <div id="bottom-body" class="pane-body">
            <div id="panel-diagram" class="tab-panel"></div>
            <div id="panel-timetable" class="tab-panel hidden"></div>
            <div id="panel-dispatch" class="tab-panel hidden"></div>
            <div id="panel-track" class="tab-panel hidden"></div>
          </div>
        </section>
        <div id="view-parking" class="hidden" aria-hidden="true"></div>
      </main>

      <div id="shortcuts-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="shortcuts-modal-title">
        <div class="modal-dialog">
          <div class="modal-header">
            <h2 id="shortcuts-modal-title">キーボードショートカット一覧</h2>
            <button type="button" id="btn-close-shortcuts" aria-label="閉じる">閉じる</button>
          </div>
          <div class="modal-body">
            <table class="shortcut-list">
              <tbody>
                <tr><th><kbd>Space</kbd></th><td>運行再生 / 一時停止</td></tr>
                <tr><th><kbd>Ctrl</kbd> + <kbd>Z</kbd></th><td>元に戻す</td></tr>
                <tr><th><kbd>Ctrl</kbd> + <kbd>Y</kbd> / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd></th><td>やり直し</td></tr>
                <tr><th><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> / 矢印キー</th><td>路線マップを移動</td></tr>
                <tr><th><kbd>+</kbd> / <kbd>-</kbd> / <kbd>0</kbd></th><td>路線マップ拡大 / 縮小 / 全体表示</td></tr>
                <tr><th><kbd>Esc</kbd></th><td>敷設中断・選択モード復帰・モーダルを閉じる</td></tr>
                <tr><th><kbd>?</kbd></th><td>このショートカット一覧を開閉</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="map-setup-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="map-setup-modal-title">
        <div class="modal-dialog" style="max-width:460px">
          <div class="modal-header">
            <h2 id="map-setup-modal-title">新規マップ設定（サイズ・都市・需要・規模）</h2>
            <button type="button" id="btn-close-map-setup" aria-label="閉じる">閉じる</button>
          </div>
          <form id="form-map-setup" class="modal-body" style="display:flex;flex-direction:column;gap:8px">
            <div class="field-grid">
              <div class="field">
                <label for="ms-size-preset">マップサイズ</label>
                <select id="ms-size-preset">
                  <option value="42x26">標準 42×26 km</option>
                  <option value="70x44">広域 70×44 km</option>
                  <option value="100x62">大都市圏 100×62 km</option>
                  <option value="custom">カスタム指定</option>
                </select>
              </div>
              <div class="field">
                <label for="ms-mode">地形・需要生成</label>
                <select id="ms-mode">
                  <option value="random">ランダム生成</option>
                  <option value="custom">カスタム（初期核少）</option>
                  <option value="blank">白紙から配置</option>
                </select>
              </div>
              <div class="field">
                <label for="ms-width-km">幅 (km)</label>
                <input id="ms-width-km" type="number" min="15" max="150" step="1" value="42" />
              </div>
              <div class="field">
                <label for="ms-height-km">高さ (km)</label>
                <input id="ms-height-km" type="number" min="10" max="100" step="1" value="26" />
              </div>
              <div class="field">
                <label for="ms-stations">自動生成駅数</label>
                <select id="ms-stations">
                  <option value="0">なし（手動敷設）</option>
                  <option value="8" selected>8駅（標準）</option>
                  <option value="16">16駅（郊外長大）</option>
                  <option value="24">24駅（都市近郊）</option>
                  <option value="30">30駅（大都市圏）</option>
                </select>
              </div>
              <div class="field">
                <label for="ms-timetable">初期ダイヤ</label>
                <select id="ms-timetable">
                  <option value="none">なし（手動作成）</option>
                  <option value="standard" selected>標準ダイヤ</option>
                  <option value="urban-dense">都市部高頻度（日中8分）</option>
                </select>
              </div>
            </div>
            <label class="tool-label"><input type="checkbox" id="ms-quad-track" /> 都心区間を複々線化</label>
            <div class="btn-row" style="justify-content:flex-end;margin-top:4px">
              <button type="button" id="btn-cancel-map-setup">キャンセル</button>
              <button type="submit" class="primary">この条件で生成</button>
            </div>
          </form>
        </div>
      </div>

      <div id="report-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="report-modal-title">
        <div class="modal-dialog" style="max-width:540px">
          <div class="modal-header">
            <h2 id="report-modal-title">運行評価レポート</h2>
            <button type="button" id="btn-close-report" aria-label="閉じる">閉じる</button>
          </div>
          <div id="report-modal-body" class="modal-body"></div>
        </div>
      </div>

      <input id="tnet-file-input" type="file" accept=".tnet,.json,application/json,application/octet-stream" class="sr-only" />
      <input id="oud-file-input" type="file" accept=".oud,.oud2,.txt,text/plain" class="sr-only" />
      <footer class="footer-note">
        スジミア（Sujimia）— 広域連続需要・物理配線・自由信号・経路指定シミュレーター
      </footer>
    </div>
  `;
}

export function buildReportModalBodyHtml(sim: SimulationState, timetable: Timetable): string {
  const rep = computeOperationReport(sim, timetable);
  return `
    <div class="kpi-strip" style="margin-bottom:8px">
      <span class="kpi-chip">定時率 <strong class="num">${Math.round(rep.onTimeRate * 100)}%</strong></span>
      <span class="kpi-chip">平均遅延 <strong class="num">${rep.avgDelaySec}秒</strong></span>
      <span class="kpi-chip">最大遅延 <strong class="num">${rep.maxDelaySec}秒</strong></span>
      <span class="kpi-chip">遅延列車(2分+) <strong class="num">${rep.delayedTrainCount}</strong></span>
      <span class="kpi-chip">運休本数 <strong class="num">${rep.cancelledCount}</strong></span>
      <span class="kpi-chip">山切り <strong class="num">${rep.shortTurnCount}</strong></span>
      <span class="kpi-chip">有効支障 <strong class="num">${rep.activeIncidentCount}</strong></span>
      <span class="kpi-chip">推定輸送人員 <strong class="num">${rep.estimatedPassengers.toLocaleString()}</strong></span>
      <span class="kpi-chip">接続達成 <strong class="num">${rep.connectionMet}</strong></span>
      <span class="kpi-chip">接続打切り <strong class="num">${rep.connectionMissed}</strong></span>
      <span class="kpi-chip">車両稼働率 <strong class="num">${rep.fleetUtilizationPct}%</strong></span>
    </div>
    <div class="info-box">評価時刻: ${formatClock(sim.timeSec)}</div>
  `;
}
