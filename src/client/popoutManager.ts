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
      this.entries.delete(view);
      return false;
    }
    return true;
  }

  public getPopoutWindow(view: string): Window | null {
    const entry = this.entries.get(view);
    if (!entry || entry.win.closed) return null;
    return entry.win;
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

  public closePopout(view: string) {
    const entry = this.entries.get(view);
    if (!entry) return;
    this.entries.delete(view);
    entry.onReturn();
    try {
      if (!entry.win.closed) entry.win.close();
    } catch {
      // ignore
    }
  }

  public closeAll() {
    for (const view of Array.from(this.entries.keys())) {
      this.closePopout(view);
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
        `sujimia-popout-${view}`,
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

    let returned = false;
    const handleClose = () => {
      if (returned) return;
      returned = true;
      this.entries.delete(view);
      onReturn();
    };
    childWin.addEventListener("pagehide", handleClose);
    childWin.addEventListener("beforeunload", handleClose);
    if (onResize) {
      childWin.addEventListener("resize", onResize);
    }

    return { ok: true, modeUsed };
  }
}
