export interface PopoutEntry {
  view: string;
  win: Window;
  element: HTMLElement;
  onReturn: () => void;
  mode: "popup" | "pip";
}

interface DocumentPiPWindowApi {
  requestWindow: (opts?: { width?: number; height?: number }) => Promise<Window>;
}

/**
 * ビュー（マップ・スジ図・時刻表・運行整理・配線）を別ウィンドウ（マルチディスプレイ）
 * または Document Picture-in-Picture ウィンドウへ切り出す DOM ポータル管理。
 */
export class PopoutManager {
  private entries = new Map<string, PopoutEntry>();

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", () => {
        this.closeAll();
      });
    }
  }

  public isPipSupported(): boolean {
    return (
      typeof window !== "undefined" &&
      "documentPictureInPicture" in window &&
      typeof (window as unknown as { documentPictureInPicture?: DocumentPiPWindowApi }).documentPictureInPicture?.requestWindow === "function"
    );
  }

  public isPoppedOut(view: string): boolean {
    const entry = this.entries.get(view);
    if (!entry) return false;
    if (entry.win.closed) {
      // 閉じるイベントを取り逃した場合も自己修復して親へ戻す
      this.returnPopout(view, false);
      return false;
    }
    return true;
  }

  public getPopoutWindow(view: string): Window | null {
    if (!this.isPoppedOut(view)) return null;
    return this.entries.get(view)?.win ?? null;
  }

  public focusPopout(view: string): boolean {
    const win = this.getPopoutWindow(view);
    if (!win) return false;
    try {
      win.focus();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 子ウィンドウの要素を親ドキュメントへ戻し、必要なら子ウィンドウを閉じる（冪等）。
   */
  private returnPopout(view: string, closeWin: boolean) {
    const entry = this.entries.get(view);
    if (!entry) return;
    this.entries.delete(view);
    try {
      try {
        document.adoptNode(entry.element);
      } catch {
        // 子ウィンドウが既に破棄済みの場合は無視
      }
      entry.element.style.flex = "";
      entry.element.style.minHeight = "";
    } finally {
      try {
        entry.onReturn();
      } finally {
        if (closeWin) {
          try {
            if (!entry.win.closed) entry.win.close();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  public closePopout(view: string) {
    this.returnPopout(view, true);
  }

  public closeAll() {
    for (const view of Array.from(this.entries.keys())) {
      this.returnPopout(view, true);
    }
  }

  private copyStylesToChild(childDoc: Document, title: string) {
    childDoc.title = `スジミア — ${title}`;
    childDoc.body.style.margin = "0";
    childDoc.body.style.padding = "8px";
    childDoc.body.style.background = "#f2f2ef";
    childDoc.body.style.display = "flex";
    childDoc.body.style.flexDirection = "column";
    childDoc.body.style.height = "100dvh";
    childDoc.body.style.boxSizing = "border-box";
    childDoc.body.style.overflow = "auto";

    for (const node of Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))) {
      childDoc.head.appendChild(node.cloneNode(true));
    }
  }

  public async openPopout(
    view: string,
    title: string,
    element: HTMLElement,
    onReturn: () => void,
    mode: "popup" | "pip" = "popup",
    onResize?: () => void,
  ): Promise<{ ok: boolean; modeUsed: "popup" | "pip"; error?: string }> {
    if (this.isPoppedOut(view)) {
      this.focusPopout(view);
      return { ok: true, modeUsed: this.entries.get(view)!.mode };
    }

    let childWin: Window | null = null;
    let modeUsed: "popup" | "pip" = mode;

    if (mode === "pip" && this.isPipSupported()) {
      try {
        const pip = (window as unknown as { documentPictureInPicture: DocumentPiPWindowApi }).documentPictureInPicture;
        childWin = await pip.requestWindow({ width: 960, height: 640 });
      } catch {
        childWin = null;
        modeUsed = "popup";
      }
    } else {
      modeUsed = "popup";
    }

    if (!childWin) {
      childWin = window.open(
        "about:blank",
        `sujimia-popout-${view}-${Date.now().toString(36)}`,
        "popup,width=1100,height=760,resizable=yes,scrollbars=yes",
      );
    }

    if (!childWin) {
      return {
        ok: false,
        modeUsed,
        error: "ブラウザにポップアップがブロックされました。このサイトのポップアップを許可してください。",
      };
    }

    this.copyStylesToChild(childWin.document, title);
    element.classList.remove("hidden");
    element.style.flex = "1 1 auto";
    element.style.minHeight = "0";
    childWin.document.body.appendChild(element);

    const entry: PopoutEntry = { view, win: childWin, element, onReturn, mode: modeUsed };
    this.entries.set(view, entry);

    const handleClose = () => {
      // 現在の登録がこのウィンドウの場合のみ戻す（再オープン後の古いイベントを無視）
      if (this.entries.get(view)?.win !== childWin) return;
      this.returnPopout(view, false);
    };
    childWin.addEventListener("pagehide", handleClose);
    childWin.addEventListener("beforeunload", handleClose);
    childWin.addEventListener("unload", handleClose);
    if (onResize) {
      childWin.addEventListener("resize", onResize);
    }

    return { ok: true, modeUsed };
  }
}
