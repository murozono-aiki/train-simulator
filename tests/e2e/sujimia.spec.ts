import { expect, test } from "@playwright/test";

test.describe("スジミア（Sujimia）v0.4 E2E 検証", () => {
  test("SEO / JSON-LD（sujimia.riyoddoo.com・alternateNameあり・OGPなし）", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/スジミア/);

    const desc = await page.locator('meta[name="description"]').getAttribute("content");
    expect(desc).toBeTruthy();

    await expect(page.locator('meta[property^="og:"]')).toHaveCount(0);
    await expect(page.locator('meta[name^="twitter:"]')).toHaveCount(0);

    const jsonLdRaw = await page.locator('script[type="application/ld+json"]').textContent();
    expect(jsonLdRaw).toBeTruthy();
    const jsonLd = JSON.parse(jsonLdRaw!) as {
      "@graph": Array<{ "@type": string; name: string; alternateName: string[]; url?: string }>;
    };
    const webSite = jsonLd["@graph"].find((g) => g["@type"] === "WebSite");
    const webApp = jsonLd["@graph"].find((g) => g["@type"] === "WebApplication");
    expect(webSite?.name).toBe("スジミア");
    expect(webSite?.alternateName).toContain("Sujimia");
    expect(webSite?.url).toBe("https://sujimia.riyoddoo.com/");
    expect(webApp?.name).toBe("スジミア");
    expect(webApp?.alternateName).toContain("Sujimia");
    expect(webApp?.url).toBe("https://sujimia.riyoddoo.com/");
  });

  test("1単位ステッパー・信号カスタム速度・経由地指定・急曲線補正・運行整理完了", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");

    // ツールごとのコンテキスト設定表示・1単位ステッパー（線路3本・駅3番線・車庫5線・信号背面進入可）
    await expect(page.locator("#sel-select-filter")).toBeVisible();
    await expect(page.locator("#inp-build-tracks")).toBeHidden();
    await expect(page.locator("#inp-build-station-tracks")).toBeHidden();
    await expect(page.locator("#inp-build-depot-cap")).toBeHidden();
    await expect(page.locator("#chk-signal-back-entry")).toBeHidden();

    await page.getByRole("button", { name: "線路敷設" }).click();
    await expect(page.locator("#inp-build-tracks")).toBeVisible();
    await expect(page.locator("#sel-select-filter")).toBeHidden();
    await page.locator("#btn-tr-inc").click();
    await expect(page.locator("#inp-build-tracks")).toHaveValue("3");

    await page.getByRole("button", { name: "駅設置" }).click();
    await expect(page.locator("#inp-build-station-tracks")).toBeVisible();
    await page.locator("#btn-st-inc").click();
    await expect(page.locator("#inp-build-station-tracks")).toHaveValue("3");

    await page.getByRole("button", { name: "車庫設置" }).click();
    await expect(page.locator("#inp-build-depot-cap")).toBeVisible();
    await page.locator("#btn-dp-inc").click();
    await expect(page.locator("#inp-build-depot-cap")).toHaveValue("5");

    // 信号設置ツール切替（背面進入可チェックボックス表示）
    await page.getByRole("button", { name: "信号設置" }).click();
    await expect(page.locator("#chk-signal-back-entry")).toBeVisible();
    await expect(page.locator("#canvas-hint")).toContainText("信号設置");

    // 停止目標ツール切替
    await page.getByRole("button", { name: "停止目標" }).click();
    await expect(page.locator("#canvas-hint")).toContainText("停止目標");
    await page.getByRole("button", { name: "選択・編集" }).click();

    // 広域新規マップ生成
    await page.locator("#btn-new-map").click();
    await expect(page.getByTestId("status-banner")).toContainText("42.0×26.25km");

    // 配線・設備タブで急曲線警告→補正適用＋信号カスタム制限速度（55 km/h）
    await page.getByRole("tab", { name: "配線・設備" }).click();
    await page.locator("#btn-test-tight").click();
    await expect(page.locator("#btn-apply-correction")).toBeVisible();
    await page.locator("#btn-apply-correction").click();
    await expect(page.locator("#btn-apply-correction")).toHaveCount(0);

    await page.locator("#sig-spd-Y").fill("55");
    await page.locator("#btn-apply-signal").click();
    await expect(page.getByTestId("status-banner")).toContainText("Y=55km/h");

    // 時刻表・運用タブで駅別発時刻編集＆経由地追加
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    const depInput = page.locator('input[data-field="dep"]').first();
    await expect(depInput).toBeVisible();
    await depInput.fill("07:02:00");
    await depInput.dispatchEvent("change");
    await expect(page.getByTestId("status-banner")).toContainText("時刻・停車設定を更新");

    await page.locator("#btn-add-wp").click();
    await expect(page.getByTestId("status-banner")).toContainText("経由地");

    // 途中駅「以降自動」ボタンで以降の時刻と空きホームが自動補完されること
    const autoFillBtn = page.locator('button[data-autofill-from="1"]');
    if ((await autoFillBtn.count()) > 0) {
      await autoFillBtn.first().click();
      await expect(page.getByTestId("status-banner")).toContainText("以降");
    }

    // 26時間表記（深夜 24:30:00 発）の新規列車を追加できること
    await page.locator("#ct-dep").fill("24:30:00");
    await page.locator('#form-add-custom-train button[type="submit"]').click();
    await expect(page.getByTestId("status-banner")).toContainText("追加");

    // 選択対象フィルタ（線路以外含む）・項目別の文字情報表示切替（表示／選択時のみ。非表示プルダウンは廃止）・下部ペイン拡大の確認
    await expect(page.locator("#sel-label-mode")).toHaveCount(0);
    await page.locator("#sel-select-filter").selectOption("non-track");
    await expect(page.locator("#sel-select-filter")).toHaveValue("non-track");
    await page.locator("#sel-select-filter").selectOption("signal");
    await page.locator("#sel-select-filter").selectOption("all");

    // 駅名のみ「表示」を維持し、列車・信号・線路を「選択時」へ独立切替して戻せること
    await expect(page.locator("#btn-label-station")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#btn-label-station")).toHaveText("駅名:表示");
    for (const [sel, short] of [
      ["#btn-label-train", "列車"],
      ["#btn-label-signal", "信号"],
      ["#btn-label-track", "線路"],
    ] as const) {
      const btn = page.locator(sel);
      await btn.click();
      await expect(btn).toHaveAttribute("aria-pressed", "false");
      await expect(btn).toHaveText(`${short}:選択時`);
      await expect(page.locator("#btn-label-station")).toHaveAttribute("aria-pressed", "true");
      await btn.click();
      await expect(btn).toHaveAttribute("aria-pressed", "true");
      await expect(btn).toHaveText(`${short}:表示`);
    }
    await page.locator("#btn-expand-bottom").click();
    await expect(page.locator("#btn-expand-bottom")).toHaveText("標準");
    await page.locator("#btn-expand-bottom").click();
    await expect(page.locator("#btn-expand-bottom")).toHaveText("拡大");

    // 編成運用表（車両編成・割当）サブタブ確認
    await page.locator("#btn-subtab-duties").click();
    await expect(page.getByText("運用順序:")).toBeVisible();
    await expect(page.getByText("01運用").first()).toBeVisible();
    await page.locator("#btn-subtab-trains").click();

    // スジ図の支線対応切替（全線 / 本線 / 支線）確認
    await page.getByRole("tab", { name: "スジ図" }).click();
    await expect(page.locator("#diagram-svg")).toHaveAttribute("data-line-mode", "all");
    await page.locator('button[data-diagram-line="mainline"]').click();
    await expect(page.locator("#diagram-svg")).toHaveAttribute("data-line-mode", "mainline");
    await page.locator('button[data-diagram-line^="branch-"]').first().click();
    await expect(page.locator("#diagram-svg")).toHaveAttribute("data-line-mode", /^branch-/);
    await page.locator('button[data-diagram-line="all"]').click();

    // スジ図の時間帯プリセット切替（朝ラッシュ / 3-26時）確認
    await page.locator('button[data-diagram-time="am"]').click();
    await expect(page.locator('button[data-diagram-time="am"]')).toHaveClass(/active/);
    await page.locator('button[data-diagram-time="all"]').click();
    await expect(page.locator('button[data-diagram-time="all"]')).toHaveClass(/active/);

    // 運行再生で時計が進むこと
    const initialClock = await page.locator("#kpi-clock").textContent();
    await page.locator("#btn-play").click();
    await expect(page.locator("#kpi-clock")).not.toHaveText(initialClock ?? "07:00:00", {
      timeout: 5000,
    });
    await page.locator("#btn-play").click();

    // トラブル発生（非常停止ボタン）-> 3分間安全確認待機 -> 解除可能化 -> 安全確認解除 -> 全運休完了
    await page.locator("#sel-incident-type").selectOption("EMERGENCY_STOP");
    await page.locator("#btn-trigger-incident").click();
    await expect(page.getByText("【支障】非常停止ボタン（防護無線）")).toBeVisible();
    const clearIncBtn = page.locator("button[data-clear-inc]").first();
    await expect(clearIncBtn).toBeDisabled();
    await expect(clearIncBtn).toContainText("安全確認中");
    await page.locator("#sel-speed").selectOption("120");
    await page.locator("#btn-play").click();
    await expect(clearIncBtn).toBeEnabled({ timeout: 10000 });
    await expect(clearIncBtn).toContainText("安全確認・抑止解除");
    await page.locator("#btn-play").click();
    await clearIncBtn.click();
    await expect(page.getByText("【復旧】非常停止ボタン")).toBeVisible();

    const cancelButtons = page.getByRole("button", { name: "全運休" });
    while ((await cancelButtons.count()) > 0) {
      await cancelButtons.first().click();
    }
    await expect(page.getByTestId("phase2-complete-banner")).toBeVisible();
  });

  test(".tnet 出力と再読込・破損データ拒否と既存状態保持", async ({ page }) => {
    await page.goto("/");

    const downloadPromise = page.waitForEvent("download");
    await page.locator("#btn-export-tnet").click();
    const download = await downloadPromise;
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    const exportedBuffer = Buffer.concat(chunks);
    expect(exportedBuffer.subarray(0, 4).toString("ascii")).toBe("TNET");

    await page.getByRole("tab", { name: "配線・設備" }).click();
    const initialEdgeCount = await page.locator("#sel-edge option").count();
    await page.locator("#btn-clear-timetable").click();
    await expect(page.getByTestId("phase1-badge")).toContainText("ダイヤ編成中");

    await page.locator("#tnet-file-input").setInputFiles({
      name: "broken.tnet",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0x54, 0x4e, 0x45, 0x54, 99, 1, 0x00, 0x01]),
    });
    await expect(page.getByTestId("status-banner")).toContainText("インポート失敗");
    await expect(page.locator("#sel-edge option")).toHaveCount(initialEdgeCount);

    await page.locator("#tnet-file-input").setInputFiles({
      name: download.suggestedFilename() || "roundtrip.tnet",
      mimeType: "application/octet-stream",
      buffer: exportedBuffer,
    });
    await expect(page.getByTestId("status-banner")).toContainText(".tnet 読込完了");
  });

  test("時刻表・配線の入力状態保持・Undo復元・信号現示連動・到達経路図（接続診断）", async ({ page }) => {
    await page.goto("/");

    // 1) 時刻表・運用で入力した内容が別タブへ移動してもリセットされないこと & 不要入力（両数・出庫/入庫車庫）がないこと
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    await expect(page.locator("#ct-cars")).toHaveCount(0);
    await expect(page.locator("#ct-odepot")).toHaveCount(0);
    await expect(page.locator("#ct-rdepot")).toHaveCount(0);
    await page.locator("#ct-dep").fill("08:12:30");
    await page.locator("#inp-edit-tr-num").fill("999M");

    // 列車一覧・列車追加（上段・左右分割）と駅別発着時刻（下段・全幅）の空間配置確認
    const listBox = await page.locator("#section-train-list").boundingBox();
    const stopsBox = await page.locator("#section-train-stops").boundingBox();
    const trainTableBox = await page.locator('#section-train-list [data-scroll-key="train-list"]').boundingBox();
    const trainFormBox = await page.locator("#form-add-custom-train").boundingBox();
    expect(listBox && stopsBox && trainTableBox && trainFormBox).toBeTruthy();
    expect(stopsBox!.y).toBeGreaterThanOrEqual(listBox!.y + listBox!.height - 2);
    expect(trainFormBox!.x).toBeGreaterThanOrEqual(trainTableBox!.x + trainTableBox!.width - 2);

    // 種別・停車駅設定サブタブが動作すること
    await page.locator("#btn-subtab-classes").click();
    await expect(page.locator('button[data-preset-class="rapid"]')).toBeVisible();
    await expect(page.locator("[data-class-stop]").first()).toBeVisible();

    await page.locator("#btn-subtab-duties").click();
    await page.locator("#ts-new-duty").fill("77運用");
    await expect(page.locator("#sel-duty-home")).toBeVisible();
    // 編成一覧・編成追加（上段・左右分割）と運用順序（下段・全幅）の空間配置確認
    const dutyListBox = await page.locator("#section-duty-list").boundingBox();
    const dutyDetailBox = await page.locator("#section-duty-detail").boundingBox();
    const dutyTableBox = await page.locator('#section-duty-list [data-scroll-key="duty-list"]').boundingBox();
    const dutyFormBox = await page.locator("#form-add-trainset").boundingBox();
    expect(dutyListBox && dutyDetailBox && dutyTableBox && dutyFormBox).toBeTruthy();
    expect(dutyDetailBox!.y).toBeGreaterThanOrEqual(dutyListBox!.y + dutyListBox!.height - 2);
    expect(dutyFormBox!.x).toBeGreaterThanOrEqual(dutyTableBox!.x + dutyTableBox!.width - 2);

    await page.getByRole("tab", { name: "配線・設備" }).click();
    // 信号プリセット変更でチェックボックスが自動連動すること
    await page.locator("#sig-preset").selectOption("3-aspect");
    await expect(page.locator("#sig-en-YG")).not.toBeChecked();
    await page.locator("#sig-preset").selectOption("4-aspect");
    await expect(page.locator("#sig-en-YG")).toBeChecked();
    await expect(page.locator("#sig-en-YY")).not.toBeChecked();

    await page.getByRole("tab", { name: "スジ図" }).click();
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    await expect(page.locator("#ts-new-duty")).toHaveValue("77運用");
    await page.locator("#btn-subtab-trains").click();
    await expect(page.locator("#ct-dep")).toHaveValue("08:12:30");
    await expect(page.locator("#inp-edit-tr-num")).toHaveValue("999M");

    // 2) 到達経路図（接続診断）サブタブで SVG グラフと全駅マトリクスが描画され、駅クリックで出発地が切り替わること
    await page.locator("#btn-subtab-reach").click();
    await expect(page.locator("#reachability-svg")).toBeVisible();
    await expect(page.locator(".reach-matrix")).toBeVisible();
    const initialOrigin = await page.locator("#sel-reach-origin").inputValue();
    const altNode = page.locator(`#reachability-svg .reach-node:not([data-reach-group="${initialOrigin}"])`).first();
    await altNode.click();
    await expect(page.locator("#sel-reach-origin")).not.toHaveValue(initialOrigin);

    // 3) ダイヤ初期化 → 上部「元に戻す」で復元できること
    await page.getByRole("tab", { name: "配線・設備" }).click();
    await page.locator("#btn-clear-timetable").click();
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    await page.locator("#btn-subtab-trains").click();
    await expect(page.getByText("列車一覧（0本）")).toBeVisible();
    await page.locator("#btn-undo").click();
    await expect(page.getByText("列車一覧（0本）")).toHaveCount(0);
    await expect(page.getByTestId("status-banner")).toContainText("元に戻しました");
  });

  test("標準高さの時刻表・運用で列車追加ボタンへ到達可能＆運行再生中のスジ図スクロール位置維持", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/");

    // 1) 標準高さ（非拡大・上下分割）の「時刻表・運用」でスクロールして「列車を追加」ボタンが操作できること
    await page.locator("#btn-layout-vertical").click();
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    const addBtn = page.locator('#form-add-custom-train button[type="submit"]');
    await expect(addBtn).toBeVisible();
    await addBtn.scrollIntoViewIfNeeded();
    const initialTrainCount = await page.locator("[data-pick-train]").count();
    await addBtn.click();
    await expect(page.locator("[data-pick-train]")).toHaveCount(initialTrainCount + 1);

    // 2) 運行再生中にスジ図（#panel-diagram または .diagram-wrap）をスクロールしても上部に固定・リセットされないこと
    await page.getByRole("tab", { name: "スジ図" }).click();
    await page.locator("#btn-play").click();
    const scrollInfo = await page.evaluate(() => {
      const p = document.getElementById("panel-diagram")!;
      const w = p.querySelector<HTMLElement>(".diagram-wrap")!;
      const target = w.scrollHeight - w.clientHeight > 20 ? w : p;
      const maxScroll = target.scrollHeight - target.clientHeight;
      if (maxScroll > 20) {
        target.scrollTop = Math.min(120, maxScroll);
      }
      return {
        isWrap: target === w,
        maxScroll,
        setTop: target.scrollTop,
      };
    });
    expect(scrollInfo.maxScroll).toBeGreaterThan(20);
    await page.waitForTimeout(900);
    const afterTop = await page.evaluate((isWrap) => {
      const p = document.getElementById("panel-diagram")!;
      const target = isWrap ? p.querySelector<HTMLElement>(".diagram-wrap")! : p;
      return target.scrollTop;
    }, scrollInfo.isWrap);
    expect(afterTop).toBeGreaterThan(0);

    // 3) 運行整理タブでも再生中にスクロール位置が維持されること
    await page.getByRole("tab", { name: "運行整理" }).click();
    const dispInfo = await page.evaluate(() => {
      const p = document.getElementById("panel-dispatch")!;
      const maxScroll = p.scrollHeight - p.clientHeight;
      if (maxScroll > 20) p.scrollTop = Math.min(100, maxScroll);
      return { maxScroll, setTop: p.scrollTop };
    });
    if (dispInfo.maxScroll > 20) {
      await page.waitForTimeout(600);
      const dispAfter = await page.evaluate(() => document.getElementById("panel-dispatch")!.scrollTop);
      expect(dispAfter).toBeGreaterThan(0);
    }
    await page.locator("#btn-play").click();
  });

  test("駅名の非破壊変更・駅/車庫の一括削除と Undo 復元・信号種別編集", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: "配線・設備" }).click();

    // 1) 駅名変更（#btn-rename-group）
    const initialGroupCount = await page.locator("#ed-group option").count();
    await page.locator("#ed-group-name").fill("テスト中央駅");
    await page.locator("#btn-rename-group").click();
    await expect(page.getByTestId("status-banner")).toContainText("テスト中央駅");
    await expect(page.locator("#ed-group option:checked")).toContainText("テスト中央駅");

    // 2) 駅一括削除（#btn-del-group）→ Undo で完全復元
    await page.locator("#btn-del-group").click();
    await expect(page.getByTestId("status-banner")).toContainText("全体を削除しました");
    await expect(page.locator("#ed-group option")).toHaveCount(initialGroupCount - 1);
    await page.locator("#btn-undo").click();
    await expect(page.locator("#ed-group option")).toHaveCount(initialGroupCount);
  });

  test("左右/上下/1画面切替・ワークフロー切替・主副入替・ショートカット一覧・自動FPS＆設定永続化", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    // 既定は左右2分割
    const ws = page.locator("main.workspace");
    await expect(ws).toHaveClass(/layout-horizontal/);
    await expect(page.locator("#btn-layout-horizontal")).toHaveClass(/active/);

    // 1画面 / 上下 / 左右 切替
    await page.locator("#btn-layout-single").click();
    await expect(ws).toHaveClass(/layout-single/);
    await expect(page.locator("#bottom-pane")).toBeHidden();

    await page.locator("#btn-layout-vertical").click();
    await expect(ws).toHaveClass(/layout-vertical/);
    await expect(page.locator("#bottom-pane")).toBeVisible();

    await page.locator("#btn-layout-horizontal").click();
    await expect(ws).toHaveClass(/layout-horizontal/);

    // ワークフロー「ダイヤ」: 主ペイン=スジ図 / 副ペイン=時刻表・運用
    await page.locator("#btn-wf-timetable").click();
    await expect(page.locator("#primary-slot #panel-diagram")).toBeVisible();
    await expect(page.locator("#bottom-body #panel-timetable")).toBeVisible();

    // ⇄ 入替: 主ペイン=時刻表・運用 / 副ペイン=スジ図
    await page.locator("#btn-swap-panes").click();
    await expect(page.locator("#primary-slot #panel-timetable")).toBeVisible();
    await expect(page.locator("#bottom-body #panel-diagram")).toBeVisible();

    // ショートカット一覧モーダル（ボタン＆Esc）
    await page.locator("#btn-shortcuts").click();
    await expect(page.locator("#shortcuts-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#shortcuts-modal")).toBeHidden();

    // FPS ボタン巡回（自動 -> 60fps -> 30fps）
    const fpsBtn = page.locator("#btn-fps");
    await expect(fpsBtn).toContainText("自動:");
    await fpsBtn.click();
    await expect(fpsBtn).toHaveText("60fps");
    await fpsBtn.click();
    await expect(fpsBtn).toHaveText("30fps");

    // リロード後も layout / primaryView / secondaryView / fpsMode が復元されること
    await page.reload();
    await expect(page.locator("main.workspace")).toHaveClass(/layout-horizontal/);
    await expect(page.locator("#primary-slot #panel-timetable")).toBeVisible();
    await expect(page.locator("#bottom-body #panel-diagram")).toBeVisible();
    await expect(page.locator("#btn-fps")).toHaveText("30fps");
  });

  test("Phase 3: パターンダイヤ・一括操作・テンキー連続入力・余裕列・駅時刻表CSV・箱ダイヤ", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // ワークフロー「ダイヤ」で主=スジ図 / 副=時刻表・運用
    await page.locator("#btn-wf-timetable").click();
    await expect(page.locator("#primary-slot #panel-diagram")).toBeVisible();
    await expect(page.locator("#bottom-body #panel-timetable")).toBeVisible();

    // 1) パターンダイヤ: プレビュー → スジ図にプレビュー層表示 → 一括展開 → グループ削除 → Undo復元
    await page.locator("#btn-subtab-pattern").click();
    await page.locator("#pat-id").fill("pat-e2e");
    await page.locator("#pat-name").fill("E2E日中");
    await page.locator("#pat-first").fill("11:00");
    await page.locator("#pat-last").fill("11:20");
    await page.locator("#pat-headway").fill("10");
    await page.locator("#btn-pat-preview").click();
    await expect(page.locator("#diagram-preview-layer")).toBeAttached();
    await page.locator("#btn-pat-apply").click();
    await expect(page.getByTestId("status-banner")).toContainText("E2E日中");
    await expect(page.locator('button[data-pat-del="pat-e2e"]')).toBeVisible();
    await page.locator('button[data-pat-del="pat-e2e"]').click();
    await expect(page.getByTestId("status-banner")).toContainText("削除");
    await page.locator("#btn-undo").click();
    await expect(page.locator('button[data-pat-del="pat-e2e"]')).toBeVisible();

    // 2) 列車ダイヤ: 複数選択 → 一括シフト → 間隔複製、テンキー入力+Enter移動、余裕列確認
    await page.locator("#btn-subtab-trains").click();
    await expect(page.locator("#section-train-stops th", { hasText: "余裕" })).toBeVisible();
    await expect(page.locator("#section-train-stops th", { hasText: "待避" })).toHaveCount(0);
    const initialCount = await page.locator("[data-pick-train]").count();
    await page.locator("[data-batch-check]").first().check();
    await expect(page.locator("#btn-batch-shift-plus")).toBeVisible();
    await page.locator("#btn-batch-shift-plus").click();
    await expect(page.getByTestId("status-banner")).toContainText("シフト");
    await page.locator("#inp-batch-dup-cnt").fill("1");
    await page.locator("#btn-batch-dup").click();
    await expect(page.locator("[data-pick-train]")).toHaveCount(initialCount + 1);

    const firstDep = page.locator('input[data-field="dep"]').first();
    await firstDep.fill("0735");
    await firstDep.press("Enter");
    await expect(page.getByTestId("status-banner")).toContainText("時刻・停車設定を更新");

    // 3) 箱ダイヤサブタブ表示確認
    await page.locator("#btn-subtab-box-duty").click();
    await expect(page.locator("#box-duty-svg")).toBeVisible();

    // 4) 駅時刻表サブタブ表示・CSV 出力確認
    await page.locator("#btn-subtab-station-tt").click();
    await expect(page.locator(".printable-station-tt")).toBeVisible();
    const dlPromise = page.waitForEvent("download");
    await page.locator("#btn-stt-csv").click();
    const dl = await dlPromise;
    expect(dl.suggestedFilename()).toContain(".csv");
  });

  test("Phase 4–6: マップ設定・需要編集・別窓ボタン・運行整理拡張・評価レポート・OuDia出力", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 1) 別窓ボタン表示＆開閉・再表示確認（Phase 4 + v1.4.0 Popout復帰修正）
    await expect(page.locator("#btn-popout-primary")).toBeVisible();
    await expect(page.locator("#btn-popout-secondary")).toBeVisible();
    const popupPromise = page.waitForEvent("popup");
    await page.locator("#btn-popout-secondary").click();
    const popup = await popupPromise;
    await popup.close();
    // 閉じた後に親側へパネルが復帰し、再度開けること
    await expect(page.locator("#bottom-body")).not.toContainText("別ウィンドウで表示中");
    const popup2Promise = page.waitForEvent("popup");
    await page.locator("#btn-popout-secondary").click();
    const popup2 = await popup2Promise;
    await popup2.close();
    await expect(page.locator("#bottom-body")).not.toContainText("別ウィンドウで表示中");

    // 2) マップ設定モーダル: プリセットが整数値になりバリデーションエラーなく送信できること & 白紙生成・需要編集（Phase 5 + v1.5.0）
    await page.locator("#btn-map-setup").click();
    await expect(page.locator("#map-setup-modal")).toBeVisible();
    await page.locator("#ms-size-preset").selectOption("100x62");
    await expect(page.locator("#ms-width-km")).toHaveValue("100");
    await expect(page.locator("#ms-height-km")).toHaveValue("62");
    await page.locator("#ms-size-preset").selectOption("42x26");
    await expect(page.locator("#ms-height-km")).toHaveValue("26");
    await page.locator("#ms-mode").selectOption("blank");
    await page.locator("#ms-stations").selectOption("0");
    await page.locator("#ms-timetable").selectOption("none");
    await page.locator('#form-map-setup button[type="submit"]').click();
    await expect(page.locator("#map-setup-modal")).toBeHidden();
    await expect(page.getByTestId("status-banner")).toContainText("新規マップ");
    await page.locator('button[data-tool="edit-demand"]').click();
    await expect(page.locator("#sel-demand-edit-mode")).toBeVisible();

    // 元に戻して通常路線に戻す
    await page.locator("#btn-undo").click();

    // 3) 運行整理拡張: 時刻ジャンプ / スナップショット巻戻し / 評価レポート / 乗務員運用トグル（Phase 6）
    await page.getByRole("tab", { name: "運行整理" }).click();
    await expect(page.locator("#inp-jump-time")).toBeVisible();
    await expect(page.locator("#chk-crew-mode")).not.toBeChecked();
    await page.locator("#chk-crew-mode").check();
    await expect(page.getByText(/乗務員運用[:：]|乗務員運用警告/)).toBeVisible();

    await page.locator("#inp-jump-time").fill("07:10");
    await page.locator("#btn-jump-time").click();
    await expect(page.locator("#kpi-clock")).toContainText("07:10");
    await expect(page.locator("#btn-rewind-snapshot")).toBeEnabled();

    await page.locator("#btn-op-report").click();
    await expect(page.locator("#report-modal")).toBeVisible();
    await expect(page.locator("#report-modal-body")).toContainText("定時率");
    await page.locator("#btn-close-report").click();
    await expect(page.locator("#report-modal")).toBeHidden();

    // 4) OuDia (.oud) 出力ダウンロード確認
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    const oudPromise = page.waitForEvent("download");
    await page.locator("#btn-export-oud").click();
    const oudDl = await oudPromise;
    expect(oudDl.suggestedFilename()).toContain(".oud");
  });

  test("v1.6.0: 先駅抑止・折返し運用割当UI・手動特殊運転UI・運行整理操作後のスクロール維持", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 運行整理タブへ切替し 07:10 へ早送り
    await page.getByRole("tab", { name: "運行整理" }).click();
    await page.locator("#inp-jump-time").fill("07:10");
    await page.locator("#btn-jump-time").click();
    await expect(page.locator("#dispatch-detail-card")).toBeVisible();

    // 1) 先駅抑止予約・折返し割当モード切替・手動特殊運転UIが操作できること
    await expect(page.locator("#sel-dispatch-hold-stop")).toBeVisible();
    await expect(page.locator("#btn-dispatch-hold-at-station")).toBeVisible();
    await page.locator("#sel-dispatch-tb-mode").selectOption("takeover");
    await expect(page.locator("#sel-dispatch-tb-takeover")).toBeVisible();
    await page.locator("#sel-dispatch-tb-mode").selectOption("create_new");
    await expect(page.locator("#sel-dispatch-tb-dest")).toBeVisible();
    await expect(page.locator("#inp-dispatch-tb-dep")).toBeVisible();
    await expect(page.locator("#btn-dispatch-manual-mode")).toBeVisible();
    await expect(page.locator("#btn-dispatch-manual-reverse")).toBeVisible();
    await expect(page.locator("#btn-dispatch-signal-override")).toBeVisible();

    // 2) 運行整理テーブルを下にスクロールした状態で抑止ボタンを押してもトップ（scrollTop=0）へ戻らないこと
    const holdBtn = page.locator('.dispatch-table-wrap button[data-dispatch="toggle-hold"]').nth(10);
    await holdBtn.scrollIntoViewIfNeeded();
    const scrollBefore = await page.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>(".dispatch-table-wrap");
      return wrap ? wrap.scrollTop : 0;
    });
    expect(scrollBefore).toBeGreaterThan(40);

    await holdBtn.click();
    await page.waitForTimeout(120);

    const scrollAfter = await page.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>(".dispatch-table-wrap");
      return wrap ? wrap.scrollTop : -1;
    });
    expect(scrollAfter).toBeGreaterThanOrEqual(scrollBefore - 20);
  });

  test("v1.7.0: 4ブロック指令パネル・手動進路/無閉塞ガードレール・トップバー手動件数と一括解除", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 初期状態でトップバーに手動件数ボタン（手動: 0本）が表示されること
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("手動: 0本");

    // 運行整理タブへ切替
    await page.getByRole("tab", { name: "運行整理" }).click();
    await expect(page.locator("#dispatch-detail-card")).toBeVisible();

    // 4ブロック構成が全て表示されること
    await expect(page.locator('[data-dispatch-block="depart-stop"]')).toBeVisible();
    await expect(page.locator('[data-dispatch-block="stop-pass"]')).toBeVisible();
    await expect(page.locator('[data-dispatch-block="manual-mode"]')).toBeVisible();
    await expect(page.locator('[data-dispatch-block="schedule-ops"]')).toBeVisible();

    // Block 1: 延発 +3分ボタンが動作すること
    await page.locator('button[data-detail-delay="180"]').click();
    await expect(page.getByTestId("status-banner")).toContainText("+3分");

    // Block 2: 臨時通過 / 臨時停車ボタンが表示されていること
    await expect(page.locator("#sel-dispatch-stop-mod")).toBeVisible();
    await expect(page.locator("#btn-dispatch-extra-stop")).toBeVisible();
    await expect(page.locator("#btn-dispatch-skip-stop")).toBeVisible();

    // Block 3: 手動進路へ切替 → トップバー件数と集約バーが更新されること
    await page.locator("#btn-mode-manual-route").click();
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("手動: 1本");
    await expect(page.locator("#dispatch-manual-summary")).toContainText("手動制御中 1本");

    // Block 3: 無閉塞クリック → 段階的ガードレール確認パネルが表示されること
    await page.locator("#btn-mode-non-block").click();
    await expect(page.locator("#dispatch-nonblock-confirm")).toBeVisible();
    await expect(page.locator("#dispatch-nonblock-confirm")).toContainText("閉塞信号無視・衝突リスクあり");

    // 初期状態は停車中（0 km/h）のため実行ボタンが有効 → 無閉塞へ切替
    await expect(page.locator("#btn-confirm-nonblock")).toBeEnabled();
    await page.locator("#btn-confirm-nonblock").click();
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("無閉塞 1");

    // 集約バー「無閉塞のみ一括解除」で解除されること
    await page.locator("#btn-clear-all-nonblock").click();
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("手動: 0本");

    // 再度手動進路にして「全自動復帰」で全解除されること
    await page.locator("#btn-mode-manual-route").click();
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("手動: 1本");
    await page.locator("#btn-revert-all-manual").click();
    await expect(page.locator("#btn-topbar-manual-count")).toContainText("手動: 0本");
  });

  test("v1.8.0: 選択・編集「線路以外」で路線編集を完全ロックし解除できる", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 選択フィルタを「線路以外（路線編集ロック）」へ切替
    await page.locator("#sel-select-filter").selectOption("non-track");

    // 配線・設備タブを開くとロックバナーが表示され、線路編集操作が無効化されていること
    await page.getByRole("tab", { name: "配線・設備" }).click();
    await expect(page.locator("#track-edit-lock-banner")).toBeVisible();
    await expect(page.locator("#btn-auto-track")).toBeDisabled();
    await expect(page.locator("#btn-apply-edge")).toBeDisabled();

    // キャンバス上をドラッグしてもノード移動や Undo 履歴の追加（路線形状変更）が一切起きないこと
    const canvas = page.locator("#track-canvas");
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width * 0.5, box!.y + box!.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.5 + 80, box!.y + box!.height * 0.5 + 40, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator("#btn-undo")).toBeDisabled();

    // 「ロック解除」ボタンで対象: すべてに戻り編集可能になること
    await page.locator("#btn-unlock-track-edit").click();
    await expect(page.locator("#sel-select-filter")).toHaveValue("all");
    await expect(page.locator("#track-edit-lock-banner")).toHaveCount(0);
    await expect(page.locator("#btn-apply-edge")).toBeEnabled();
  });

  test("v1.8.0: スジ図スナップ・Before/After比較＆差し戻し・パターン間引き・箱ダイヤ集約", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 1) スジ図ツールバー: スナップ切替・待避候補・勾配警告トグル・プレビュー層常駐
    await expect(page.locator("#sel-diagram-snap")).toBeVisible();
    await page.locator("#sel-diagram-snap").selectOption("physics");
    await expect(page.locator("#sel-diagram-snap")).toHaveValue("physics");
    await expect(page.locator("#chk-diagram-overtakes")).toBeChecked();
    await expect(page.locator("#chk-diagram-margin-alerts")).toBeChecked();
    await expect(page.locator("#diagram-preview-layer")).toHaveCount(1);

    // 2) 時刻表・運用: Before/After 基準案保存・以降自動オプション表示
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    await expect(page.locator("#tt-compare-bar")).toBeVisible();
    await expect(page.locator("#sel-autofill-plat-policy")).toBeVisible();
    await expect(page.locator("#chk-autofill-preserve")).toBeChecked();

    await page.locator("#btn-tt-save-baseline").click();
    await expect(page.locator("#tt-compare-bar")).toContainText("比較中");
    await expect(page.locator("#btn-tt-rollback-baseline")).toBeVisible();

    // 3) パターンダイヤ展開 → 2本に1本間引き → 比較バーに差分が出る → 基準案へ差し戻し
    await page.locator("#btn-subtab-pattern").click();
    await page.locator("#btn-pat-apply").click();
    await expect(page.locator("#tt-compare-bar")).toContainText("+");
    await expect(page.locator('[data-pat-thin="pat-day-local"]')).toBeVisible();
    await page.locator('[data-pat-thin="pat-day-local"]').click();
    await expect(page.getByTestId("status-banner")).toContainText("間引きしました");

    // 基準案へ差し戻すと差分が ±0 に戻る
    await page.locator("#btn-tt-rollback-baseline").click();
    await expect(page.locator("#tt-compare-bar")).toContainText("(±0)");

    // 4) 箱ダイヤ集約サマリー（必要編成数・出庫/入庫欠損表示）
    await page.locator("#btn-subtab-box-duty").click();
    await expect(page.locator("#box-duty-fleet-summary")).toBeVisible();
    await expect(page.locator("#box-duty-fleet-summary")).toContainText("必要編成数(ピーク)");
  });

  test("モバイル画面（390x844）で運行整理・配線タブが横崩れせず操作できる", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "運行整理" }).click();
    await expect(page.locator("#btn-trigger-incident")).toBeVisible();

    await page.getByRole("button", { name: "配線" }).click();
    await expect(page.locator(".desktop-rec-note")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
  });

  test("v1.9.1: 手動分岐の通過順・左右表記・横崩れ防止と2面3線2番線折返し候補", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    await page.getByRole("tab", { name: "運行整理" }).click();
    await page.locator("#inp-jump-time").fill("07:10");
    await page.locator("#btn-jump-time").click();
    await expect(page.locator("#dispatch-detail-card")).toBeVisible();

    // 走行中の営業列車を選択する
    const runningValue = await page.evaluate(() => {
      const sel = document.querySelector<HTMLSelectElement>("#sel-dispatch-train");
      if (!sel) return "";
      const opt = Array.from(sel.options).find(
        (o) => o.textContent?.includes("（走行）") && !o.textContent?.includes("回送"),
      );
      return opt?.value ?? "";
    });
    expect(runningValue).not.toBe("");
    await page.locator("#sel-dispatch-train").selectOption(runningValue);

    // 1) 前方分岐器が通過順・左右/直進表記で表示され、英字エッジIDが出ず横はみ出しもないこと
    const swSelects = page.locator("select[data-manual-switch-node]");
    const swCount = await swSelects.count();
    expect(swCount).toBeGreaterThan(0);
    const optTexts = await swSelects.first().locator("option").allTextContents();
    expect(optTexts.length).toBeGreaterThanOrEqual(3); // 自動 + 2方向以上
    const branchOpts = optTexts.slice(1);
    for (const txt of branchOpts) {
      expect(txt).toMatch(/^(直進|左へ|右へ|左外|右外): /);
      expect(txt).not.toMatch(/\((?:e-|st-)/);
    }
    const cardOverflow = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>("#dispatch-detail-card");
      if (!card) return false;
      return card.scrollWidth > card.clientWidth + 2;
    });
    expect(cardOverflow).toBe(false);

    // 2) 折返し候補に物理折返し可能な番線（2面3線の2番線または終着/シーサス）が表示されること
    const tbOpts = await page.locator("#sel-dispatch-tb-stop option").allTextContents();
    expect(tbOpts.length).toBeGreaterThan(0);
    expect(tbOpts.some((t) => t.includes("番線"))).toBe(true);
  });

  test("v1.10.0: スジ図左駅名固定・待機/留置編成の選択と手動起動＆客扱い・操作時スクロール維持", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto("/");

    // 1) スジ図で右へスクロールしても左の駅名軸 (#diagram-axis-svg) が左端に固定表示され続けること
    await page.getByRole("tab", { name: "スジ図" }).click();
    await expect(page.locator("#diagram-axis-svg")).toBeVisible();
    const axisCheck = await page.evaluate(() => {
      const wrap = document.querySelector<HTMLElement>(".diagram-wrap")!;
      const axis = document.getElementById("diagram-axis-svg")!;
      const wrapBefore = wrap.getBoundingClientRect();
      const axisBefore = axis.getBoundingClientRect();
      wrap.scrollLeft = 600;
      const axisAfter = axis.getBoundingClientRect();
      return {
        scrolledLeft: wrap.scrollLeft,
        beforeDelta: Math.abs(axisBefore.left - wrapBefore.left),
        afterDelta: Math.abs(axisAfter.left - wrapBefore.left),
      };
    });
    expect(axisCheck.scrolledLeft).toBeGreaterThan(200);
    expect(axisCheck.afterDelta).toBeLessThanOrEqual(axisCheck.beforeDelta + 3);

    // 2) 運行整理で待機・留置編成を選択でき、手動運転で起動→自動停車/客扱い/運用割当UIが表示されること
    await page.getByRole("tab", { name: "運行整理" }).click();
    const parkedBtn = page.locator("[data-pick-parked]").first();
    await expect(parkedBtn).toBeVisible();
    await parkedBtn.click();
    await expect(page.locator("#btn-parked-start-manual")).toBeVisible();
    await expect(page.locator("#btn-parked-assign-duty")).toBeVisible();

    await page.locator("#btn-parked-start-manual").click();
    await expect(page.locator("#chk-manual-auto-dock")).toBeVisible();
    await expect(page.locator("#btn-manual-park-train")).toBeVisible();
    await expect(page.locator("#btn-dispatch-assign-duty")).toBeVisible();

    // 3) 時刻表の列車一覧でスクロール後に列車を選択してもスクロール位置がリセットされないこと
    await page.getByRole("tab", { name: "時刻表・運用" }).click();
    const scrollResult = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[data-scroll-key="train-list"]')!;
      const maxS = box.scrollHeight - box.clientHeight;
      if (maxS <= 30) return { maxS, before: 0 };
      box.scrollTop = Math.min(180, maxS);
      return { maxS, before: box.scrollTop };
    });
    if (scrollResult.maxS > 30) {
      const pickRows = page.locator("[data-pick-train]");
      await pickRows.nth(Math.min(5, (await pickRows.count()) - 1)).click();
      await page.waitForTimeout(150);
      const afterTop = await page.evaluate(
        () => document.querySelector<HTMLElement>('[data-scroll-key="train-list"]')!.scrollTop,
      );
      expect(afterTop).toBeGreaterThan(20);
    }
  });
});
