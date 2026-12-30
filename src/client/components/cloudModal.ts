import type { TnetDocument } from "../../core/types";
import { api, type SavedRouteMeta } from "../api";
import { escapeHtml } from "../format";

export interface CloudModalCallbacks {
  buildCurrentDocument: (name: string) => TnetDocument;
  onLoadDocument: (doc: TnetDocument) => void;
  onNeedAuth: () => void;
  onClose: () => void;
}

export async function openCloudModal(cb: CloudModalCallbacks) {
  let routes: SavedRouteMeta[] = [];
  let maxRoutes = 10;
  let notice = "";
  let noticeKind: "ok" | "warn" | "info" = "info";
  let limitReached = false;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", "クラウド保存路線管理");

  async function refresh() {
    const res = await api.listRoutes();
    if (res.status === 401) {
      backdrop.remove();
      cb.onNeedAuth();
      return false;
    }
    if (!res.ok || !res.data) {
      notice = res.error ?? "一覧の取得に失敗しました。";
      noticeKind = "warn";
      return true;
    }
    routes = res.data.routes;
    maxRoutes = res.data.maxRoutes;
    limitReached = routes.length >= maxRoutes;
    return true;
  }

  function render() {
    const rows = routes
      .map(
        (r) => `<tr>
          <td><strong>${escapeHtml(r.name)}</strong><br/><span style="font-size:0.72rem;color:var(--muted)">駅${r.summary.stationCount} / 区間${r.summary.edgeCount} / 列車${r.summary.trainCount}</span></td>
          <td class="num">${escapeHtml(r.lastUsedAt.slice(0, 10))}</td>
          <td class="num">${escapeHtml(r.expiresAt.slice(0, 10))}</td>
          <td class="action-cell">
            <button type="button" data-load-id="${escapeHtml(r.id)}">読込</button>
            <button type="button" data-overwrite-id="${escapeHtml(r.id)}">上書き</button>
            <button type="button" class="danger" data-delete-id="${escapeHtml(r.id)}">削除</button>
          </td>
        </tr>`,
      )
      .join("");

    backdrop.innerHTML = `
      <div class="modal-dialog" style="width:min(680px,100%)">
        <div class="modal-header">
          <h2>クラウド保存（${routes.length} / ${maxRoutes} 枠）</h2>
          <button type="button" id="cloud-close" class="ghost-dark">閉じる</button>
        </div>
        <div class="modal-body">
          ${notice ? `<div class="notice-banner ${noticeKind === "warn" ? "danger" : noticeKind}" style="margin-bottom:10px">${escapeHtml(notice)}</div>` : ""}
          ${limitReached ? `<div class="warning-box">保存上限（最大${maxRoutes}路線）に達しています。既存路線への「上書き」または不要路線の「削除」を実行してください。</div>` : ""}
          <form id="cloud-save-form" class="btn-row" style="align-items:flex-end;margin-bottom:10px">
            <div class="field" style="flex:1;min-width:180px">
              <label for="cloud-route-name">新規保存する路線名</label>
              <input id="cloud-route-name" type="text" required maxlength="80" value="スジミア路線 ${new Date().toISOString().slice(5, 10)}" />
            </div>
            <button type="submit" class="primary">新規保存</button>
          </form>
          <table class="ledger-table">
            <thead>
              <tr><th>路線名</th><th>最終使用</th><th>期限（1年）</th><th>操作</th></tr>
            </thead>
            <tbody>
              ${rows || `<tr><td colspan="4" style="text-align:center;color:var(--muted)">保存済みの路線はまだありません。</td></tr>`}
            </tbody>
          </table>
          <p style="font-size:0.74rem;color:var(--muted);margin:10px 0 0">
            最終使用日から1年経過した路線は自動削除されます。保存0件が90日継続した場合はアカウント情報ごと自動削除されます。
          </p>
        </div>
      </div>
    `;

    backdrop.querySelector("#cloud-close")?.addEventListener("click", () => {
      backdrop.remove();
      cb.onClose();
    });

    backdrop.querySelector("#cloud-save-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (backdrop.querySelector("#cloud-route-name") as HTMLInputElement).value.trim();
      const doc = cb.buildCurrentDocument(name);
      const res = await api.saveRoute({ name, document: doc });
      if (!res.ok) {
        noticeKind = "warn";
        notice = res.error ?? "保存に失敗しました。";
        if (res.code === "ROUTE_LIMIT_REACHED") limitReached = true;
        render();
        return;
      }
      noticeKind = "ok";
      notice = `「${name}」をクラウド保存しました。`;
      await refresh();
      render();
    });

    backdrop.querySelectorAll<HTMLButtonElement>("[data-load-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const res = await api.loadRoute(btn.dataset.loadId!);
        if (!res.ok || !res.data) {
          noticeKind = "warn";
          notice = res.error ?? "読込に失敗しました。";
          render();
          return;
        }
        cb.onLoadDocument(res.data.document);
        backdrop.remove();
        cb.onClose();
      });
    });

    backdrop.querySelectorAll<HTMLButtonElement>("[data-overwrite-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.overwriteId!;
        const name = (backdrop.querySelector("#cloud-route-name") as HTMLInputElement)?.value.trim() || "更新路線";
        const doc = cb.buildCurrentDocument(name);
        const res = await api.saveRoute({ name, document: doc, overwriteId: id });
        if (!res.ok) {
          noticeKind = "warn";
          notice = res.error ?? "上書き保存に失敗しました。";
          render();
          return;
        }
        noticeKind = "ok";
        notice = `「${name}」へ上書き保存しました。`;
        await refresh();
        render();
      });
    });

    backdrop.querySelectorAll<HTMLButtonElement>("[data-delete-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const res = await api.deleteRoute(btn.dataset.deleteId!);
        if (!res.ok) {
          noticeKind = "warn";
          notice = res.error ?? "削除に失敗しました。";
          render();
          return;
        }
        noticeKind = "ok";
        notice = "保存路線を削除しました。";
        await refresh();
        render();
      });
    });
  }

  const ok = await refresh();
  if (!ok) return;
  document.body.appendChild(backdrop);
  render();
}
