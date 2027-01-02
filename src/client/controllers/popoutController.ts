import { escapeHtml } from "../format";
import { PopoutManager } from "../popoutManager";
import { VIEW_TITLES, type PanelView, type WorkspaceView } from "../state/workspaceState";
import type { BannerKind } from "../views/viewHost";

export interface PopoutHostCallbacks {
  getViewEl(view: WorkspaceView): HTMLElement | null;
  getParkingEl(): HTMLElement | null;
  syncWorkspaceLayout(): void;
  markPanelsDirty(tabs?: PanelView[]): void;
  renderVisibleViews(force?: boolean): void;
  renderCanvas(): void;
  renderDiagramPane(): void;
  setBanner(message: string, kind?: BannerKind): void;
}

export class WorkspacePopoutController {
  private readonly manager = new PopoutManager();
  private readonly placeholders = new Map<WorkspaceView, HTMLElement>();

  public isPipSupported(): boolean {
    return this.manager.isPipSupported();
  }

  public isPoppedOut(view: WorkspaceView): boolean {
    return this.manager.isPoppedOut(view);
  }

  public getPlaceholder(view: WorkspaceView): HTMLElement | undefined {
    return this.placeholders.get(view);
  }

  public ensurePlaceholder(view: WorkspaceView): HTMLElement {
    let ph = this.placeholders.get(view);
    if (!ph) {
      ph = document.createElement("div");
      ph.className = "popout-placeholder";
      ph.innerHTML = `
        <div class="popout-placeholder-box">
          <strong>${escapeHtml(VIEW_TITLES[view])}</strong> は別ウィンドウで表示中です。
          <div class="btn-row" style="justify-content:center;margin-top:8px">
            <button type="button" data-popout-focus="${view}">前面へ</button>
            <button type="button" class="primary" data-popout-restore="${view}">戻す</button>
          </div>
        </div>
      `;
      ph.querySelector(`[data-popout-focus="${view}"]`)?.addEventListener("click", () => {
        this.manager.focusPopout(view);
      });
      ph.querySelector(`[data-popout-restore="${view}"]`)?.addEventListener("click", () => {
        this.manager.closePopout(view);
      });
      this.placeholders.set(view, ph);
    }
    return ph;
  }

  public async openView(
    view: WorkspaceView,
    mode: "popup" | "pip",
    host: PopoutHostCallbacks,
  ): Promise<void> {
    const el = host.getViewEl(view);
    if (!el) return;
    if (this.manager.isPoppedOut(view)) {
      this.manager.focusPopout(view);
      return;
    }
    const res = await this.manager.openPopout(
      view,
      VIEW_TITLES[view],
      el,
      () => {
        const parking = host.getParkingEl();
        if (parking && !el.isConnected) parking.appendChild(el);
        host.syncWorkspaceLayout();
        host.markPanelsDirty(view === "map" ? undefined : [view]);
        host.renderVisibleViews(true);
      },
      mode,
      () => {
        if (view === "map") host.renderCanvas();
        else if (view === "diagram") host.renderDiagramPane();
      },
    );
    if (!res.ok) {
      host.setBanner(res.error ?? "別ウィンドウを開けませんでした。", "warn");
      return;
    }
    host.syncWorkspaceLayout();
    if (view === "map") host.renderCanvas();
    else {
      host.markPanelsDirty([view]);
      host.renderVisibleViews();
    }
    host.setBanner(
      `${VIEW_TITLES[view]}を${res.modeUsed === "pip" ? "常時手前(PiP)" : "別ウィンドウ"}で開きました。`,
      "ok",
    );
  }
}
