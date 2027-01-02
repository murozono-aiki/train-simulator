/**
 * パネル再描画時のスクロール位置・フォーカス保持、および列車選択時の連動スクロールを担当する DOM ヘルパー。
 * ポップアウト（別ウィンドウ分離）中でも安全に動作するよう panelEl.ownerDocument を使用する。
 */
export function preservePanelScrollAndFocusDom(
  panelEl: HTMLElement,
  pendingFocusRef: { selector: string | null },
  renderFn: () => void,
) {
  const savedScrolls = new Map<string, { top: number; left: number }>();
  const panelScrollTop = panelEl.scrollTop;
  const panelScrollLeft = panelEl.scrollLeft;
  panelEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
    savedScrolls.set(el.dataset.scrollKey!, { top: el.scrollTop, left: el.scrollLeft });
  });

  const ownerDoc = panelEl.ownerDocument;
  const active = ownerDoc.activeElement as HTMLElement | null;
  let focusSelector: string | null = null;
  if (active && panelEl.contains(active)) {
    if (active.id) {
      focusSelector = `#${CSS.escape(active.id)}`;
    } else if (active.dataset.stopIdx !== undefined && active.dataset.field) {
      focusSelector = `[data-stop-idx="${active.dataset.stopIdx}"][data-field="${active.dataset.field}"]`;
    }
  }

  renderFn();

  const restoreScrolls = () => {
    panelEl.scrollTop = panelScrollTop;
    panelEl.scrollLeft = panelScrollLeft;
    panelEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
      const prev = savedScrolls.get(el.dataset.scrollKey!);
      if (prev !== undefined) {
        el.scrollTop = prev.top;
        el.scrollLeft = prev.left;
      }
    });
  };
  restoreScrolls();

  const targetFocusSel = pendingFocusRef.selector ?? focusSelector;
  pendingFocusRef.selector = null;
  if (targetFocusSel) {
    const nextEl = panelEl.querySelector<HTMLElement>(targetFocusSel);
    if (nextEl) {
      nextEl.focus({ preventScroll: true });
      if (nextEl.tagName === "INPUT" && (nextEl as HTMLInputElement).type === "text") {
        (nextEl as HTMLInputElement).select();
      }
    }
  }
  queueMicrotask(restoreScrolls);
}

export function scrollDiagramToTrainDom(panelEl: HTMLElement | null, trainId: string) {
  if (!panelEl) return;
  const wrap = panelEl.querySelector<HTMLElement>(".diagram-wrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  if (!wrap || !svg) return;
  const poly = svg.querySelector<SVGPolylineElement>(`polyline[data-train-id="${CSS.escape(trainId)}"]`);
  const ptsAttr = poly?.getAttribute("points");
  if (!ptsAttr) return;
  const coords = ptsAttr
    .trim()
    .split(/\s+/)
    .map((pair) => pair.split(",").map(Number))
    .filter((p) => p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (coords.length === 0) return;

  let targetX = coords.reduce((acc, p) => acc + p[0], 0) / coords.length;
  let targetY = coords.reduce((acc, p) => acc + p[1], 0) / coords.length;
  const cursorLine = svg.querySelector<SVGLineElement>("#diagram-now-line");
  if (cursorLine) {
    const cx = Number(cursorLine.getAttribute("x1"));
    if (Number.isFinite(cx)) {
      let best = coords[0];
      let bestD = Math.abs(best[0] - cx);
      for (const p of coords) {
        const d = Math.abs(p[0] - cx);
        if (d < bestD) {
          bestD = d;
          best = p;
        }
      }
      if (bestD < 400) {
        targetX = best[0];
        targetY = best[1];
      }
    }
  }
  const vb = svg.viewBox?.baseVal;
  const scaleX = vb && vb.width > 0 ? svg.clientWidth / vb.width : 1;
  const scaleY = vb && vb.height > 0 ? svg.clientHeight / vb.height : 1;
  wrap.scrollLeft = Math.max(0, targetX * (scaleX || 1) - wrap.clientWidth * 0.45);
  if (wrap.scrollHeight > wrap.clientHeight + 8) {
    wrap.scrollTop = Math.max(0, targetY * (scaleY || 1) - wrap.clientHeight * 0.45);
  } else if (panelEl.scrollHeight > panelEl.clientHeight + 8) {
    panelEl.scrollTop = Math.max(0, targetY * (scaleY || 1) - panelEl.clientHeight * 0.45);
  }
}

export function scrollDispatchToTrainDom(panelEl: HTMLElement | null, trainId: string) {
  if (!panelEl) return;
  const wrap = panelEl.querySelector<HTMLElement>(".dispatch-table-wrap");
  const row = panelEl.querySelector<HTMLElement>(`tr[data-dispatch-pick-train="${CSS.escape(trainId)}"]`);
  if (!row) return;
  if (wrap && wrap.scrollHeight > wrap.clientHeight + 4) {
    wrap.scrollTop = Math.max(0, row.offsetTop - wrap.clientHeight / 2 + row.offsetHeight / 2);
  } else if (panelEl.scrollHeight > panelEl.clientHeight + 4) {
    panelEl.scrollTop = Math.max(0, row.offsetTop - panelEl.clientHeight * 0.45);
  }
}
