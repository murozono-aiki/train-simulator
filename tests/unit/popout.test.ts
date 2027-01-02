import { afterEach, describe, expect, it, vi } from "vitest";
import { PopoutManager } from "../../src/client/popoutManager";

describe("PopoutManager", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  afterEach(() => {
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      globalThis.window = origWindow;
    }
    if (origDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      globalThis.document = origDocument;
    }
  });

  it("opens a popout window and re-adopts the element into parent document on pagehide, allowing re-open", async () => {
    const mockAdoptNode = vi.fn();
    const mockAppendChild = vi.fn();
    const mockCloneNode = vi.fn().mockReturnValue({});

    const mockElement = {
      classList: { remove: vi.fn() },
      style: { flex: "", minHeight: "" },
    } as unknown as HTMLElement;

    const listeners: Record<string, Array<() => void>> = {};
    const makeChildWin = () =>
      ({
        document: {
          title: "",
          body: { style: {}, appendChild: mockAppendChild },
          head: { appendChild: vi.fn() },
        },
        addEventListener: vi.fn((ev: string, fn: () => void) => {
          (listeners[ev] ??= []).push(fn);
        }),
        close: vi.fn(),
        focus: vi.fn(),
        closed: false,
      }) as unknown as Window;

    let currentChild = makeChildWin();

    globalThis.window = {
      addEventListener: vi.fn(),
      open: vi.fn(() => currentChild),
    } as unknown as Window & typeof globalThis;

    globalThis.document = {
      querySelectorAll: vi.fn().mockReturnValue([{ cloneNode: mockCloneNode }]),
      adoptNode: mockAdoptNode,
    } as unknown as Document;

    const manager = new PopoutManager();
    let returnCount = 0;
    const onReturn = () => {
      returnCount++;
    };

    const res1 = await manager.openPopout("diagram", "スジ図", mockElement, onReturn, "popup");
    expect(res1.ok).toBe(true);
    expect(manager.isPoppedOut("diagram")).toBe(true);
    expect(mockAppendChild).toHaveBeenCalledWith(mockElement);

    // 閉じるボタン等で pagehide + unload が連続発火しても冪等に親へ戻ること
    for (const fn of listeners.pagehide ?? []) fn();
    for (const fn of listeners.unload ?? []) fn();

    expect(mockAdoptNode).toHaveBeenCalledTimes(1);
    expect(mockAdoptNode).toHaveBeenCalledWith(mockElement);
    expect(returnCount).toBe(1);
    expect(manager.isPoppedOut("diagram")).toBe(false);

    // 再度別ウィンドウで開き直せること
    currentChild = makeChildWin();
    const res2 = await manager.openPopout("diagram", "スジ図", mockElement, onReturn, "popup");
    expect(res2.ok).toBe(true);
    expect(manager.isPoppedOut("diagram")).toBe(true);
  });
});
