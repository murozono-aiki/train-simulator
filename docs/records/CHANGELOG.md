# 変更履歴・設計決定記録 (CHANGELOG & ADR)

本ドキュメントは、プロジェクトの変更履歴と、その変更に至った設計判断（Architecture Decision Records: ADR）を記録します。
フォーマットは [Keep a Changelog](https://keepachangelog.com/ja/1.0.0/) をベースに、ADR セクションを付加しています。

> [!NOTE]
> バージョニング方針: `[Unreleased]` セクションは設けず、作業・PR 単位で具体的な SemVer（`[x.y.z] - YYYY-MM-DD`）を直接記載し、`package.json` の `version` と同期します。

---

## [1.10.1] - 2027-01-02

### 変更内容
- **途中主要駅の片渡り線（線路が長く続く側）＋折返し停止目標の自動配置と、停止目標経由の折返し候補対応**:
  - `src/core/autogenTrack.ts`: 両端ターミナルは従来どおり両渡りシーサスクロッシングを維持しつつ、途中主要駅（標準8駅の `st-3` 東側・`st-5` 西側、大都市圏マップの4〜5番線途中駅）は **線路が長く続く側** へ片渡り線（`kind: "single"`）を配置するよう変更。反対方向からの折返しにも対応できるよう、渡り線外側の本線手前（最大 360m 引上げ余長）に双方向フリーな **停止位置目標（`stop_marker` / `〇〇折返停目`）** を自動設置し、閉塞・場内信号は停止目標より外側のみに配置。
  - `src/core/simSwitchAdvisor.ts`: `getTrainTurnbackStopCandidates` を拡張し、直接折返しができない駅であっても、近傍の停止位置目標（自動生成・手動設置ともに対応）へ到着方向そのまま引き上げて反転し、片渡り線・信号条件を満たしながら元来た方面へ戻れる場合は `stopMarkerNodeId` 付き候補（`停目折返`）として提示するよう対応。
  - `src/core/simRouting.ts`・`src/core/simTurnback.ts`（`simDispatch.ts` から責務分離）・`src/core/simDispatch.ts`・`src/core/simulation.ts`: `SHORT_TURN`・`getTurnbackTakeoverCandidates`・`getTurnbackDestinationCandidates`・`applyTurnbackAssignment`・終着時位置記録（`arrivedPlatformEdgeId`）を `stop_marker` 折返しに対応させ、`dispatchCommandCard.ts`・`dispatchView.ts` から停止目標経由の山切り・既存運用引継・新規折返し列車作成をシームレスに実行可能化。
- **2面3線（2番線）折返し＋既存運用引継（未来発車）時の信号誤現示・編成消滅（ワープ）不具合の根本修正**:
  - `src/core/control.ts` (`computeSignalAspects`): 複数番線へ分岐する場内信号（`2場` 等）で、前方 2,500m 以内の後続列車全員の予定経路を合算していた不具合を修正（最接近の先頭列車1本のみの予定経路で判定）。2番線入線待ちの先頭列車がいる状態で後続の1番線行き列車により場内信号が誤って青になり、先頭列車が逆向き出発信号（`出2W`）手前へ誤進入してしまう問題を解消。
  - `src/core/types.ts`・`src/core/simParkedOps.ts`・`src/core/simTurnback.ts`・`src/core/simDispatch.ts`・`src/core/simHelpers.ts`: 運用振替・山切り時に切り離された旧次運用チェーンを `detachDownstreamScheduledChain` で一括切り離し（`trainsetId = undefined`・`awaitingTrainset = true`・`heldByUser = true`）、`RELEASE_HOLD` による無編成解除を禁止。さらに `takeover` 時は下流運用チェーンへ編成ID・運用番号・両数を `propagateTrainsetDownstreamChain` で整合伝播。
  - `src/core/simulation.ts`: `scheduled` 列車の発車判定に厳格な物理編成保存ガード（`heldByUser` / `faulted` / `awaitingTrainset` の出庫禁止、同一 `trainsetId` が他列車で稼働中のワープ防止待機、発車成立時の同一サブステップ内 `controlEvalCtx`・`signalDirty` 即時更新）を追加し、旧次運用の幽霊出庫による待機編成の消滅（ワープ）と占有空白を根絶。

### 設計決定 (ADR)

#### ADR-037: 途中駅の片渡り線＋停止目標折返し構造と、編成所有権・場内信号フィルタの厳格化
- **背景**:
  - 従来の自動生成は途中駅へ両渡りシーサスを短い側（例: `st-5` 東側）に配置していたため折返し運用に使いづらく、また停止目標を使った反対方向折返しが運行整理の候補に表示されなかった。
  - さらに、2面3線（`st-6` 2番線）で山切り＋未来発車の既存運用を引継いだ際、①切り離された旧次列車が `trainsetId` を保持したまま `heldByUser` 状態で定刻に線路上へ幽霊出庫してしまい、2番線待機中の編成が別地点へ奪われて消滅（ワープ）する不具合、②場内信号が後続列車の別番線進路を合算して青現示となり待機列車がスロートへ誤進入する不具合が複合発生していた。
- **決定**:
  - 途中駅は現実の鉄道配線に倣い「線路が長く続く側への片渡り線＋反対方向用の停止目標（双方向フリー引上げ区間）」へ統一し、自動生成・手動設置を問わず物理グラフ到達性ベースで停止目標折返し候補を自動検出する。
  - 編成の物理保存則（同一 `trainsetId` は同時に高々1本の稼働列車または1箇所の留置のみに存在、`awaitingTrainset` 列車は編成再割当まで絶対に出庫不可）を `simParkedOps.ts`・`simTurnback.ts`・`simulation.ts` の全経路で強制し、場内信号の進路フィルタは最接近列車1本に限定する。
- **影響・利点**:
  - 途中駅での折返し運転が上下両方向で実用的かつ直感的に行えるようになり、既存運用引継・山切り・場内信号制御におけるワープおよび誤進入を構造的に防止できる。また `applyTurnbackAssignment` を `src/core/simTurnback.ts` へ分離したことで `simDispatch.ts` の保守性も向上した。

---

## [1.10.0] - 2027-01-02

### 変更内容
- **トラブル発生・遅延連鎖時のパフォーマンス最適化（空間索引＋優先度付き段階計算）**:
  - `src/core/control.ts` にサブステップ共有の空間・支障索引 `buildControlEvalContext` を追加し、`evaluateControlAuthority` 内の全列車多重走査（$O(T_{\text{active}} \times T_{\text{all}} \times K)$）をエッジ別・番線別の $O(1)$ 参照へ置換。
  - `src/core/simulation.ts` にて追抜き待ち照合 `findPendingScheduledOvertaker` の駅グループ遅延索引化、完全停止・状態不変サブステップでの `computeSignalAspects` 再利用、支障継続中の不要な全列車 KPI 再集計スキップを実装（1秒×600回と10分一括の完全一致を維持）。
  - `src/core/simSwitchAdvisor.ts` の駅グループ・ノード・エッジ辞書をグラフ単位の `WeakMap` へキャッシュし、運行整理一覧描画コストを削減。
  - `src/client/controllers/framePriorityScheduler.ts`（新規）を導入し、再生ループを **優先度 1（毎フレーム: 物理更新・マップ・時刻線）→ 優先度 2（運行整理セル更新）→ 優先度 3（スジ図動的層）** へフレーム分散・負荷適応スケジュール化。`src/client/canvas/diagramSvg.ts` の幾何コンテキスト `WeakMap` キャッシュおよび予測スジの時間窓早期カリング・差分ハッシュスキップと合わせ、支障発生時のフレーム落ちを大幅に軽減。
- **未割当・折返し待機・車庫留置編成の選択と、手動運転での駅客扱い・運用割当対応**:
  - `src/core/simParkedOps.ts`（新規）および `src/client/views/dispatchParkedCard.ts`（新規）を追加し、列車番号が割り当てられていない編成（折返しホーム待機・車庫留置・未割当予備編成）をマップクリックおよび `運行整理`（待機・留置編成ストリップ／対象セレクト）から選択可能化。
  - 選択した待機・留置編成を物理位置のままワープなしで手動運転起動（`START_MANUAL_FOR_PARKED_TRAINSET`）または直接の運用割当（`ASSIGN_PARKED_TRAINSET_DUTY`: 既存引継／新規臨時・回送作成）を実行可能化。
  - 手動運転中に駅ホームへ進入した際の **「次駅ホーム自動停車」**（`TOGGLE_MANUAL_AUTO_DOCK`）、停車中ホームでの **「駅で客扱い（ドア開・乗降・乗車率/実績反映・ドア閉安全インターロック・自動閉扉）」**（`MANUAL_PASSENGER_SERVICE`）、手動停車駅／車庫からの **「現在駅から運用を割当」**（前進・退行・無番号編成すべて対応）、および **「留置へ戻す」**（`PARK_MANUAL_TRAIN`）を実装。
- **スジ図左端の駅名・キロ程軸の固定表示（Sticky Axis）**:
  - `src/client/canvas/diagramSvg.ts` に `#diagram-svg` と同一 Y 座標系・高さを共有する `renderDiagramStickyAxisSvg` を追加し、`src/client/views/diagramView.ts`・`src/client/styles/main.css` で `.diagram-axis-sticky`（`position: sticky; left: 0`）をオーバーレイ配置。右へ横スクロールしても駅名・キロ程・分岐見出しが常時左端に固定表示されるよう改善。
- **マップ信号機のズームアウト時縮小と列車名称の前面レイヤー化**:
  - `src/client/canvas/mapCanvas.ts` に `computeSignalDrawMetrics` を実装。拡大時は従来通りの固定サイズ（`scale = 1.0`）を維持しつつ、縮小時は複線間隔（`TRACK_SPACING_M * zoom`）に応じて信号半径・ハロー・矢印を滑らかに縮小し、平行線路と重ならないよう調整。
  - `drawTrainLabelsOverlay` を `drawSignalsOverlay` の後に分離描画し、列車名称・選択留置編成ラベル・手動前方在線警告が常に信号機の上に重なって視認できるよう改善。
- **各種操作時のスクロール位置リセット解消**:
  - `src/client/main.ts` の `syncWorkspaceLayout()` で既に同一スロットへマウント済みのパネルへ `appendChild` を再実行してスクロール量を毎回リセットしていた根本原因を解消（移動時のみ実行＋前後スナップショット復元）。
  - `src/client/controllers/panelDomHelpers.ts` にパネル単位の永続スクロールストア（`WeakMap`）を導入し、大量列車時の「読み込み中…」プレースホルダー、チャンク描画（`train-list`）、および全サブタブ（`box-duty-unassigned` / `pattern-group-list` / `station-tt-wrap` / `reach-matrix-wrap` / `reach-svg-wrap` 等）を跨いでもスクロール位置を保持するよう統一。`applyAction` 時のスジ図更新も `refreshDiagramSvgOnly()` へ軽量化。

### 設計決定 (ADR)

#### ADR-036: 空間索引＋優先度付きフレーム分散による支障時最適化、待機編成の一次対象化、および DOM 永続スクロール保持
- **背景**:
  - 支障発生・遅延連鎖時に複数列車が同時在線・停車すると、`evaluateControlAuthority` の $O(T^2)$ 走査・追抜き待ち全走査・同一フレームでの運行整理再構築＋スジ図予測線再描画が重なり動作が重くなっていた。
  - また、折返し待機・車庫留置・無番号編成は `TrainRuntimeState` に紐付かないため運行整理から選択・手動出庫できず、手動運転時の駅客扱い・運用割当導線も不足していた。さらに `syncWorkspaceLayout()` の無条件 `appendChild` や「読み込み中…」プレースホルダー上書きにより、操作のたびに各パネルのスクロール位置が先頭へ戻る問題があった。
- **決定**:
  - 物理シミュレーションは 1 秒刻みの決定論・安全不変条件を維持したままサブステップ共有の空間索引・遅延駅索引・不変信号キャッシュで高速化し、UI 側は `FramePriorityScheduler` で Tier 1/2/3 を別フレームへ段階分散する。
  - 待機・留置編成は `ParkedTrainset` を単一ソースのまま `simParkedOps.ts` / `dispatchParkedCard.ts` で直接選択・手動起動・運用割当可能とし、手動運転中の客扱い（ドアインターロック付き）も `TrainRuntimeState` 上で一貫管理する。
  - DOM 再配置は親一致チェックで無用なデタッチを排除し、スクロール位置は `WeakMap` 永続ストアでプレースホルダーやチャンク描画を跨いで復元する。
- **影響・利点**:
  - トラブル発生時でも操作応答性と描画滑らかさが維持され、無番号・待機編成を含む柔軟な運行整理、横スクロール時のスジ図判読性、縮小マップでの信号・列車視認性、スクロール維持 UX が一貫して向上する。

---

## [1.9.1] - 2027-01-02

### 変更内容
- **手動運転における分岐器・信号機の通過順表示・左右表記・レイアウト崩れ修正**:
  - `src/core/simSwitchAdvisor.ts`（新規）を追加し、選択列車が現在の進路で前方に通過する対向分岐器を通過順・前方距離付きで抽出する `getUpcomingSwitchesForTrain` と、前方信号機を通過順で抽出する `getUpcomingSignalsForTrain` を実装。
  - 各分岐選択肢は進行方向ベクトルと分岐先サンプル点の符号付き外積から `直進` / `左へ` / `右へ`（同側複数は `左外` / `右外`）を算出し、分岐先を前方へ探索した日本語方面名（例: `右へ: 港北 2番線`、`左へ: 渡り→中央方面`）で表示。自動生成の英字エッジ ID（`e-m-*` 等）を UI および手動転換ログ（`SET_MANUAL_SWITCH`）から撤去。
  - `src/client/styles/main.css` の `.dispatch-subbox`・`.dispatch-manual-grid`・`.dispatch-manual-item` に `min-width: 0`・`overflow: hidden`・`text-overflow: ellipsis`・2列グリッド制約を適用し、長い分岐名・選択肢テキストでもカードやセレクトボックスの横レイアウトが崩れないよう修正。
  - `src/client/views/dispatchView.ts` の `computeDispatchStructuralKey` に選択列車の現在エッジ・進行向きを追加し、再生中に分岐を通過するたびに前方分岐器リストが自動更新されるよう改善。
- **2面3線駅（2番線中線）の折返し候補欠落および折返し不可駅混入の修正**:
  - `src/core/simSwitchAdvisor.ts` に `getTrainTurnbackStopCandidates` を実装（グラフ単位の `WeakMap` キャッシュ付き）。各駅グループの全番線について「現在位置／直前停車駅からワープなしで進入可能」かつ「元来た方面（直前の別駅グループ）へスイッチバックなしで出発可能」を物理検証し、2面3線駅で通常1番線/3番線予定の列車であっても2番線（上下共用中線）での折返し候補（`2番線へ進入し折返`）を自動提示し、山切り実行時に2番線へ自動番線変更して折り返せるように修正。
  - 物理的に折返し不可能な駅（渡り線のない2面2線・4線駅等）を山切り候補ドロップダウンおよびテーブルのクイック「山切り」ボタンから除外。
  - `getTurnbackDestinationCandidates` に折返し元列車の進行方向（`preferReverseFromDirection`）引数を追加し、新規折返し列車作成の行先候補で逆方向（元来た方面）の駅を先頭表示するよう改善。
  - `dispatchCommandCard.ts`・`dispatchView.ts` で抑止中（`held`）・故障中（`faulted`）列車の次駅インデックス計算が停車中と同じ扱いになり既通過駅を候補に含めてしまう不具合を修正。
- **大幅な機能追加時の複雑化防止ルール整備**:
  - `AGENTS.md`（および共通スキル `setup-project-docs`）へ、リファクタリング先行・責務レイヤー境界・単一状態変更入口・設計先行・ガードレール同時追加の規約を追記。

### 設計決定 (ADR)

#### ADR-035: 手動分岐器の進路順・相対方向提示と、物理到達性に基づく折返し候補判定の分離
- **背景**:
  - 従来の手動分岐器一覧は「列車座標からの直線距離順」で並べていたため後方・対向線の分岐が混在し、選択肢にも英字エッジ ID が出て分かりにくく、長い名称で CSS Grid / Flexbox が横はみ出しを起こしていた。
  - また、山切り・折返し候補は `node.canTurnback || node.kind === "station"` の静的フラグのみを見ていたため、物理的に折返せない駅が候補に混入する一方、2面3線駅では予定番線（1番線/3番線）のままだと逆方向へ出られず2番線（中線）折返しが機能しない問題があった。
- **決定**:
  - `src/core/simSwitchAdvisor.ts` として純粋な経路解析ヘルパーを独立モジュール化し、進行方向からの相対左右判定（S字分岐対応のため分岐先距離サンプル点を使用）と、駅グループ全番線を対象とした物理的折返し可能性検証（`WeakMap<TrackGraph, ...>` キャッシュ付き）を提供する。
- **影響・利点**:
  - 駅IDや番線数に依存するハードコードなしに、自動生成・手動編集いずれの2面3線駅・シーサス駅・単線支線でも物理的に正確な折返し候補のみが提示され、手動分岐操作も直感的かつレイアウト崩れなく操作できる。

---

## [1.9.0] - 2027-01-02

### 変更内容
- **クライアント状態管理の純粋モジュール化とライフサイクル一本化**:
  - `src/client/state/workspaceState.ts`（新規）: 廃止予定だった二重管理フィールド `bottomTab` を完全撤去し、`primaryView` / `secondaryView` / `layoutMode` / `bottomCollapsed` / `mobileTab` および `isWorkspaceViewVisible`・`parseUiPrefs` を純粋関数へ分離。
  - `src/client/state/appLifecycle.ts`（新規）: `UndoHistory`・`SimSnapshotHistory`・マップ識別キー（`documentKey`）付き `BaselineSnapshot` を分離。
  - `src/client/main.ts` に単一の編集コミット入口 `commitDocumentEdit` とドキュメント読込入口 `loadNewDocument` を導入し、Undo 履歴・解析キャッシュ・下書き保存・`simSnapshots` 初期化・`baselineSnapshot` 整合チェックの呼び忘れを構造的に解消。
- **巨大ファイル `src/client/main.ts`（8,261 行 → 1,485 行）のビュー・コントローラ単位分割**:
  - `src/client/views/` 配下に `viewHost.ts`・`shellTemplate.ts`・`topbarView.ts`・`diagramView.ts`・`timetableCompareBar.ts`・`timetableTrainsView.ts`・`timetableStopEditor.ts`・`timetablePatternView.ts`・`timetableDutiesView.ts`・`timetableStationReachView.ts`・`dispatchCommandCard.ts`・`dispatchView.ts`・`trackEditorView.ts`（計 13 ファイル、すべて 900 行以内）を切り出し。
  - `src/client/controllers/` 配下に `canvasEditController.ts`・`shellBindings.ts`・`persistenceController.ts`・`simLoopController.ts`・`popoutController.ts`・`panelDomHelpers.ts`・`analysisHelpers.ts`（計 7 ファイル）を切り出し、イベント配線・永続化・再生ループ・別窓管理を分離。
- **コア層の大規模モジュール分割（外部 API 互換維持）**:
  - `src/core/simulation.ts`（4,287 行）を `simHelpers.ts`・`simRouting.ts`・`simManual.ts`・`simDispatch.ts`・`simulation.ts` へ責務分離（`simulation.ts` から全公開 API を再エクスポート）。
  - `src/core/autogen.ts`（3,646 行）を `autogenTrack.ts`・`autogenTimeline.ts`・`autogenTimetable.ts`・`autogen.ts`（ファサード）へ責務分離。
- **構造的原因に起因する不具合の一括修正**:
  - 別マップ読込・新規作成時に旧マップの `baselineSnapshot`（Before/After 基準案）が残留して差し戻しで破損する不具合を修正（`documentKey` 照合＋自動クリア）。
  - `resetSimulation`・読込・Undo/Redo 時に巻戻し用 `simSnapshots` が残留する不具合を修正。
  - クラウド読込でもローカル `.tnet` 読込同様に Undo 履歴を積むよう統一。
  - スジ図ポップアウト時に `#diagram-now-line` が更新されない不具合を `getPanelEl("diagram")` 経由参照へ修正。`onSelectSignal`・`computeSelectedTrainHighlight`・モバイルタブ切替の旧 `bottomTab` / 不要キャッシュ破棄も修正。
  - キャンバス上のノード・ベジェ制御点ドラッグに `onDragStart` / `onDragEnd` を追加し、Undo 対応＋ドラッグ終了時一括保存へ改善。`+`/`-`/`0`/矢印キーをキャンバス外フォーカス時でも有効化。
  - `src/core/crew.ts` の乗務員別駅ワープ不具合、`src/core/oudia.ts` の `Dia.` 二重出力・単一時刻発時刻解釈、`src/core/tnet.ts` の旧 `512KB` エラー文言、`src/client/api.ts` の非 JSON エラー時の HTTP ステータス欠落、`worker/index.ts` のハードコードバージョン（`package.json` 参照へ変更）を修正。
- **機械的ガードレール・クライアント単体テスト・ドキュメント整備**:
  - ゼロ外部依存の静的検査スクリプト `scripts/check-code-health.mjs`（`npm run lint`）を追加し、`.github/workflows/ci.yml` に組み込み（`as any`・`bottomTab` 再導入・ポップアウト内部の `root.querySelector`・ファイル行数上限・バージョン同期を自動検証）。
  - `tests/unit/client-state.test.ts`（新規）を追加し、ワークスペース状態遷移・履歴・基準案整合・乗務員・OuDia・API エラーを単体テスト化。
  - `AGENTS.md` へ AI エージェント実装規約を追記し、`docs/architecture/overview.md` の旧マップサイズ記載とコンポーネント図を更新。

### 設計決定 (ADR)

#### ADR-034: クライアント／コアの責務分割・編集パイプライン一本化と静的コード健全性ガードレール
- **背景**:
  - `v1.0.0〜v1.8.0` の急速な機能拡張により `src/client/main.ts`（8,261 行・122 フィールド）・`src/core/simulation.ts`（4,287 行）・`src/core/autogen.ts`（3,646 行）が肥大化し、AI エージェントや開発者が局所修正を行うたびに「Undo/キャッシュ/`simSnapshots`/`baselineSnapshot` の呼び忘れ」「旧 `bottomTab` と `secondaryView` の不整合」「ポップアウト時の `root.querySelector` 欠落」といった回帰バグが発生しやすい構造になっていた。
- **決定**:
  - 状態変更の入口を `commitDocumentEdit` / `loadNewDocument` へ集約し、ビュー描画・イベント処理を `src/client/views/`、純粋状態ロジックを `src/client/state/`、シミュレーションおよび自動生成の責務を `sim*` / `autogen*` へ分離する。
  - 外部依存を追加せず `scripts/check-code-health.mjs`（`npm run lint`）を CI へ組み込み、禁止パターンと肥大化を機械的に検知する。
- **影響・利点**:
  - 今後のバグ修正・UX 改善において変更対象ファイルが局所化され、人間にも AI エージェントにも見通しが良く、別箇所への意図しない副作用を起こしにくい基盤が整う。

---

## [1.8.0] - 2026-12-31

### 変更内容
- **選択・編集フィルタ「線路以外（`non-track`）」での路線形状編集の完全ロック**:
  - `src/client/canvas/mapCanvas.ts` にて `selectFilter === "non-track"` 時にスロート分岐点（`junction`）・車止め（`bumper`）・ベジェ制御点ハンドルのヒットテストおよび描画を完全抑止し、ノードドラッグ（`dragMode = "node"`）へ遷移しない（マップパンのみ）よう改修。
  - `src/client/main.ts` に `isTrackEditingLocked()` を追加し、`updateEdgeControlPoint` / `moveNodeAndEndpoints` をハードガード。`配線・設備` タブでもロック中バナー（ワンクリック解除ボタン `#btn-unlock-track-edit` 付き）を表示し、配線・制御点・駅/車庫構成の全編集 UI を無効化。ダイヤ編集や運行再生中の誤ドラッグによる路線変形を完全に防止。
- **スジ図 SVG 上の直接編集・待避/接続提案・勾配/余裕インライン警告**:
  - `src/client/canvas/diagramSvg.ts`・`src/client/main.ts` にて、スジ図上の選択列車各駅ハンドル（`data-drag-stop-idx`）およびスジ線（`data-drag-train-id`）の左右ドラッグによる直接時刻調整を実装。スナップ単位を `30秒` / `60秒` / `物理基準＋余裕（+10%）` から切替可能。
  - ドラッグ中は常駐の `#diagram-preview-layer` へ `renderDiagramDragGhostHtml` で対象列車のゴーストスジのみを $O(\text{停車駅数})$ で差分描画し、`detectNetworkConflicts` を一切走らせないことで ADR-030 の高速応答を維持。ドロップ時のみ Undo 履歴積込・モデル反映・診断を実行。
  - 同方向優等×緩行の接近・追い越し区間を自動検出する `detectOvertakeAndConnectionCandidates` と `<g id="diagram-overtake-layer">` マーカー（`待` / `接`）を追加。クリックすると提案バーを表示し、`直前駅で待避`（`applyOvertakeProposal`）または `次駅で接続`（`applyConnectionProposal`）を 1 クリック適用可能。
  - 物理基準所要を下回る負余裕区間（`marginSec < -5`）をスジ図上へ直接強調するインライン警告（`data-margin-alert="1"`・トグル切替可）を追加。
- **パターンダイヤ・途中駅自動補完・箱ダイヤ・Before/After 比較・`.oud` ラウンドトリップ保護の強化**:
  - `src/core/timetable.ts` にパターングループの `2本に1本間引き`（`thinPatternGroup`）・`種別一括置換`（`replacePatternGroupClass`）・`時間帯境界整理`（`fadePatternGroupBoundaries`）を追加し、パターンダイヤ UI の登録済みグループ一覧へ操作を統合。
  - `autoFillTrainFromStop`（`以降自動` / `時刻自動調整`）に **`番線方針（空き番線優先 / 番線固定）`**・**`手入力・SB保護`**（手入力ピン留め時刻 `manuallyPinned`・通過指定時刻・スイッチバック停車時分を保護）・**`折返し自動ペア`**（終着駅の適合未割当返り列車を同一編成へ自動連結）の各オプションを追加。
  - `時刻表・運用` の主要サブタブ（列車ダイヤ / パターン / 箱ダイヤ）上部へ **Before / After ダイヤ案比較スナップショットバー**（`localStorage` 永続化・列車数/必要編成数/警告総数＆内訳/移動時間・輸送達成率の差分色分け・1 クリック `基準案へ差し戻す`）を追加。
  - `箱ダイヤ` サブタブに集約サマリー（`必要編成数(ピーク)` vs `割当済稼働編成`・`未割当スジ`・`出庫欠損` / `入庫欠損`）と、1 クリックで車庫発着回送を連結補完する `addMissingDepotDeadhead` ボタンを追加。
  - `src/core/oudia.ts` の `.oud` / `.oud2` 読込時に複数番線駅の仮番線へ `platformUncertain: true` を付与し、`auditTimetableWarnings` の `"uncertain_platform"` 警告・駅別テーブルの `未確定番線` バッジ・1 クリック `未確定番線を自動補完`（`resolveUncertainPlatforms`）を実装。
- `tests/unit/phase3.test.ts`・`tests/e2e/sujimia.spec.ts` に単体・E2E テストを追加し、`package.json`・`worker/index.ts`・`docs/web-ui/design.md` を `1.8.0` に同期。

### 設計決定 (ADR)

#### ADR-033: 「線路以外」モードの完全路線ロックと、非破壊・低負荷なスジ図直接編集＆ダイヤ案比較アーキテクチャ
- **背景**:
  - ダイヤ編集や運行再生中にマップ上で列車や駅を選択しようとして、分岐点やベジェ制御点を誤ってドラッグし路線形状を崩してしまう操作ミスが発生していた（特にスロート分岐点が `stationGroupId` を保持していたため従来の `non-track` フィルタをすり抜けていた）。
  - また、テーブル編集中心のダイヤ作成では「スジ図を見ながら直感的にスジを動かす」「待避・接続を 1 クリックで試す」「改正前後を比較して悪化したら即差し戻す」「パターン本数調整や `.oud` 番線補完を安全に行う」ワークフローの効率化が求められていた。
- **決定**:
  - `selectFilter === "non-track"` を明示的な「路線編集ロック」状態として扱い、Canvas のノード/制御点ドラッグと `配線・設備` タブの編集操作を二層で遮断する（解除導線も明示表示）。
  - スジ図ドラッグは常駐 `#diagram-preview-layer` の軽量ゴースト差し替えに限定し、ドラッグ中は `detectNetworkConflicts` を一切呼ばずドロップ時に一括コミット＋Undo 登録することで ADR-030 の描画・診断性能を厳守する。
  - パターン間引き・種別置換・自動補完の手入力/SB保護・Before/After スナップショット差し戻し・`.oud` 未確定番線明示はいずれも既存の非破壊編集ポリシー（編集をブロックせず警告＋Undo/ロールバック可能）と完全整合させる。

---

## [1.7.0] - 2026-12-31

### 変更内容
- **途中駅の折り返し線（2 面 3 線中線）および途中駅渡り線（シーサス）の自動生成と通常運行での活用**:
  - `src/core/autogen.ts` において、10〜30 駅の大都市圏自動生成路線に複数の途中駅折返し中線（2 面 3 線・双方向中線ホーム）を配置し、標準 8 駅・大都市圏双方の主要途中駅（4〜5 番線駅）の外側スロートへ実シーサスクロッシング（両渡り線・`R >= 165m`）を追加。
  - 通常自動生成ダイヤ（`autoGenerateTimetable` / `autoGenerateUrbanDenseTimetable`）でも途中駅の折返し中線を積極的に使用する区間普通列車（`区間普通 ... 中線折返し` / `中線始発`）を自動生成するよう拡張。非常時の山切り折返しだけでなく通常運行のダイヤ表現を充実化（`fatal=0`・重複留置 0・運用ワープ 0）。
- **特定列車手動操作・指令 UI の直感化（「4 ブロック構成」＋戻し忘れ防止・段階的ガードレール・ハザード可視化）**:
  - `src/core/types.ts`・`src/core/simulation.ts` に `ManualDriveMode`（`auto` / `manual_route` / `non_block`）・`ManualOperationScope`（`train` / `until_turnback` / `next_station` / `timed`）、および一括解除アクション（`SET_TRAIN_MANUAL_DRIVE_MODE` / `CLEAR_ALL_NON_BLOCK` / `REVERT_ALL_MANUAL_TO_AUTO`）とハザード算出関数 `computeTrainManualHazardOverlay` を追加。
  - 状態優先順位を `無閉塞 / 手動進路` > `指令の抑止・延発` > `合流ベース自動待避 (ADR-029)` > `通常スジ追従` として一貫適用。`non_block` への切替には「`閉塞信号無視・衝突リスクあり`」の明示確認と **25 km/h 以下または停車中** の段階的ガードレールを強制し、時限満了・次駅到着・折返し到達時は自動で `AUTO` 復帰して `[自動復帰]` ログとトースト通知を出力（自動復帰時は `autoOvertakeBypassUntilSec` も同時にクリア）。
  - `src/client/main.ts`・`src/client/styles/main.css` にて選択列車指令カードを **4 ブロック構成**（`① 発車・停止系 [延発 +1/+2/+3/+5分・抑止/解除・先駅抑止]` / `② 停車・通過系 [臨時停車・臨時通過・ライブ番線変更]` / `③ 運転モード・保安装置 [AUTO / 手動進路 / 無閉塞 25k・スコープ・時限・段階的確認パネル・自由運転/エンド交換/周辺分岐器・信号機]` / `④ ダイヤ変更・山切り・運用整理 [先駅山切り・引継ぎ/新規折返し・待避・先発・差替・全運休]`）へ整理。
  - トップバーに常駐する手動介入件数ボタン（`手動: N本（無閉塞 M）`）と運行整理上部の集約バー（対象列車チップ・個別 `AUTO復帰`・`無閉塞のみ一括解除`・`全自動復帰`）を追加し、戻し忘れを防止。手動モード切替時は `invalidateAnalysisCache()` を呼ばず高速応答を維持。
  - `src/client/canvas/mapCanvas.ts` に手動進路の予定経路（琥珀破線）・無閉塞 25km/h 注意区間（黄帯）・前方在線／不通危険区間（赤斜線ハッチング＋`⚠ 在線:...` バッジ）・列車上部の `⚠ 前方在線あり（衝突注意）` 警告バナーを追加し、手動介入中列車の `[無閉塞 ...]` / `[手動進路 ...]` バッジを常時表示。
  - `src/client/canvas/diagramSvg.ts` の動的層に手動介入中列車の `[無閉塞:...]` / `[手動進路]` ラベルおよび右上サマリー凡例（`手動介入中: X本`）を追加。
- `tests/unit/phase5.test.ts`（途中駅 3 線折返し・渡り線・通常運行区間普通）・`tests/unit/dispatch-ops.test.ts`（手動進路/無閉塞ガードレール・25km/h 赤信号通過・時限＆次駅到着自動復帰・一括解除・ハザードオーバーレイ）・`tests/e2e/sujimia.spec.ts`（4 ブロック指令パネル・ガードレール・トップバー件数・一括解除 E2E）を追加。
- `package.json`・`worker/index.ts`・`docs/web-ui/design.md` を `1.7.0` に同期。

### 設計決定 (ADR)

#### ADR-032: 途中駅折返し中線の通常運用活用と 4 ブロック特定列車手動操作・戻し忘れ防止アーキテクチャ
- **背景**:
  - 途中駅での折返し運転（山切りや区間運転）を自然に行うには、両端ターミナルだけでなく途中駅にも 2 面 3 線の中線や渡り線をあらかじめ備え、平常ダイヤでも活用されている配線構造が望ましい。
  - また、特定列車の手動介入（手動進路・無閉塞運転）は便利である一方、UI が散在すると「どの列車を手動にしたか分からない」「無閉塞のまま戻し忘れる」「危険な操作を誤爆する」リスクが高い。
- **決定**:
  - 自動生成ネットワークで途中駅の 2 面 3 線折返し駅と主要途中駅シーサス渡り線を標準装備し、自動ダイヤ生成でも中線発着の区間普通を組み込む。
  - 選択列車の指令カードを「発車・停止 / 停車・通過 / 運転モード・保安 / ダイヤ変更」の 4 ブロックへ構造化し、手動モードへ有効スコープ（`列車全体 / 次折返まで / 次駅着まで / 時限`）と自動復帰を標準装備する。
  - 危険度の高い無閉塞運転は即ブロックせず「低速・停車条件＋インライン警告確認」の段階的ガードレールで実行可能にしつつ、トップバー件数ボタン・集約一括解除バー・マップ上ハザードハッチング・スジ図バッジで全画面から介入状態を一目で把握・即時解除できるようにする。

---

## [1.6.0] - 2026-12-31

### 変更内容
- **過密・多駅自動生成ダイヤの 11:30 頃途切れバグの修正**:
  - `src/core/autogen.ts` (`autoGenerateUrbanDenseTimetable`) において、FIFO 先頭編成のみを評価し、待機中に他列車が同一ホームを予約すると全イベントが永久失敗して 11:30 頃からダイヤが途切れるデッドロックを解消。
  - 全待機編成の優先度順評価、`getNextOtherBookingOnPlatform` によるホーム占有衝突の事前回避、日中余剰編成の車庫一時入庫→夕ラッシュ再出庫（`tryMiddayReturnToDepot`）を導入し、16〜30 駅過密設定でも始発 05 時台〜終電 22/23 時台まで連続運行（`fatal=0`）を実現。
- **山切り時の逆走・ワープ根本防止および物理不変条件の徹底**:
  - `src/core/simulation.ts` に `isPhysicallyConnectedTransition`・`findForwardContinuationPath`・`reconcileTrainLegPathsAfterEdit` を導入。走行中の `SHORT_TURN` / `EXTRA_STOP` / `SKIP_STOP` / `CHANGE_PLATFORM_LIVE` 時に現在エッジ・進行方向からの物理連続前方経路を検証し、すでに通過・発車済みの駅への山切りや不連続経路への変更を拒否。
  - `stepSimulation` 内で走行中のエッジ途中での `edgeReversed` 反転・非接続エッジ遷移・駅到達時の遠距離座標スナップを禁止し、構造的に列車ワープが発生しないよう強化。
  - `src/client/main.ts` のクイック「山切り」ボタンも必ず現在位置より先の最寄り折返し可能駅を対象とするよう修正。
- **先の駅での抑止予約・折り返し駅指定・折り返し後の運用割当（既存運用引継ぎ／新規列車作成）**:
  - `DispatchAction` に `HOLD_AT_STATION` / `CANCEL_HOLD_AT_STATION` / 拡張 `SHORT_TURN`（`stopIndex`・`assignment`） / `ASSIGN_TURNBACK_DUTY` を追加。
  - 駅到着時に自動で停止・抑止する先駅抑止予約、および折り返し駅到着後の編成に「本来別編成が担う予定だった既存未発車列車を出発番線自動変更付きで引き継ぐ（`takeover`）」または「新規折返し列車を作成して充当する（`create_new`）」運用割当を実装。
- **線区不通時などの手動特殊運転（進行方向反転・自動 25km/h 制限・無閉塞・手動信号/分岐器）**:
  - `TOGGLE_MANUAL_MODE`・`MANUAL_REVERSE_DIRECTION`（停車中のみ同一座標・無ワープのエンド交換）・`MANUAL_DRIVE_COMMAND`（手動発車/停止）・`TOGGLE_SIGNAL_OVERRIDE`（無閉塞運転）・`SET_MANUAL_SIGNAL`（`auto` / `R` / `YY` / `G`）・`SET_MANUAL_SWITCH`（在線インターロック付き手動開通方向指定）を実装。
  - 退行運転および信号無視（無閉塞運転）時は自動で **25 km/h** 制限（不通エッジからの退行脱出時は **15 km/h**）を適用し、退行で前駅ホームへ戻ると自動停止・帰着記録（`manualArrivedNodeId`）してそのまま折返し運用を割当可能。
  - `src/client/canvas/mapCanvas.ts` に `[手動]` / `[退行]` 列車バッジ、手動信号 `M` バッジ、手動分岐器鎖錠の琥珀色矢印オーバーレイを追加。
- **マップ選択連動の自動スクロールと運行整理パネルのスクロール位置維持**:
  - マップ上で列車を選択した際に `スジ図`（対象列車スジ＋現在時刻付近）および `運行整理`（対象列車行）へ自動スクロール。
  - `運行整理` の 350ms 再生更新を軽量インプレース更新（`updateDispatchLiveCells`）化し、ボタン操作や再生中も `.dispatch-table-wrap` のスクロール位置がトップへ戻らないよう `preservePanelScrollAndFocus`（マイクロタスク復元ガード付き）と専用スクロール領域を整備。
- `tests/unit/phase5.test.ts`（30 駅過密 06〜21 時台連続運行検証）・`tests/unit/dispatch-ops.test.ts`（新規: ワープ防止・先駅抑止・折返し引継ぎ/新規作成・手動退行 25km/h・手動信号/分岐器）・`tests/e2e/sujimia.spec.ts`（詳細整理カード・スクロール保持 E2E）を追加。
- `package.json`・`worker/index.ts`・`docs/web-ui/design.md` を `1.6.0` に同期。

### 設計決定 (ADR)

#### ADR-031: 構造的ワープ防止不変条件・折返し運用再割当・手動特殊運転（退行 25km/h 制限）の設計
- **背景**:
  - 従来の「山切り」はグラフ先頭の折返し駅を機械的に選択し、走行中の列車でも `effectiveStops` を切り詰めて経路を最初から引き直していたため、現在エッジ上で突然逆向きになり別線路へワープする非現実的な挙動が発生していた。
  - また、実運転整理では「先の駅で抑止する」「折返し駅で別編成予定の列車を番線変更して引き継ぐ／臨時折返し列車を作る」「駅間進出後に前方不通となった際、手動で信号・分岐・エンド交換を行い 25km/h 以下の退行運転で前駅へ戻る」といった柔軟な指令操作が求められる。
- **決定**:
  - 全経路遷移に `isPhysicallyConnectedTransition` と `findForwardContinuationPath` を強制し、物理的に前方から連続到達できないライブ編集は必ず拒否する。
  - 逆走が必要な異常時は自動運行のワープではなく、停車確認→無ワープのエンド交換（`reverseTrainInPlace`）→自動 25km/h 速度制限付き手動運転＋手動信号/分岐鎖錠（在線インターロック付き）という現実の鉄道手順として明示的にモデル化する。
  - 運行整理パネルの再生更新は構造変化がない限りセル値のみを書き換え、詳細操作カード＋独立スクロールテーブルにより操作時のスクロール戻りを根本解消する。

---

## [1.5.0] - 2026-12-31

### 変更内容
- **マップ設定の小数サイズ入力エラー修正**:
  - `#map-setup-modal` のサイズプリセット `100x62` で縦幅が小数 `62.5` に設定され HTML5 の `step="1"` 整数検証に引っかかっていた不具合を修正し、`42×26`・`70×44`・`100×62` のすべてを整数 km プリセットへ統一。`generateProceduralDemandMap` も明示指定された `heightMeters` を厳密に保持するよう更新。
- **自動生成路線の全面改修（固有地名・多様な本線線形・ターミナル両渡り折返し・両スロート車庫接続・端ホーム支線）**:
  - `src/core/demand.ts` に 60 種の地名接頭辞×14 種の接尾辞（840 通り以上）と `generateUniqueTownName` / `sampleCorridorSpine` を追加し、30 駅生成時でも `新駅15` 等の機械的な駅名が発生しないように修正。
  - シードに応じて 5 種類の本線線形（斜め右上り・斜め右下り・J字北曲がり・逆J字南曲がり・緩やかな S 字）を自動生成するよう多様化し、駅向き（`orientationRad`）も最大 `±68°` まで線形に沿って自然配置（既定の基準シード `20261230` 8 駅のみ回帰互換の東西線形を維持）。
  - 10〜30 駅向けの簡易生成関数を廃止し、標準〜30 駅を単一の `autoGenerateTrackNetwork` へ統合。全 3 番線以上の駅にスロート分岐を整備し、両端ターミナル外側に実シーサスクロッシング（両渡り線）を設置＋シーサス外側サブエッジのみに信号を配置することで、ターミナル全番線での折返しを完全可能化。両端車庫（`depot-west` / `depot-east`、大都市圏は各 16 線）も上下両スロートへ双方向接続。
  - 支線生成を 1〜2 本・各 1〜3 駅へ拡充。ハブ駅は 5 番線構成とし、中央番線ではなく**端のホーム（1 番線または最終番線）**を支線専用端ホームとして外側法線側へ分岐させ、`findCrossingWithParams` により本線・他エッジとの平面交差ゼロかつ適正駅間距離（2.4〜4.2 km）・`R >= 160m` を保証。
- **都市高頻度ダイヤ（`urban-dense`）の車庫出入場・循環運用化**:
  - 車庫を使わずターミナル同一番線に編成が重複留置されていた問題を解消。`depot-west` / `depot-east` の個別留置番線から `出庫回送` → 両端ターミナル全番線での交互折返し循環 → `入庫回送` まで一貫運用するフリートスケジューラへ刷新し、複数駅支線シャトルも自動生成（`fatal=0`・重複留置 0・運用ワープ 0・収支不整合 0）。
- **大量列車時のタブ切替タイムラグ根本解消**:
  - `src/core/topology.ts` (`detectNetworkConflicts`): 平面交差ペア・区間経路・複数経路判定を `WeakMap` キャッシュ化し、単線区間衝突・番線占有重複・平面交差通過チェックを O(N²) 入れ子ループからバケット化＋スイープライン / 2 ポインタ O(N log N) へ高速化（30 駅高頻度テストを 29.7 秒→約 6.5 秒、競合診断単体を数十 ms 以下へ短縮）。
  - `src/core/timetable.ts` (`computeTrainLegMargins` / `auditTimetableWarnings`): 区間物理所要時間の `WeakMap` キャッシュを追加。
  - `src/client/main.ts`: タブ切替・ワークフロー切替・サブタブ切替・列車選択のみの操作から `invalidateAnalysisCache()` を撤去（`refreshSelectedHighlightOnly()` へ分離）し、`auditTimetableWarnings` / `getTrainsetDuties` もキャッシュ化。遅延描画をダブル `requestAnimationFrame` 化して「読み込み中…」を確実に描画したうえで、列車一覧テーブル・スジ図 SVG をイベント委譲＋120 行チャンク描画へ移行。
- `tests/unit/phase5.test.ts`（固有駅名・両端折返し到達性・車庫出入場/重複留置ゼロ・端ホーム非交差支線・線形多様性・診断性能テスト）および `tests/e2e/sujimia.spec.ts`（マップ設定整数プリセット検証）を追加。
- `package.json`・`worker/index.ts`・`docs/web-ui/design.md` を `1.5.0` に同期。

### 設計決定 (ADR)

#### ADR-030: 自動生成トポロジの一本化・端ホーム支線配線・O(N log N) 競合診断およびキャッシュ分離
- **背景**:
  - 10〜30 駅の大規模都市圏生成が別実装の簡易直線ジェネレータだったため、スロート分岐・両渡り線・支線が欠落し、ターミナル折返し不能や車庫未使用によるターミナル重複留置、`新駅N` 乱立を招いていた。
  - また、タブ切替や列車選択のたびに `invalidateAnalysisCache()` が分析キャッシュを破棄し、`detectNetworkConflicts` 内の O(M²) 入れ子ループ（240 列車×30 駅で数億回反復）が同期実行されていたことが、タイムラグの根本原因だった。
- **決定**:
  - 標準 8 駅〜30 駅すべてを統一 `autoGenerateTrackNetwork` で生成し、シード別の多様な本線曲線（斜め・J字・S字）、端ホーム接続の非交差複数駅支線、両端シーサス＋両スロート接続車庫、および車庫ベース循環ダイヤを標準仕様とする。
  - `detectNetworkConflicts` / `auditTimetableWarnings` を `WeakMap` キャッシュ＋スイープライン O(N log N) へ書き換え、UI 側もデータ変更と単なる選択・タブ切替のキャッシュ無効化を厳密に分離し、ダブル rAF 遅延描画とイベント委譲・チャンク描画を併用する。
- **影響・利点**:
  - 任意規模の自動生成マップがそのまま現実的な折返し・車庫出入場・支線運行に対応し、200〜300 本規模のダイヤでもタブ切替や列車選択が瞬時に応答する。

---

## [1.4.0] - 2026-12-31

### 変更内容
- **停止位置目標ノード（`stop_marker`）と入換・スイッチバック柔軟化**:
  - `TrackNodeKind` に `"stop_marker"` を追加し、`placeStopMarkerOnEdge` / `deleteStopMarkerNode` を実装。信号設置と同じ要領で線路上をクリックして先頭車両の停止位置目標を設置でき、削除時は分割された前後エッジを 1 本へ復元（既存信号も再マップ保持）。
  - `computeRoutePathWithWaypoints` で経由地での進行方向反転を検出し `switchbackAtStart: true` を自動付与、`applyInPlacePlatformTurnback` をホーム以外の停止位置目標・引上線での折返しに対応させ、正雀駅型の「前進→停止目標で折返し→逆方向へ入庫」ダイヤをダミー駅なしで実現。
  - `createCustomTrainSchedule` および列車追加フォームに任意の `入換・SB停車秒`（`switchbackDwellSec`）を追加（既定は停目 30 秒・駅 90 秒、5〜600 秒で柔軟に設定可能）。
- **時刻表＋線路合流に基づく自動待避判定と手動「待避」チェック撤去**:
  - `stepSimulation` 内の `findPendingScheduledOvertaker` により、同一駅で自列車より先に発車・通過予定かつ同一の合流先線路（ホーム外共通エッジ）へ向かう未通過列車をすべて自動検出し、2 列車連続通過待ち等でも取りこぼしなく自動待避するように改修。
  - 指令画面の `抑止解除` / `先発順序` 時は一時バイパス（`autoOvertakeBypassUntilSec`）で手動運転整理を優先。これに伴い、時刻表編集テーブルの手動 `待避` チェックボックス列を廃止。
- **別ウィンドウ / PiP 再表示不能バグの修正**:
  - `PopoutManager` の `returnPopout` を冪等化し、`pagehide` / `beforeunload` / `unload` 発火時に `document.adoptNode` で子ウィンドウから親ドキュメントへ DOM を確実に戻すよう修正。`SujimiaApp` 側も要素参照キャッシュ（`viewElements`）と `#view-parking` への再接続により、閉じるボタン押下後も何度でも再表示・再分離できるよう修正。
- **大量列車時のタブ切替タイムラグ解消**:
  - `computeRoutePathWithWaypoints`（経由地なし経路）を `WeakMap` キャッシュ化。
  - 列車数 25 本以上の状態でスジ図・時刻表・運行整理へ切り替える際、先に「読み込み中…」プレースホルダーを即時表示して `requestAnimationFrame` で遅延描画する方式を導入し、タブ遷移時の画面フリーズを解消。
- `tests/unit/switchback.test.ts`（停止目標設置/削除・正雀型入換・2列車連続自動待避）・`tests/unit/popout.test.ts`（新規）・`tests/e2e/sujimia.spec.ts`（停止目標ツール・待避列非表示・別窓開閉/再表示往復）を追加・更新。
- `package.json`・`worker/index.ts`・`docs/web-ui/design.md` を `1.4.0` に同期。

### 設計決定 (ADR)

#### ADR-029: 停止位置目標ノードの導入と「待避／接続待ち」チェックの時刻表・合流自動判定への一本化
- **背景**:
  - 阪急正雀駅のような「本線側へ一定距離前進したのち折返して車庫へ入る」入換では、旅客ホームを持たない先頭車両の停止位置のみを表すノードが必要だった。
  - 一方、ダイヤ作成ソフト（OuDia 等）は時刻表の着発時刻の前後関係のみで待避・緩急接続を表現しており、手動の「待避」チェックボックス方式では「2 列車連続の通過待ち」や「接続待ち」との二重管理・設定漏れが起きやすい課題があった。
- **決定**:
  - 線路エッジ上に信号機と同じ手順で配置・削除できる `stop_marker` ノードを導入し、入換・スイッチバック経由地として扱えるようにする。
  - 手動の `待避` チェックボックス（および同種の `接続待ち` チェックボックス追加）は廃止し、時刻表の着発・通過時刻と「先で同一線路へ合流するか」のトポロジ情報から運行エンジンが自動判定する方式へ一本化する。異常時や先発変更は指令画面の `先発順序` / `抑止解除` で上書き可能とする。
- **影響・利点**:
  - 2 列車以上の連続通過待ちや複々線（非合流）での独立発車が設定レスで正確に動作し、UI の編集項目も簡潔になる。

---

## [1.3.0] - 2026-12-31

### 変更内容
- **スイッチバック（特殊運行形態）対応**:
  - `TrainStop.switchback?`・`RoutePathEdge.switchbackAtStart?`・`computeRoutePathWithWaypoints` での折返しペナルティ付き自動フォールバック（`allowSwitchback: true`）を実装。
  - `createCustomTrainSchedule` でスイッチバック駅を自動検出し、`pass: false, turnback: true, switchback: true`・最小停車 `90s` を設定。`updateTrainStopTimes` でも通過化を防止。
  - `applyInPlacePlatformTurnback` で同一エッジ逆走退出（単線・Z型スイッチバック）に対応し、スジ図に `⇄` マーカー、時刻表に `[SB⇄]` バッジ、`配線・設備` に `折返し／スイッチバック可能駅` トグルを追加。
- **Phase 4（ウィンドウ分離・マルチディスプレイ）**:
  - `src/client/popoutManager.ts`（新規）: DOM ポータル方式による別ウィンドウ分離（`popup`）および Document Picture-in-Picture（`pip`・対応ブラウザのみ）を実装。親子連動クローズ、子ウィンドウのリサイズ追従、戻す／前面へプレースホルダー表示、クロスレルム安全な `tagName` 判定を導入。
- **Phase 5（カスタム需要・大規模・過密化・圧縮保存）**:
  - `DemandField` にパラメトリック表現（`nuclei?`, `terrainStrength?`, `terrainEdits?`, `parametricOnly?`）を追加し、`createBlankDemandMap` / `addOrUpdateDemandNucleus` / `removeDemandNucleus` / `applyTerrainBrush` を実装。`mapCanvas.ts` の `fieldCanvas` キャッシュをオブジェクト参照/`WeakMap` ベースへ刷新。
  - `#btn-map-setup` / `#map-setup-modal`（42×26 / 70×44 / 100×62.5km / カスタム、ランダム・カスタム・白紙、駅数 0/8/16/24/30＋複々線、標準/都市部高頻度日中8分ダイヤ）と `需要編集` ツールを追加。
  - `.tnet` のパラメトリック省略保存（`TNET_MAX_BYTES = 4MB` / 圧縮上限 `512KB`）および `worker/routes/routes.ts` での D1 `gz:`（gzip + base64）透過圧縮・展開を実装。
- **Phase 6（運転整理・スジ図3色・評価レポート・乗務員・OuDia互換）**:
  - スジ図 `#diagram-dynamic-layer` に遅延（`>20s`）・抑止・故障列車の予測スジ（橙破線 `#d97706`）を描画し、マップの線区不通ハイライトを `#be185d` へ強化。
  - 運行整理アクション 4 種（`EXTRA_STOP` / `SKIP_STOP` / `DELAY_DEPARTURE` / `CHANGE_PLATFORM_LIVE` + 不可理由ツールチップ `canChangePlatformLive`）、接続待ち（`connectionWait`）、混雑率推定・ラベル表示、支障シード再現、時刻ジャンプ（`fastForwardSimulationTo`）とスナップショット巻戻し（最大20件）、運行評価レポート（`#report-modal`）を追加。
  - `src/core/crew.ts`（新規・既定 OFF 警告専用）および `src/core/oudia.ts`（新規・`.oud`/`.oud2` インポート・エクスポート）を実装。
- `tests/unit/switchback.test.ts`・`tests/unit/phase5.test.ts`・`tests/unit/phase6.test.ts`（新規）、`tests/integration/routes.test.ts`（D1 `gz:` 往復）、`tests/e2e/sujimia.spec.ts`（Phase 4–6）を追加。
- `package.json`・`worker/index.ts`・`docs/records/ROADMAP.md` を `1.3.0` に同期。

### 設計決定 (ADR)

#### ADR-026: スイッチバック折返しの明示フラグと通過禁止保証
- **背景**: 折返し可能駅や単線・Z型配線で進行方向反転を伴う運行経路に対応するため、経路探索と物理シミュレーション・時刻表編集の整合を保つ必要があった。
- **決定**: 探索時に `+2500m` の折返しペナルティ付きフォールバック（`allowSwitchback`）でスイッチバック経路を自動検出し、`TrainStop.switchback` で通過不可・最小停車90秒を強制する。

#### ADR-027: 大規模カスタム需要のパラメトリック `.tnet` と D1 `gz:` 透過圧縮
- **背景**: Phase 0 ベンチマークで 30駅・300本時の非圧縮 JSON が `1367.7 KB`（gzip `108.9 KB`）と旧 `512 KB` 上限を超過した。
- **決定**: `.tnet` JSON 保存時に `nuclei` を持つ `demandField` の 3 グリッド配列を省略して読込時に再構築する。加えて Workers API（D1 保存時）で 200 KB 超のペイロードを `gz:<base64>` として gzip 圧縮保存（上限: 圧縮後 512 KB / 展開後 4 MB）し、互換性と容量余裕を両立する。

#### ADR-028: 予測スジ3色化・Phase 6 運行整理拡張・乗務員警告モード（既定OFF）・OuDia 互換
- **背景**: 現実の運転整理に近い体験と既存ダイヤ作成ソフト（OuDia 系）との相互運用を提供しつつ、スジミアの「警告と禁止を分ける」「ゼロ依存軽量」原則を維持する必要がある。
- **決定**: 予測スジは動的層へ橙破線で追加描画し、乗務員運用は抑止せず警告のみ（既定 OFF）、`.oud`/`.oud2` は追加依存なしの純粋 TypeScript パーサ／エクスポータとして実装する。

---

## [1.2.0] - 2026-12-31

### 変更内容
- **Phase 3（ダイヤ編集の抜本的効率化）**:
  - **パターンダイヤ**（`src/core/timetable.ts`, `src/client/canvas/diagramSvg.ts`, `src/client/main.ts`）: `TrainSchedule.patternGroupId?` と `PatternTimetableRule` を追加し、周期・時間帯プリセット（朝ラッシュ/日中/夕ラッシュ/終日）・往復同時展開からプレビュー生成（スジ図上 `#diagram-preview-layer` に半透明破線表示）→ 一括展開/同一ID再展開による修正 → グループ削除と概算必要編成数算出を実装。
  - **連続入力・一括操作・余裕時分可視化**: `tryParseTimeToSec` をテンキー 4 桁（`0730`）・6 桁（`073015`）対応へ拡張し、時刻セルでの `Enter` キーによる次駅同名セル自動移動を実装。列車一覧に複数選択チェックボックスと一括操作バー（`±シフト`・`コピー/貼付`・`N分間隔×M回複製`・`一括削除`）、駅別発着時刻テーブルに物理基準時分ベースの `余裕` 列を追加。
  - **リアルタイム診断（編集を止めない警告）**: `auditTimetableWarnings`（$O(N \log N)$）を実装し、時隔不足（`<120s`）・番線競合・最小折返し不足/時刻逆転・運用駅/番線不一致・物理所要時間不足を折りたたみ診断バーで通知。
  - **駅時刻表 & CSV/印刷**: `buildStationTimetable` / `exportStationTimetableCsv`（UTF-8 BOM 付き）と `駅時刻表` サブタブ（発車標風「次の発車」ストリップ、方面別/時別一覧表、CSV 出力、`@media print` 印刷/PDF CSS）を追加。
  - **運用表（箱ダイヤ）**: `src/client/canvas/boxDutySvg.ts` を新規追加し、`03:00–26:00` 帯グラフ SVG・運用警告強調・クイック編成付替・未割当スジ 1 クリック割当を実装。
- `tests/unit/phase3.test.ts`（新規）および `tests/e2e/sujimia.spec.ts` に Phase 3 検証テストを追加。
- `package.json`・`worker/index.ts`・`docs/records/ROADMAP.md`・`docs/web-ui/design.md` を `1.2.0` に同期。

### 設計決定 (ADR)

#### ADR-025: パターンダイヤの差分非破壊モデル・テンキー連続入力・$O(N \log N)$ 診断と駅時刻表/箱ダイヤ
- **背景**: ROADMAP Phase 3 として、本数の多いダイヤ作成の手間を大幅に減らしつつ、OuDia 水準の確認・編集・出力機能（パターンプレビュー、一括操作、警告、駅時刻表、箱ダイヤ、余裕時分）を統合する必要があった。
- **決定**:
  - `.tnet` v1 後方互換を保つため `patternGroupId?` を省略可能フィールドとして追加し、パターン展開は同一 ID での差し替え更新・一括削除を可能とする。複製列車は編成重複を避けるため既定で未割当スジとする。
  - `auditTimetableWarnings` は駅/方向別・番線別・編成別にグルーピング＋ソートした $O(N \log N)$ 実装とし、編集自体は禁止せず警告のみとする（OuDia の自由度方針）。
  - 駅時刻表は発車標風表示＋CSV（BOM付）＋`@media print` 専用 CSS で追加依存なしに印刷/PDF 保存へ対応する。
- **影響・利点**:
  - パターン展開と一括操作・テンキー連続入力によりダイヤ作成速度が大幅に向上し、Phase 5 のパターン式自動生成へ直接接続できる部品が整った。

---

## [1.1.0] - 2026-12-31

### 変更内容
- **Phase 0（負荷計測ベンチマーク基盤）**:
  - `scripts/perf-bench.test.ts`・`vitest.bench.config.ts`・`package.json` の `bench` スクリプトを追加し、Scenario A（8駅・92本）と Scenario B（30駅・300本）で `stepSimulation`・スジ図描画・`.tnet` 容量を定量計測可能化。
- **Phase 1（ワークスペース刷新）**:
  - `src/client/main.ts` / `src/client/styles/main.css`: デスクトップ既定を**左右2分割**（`左右 / 上下 / 1画面` 切替可）へ刷新し、主ペイン（`#primary-slot`）・副ペイン（`#bottom-body`）へ 5 ビュー（路線マップ/スジ図/時刻表・運用/運行整理/配線・設備）を永続 DOM 移動で自由に割り当て可能化（`⇄ 入替`・重複時自動スワップ・`@container` 狭幅対応）。
  - トップバーにワークフロー切替（`配線` / `ダイヤ` / `指令`）およびショートカット一覧モーダル（`?` キー／ボタン・`Esc` 閉じ）を追加。
  - レイアウト・分割比率・表示トグル・ラベル設定・対象フィルタ・FPS モード・再生倍率を `localStorage`（`sujimia_ui_prefs_v1`）へ自動保存・復元。
  - `時刻表・運用` の `列車ダイヤ（スジ）` および `車両編成・割当` を、**上段＝一覧＋追加フォームの左右 2 分割／下段＝発着時刻・運用順序の全幅表示**（`.stack-split`＋`.inner-split`）へ刷新し、テーブルと入力の視認性・空間効率を改善。
- **Phase 2（コア・描画・スジ図軽量化＋自動適応 FPS）**:
  - `src/core/simulation.ts` / `src/core/control.ts`: `WeakMap` グラフ索引キャッシュ（`getSimGraphIndex`）、構造共有＋稼働中＆対象時間内・支障対象列車への絞り込み、`fleetTopologyChanged` ダーティ管理による留置編成・車庫状態再計算の削減、`preFilteredActiveTrains` 引数を導入。
  - `src/client/canvas/mapCanvas.ts`: 背景・グリッド・ホーム・静的軌道・渡り線ダイヤモンド・ノードをオフスクリーン `staticLayerCanvas` へキャッシュし、低ズーム（`< 0.025`）時の簡易列車カプセル LOD を追加。
  - `src/client/canvas/diagramSvg.ts`: `Map` 索引化（`nodeGroupById` / `runtimeByTrainId`）、時間窓カリング `[minT-300, maxT+300]`、静的計画層（`#diagram-static-layer`）と動的実績層（`#diagram-dynamic-layer`）分離および `renderDiagramDynamicLayerHtml` を追加。
  - `src/client/main.ts`: EMA ヒステリシスによる**自動適応 FPS（`自動:60 → 30 → 20 → 15`）**モード（既定 `"auto"`）および非表示ビューの再生描画スキップを追加。
- `tests/unit/diagram.test.ts`（新規）・`tests/unit/simulation.test.ts`（10分一括 vs 1秒×600回決定論テスト）・`tests/e2e/sujimia.spec.ts`（レイアウト/ワークフロー/入替/ショートカット/自動FPS/永続化）を追加・更新。
- `package.json`・`worker/index.ts`・`docs/web-ui/design.md`・`docs/records/ROADMAP.md` を `1.1.0` に同期。

### 設計決定 (ADR)

#### ADR-024: 2スロット柔軟ワークスペース刷新・実測駆動の軽量化方針（Web Worker 先送り）
- **背景**: 路線マップとスジ図・時刻表を同時表示したいという要望と、都市部 30駅・300本規模への拡張を見据えた軽量化方針（Web Worker 化の要否含む）の判断が必要だった。
- **決定**:
  - 永続 DOM を維持した 2 スロット構成で左右/上下/1画面と自由ビュー割当・入替を実現する（モバイル `<960px` は現行タブ UI 維持）。
  - Phase 0 実測の結果、30駅・300本・120x 再生でも `stepSimulation` 1フレームは `2.0〜4.2 ms` と十分軽量だったため、全面 Web Worker 化は急務とせず Phase 5 以降へ先送りする。一方、スジ図の再生更新は `84.61 ms → 3.56 ms`（約 24 倍高速化）に改善し、`.tnet` 非圧縮 JSON の `512 KB` 超過（30駅時 `1367.7 KB`、gzip `108.9 KB`）を Phase 5 着手前の最優先容量課題として位置づける。
- **影響・利点**:
  - 配線・ダイヤ作成・運行整理の作業効率が向上し、既存 UI 資産を保ったまま 30駅級へ備える明確な数値基準が確立できた。

---

## [1.0.0] - 2026-12-31

### 変更内容
- **初回正式リリース（v1.0.0）**:
  - `0.1.0`〜`0.17.0` までに実装・検証してきた全機能（広域連続需要マップ `42.0km × 26.25km`、物理 1 線配線・渡り線自動形成・3 次ベジェ曲線＆曲率半径可視化、連動鎖錠/閉塞/ATS・ATC・移動閉塞、終日 `03:00`〜`26:00` 92 本ダイヤ・時間帯別乗降＆バンチング遅延・資源予約型スケジューラ・途中駅 `以降自動`、現実的な支障・運行整理、`.tnet` 入出力、パスワード/メールマジックリンク/パスキー認証・クラウド保存・Cron ライフサイクル削除、最低限の SEO / JSON-LD）を統合し、正式版 `1.0.0` として `main` ブランチへリリース。
  - `package.json`・`/api/health` のバージョンを `1.0.0` に同期。

### 設計決定 (ADR)

#### ADR-023: 初回正式リリース（v1.0.0）の確定
- **背景**: 路線・ダイヤ・運行整理の一連のワークフロー、自動テスト（単体・結合・E2E）、CI および Cloudflare Workers Preview ビルドがすべて正常通過したため、`main` へマージして本番公開する区切りを設けた。
- **決定**: `package.json`・`/api/health`・`CHANGELOG.md` を `1.0.0` に同期したうえで PR #1 を `main` へマージする。

---

## [0.17.0] - 2026-12-31

### 変更内容
- **ダイヤ作成時間枠の拡大（`03:00`〜`26:00` 鉄道26時間表記）と開始遅延ゼロ化**:
  - `src/core/scheduleModel.ts` を新規追加し、`TIMETABLE_MIN_SEC = 3*3600`、`TIMETABLE_MAX_SEC = 26*3600` を定義。
  - `src/client/format.ts`: `formatClock` / `formatHm` の `% 24` 丸めを廃止し、`tryParseTimeToSec` が `00:00`〜`26:00:00` を受理（`26:01` 以降は拒否）するよう拡張。
  - `src/core/simulation.ts`: `createInitialSimulationState` が最速列車（出庫回送含む）の発車時刻の 60 秒前（`03:00` 以降）から開始するよう変更し、運行開始直後の遅延（初期遅延）を解消。
- **時間帯別乗降客数変化・ラッシュ対策ダイヤ・間隔拡大バンチング遅延モデル**:
  - `src/core/scheduleModel.ts`: `getTimeOfDayDemandFactor`（朝夕ラッシュピーク倍率）、`getExpectedHeadwaySecForTime`（標準運転間隔）、`computeRecommendedDwellSec`（ラッシュ時の停車時分延長 `42〜58s`）、`computeDynamicBoardingDwellSec`（乗降遅延＋先行列車との間隔拡大によるバンチング遅延拡大・`30分` 超の計画間隔は除外）、`computePhysicsLegTravelSec`（曲線・分岐・加減速ロス＋平常 `+10%` / ラッシュ `+14%` の余裕時分）を実装。
  - `src/core/types.ts` / `src/core/simulation.ts`: `lastStationDepartureSec`・`requiredDwellSec`・`dwellDelayReason` を追加し、駅到着時に動的必要停車時分を評価（`ラッシュ乗降遅延` / `間隔拡大・乗降集中遅延` / `乗降遅延（旅客集中）`）。
- **汎用・資源予約型スケジューラと支線増発・折り返し滞在占有保護（`src/core/autogen.ts`）**:
  - 番線・単線エッジ・平面交差（`findCrossingWithParams`）を予約管理する `ResourceTimeline` を導入し、任意形状の線路（単線・平面交差・分岐・支線）でも致命競合（`fatal=0`）なしで終日ダイヤ（92 本・営業始発 05 時台〜終電 24 時台・支線 28 本）を自動生成。
  - **支線ハブ最短経路選択**: 往復実経路長が最小の隣接分岐駅（標準マップでは `st-3-p3`）を自動選出し、支線に等間隔の自動閉塞信号機（約 `2.2km` 間隔）を配置して全区間の高速巡航を確保。
  - **折り返し滞在（レイオーバー）占有予約＆交互発着**: 同一編成の終端駅滞在時間（`prevArrivalSec` 〜 `expectedTailLayoverSec`）を番線予約へ反映し、入出庫接続番線（`p3`）と営業折り返し番線（`p1`/`p2`）を分離して交互発着化。
- **途中駅からの以降時刻・空きホーム自動補完 & スジ図時間帯プリセット（`src/core/timetable.ts`, `src/client/canvas/diagramSvg.ts`, `src/client/main.ts`）**:
  - `autoFillTrainFromStop(graph, timetable, trainId, fromStopIndex, options?)` を実装し、`時刻表・運用` の各途中駅行に **`以降自動`** ボタンを追加。指定時刻以降を物理所要＋ラッシュ停車時分＋衝突回避済みの空き番線で一括自動入力。
  - `diagramSvg.ts` に 23 時間（`03:00`〜`26:00`）動的幅・朝夕ラッシュ帯強調表示・時間帯プリセット（`3-26時 / 早朝 / 朝ラッシュ / 日中 / 夕ラッシュ / 深夜`）を追加。
- `package.json`・`/api/health` を `0.17.0` へ同期し、単体テスト・E2E テスト・ドキュメントを更新。

### 設計決定 (ADR)

#### ADR-022: 終日 03:00〜26:00 資源予約型スケジューラ・動的乗降バンチング・途中駅自動補完
- **背景**: 従来は `07:00` 固定開始のため出庫回送に開始直後から遅延が発生していたほか、1 日を通じた乗降変動・間隔拡大時の遅延拡大・支線増発・任意線路での平面交差/単線競合回避・途中駅からの空きホーム自動入力が求められた。
- **決定**:
  - `scheduleModel.ts` に時間帯需要・標準運転間隔・物理運転時分・バンチング遅延モデルを純粋関数として集約し、ダイヤ自動生成と運行シミュレーションの双方が同じ基準を参照する構成とした。
  - スケジューラ側で番線滞在期間・単線・平面交差を事前予約し、終端駅の交互発着と支線最短ハブ接続・等間隔閉塞を組み合わせることで、正常運行時の遅延発生を抑制した。
- **影響・利点**:
  - 3 シード（`20261230` / `1001` / `2025`）すべてで `fatal=0`, `initDelay=0`, `earlyDelay=0`, `stuck=0`、朝ラッシュ通し定時運行率 **`91〜94%`（平均遅延 `13〜22s`）** を達成し、26 時間表記の終日ダイヤ編集と途中駅からの高速ダイヤ作成が可能になった。

---

## [0.16.0] - 2026-12-31

### 変更内容
- **マップ規模拡大（軽量維持の `42.0km × 26.25km`・8駅幹線・14都市核）**:
  - `src/core/demand.ts`: グリッド解像度を `120 × 75`（`cellSizeM = 350m`, 総セル数 `9,000`）に変更し、描画・需要集計の軽量さを保ったまま面積を拡大。中央本線コリドー 8 都市＋南北支線/環状候補 6 都市の計 14 都市核を生成。
  - `src/client/canvas/mapCanvas.ts`: 最小ズーム下限を `0.008` に拡張し、広域全体表示用の `5000m` グリッドを追加。
- **過密ダイヤ（12編成・48列車スジ）＆優等退避・緩急接続・衝突自動シフト（`src/core/autogen.ts`）**:
  - 幹線 8 駅の番線構成を `[3, 2, 5, 2, 4, 3, 4, 3]`（`st-3` 5線・`st-5`/`st-7` 4線の待避・緩急接続駅、`st-6` 3線、`st-2`/`st-4` 2線通過駅）とし、西車両基地 8 線・東電留線 6 線、および `st-3` 中線（3番線）から接続する支線 `st-branch-1` を自動生成。
  - 普通・快速・特急の 3 種別で待避停車（`overtakeWait: true` / 180 秒停車）・緩急接続を含む **12編成・48本** の過密ダイヤを生成。
  - 終端駅 `st-1`/`st-8` の 3 番線中線を快速・特急の折返し専用に分離し、`detectNetworkConflicts` ベースの +90 秒連動シフト（最大 12 反復）で単線・平面交差の致命競合を自動解消。
- **トラブル発生仕様のリアリティ強化（`src/core/types.ts`, `src/core/control.ts`, `src/core/simulation.ts`, `src/client/canvas/mapCanvas.ts`, `src/client/main.ts`）**:
  - `VEHICLE_FAULT`（車両故障）: **10分（600秒）** 経過で自動応急復旧し運転再開可能に（車両差替での即時復旧も維持）。
  - `EMERGENCY_STOP`（非常停止ボタン）: **3分（180秒）** の現場安全確認待機時間（`confirmAvailableAtSec`）を設け、完了前は UI ボタン無効＆指令実行を拒否、完了時にログ通知して解除ボタンを有効化。
  - `LINE_SUSPENSION`（強風による広域線区不通）: 半径 **2.8〜4.2 km**（`affectedZone`）の範囲内に含まれる**全線路**（`affectedEdgeIds`）を通行止めにし、天候回復まで **12〜24時間（半日〜1日）** 継続。マップ上に半透明赤の規制エリア円・破線枠・回復見込ラベルを描画し、信号現示・前方スキャンでも進入を完全防止。
  - `SIGNAL_POINT_FAULT` を 12 分、`PASSENGER_SURGE` を 8 分（最低停車時分 60 秒）へ調整し、運行整理ペインに残り時間カウントダウンを追加。
  - 再生倍率セレクタに `30x` / `120x` を追加。
- `package.json`・`/api/health` を `0.16.0` へ同期し、単体テスト・E2E テスト・ドキュメントを更新。

### 設計決定 (ADR)

#### ADR-021: 42km・8駅・48本過密ダイヤの軽量拡張と現実的な支障継続時間
- **背景**: 優等列車の退避・緩急接続をより明確に体験できるマップ規模と過密ダイヤ、および車両故障・非常停止・強風不通の現実味ある時間・影響範囲が求められた。
- **決定**:
  - グリッドセル数を `7,840 → 9,000`（+15%）に抑えて `cellSizeM = 350m` で `42.0 × 26.25 km` に拡大し、8 駅幹線・48 本ダイヤ・終端 `p1`/`p2` 折返し分離＋衝突自動シフトを採用。
  - 支障種別ごとに時間経過・確認待ち・広域範囲（`affectedZone` / `affectedEdgeIds`）をモデル化し、マップと運行整理パネルで可視化する。
- **影響・利点**:
  - 5 つのランダムシードすべてで `badR=0`, `fatal=0`, `done=48/48`, `stuck=0`、`stepSimulation(600)` 約 `211〜240ms` の軽快さを両立しつつ、退避・緩急接続と本格的な運転整理を楽しめるようになった。

---

## [0.15.1] - 2026-12-31

### 修正内容
- **ホーム手前スロート（逆向き出発信号付近）での誤一時停止を修正（`src/core/control.ts`）**:
  - `evaluateControlAuthority` 内 `getOccPlatformSet()` が、他列車の通過履歴 `traveledEdges`（直近 6 エッジ）を編成全長 `remTail > 0` を考慮せず無条件に走査して番線占有扱いにしていた不具合を修正。
  - `computeSignalAspects` と同じ `remTail = computeTrainLengthM(o.cars) - oHeadProg` による実後尾判定へ統一し、先行列車がすでにホームを抜けて次駅間・次駅へ進出済みの場合は誤って「同番線占有」でホーム入口手前に一時停止しないようにした。
- **回帰テスト・バージョン同期**:
  - `tests/unit/simulation.test.ts` に `PASSENGER_SURGE` 遅延発生時の 3,600 秒間スロート誤停止 0 件検証テストを追加。
  - `package.json`・`/api/health` を `0.15.1` へ同期。

### 設計決定 (ADR)

#### ADR-020: 無信号番線ガード（`getOccPlatformSet`）の編成実後尾長判定への統一
- **背景**: 遅延が発生して車間が詰まった列車が、場内信号通過後のホーム手前スロート（逆向き出発信号機の直前）で一時停止する事象が報告された。調査の結果、先行列車が 1 駅先まで進出済みで信号現示は進行しているにもかかわらず、`traveledEdges` に残った過去エッジを無条件に番線占有と誤認していた。
- **決定**: `getOccPlatformSet` でも `remTail > 0` の間のみ過去エッジを占有集合へ追加するよう `computeSignalAspects` と判定基準を統一する。
- **影響・利点**: 先行列車が物理的にホームを抜け次第、後続列車は一時停止せずスムーズに進入できるようになる。

---

## [0.15.0] - 2026-12-31

### 変更内容
- **出発信号機が青（進行）にならず列車が進めない重大バグの根本修正**:
  - `src/core/control.ts`:
    - `EdgeSpan` に `postGuardOverlap?: boolean` を追加し、`buildRouteLocks` で起点番線（`originPlatformKey`）および他ホームの出発信号保護後オーバーラップ区間を `platformKeys` 相互排他ロックから除外。これにより、駅ホーム上の出発信号機が自己番線ロックや隣ホームの待機列車で赤（`R`）に固定される問題を解消。
    - `getSignalTopologyCache` の前方経路探索 `walk` に接線連続性チェック（内積 `< -0.15` を除外）を追加し、合流分岐器での 180° スイッチバック逆走探索を根絶。
    - アイドル時の複数分岐ソート（直線本線優先）と、接近列車の意図経路マッチ厳密化（一致エッジ数最大）を導入。
  - `src/core/autogen.ts`:
    - 自動生成時の駅ホーム出発信号機配置をホーム先端寄り（`t = 0.96 / 0.04`）へ調整し、停車位置（ホーム端 `28m` 手前）より確実に前方に位置するように修正。
  - `src/core/simulation.ts`:
    - `computePlatformStopProgressM` を追加し、手動設置・旧 `.tnet` を含め前方出発信号機の確実に手前（`18m`）で停車できるようクランプ。
    - 途中駅直通停車時に `currentLegStepIndex = 0` を整合させ、停車待機中から次区間の出発信号機へ正しく接近認識を伝達。
    - `applyInPlacePlatformTurnback` に同一ホーム半エッジ・同一方向への続行発車（出庫回送→始発列車等）を追加し、`番線不一致（ワープ防止抑止）` の誤発火を解消。
    - `latchSignalsOnEdge` で進行現示で信号機を通過した直後の1サブステップに占有赤復帰した場合も `passedSignalSinceStation = true` を維持するよう修正。
- **文字情報表示プルダウン＆「非表示」廃止＋項目別「表示／選択時のみ」1クリック切替（`src/client/canvas/mapCanvas.ts`, `src/client/main.ts`, `src/client/styles/main.css`）**:
  - `#sel-label-mode` プルダウンおよび `"none"`（非表示）モードを廃止し、`駅名`・`列車`・`信号`・`線路` の 4 項目それぞれを `表示` ↔ `選択時` の 2 状態で独立切替できるトグルボタン群（`#btn-label-station` / `#btn-label-train` / `#btn-label-signal` / `#btn-label-track`）へ刷新。
- **「選択・編集」対象フィルタに「線路以外」を追加**:
  - `#sel-select-filter` に `対象: 線路以外`（`non-track`）を追加し、駅・車庫・信号・列車のみを選択対象（線路エッジおよび単なる線路分岐ノードを除外）に絞り込めるよう対応。
- `package.json`・`/api/health` を `0.15.0` へ同期し、単体テスト（出発信号機開通・自己/隣ホーム非赤化・デフォルト路線全22列車完走）および E2E テスト（項目別ラベル切替・「線路以外」フィルタ）を追加。

### 設計決定 (ADR)

#### ADR-019: 出発信号機の起点番線ロック分離・通過防護ラッチ強化と、項目別ラベル切替 UI
- **背景**: 運行再生時に出発信号機が赤（`R`）に固定されて発車できない症状、および「駅名のみ常時表示したい」「線路以外の駅・信号・列車を選びたい」という UI 操作上の課題が報告された。
- **決定**:
  - 信号機が保護する下流区間から自番線（`originPlatformKey`）と保護済み隣ホームオーバーラップの `platformKeys` ロックを除外し、180° 探索禁止・停車目標の信号手前クランプ・同一ホーム続行発車・占有赤復帰時の通過フラグ維持を一括適用する。
  - 文字表示モードから「非表示」と一括プルダウンを廃止し、4 項目（駅名・列車・信号・線路）の `表示 / 選択時` 独立トグルに整理する。
  - `SelectTargetFilter` に `"non-track"` を追加する。
- **影響・利点**:
  - 複数ランダムシード（`20261230` / `1001` / `2025`）の 3 時間運行シミュレーションで全 22/22 列車がスタック 0 件で完走することを確認した。
  - 地図の視認性調整と駅・信号・列車選択の操作性が大幅に向上した。

---

## [0.14.0] - 2026-12-31

### 変更内容
- **新規マップ自動生成の複線統一・3番線以上駅の分岐/合流スロート化・`R>=160m` 保証（`src/core/autogen.ts`）**:
  - 駅間本線はすべて**複線（下り1本・上り1本）**に統一し、旧4線直結や不要な中間番線直結線を廃止。
  - ホーム数 3 以上の駅（`st-2`〜`st-5`）は直前・直後に複線↔複数ホームの分岐・合流スロート（`*-tw-*` / `*-te-*`）を挟み、主本線は直線通過・副本線/中線は滑らかな S 字分岐（`#12`）で接続する一般的な配線構造へ変更。
  - 安全な3次ベジェソルバ `solveSafeEdgeGeometry` を導入し、両端シーサス渡り線・車庫入出庫線・単線支線を含む全エッジで複数ランダムシードにわたり `minCurveRadiusM >= 160m`（急曲線警告ゼロ）を保証。
- **信号モデルの簡略化（`allowBackEntry`）・自動場内判定・両方向矢印描画**:
  - `TrackSignal.allowBackEntry?: boolean` を追加し、ユーザーUIから分かりにくかった 4 種別選択（`閉塞 / 場内 / 出発 / 入換`）を撤廃。
  - 代わりに信号設置ツール・信号機エディタの両方で **`背面進入可`** チェックボックスのみを選択可能にし、**分岐または行き止まりを含む閉塞の信号機は自動で場内相当（`YY` 警戒）として動作**するよう `getSignalTopologyCache`（`src/core/control.ts`）で自動判定。
  - [mapCanvas.ts](file:///c:/Users/muroz/Documents/programming/train-simulator/src/client/canvas/mapCanvas.ts) で、背面進入可能な信号機に**両方向の三角矢印**を描画し、通常の単方向信号機と一目で識別できるよう改善。
- **ツールバーのコンテキスト表示化（`src/client/main.ts`, `src/client/styles/main.css`）**:
  - 選択中ツール（`選択・編集` / `線路敷設` / `駅設置` / `車庫設置` / `信号設置`）に対応する設定項目のみをツールバーに表示するよう整理（`[data-tool-opts]`）。
- `package.json`・`/api/health` を `0.14.0` へ同期し、複数シード `R>=160m`・背面進入/自動場内・ツールバー表示切替のテストを追加。

### 設計決定 (ADR)

#### ADR-018: 複線統一＋スロート分岐自動生成、背面進入フラグ統合・両方向矢印可視化、ツール別UI
- **背景**: 自動生成路線で駅間がホーム数分ばらばらに接続されたり一部シードで `R<160m` 警告が出る点、背面進入可否が信号の外観に出ず種別区分も手動指定が煩雑な点、ツールバーに非選択ツールの設定が常時並んで煩雑だった点を改善する必要があった。
- **決定**:
  - 自動生成時は駅間を複線統一し、3番線以上の駅には必ず前後スロート分岐/合流を挟む。全エッジを `solveSafeEdgeGeometry` で生成し `R>=160m` を担保する。
  - 信号機は `allowBackEntry` の有無だけで制御・外観（両方向矢印）を切り替え、場内信号機相当の警戒現示判定は閉塞内の分岐・終端有無から自動化する。
  - ツールバーのサブ設定はアクティブツール分だけを表示する。
- **影響・利点**:
  - 初期生成路線が現実的で急曲線警告ゼロとなり、信号設定がシンプルかつ見た目で判別しやすくなり、ツールバーもすっきりした。

---

## [0.13.0] - 2026-12-31

### 変更内容
- **単方向出発信号機・留置線入換信号機と背面進入（実物準拠）**:
  - `getEdgeAllowedDirections`（`src/core/control.ts`）を更新し、駅ホーム（`platform`）上の出発/入換信号機および車庫留置線（`stabling`）上の入換信号機は「発車側の進路制御」を担い、背面側からの進入（到着・入庫）を妨げない実物準拠ルールへ変更。`getSignalTopologyCache` も同関数を単一ソースとして利用するよう統合。
  - `buildDepotTopology`（`src/core/topology.ts`）では入口ネックの双方向入換信号機を維持しつつ、各留置番線口を**単方向の出庫用入換信号機のみ**に変更。
  - `autoGenerateTrackNetwork`（`src/core/autogen.ts`）で駅ホーム出口の仮設 `入` 信号を廃止し、**単方向の出発信号機のみ**を配置。頭端式ターミナル駅でも手前スロートの場内信号機が各分岐先の独立閉塞を持ち、出発信号機の背面から各番線へ入線・在線番線回避（空き番線のみ開通）・行き止まり注意現示（`Y`/`YY`）を行う。
  - 信号機エディタに **`種別`**（`閉塞` / `場内` / `出発（背面進入可）` / `入換（背面進入可）`）を追加し、信号設置時もエッジ役割から自動判定（`platform`→`starter`、`stabling`/`depot_lead`→`shunt`、その他→`block`）。
- **駅名・車庫名の非破壊リネーム機能**:
  - 純粋関数 `renameStationOrDepot`（`src/core/topology.ts`）を追加し、配線・信号・位置を再構築せずにグループ名と所属ノード名を一括更新。
  - `配線・設備` タブに **`名称変更`** ボタン（`#btn-rename-group`）と `Enter` キー即時反映を追加。`名称・番線を反映` も構成未変更時は非破壊リネームのみを実行。
- **駅・車庫のグループ一括削除**:
  - 純粋関数 `deleteStationOrDepotGroup`（`src/core/topology.ts`）を追加し、所属ノード・エッジ・ホーム・信号・分岐器・接続外部エッジを一括削除。
  - 駅内または車庫内のいずれかの線路・ノードを削除した場合（および**車庫内の信号機**を削除しようとした場合）はグループ全体を一括削除（`駅を削除` / `車庫を削除` / `車庫ごと削除` ボタンも設置）。駅ホームの信号機と本線信号機は個別削除可能。
- `package.json`・`/api/health` を `0.13.0` へ同期し、単体テスト・E2E テストを追加。

### 設計決定 (ADR)

#### ADR-017: 単方向出発/入換信号の背面進入モデルと駅・車庫グループ単位管理
- **背景**: 折返しのあるターミナル駅や車庫留置線において、出発・入換信号機を双方向ペアで配置すると信号機が増え複雑になり、実物の「場内信号機（入口側）が各分岐先ホームの進路・閉塞を持ち、出発信号機は発車方向のみを向く単方向信号」という構造と乖離していた。また、駅・車庫の名称変更手段が再構成ボタンに埋もれており、構成要素を1本ずつ削除すると壊れた部分駅・部分車庫が残留する問題があった。
- **決定**:
  - `getEdgeAllowedDirections` を単一ソースとして、ホーム上の `starter`/`shunt` と留置線上の `shunt` を「背面進入可」とする。
  - 駅・車庫の名称変更を非破壊の `renameStationOrDepot` に分離する。
  - 駅・車庫内の線路/ノード（車庫は信号機も含む）削除を `deleteStationOrDepotGroup` による一括削除へ統一し、`Undo` で全体復元できるようにする。
- **影響・利点**:
  - ターミナル駅・車庫の信号構成が現実の鉄道に近づき見通しが大幅に改善され、名称編集・設備削除の誤操作も防げるようになった。

---

## [0.12.0] - 2026-12-31

### 変更内容
- **車庫入換信号機 & 駅出発信号機の自動設置**:
  - `TrackSignal["kind"]` に `"shunt"`（入換信号機）を追加。
  - `buildDepotTopology`（`src/core/topology.ts`）に 90m の入口ネックエッジ（`${id}-neck`）を追加し、入口ネックおよび**すべての留置番線口（`${id}-estab${slot}`）**へ双方向入換信号機を自動設置。`resizeDepotTracks` でも旧信号のクリーンアップと再生成を同期。
  - `autoGenerateTrackNetwork`（`src/core/autogen.ts`）で複数番線駅の各ホーム出口（`epe` / `epw`）へ、外部接続方向を保ったまま出発信号機（`kind: "starter"`）を自動設置。
- **対向分岐（分岐方向）の手前信号保護必須化**:
  - `computeRoutePath` および `runReachableDijkstra`（`src/core/topology.ts`）を 1bit 信号保護状態付き（`${nodeId}|${inEdgeId}|${protBit}`）に拡張。対向分岐（滑らかな物理出口が2本以上）は進行方向に信号を通過していないと進入不可、背向合流（出口が1本以下）は信号なしでも通過可能。
  - 到達診断（`analyzeStationReachability`）に新ステータス **`blocked_by_unprotected_turnout`**（`分岐信号なし` / マトリクス `無` / グラフ `分岐無`）を追加。
- **合流で結合された無信号ホームの同一閉塞化（`src/core/control.ts`）**:
  - `getSignalTopologyCache` 内に `expandMergeCoupledBlock` を追加。ある信号から分岐した複数ホームが下流の合流点まで出発信号なしで合流する場合、合流点へ流入する他ホーム・他線区も同一閉塞（`spans` / `platformKeys`）として逆向き結合し、1ホーム在線中は場内信号等が停止（`R`）を維持して他ホームへの同時入線を抑止。
  - 出発信号等を合流前に設置すれば各ホームが別閉塞として独立し、空いている番線へ入線可能。
- **無信号区間の前方在線・同番線重複入線・未保護対向分岐ガード（`src/core/control.ts`, `src/core/simulation.ts`）**:
  - `evaluateControlAuthority` に最大 1,200m の無信号前方スキャン（最初の進行方向信号で停止）を追加し、`obstacleStopDistM` / `unprotectedTurnoutStopDistM` を返却。
  - `stepSimulation` にハードクランプを追加し、無信号区間でも駅同一番線への重複入線や未保護対向分岐への進入を確実に停止防護。
- `package.json`・`/api/health` を `0.12.0` へ同期し、単体テストを追加。

### 設計決定 (ADR)

#### ADR-016: 対向分岐信号保護・車庫入換信号自動設置・合流結合閉塞の導入
- **背景**: 現実の鉄道では、車庫各番線に入換信号機が設置され、対向分岐の手前には必ず場内・入換信号機が配置される（発条転てつ器の背向合流は信号なしでも通過可）。また、分岐後に複数ホームがあり合流点まで出発信号がない配線では、連動装置上それらが同一閉塞区間として扱われる。従来の実装では車庫番線に信号がなく、分岐の保護有無や合流結合閉塞も未モデル化だったため、信号配置が悪い場合に同一番線への重複入線が発生していた。
- **決定**:
  - `buildDepotTopology` でネックと全留置番線に双方向入換信号機を自動設置し、駅ホーム出口にも自動生成時に出発信号機を配置する。
  - 経路探索・到達診断・運行制御の三層で「対向分岐には手前信号必須／背向合流は信号不要」を適用する。
  - 信号閉塞キャッシュ構築時に、出発信号なしで同一合流点へ集まる他ホームを逆向き BFS で同一閉塞に結合する。
- **影響・利点**:
  - 現実の連動装置・停車場の考え方に忠実な閉塞表現となり、信号未設置・配置不良時にも重複入線や無防護分岐進入が発生しなくなった。

---

## [0.11.0] - 2026-12-31

### 変更内容
- **通過駅（`pass: true`）走行のシームレス化（`src/core/simulation.ts`）**:
  - 移動ループ内で途中通過駅に到達した際、`reachedStation` へ落として停止・座標スナップ・残り移動距離破棄を行わず、後続レグへ直接切り替えて同一サブステップ内の残り距離を引き続き走行するよう修正。通過前のホーム半エッジも `traveledEdges` へ保持し、複数両の後尾車両が滑らかに通過。
  - エッジを跨ぐたびに `latchSignalsOnEdge` で信号通過ラッチを更新し、通過駅を越えた先の信号・交差・先行列車も `upcomingSteps` へ先読みするマルチレグ走査を追加。
  - 駅通過速度制限（110 km/h）をホーム上または通過駅手前 200m 以内のみに限定し、高速区間での不要な減速を解消。
- **前スジ到着番線 ≠ 次スジ出発番線の検出・警告・自動修正・実行時ワープ防止**:
  - `detectNetworkConflicts`（`src/core/topology.ts`）および `getTrainsetDuties`（`src/core/timetable.ts`）を拡張し、同一駅/車庫グループ内の番線不一致（`cf-warp-plat-*` / `platformMismatchCount`）を警告として明示。
  - 純粋関数 `alignTrainsetTurnbackPlatforms` を新設し、到着側・出発側・共通番線の3段階探索で到達可能性を検証した上で自動修正。`assignTrainToTrainset`・`changeTrainStopPlatform` での自動同期および、警告欄の 1 クリック **`番線不整合を自動修正`** ボタンを追加。
  - `createInitialSimulationState` で起動時に到達可能な番線不一致を自動補正し、`enterLegStart` では物理的に連続しない前列車→次列車の発車を `番線不一致（ワープ防止抑止）` として抑止することで運行再生時のワープを完全防止。
- **「時刻表・運用」標準高さでのボタンクリッピング解消（`src/client/styles/main.css`）**:
  - `#panel-timetable` と `.split-grid > .panel-section` の `overflow: hidden` を廃止し、標準高さ（38%）でもスムーズに縦スクロールして全ボタンへ到達可能に変更。`align-items: stretch` を維持しつつ `#form-add-custom-train` をコンパクト化し、左右カラムの高さ一致と右下余白ゼロを両立。
- **運行再生中のスジ図・運行整理タブ等のスクロール位置保持（`src/client/main.ts`）**:
  - `preservePanelScrollAndFocus` を `scrollTop` / `scrollLeft` 両対応に強化。
  - 再生ループの 500ms スジ図更新を `refreshDiagramSvgOnly` に分離し、ツールバーやパネルのスクロール状態を破壊せず `.diagram-wrap` 内 SVG のみ差し替え。`renderDispatchPane` にも `preservePanelScrollAndFocus` と `data-scroll-key="dispatch-logs"` を適用。
- `package.json`・`/api/health` を `0.11.0` へ同期し、単体テスト・E2E テストを追加。

### 設計決定 (ADR)

#### ADR-015: 通過駅連続遷移・番線一致保証・常時スクロール可能レイアウト
- **背景**: v0.10.0 の利用確認により、(1) 通過駅がレグ境界で処理され先読み欠落・残り距離破棄・過剰速度制限の可能性があった、(2) 同一駅グループ内の別番線折返しで警告が出ず運行再生時にワープが発生していた、(3) 左右均等高さ化のため付与した `overflow: hidden` により標準 38% 高さで「列車を追加」ボタンが隠れていた、(4) 運行再生中の定期再描画が `innerHTML` を全置換しスクロール位置を 0 へリセットしていた、という課題が確認された。
- **決定**:
  - 通過駅はレグ境界で停止判定へ落とさず、移動ループ内での連続エッジ遷移とマルチレグ先読みで扱う。
  - 番線一致は「静的検出・警告」「編集時/一括自動修正」「実行時ゼロワープ抑止」の三層で保証する。
  - レイアウトは `overflow: hidden` によるクリップを避け、`align-items: stretch` + 親コンテナ縦スクロールで情報密度と操作到達性を両立する。
  - 再生中の定期更新はスクロール状態を保存・復元し、スジ図は SVG コンテナのみを部分更新する。
- **影響・利点**:
  - 通過列車が自然な速度と連続位置で走行し、折返し時のワープや再生中のスクロール巻き戻り・ボタン隠れがすべて解消された。

---

## [0.10.0] - 2026-12-31

### 変更内容
- **スジ追加フォームの簡素化 & 編成連動両数**:
  - `#form-add-custom-train` から分かりにくかった「出庫車庫」「入庫車庫」「両数」入力を削除。出庫・入庫は始発/終着に車庫を選んで回送スジを追加する直観的な運用へ統一。
  - `createCustomTrainSchedule` の `cars` を省略可能にし、未割当スジは `cars: 0, capacity: 0`（表示: `編成未割当`）で保持。車両編成を割り当てた際に両数・定員が自動決定されるよう `syncTrainsetAssignments` を徹底。
- **種別・停車駅設定（`TrainClassPreset`）& 通過による時刻自動調整**:
  - `Timetable.classPresets` を追加し、`時刻表・運用` に新サブタブ **`種別・停車駅設定`**（`#btn-subtab-classes`）を新設。種別（普通/快速/特急/回送）ごとに各駅の **停車/通過** と任意の **下り/上り到着番線**（自動または 1〜N 番線）を設定可能。
  - スジ新規作成・次運用追加・`既存の種別列車へ反映` ボタン時に、停車/通過と到着番線を反映し、通過駅は停車時分 0 秒・加減速ロスなしの所要時間で時刻を自動調整（`recalculateTrainStopTimes`）。
- **通過時刻のデフォルト未設定化（`passTimeSpecified`）**:
  - `TrainStop.passTimeSpecified?: boolean` を追加。通過駅はデフォルトで着時刻欄に `レ`、発/通過時刻欄を空欄（`placeholder="通過(任意)"`）で表示し、内部では前後アンカー間を線形補間（`interpolateUnspecifiedPassTimes`）してスジ図・シミュレーションへ反映。
  - 任意の通過時刻を入力した場合のみ `passTimeSpecified: true` で固定し、空欄に戻すと自動補間へ復帰。シミュレーションの定時調整ペーシングも時刻未設定の通過駅をスキップして次停車/時刻指定駅を目標とする。
- **車庫留置線重複の修正 & 留置番線 UI**:
  - `changeTrainStopPlatform` が車庫ノード（`depotGroupId` / `stablingSlot`）の番線変更にも対応するよう修正し、`originDepotNodeId` / `returnDepotNodeId` / 編成 `homeNodeId` も同期。
  - `車両編成・割当` タブの編成作成（`#ts-new-home`）と編成編集（`#sel-duty-home`）に車庫別の留置番線（使用中/空き表示）ドロップダウンを追加し、`updateTrainsetSpec` で同車庫内の出庫・入庫スジ端ノードも自動追従。
  - `autoResolveDepotSlotOverlaps` および 1 クリック **`留置番線の重複を自動解消`** ボタンを警告欄・編成タブ・配線タブに追加し、空き編成（担当列車 0 本）の留置番線重複も検出するよう強化。
- **「時刻表・運用」の左右均等フルハイト UI 調整**:
  - デスクトップで `.split-grid` を `align-items: stretch` のフルハイト flex 構造へ刷新し、ハードコードされた `max-height: 130px/165px` を廃止して `.panel-scroll-box` / `.panel-fixed-foot` による無駄な右下余白ゼロのレイアウトに改善。
- `package.json`・`/api/health` を `0.10.0` へ同期し、単体テスト・E2E テストを追加。

### 設計決定 (ADR)

#### ADR-014: スジ・種別停車プリセット・通過時刻任意化・車庫留置番線同期の統一設計
- **背景**: v0.9.0 の利用確認により、(1) スジ作成時の「出庫車庫」「入庫車庫」の意味が不明で両数も編成割当と二重管理になっていた、(2) 種別ごとの停車駅・任意到着番線を一元設定し通過時に時刻自動短縮・通過時刻デフォルト未設定にしたい、(3) 「時刻表・運用」の左右高さ不揃いで右下に空きが出る、(4) 車庫留置番線重複を解消する UI/ロジックが欠落していた、という課題が判明した。
- **決定**:
  - スジは純粋な「いつ・どこを走るか」に専念させ、両数は `TrainsetSpec` を単一ソースとする。
  - `TrainClassPreset` と `recalculateTrainStopTimes` / `interpolateUnspecifiedPassTimes` を純粋コア関数として分離し、通過時刻未指定でもスジ図・定時調整ペーシングが破綻しない設計とする。
  - 車庫留置番線は `stablingSlot` ノードを単一ソースとし、`changeTrainStopPlatform` / `updateTrainsetSpec` / `autoResolveDepotSlotOverlaps` のいずれから変更しても編成・出庫/入庫スジが一致するように同期する。
- **影響・利点**:
  - ダイヤ作成の入力負担が大幅に減り、現実の鉄道ダイヤ作成（種別停車・通過 `レ`・編成両数・車庫番線管理）に近い自然な操作性を実現。

---

## [0.9.0] - 2026-12-31

### 変更内容
- **タブ切替・再描画時の入力状態完全保持（永続パネル＋下書き状態 `uiDrafts`）**:
  - 下部ペインの 4 タブ（`#panel-diagram` / `#panel-timetable` / `#panel-dispatch` / `#panel-track`）を常駐 DOM 化し、`dirtyPanels` による差分再描画へ変更。別タブへ移動しても DOM や未確定の入力内容が破棄されない。
  - さらに `uiDrafts`（`customTrainDraft`・`trainIdentityDraftById`・`newTrainsetDraft`・`dutyEditDraftById`・`dutyAppendDraft`・`edgeDraftById`・`groupDraftById`・`signalDraftById`）を導入し、データ変更に伴う再描画でも入力中の文字・選択・チェック状態を保持する（反映／新規マップ読込時のみクリア）。
  - `preservePanelScrollAndFocus` により、テーブルのスクロール位置とフォーカスを編集後も維持。
- **操作性・UX 摩擦の解消**:
  - **Undo / Redo（元に戻す / やり直し）**: トップバーの `#btn-undo` / `#btn-redo` および `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`（最大 30 件・`structuredClone` スナップショット）を追加し、`ダイヤ初期化`・`路線自動生成`・`削除` 等を 1 操作で復元可能に。
  - **信号プリセット連動修正**: 「配線・設備」タブで `#sig-preset`（3/4/5現示）を変更した際に `YY/Y/YG` チェックボックスを即時更新し、チェック手動変更時は自動で `custom` へ切替。
  - **信号クリックによるタブ強制切替の廃止**: 対象フィルタが `signal` または配線タブ表示中以外では作業中タブを奪わず通知バナーで案内。
  - **ショートカット・入力補助・バリデーション**: `Ctrl/Meta/Alt/IME変換中` の誤パン防止、`setBottomCollapsed` 統一、単一行入力の `Enter` 反映、柔軟な時刻パース（`7:5` / 全角 `０７：１５` 等）と不正入力警告、地図から経由地選択ボタンのトグル表示。
  - **複数番線駅での逆方向経路自動解決**: `computeBestStationRoute` を追加し、代表番線（`p1`）同士を指定したカスタム列車追加や折返し運用追加で、信号方向を満たす最適番線ペア（例: `p2→p2`）を自動選択することで偽の「到達不能」を解消。
- **到達経路図（接続診断）サブタブ & 原因別診断**:
  - `src/core/topology.ts` に単一始点有向 Dijkstra（`MinHeap`）・`analyzeStationReachability`（`WeakMap` キャッシュ）を追加。各駅・車庫ペアを `到達可` / `信号逆向` / `分岐逆向` / `未接続` に分類し、直接隣接リンク（双方向・片道・信号逆向ブロック）を抽出。
  - `src/client/canvas/reachabilitySvg.ts` による CAD 調インタラクティブ SVG グラフ、`時刻表・運用` 内の第 3 サブタブ **`到達経路図（接続診断）`**、全駅×全駅マトリクス、出発番線切替、メイン地図上の到達可能ルート強調、および「到達不能」箇所からの 1 クリック遷移を追加。
  - `formatNodeDisplayName` により競合メッセージを内部ノード ID ではなく `中央駅(2番線)` 等の可読名で表示。
  - 列車追加フォーム（`#form-add-custom-train`）に任意経由地 `#ct-wp` とリアルタイム到達確認 `#ct-reach-box` を追加。
- `package.json`・`/api/health` を `0.9.0` へ同期し、単体テスト・E2E テストを追加。

### 設計決定 (ADR)

#### ADR-013: 永続タブ DOM・下書き保持・Undo/Redo・到達経路図（接続診断）の導入
- **背景**: 「時刻表・運用」で入力した文字や設定が「配線・設備」等へ移動するたびに失われる問題や、誤操作を戻せない点・信号プリセットがチェックに反映されない点・複数番線駅での偽「到達不能」・「到達不能」の原因と到達可能範囲が分かりにくい点など、実作業上の摩擦が確認された。
- **決定**:
  - 4 タブの DOM を破棄せず表示切替のみにする常駐パネル構成と、再描画耐性のある `uiDrafts` を二重で採用する。
  - 到達可否解析は `computeRoutePath` と同一ルール（信号許可方向・直前エッジ逆戻り禁止・接線連続性）で `MinHeap` 単一始点探索を行い、既定グラフ単位で `WeakMap` キャッシュする。
  - SVG グラフと全駅マトリクスを外部ライブラリゼロで実装し、軽量バンドル制約を維持する。
- **影響・利点**:
  - タブを往復しながらのダイヤ・配線作業がストレスなく行え、到達不能時の原因（信号逆向／分岐逆向／未接続）と到達可能範囲が一目で把握できるようになる。

---

## [0.8.0] - 2026-12-31

### 変更内容
- **マップ移動境界クランプ & 線路敷設中の全ツールパン対応**:
  - `mapCanvas.ts` に `clampPan()` を追加し、マップの 4 端が表示画面の中央に達した時点でそれ以上外側へ移動できないように制限。
  - 線路敷設中を含む全ツールで **右ドラッグ（>5px）・中ボタンドラッグ・`Shift/Alt+左ドラッグ`・`WASD`/矢印キー** によるマップ移動を可能にし、ドラッグなしの短い右クリック（<=5px）のみ連続敷設を中断するように改善。
- **減速信号（`YG`）の青系配色化**:
  - `src/client/format.ts` の `signalAspectColor("YG")` を緑系 `#65a30d` から視認性の高い青系 `#2563eb` へ変更。
- **対象別選択フィルタ & 文字情報表示モード**:
  - 工具バーに `#sel-select-filter`（`対象: すべて / 線路 / 駅・車庫 / 信号 / 列車`）と `#sel-label-mode`（`文字: 通常 / 選択時のみ / 非表示`）を追加。地名・駅/車庫名・列車情報・信号現示文字・曲線半径ラベルを一括制御可能にし、留置中編成のクリック選択にも対応。
- **下部ペインのマップ側への拡大・リサイズ**:
  - マップと下部ペイン間にドラッグ可能な水平リサイザー（`#pane-resizer`、下部高さ `16%〜84%`）および 1 クリックの `拡大 / 標準` ボタン（`#btn-expand-bottom`）を追加。
- **折返し駅での即時向き反転 & 最後尾ホーム端からの無ワープ出発**:
  - `simulation.ts` に `applyInPlacePlatformTurnback`（2両の Case B / 4両以上の Case A 両対応）を実装。途中駅折返し・終着→次列車引継ぎ折返しのいずれも、到着した瞬間に前照灯・進行方向表示を逆方向へ反転させ、車両占有区間（最後尾＝ホーム端 `28m` 手前）を 1mm も動かさずに逆向きへ出発させる。
  - `ParkedTrainset` に `arrivedEndSign` を追加し、`drawParkedTrainsets` で折返し待機中の最後尾固定・前照灯反転を描画。
- **片道列車ダイヤ（スジ）と車両編成（割当）の完全分離**:
  - `Timetable.trainsets?: TrainsetSpec[]` を独立エンティティとして追加し、`ensureTrainsets` / `syncTrainsetAssignments` / `createTrainset` / `deleteTrainset` / `updateTrainsetSpec` / `assignTrainToTrainset` / `getUnassignedTrains` を実装。
  - 「時刻表・運用」タブを **`列車ダイヤ（スジ）`** と **`車両編成・割当`** の 2 層分離 UI へ刷新。編成を削除しても片道スジは「未割当」として残り、任意の編成への割当・移管・解除が自由に行える。
- `package.json`・`/api/health` を `0.8.0` へ同期し、単体テスト・E2E テストを追加。

### 設計決定 (ADR)

#### ADR-012: 列車スジと車両編成の分離・折返し位置無ワープ反転・操作性改善
- **背景**: v0.7.0 の利用確認により、(1) マップ外へ際限なく移動でき敷設中に右ドラッグ移動ができない、(2) 減速信号（`YG`）が進行（`G`）と見分けづらい、(3) 列車/信号/駅/線路の選択絞り込みや文字情報非表示・下部ペイン拡大ができない、(4) 折返し駅で到着後に向きが変わらず発車時にワープして見える、(5) 片道列車ダイヤ（スジ）と車両編成（運用割当）を分離したい、という要望が確認された。
- **決定**:
  - パン境界はマップ 4 端が画面中央を越えない範囲で常時クランプし、右ドラッグ等のパン入力はツール状態より最優先で処理する。
  - `YG` は青系（`#2563eb`）へ変更し、選択フィルタと文字表示 3 モード・下部ペインリサイザーを工具バー・分割バーとして最小構成で備える。
  - 折返しは `trainLenM - arrivedProgM` による物理ホーム半エッジ上の座標変換（Case A/B）で行い、停車中の向き反転と発車時の最後尾固定を両立する。
  - `TrainsetSpec` を独立配列として分離し、スジ（`trains[]`）と編成割当（`trainsets[].assignedTrainIds`）の単一ソース同期を採用する。
- **影響・利点**:
  - 大規模ダイヤ編集・広域配線作業の操作性と視認性が大幅に向上し、折返し挙動と運用管理が現実の鉄道計画業務に近づく。

---

## [0.7.0] - 2026-12-31

### 変更内容
- **単線対向・同一番線同時入線・合流・平面交差の連動鎖錠（相互排他）**:
  - `src/core/bezier.ts` に全非隣接エッジペアの幾何交差パラメータを返す `findCrossingWithParams`（AABB 事前フィルタ＋12分割交差判定）を追加。
  - `src/core/control.ts` の `computeSignalAspects` を 3 段階連動アルゴリズムへ強化：
    1. 稼働列車の全長占有・駅滞泊中編成（`parkedTrainsets`）による番線占有・交差支障をチェック。
    2. 接近優先度順（接近有無→距離→列車種別→本線優先）に、単線方向鎖錠（`singleTrackDirs`）・駅番線鎖錠（`platformKeys`: `epw_k + epe_k` 統合）・平面交差鎖錠（`crossingKeys`）・合流進入鎖錠（`convergingEntryEdges`）を相互排他取得。競合する信号はアイドル時を含め強制 `R`（停止）に鎖錠。
    3. 鎖錠 `R` を起点に上流へ逆向き現示連鎖（`R → YY/Y → YG → G`）を実施。
  - `evaluateControlAuthority` および `simulation.ts` に無信号交差の支障停止距離（`crossingStopDistM`）とハードクランプを追加し、交差衝突を物理的にゼロ化。
  - `src/core/topology.ts` の `detectNetworkConflicts` に平面交差の同時刻帯通過警告 `crossing_collision` を追加。
- **線路上重ね信号描画＆双方向両半円アイコン＆全交差ダイヤモンド描画**:
  - `src/client/canvas/mapCanvas.ts` の信号機横オフセットを撤廃し、隣接する複線・複々線でも所属線路が一目で分かるよう線路中心線上に白縁取りハロー付きで重ね描画。
  - 同一位置・近接の順逆信号ペアを1つの双方向信号円（`-x` 側半円＝順方向接近側現示色、`+x` 側半円＝逆方向接近側現示色、両端ミニ三角、左右クリックで個別選択）に統合描画。
  - `handlePlaceSignal` で双方向設置時は同一 `t` 座標に配置し、「配線・設備」タブに反対側信号への切替ボタンを追加。
  - グラフ上の全幾何交差（平面交差・両渡り）にダイヤモンド記号を描画。
- `package.json`・`/api/health` を `0.7.0` へ同期し、単線対向・同一番線・異番線・平面交差の連動鎖錠＆衝突ゼロ単体テストを追加。

### 設計決定 (ADR)

#### ADR-011: 進路資源ベース相互排他連動鎖錠と線路上双方向両半円信号アイコン
- **背景**: v0.6.0 では単線エッジや同一番線への逆方向進入・平面交差する2線路の双方信号が同時に進行系現示を出せる経路が残っており、また信号機が線路脇にオフセット表示されていたため複線・複々線や双方向区間でどの線路の信号か視認しづらかった。
- **決定**:
  - 信号ごとに開通進路が占有する排他資源（単線方向・駅番線統合キー・全エッジ幾何交差キー・合流進入先）をキャッシュし、接近優先度順の相互排他ロックにより、競合ペアが同時に `!= R` になることを数学的に不可能とする。
  - 信号アイコンを線路中心線上に白縁取り付きで配置し、双方向信号は両半円へそれぞれの現示色を表示する。
- **影響・利点**:
  - 単線正面衝突・同一番線対向進入・平面交差衝突を信号鎖錠と無信号防護の二重で防止し、隣接線路が多い構内でも所属線路と向き・双方向現示がひと目で判別できる。

---

## [0.6.0] - 2026-12-31

### 変更内容
- **編成単位の運用管理（運用番号・列車番号自動切替・編成運用表）**:
  - `TrainSchedule` に `dutyNumber`（終日共通の運用番号 例: `01運用`）および `dutyOrder`（編成内の運用順序）を追加。
  - 日本の鉄道慣例に沿った列車番号自動提案 `suggestTrainNumber`（下り=奇数・上り=偶数・回送=`回`接頭辞）を導入し、`autoGenerateTimetable` の全編成を `01運用 / 回801M→101M→102M→回802M` 等へ刷新。
  - `getTrainsetDuties`・`reorderTrainInDuty`・`appendDutyTrip`・`updateTrainIdentity` を純粋関数で実装し、「時刻表・運用」タブ内に `編成運用表（運用順・折返し）` サブタブを追加（運用順の `↑`/`↓` 入替・折返し列車追加・始発車庫へ入庫回送・運用番号一括変更・列車番号直接編集）。
- **ホーム先端停車位置目標（はみ出しゼロ）**:
  - `STATION_PLATFORM_LEN_M = 480m` に対して車両長定数を `TRAIN_CAR_LEN_M = 50m`, `TRAIN_CAR_GAP_M = 5m`（`control.ts` で物理演算・描画共通化）に統一。
  - `simulation.ts` に `findPlatformContinuation` を実装し、物理ホームエッジ停車時に進行方向先端（ホーム端 `28m` 手前）まで目標位置を延伸することで、最大8両編成（435m）まで全車両がホームスラブ内に収まるように修正。
  - `mapCanvas.ts` のズームアウト時の車両長異常膨張を撤廃し、走行中・駅留置・車庫留置のいずれも実寸長で先端位置（車止め手前 `30m` / ホーム端手前 `28m`）へ揃えて描画。
- **現実準拠の閉塞信号連鎖・厳格な SPAD（赤信号冒進）防止・半円黒塗り信号アイコン**:
  - `computeSignalAspects` を全面刷新し、WeakMap トポロジキャッシュ＋編成全長 `[tail, nose]` の軌道回路占有判定＋不動点反復（最大6パス）による下流信号からの逆向き現示連鎖（`R → YY(短閉塞・第1/第2場内・終端) / Y → YG → G`）を実装。接近中の自列車による自己赤化を完全排除。
  - 主要幹線に **第1場内（5現示）・第2場内（4現示）** の2段場内信号機を自動配置。
  - `stepSimulation` の 2 秒信号キャッシュ遅延を撤廃し毎サブステップ（1秒刻み）で最新信号を再計算。`evaluateControlAuthority` で前方 `1,500m` のマルチエッジ信号を先読みし、通過信号の速度制限をラッチ保持した上で、赤信号（`R`）手前 `6m` での絶対停止ハードクランプ（SPAD ゼロ）を適用。
  - 地図上の信号アイコンを「矢印側半円を黒塗り、対向列車側半円のみに現示色を表示」するデザインへ変更し、信号が向いている方向を直感的に判別可能にした。
- **OuDia / OuDiaSecond 方式の支線対応ダイヤグラム（スジ図）**:
  - `extractDiagramLines` でグラフから本線・支線（分岐駅含む）を自動抽出し、スジ図上部に `全線（分岐対応）` / `本線` / 各支線 のワンクリック切替バーを追加。
  - `全線（分岐対応）` では分岐区切り帯と分岐駅派生行を設け、非経由区間をスキップ描画（「経由なし」方式）し、分岐直通列車のみ細い連絡破線で接続。
- `package.json`・`/api/health` を `0.6.0` へ同期し、単体テスト・E2E テスト・ドキュメントを更新。

### 設計決定 (ADR)

#### ADR-010: 逆向き閉塞信号連鎖・絶対SPAD防止・ホーム先端停車・編成運用表・OuDia方式支線スジ図
- **背景**: v0.5.0 の実運用観察で、(1) 信号手前での自己赤化・2秒更新遅延・単一エッジ限定判定により赤信号に見えても進んでいるように見える、(2) 駅中央ノード基準停止＋低ズーム車両膨張によりホームから車両がはみ出す、(3) 折返し・回送時の列車番号が実運用規則（下り奇数／上り偶数／`回`）に沿わず、編成ごとの運用順序編集手段がない、(4) 支線が混在するスジ図で系統別表示や「経由なし」表現がない、という4点が課題となっていた。
- **決定**:
  - 閉塞信号は「厳密に前方区間のみの全長占有」＋「下流実信号現示からの不動点連鎖」＋「毎ステップ再計算＋赤信号手前6mの物理クランプ」で厳格化する。
  - 駅停車は物理ホームエッジ終端28m手前を停止目標とし、車両長はシミュレーション・描画で実寸（`50m + 5m`）を共有する。
  - 運用番号（終日固定）と列車番号（折返し・回送で切替）を明確に分離し、編成運用表で順序と次運用を編集可能にする。
  - スジ図は OuDia / OuDiaSecond の系統別表示および分岐駅重複・経由なし方式を採用する。
- **影響・利点**:
  - 信号現示と列車挙動が現実の閉塞制御と一致して赤信号冒進が物理的に起きず、駅ホームへの停車精度・信号向きの視認性・編成運用と支線ダイヤの見通しが大幅に向上する。

---

## [0.5.0] - 2026-12-31

### 変更内容
- **線路敷設時の接線方向自動反転（逆向き急カーブ防止）**:
  - `orientTangentTowardChord` を導入し、線路敷設の確定時・リアルタイムプレビュー時の両方で始点/終点の接線を「引き始め→引き終わり」の向きに自動反転して滑らかな接続曲線を生成するように修正。
- **車庫出庫スロット重複解消・ワープ防止・始終配置一致**:
  - 自動生成ダイヤ（`autoGenerateTimetable`）を車両運用チェーン（`F01〜F03` 西基地 `s1〜s3`、`F11〜F12` 東電留線 `s1〜s2`、`F21` 支線駅ホーム夜間滞泊）へ刷新。各編成は固有の留置スロットから重複なく出庫し、両端駅外側の実シーサスクロッシング（両渡り線）を経由して折返し、運行終了時に元の留置位置へ帰着する。
  - `detectNetworkConflicts` に `depot_slot_overlap`・`trainset_warp`・`fleet_balance_mismatch` 検出を追加。
  - `SimulationState.parkedTrainsets` と編成チェーン連携（`previousTrainId` / `nextTrainId`）を導入し、出庫前・折返し待機中・入庫後の編成を各自の物理スロット／番線上に重複なく描画。
- **運行再生の大幅高速化**:
  - `WeakMap<TrackEdge, ArcLengthTable>` による弧長テーブル＆バウンディングボックスキャッシュ（`getCachedArcLengthTable`）。
  - `stepSimulation` 内の毎サブステップ `evaluateTimetableKpis` 呼び出しを廃止し、事前 `Map` 索引化・信号計算 2 秒周期化・ループ外閉塞/留置/KPI 集約更新へ最適化。
  - `computeSignalAspects` / `buildBlockOccupancies` の事前インデックス化。
  - `mapCanvas.ts` のビューポートカリング・同色レール区間バッチ描画・グラフ単位キャッシュ（分岐次数・信号・渡り線ダイヤモンド）を実装。
  - `main.ts` の `cachedEval` / `cachedHighlight` キャッシュ、スジ図現在時刻線の直接移動（SVG 再構築 500 ms スロットル）、運行整理表の再描画スロットル（350 ms）を導入。
- `package.json`・`/api/health` を `0.5.0` へ同期し、単体テスト（接線反転・キャッシュ・運用整合・性能回帰）およびドキュメントを更新。

### 設計決定 (ADR)

#### ADR-009: 接線自動反転・閉ループ車両運用（始終配置一致）・再生ホットループ最適化
- **背景**: v0.4.0 の実操作確認により、(1) 既存線路から逆向きに新線を引くと接線が反転せず極端な急カーブになる、(2) 自動生成で車庫の同一位置から出庫・途中ワープ・始終配置不一致が起きる、(3) 運行再生時に毎サブステップ/毎フレームで `evaluateTimetableKpis`・Dijkstra・LUT 生成・SVG 全再構築が走り動作が重い、という 3 点の課題が確認された。
- **決定**:
  - 敷設時の接線ベクトルは常に弦ベクトル（引き始め→引き終わり）と同向きへ揃える（`orientTangentTowardChord`）。
  - 運行開始時と終了時の各編成配置（車庫スロットおよび駅滞泊ホーム）は原則一致させ、自動生成では全編成を重複なし・ワープなしの往復＋出入庫チェーンとして構築し、衝突検知でユーザー編集時の逸脱も警告する。
  - 運行中の評価は O(T) の軽量 KPI のみに絞り、幾何 LUT・グラフ索引・経路ハイライトをキャッシュし、UI の SVG/テーブル再描画をスロットルする。
- **影響・利点**:
  - どの方向へ引いても直感的かつ自然な曲率で線路敷設でき、車両が重なったりワープしたりしない現実的な運用表現になる。
  - 広域マップ・物理 1 線トポロジでも運行再生が滑らかに動作する。

---

## [0.4.0] - 2026-12-30

### 変更内容
- **広域連続需要マップ（支線・環状線対応）**:
  - マップ寸法を `11,000m × 4,500m` から `25,200m × 15,750m`（`112×70` セル・`225m` 格子）へ拡大。
  - 中央コリドー 5 都市に加え、南北エリアに 4〜6 都市（計 9〜11 都市核）を連続生成し、初期自動生成で単線支線も 1 本構成した上で、残りの都市へ自由に支線・環状線を敷設可能に。
- **1単位で増減できる線路数・駅番線・車庫留置線と物理1線トポロジ**:
  - `TrackCount` を `1..12` の任意整数に拡張し、工具バーおよび「配線・設備」タブに 1 単位ステッパー／数値入力（線路 `1〜12`・駅番線 `1〜12`・車庫留置線 `1〜16`）を導入。
  - 駅・車庫を雑な箱重ね描画から完全刷新し、物理 1 線エッジ群・実スロート分岐器・実ホームスラブ（`PlatformDeck`）・梯子状分岐・実留置線・車止め（`bumper`）で構成する真の配線トポロジ（`buildStationTopology` / `resizeStationTracks` / `buildDepotTopology` / `resizeDepotTracks`）へ移行。
  - `offsetCubicBezier`（4 点厳密 3 次補間）による等間隔平行オフセット敷設（`buildParallelTrackBundle`）と、複数エッジを跨ぐ列車連接描画（`traveledEdges`）を実装。
- **線路接続による渡り線自動形成と明示的描画**:
  - 独立した「渡り線」配置ツールを廃止し、`線路敷設`（1本）で隣接する既存線路同士を鋭角・短距離で接続すると自動的に `edgeRole: "crossover"`（推定番数 `#8/#10/#12/#16` ＆ `crossovers` 同期登録）となる仕組みへ刷新。
  - 渡り線エッジを藍鉄アクセントで強調し、交差地点（シーサスクロッシング等）に X 交差ダイヤモンド記号を描画。
- **自由設置・自由現示・自由制限速度・進行方向決定の信号機**:
  - `信号設置` ツールにより任意のエッジ上へ信号機（`TrackSignal`）を配置可能。エッジ上の信号向きによって許可進行方向（順方向一方通行・逆方向一方通行・双方向）が決定される。
  - 現示体系（3現示: 進行/注意/停止、4現示: +減速、5現示: +警戒、カスタム）および各現示の制限速度（例: 注意 50 km/h・55 km/h 等）を自由に設定でき、列車制御（`computeSignalAspects` / `evaluateControlAuthority`）および地図上のリアルタイム信号灯へ反映。
- **経由地（駅・信号・地点・線路）による経路一意化**:
  - 信号方向・分岐接線連続性を考慮した有向 Dijkstra 経路探索（`computeRoutePathWithWaypoints`）および支線・環状線での複数経路検出（`detectRouteAmbiguity`）を実装。
  - 「時刻表・運用」タブおよび地図クリック（`pick-waypoint`）から経由地を追加・削除でき、環状線周回（同一始発/終着駅）や支線経由の経路を確定可能。
- `package.json`・`/api/health` を `0.4.0` へ同期し、単体テスト・E2E テスト・ドキュメントを更新。

### 設計決定 (ADR)

#### ADR-008: 物理1線トポロジ・広域マップ・線路接続渡り線・自由信号・経由地経路一意化
- **背景**: v0.3.0 では駅・車庫が単一ノード上の箱描画で自由な構内配線ができず、線路数・番線数もプリセット単位であり、渡り線の位置視認・信号機による進行方向や現示制限速度の自由設定・支線/環状線の経路固定にも対応していなかった。
- **決定**:
  - マップを `25.2 km × 15.75 km` へ拡大し、駅（番線・スロート・ホームスラブ）・車庫（梯子分岐・留置線・車止め）・本線すべてを物理 1 線エッジの連結グラフで表現する（旧 `.tnet` v1 の `tracks: 2/4` 単一エッジは後方互換維持）。
  - 並設線路・駅番線・車庫留置線はいずれも 1 単位で増減可能とする。
  - 渡り線は独立スタンプではなく線路敷設による接続の結果として自動認識し、強調色・X 交差ダイヤモンドで可視化する。
  - 信号機をファーストクラス要素（`TrackSignal`）として導入し、設置位置・進行方向・現示数・各現示制限速度（`50km/h` / `55km/h` 等）を任意設定できるようにする。
  - 経路探索をエッジ状態有向 Dijkstra へ刷新し、駅・信号・ノード・線路エッジを経由地（`RouteWaypoint`）として指定可能にする。
- **影響・利点**:
  - 構内配線・渡り線・単線支線・環状線・閉塞信号までが一貫した物理データ構造上で動作し、見た目と運行挙動が完全一致する。
  - `112×70` グリッドを含めても非圧縮 JSON / gzip `.tnet` ともに既存保存上限（`512 KB`）内に十分収まり、D1 スキーマ変更は不要。

---

## [0.3.0] - 2026-12-30

### 変更内容
- **詳細配線・駅構内・車庫・全車両描画**:
  - `TrackCount` を `1 | 2 | 4`（単線・複線・複々線）に拡張し、キャンバス上で本数を直感的に数えられる平行軌道描画（縮小時も視認できる最小間隔クランプ、拡大時のバラスト・枕木）および複々線の急行線／緩行線独立閉塞レーンを実装。
  - 駅構内（`1p1t` / `1p2t` / `2p2t` / `2p4t` / `3p6t`）を接線方位に合わせて描画し、喉元分岐器・ホーム・安全線・番線番号・実軌道上の渡り線を可視化。
  - 車庫（`depot`）に収容番線数（`stablingCapacity`）・梯子状分岐（ラダートラック）・車止め・留置中編成の描画を追加。
  - 列車は編成両数分の全車両を 3 次ベジェ弧長 LUT に沿って連結・屈曲描画。
- **DeckEleven's Railroads 風の自由敷設エディタ**:
  - 連続点対点の軌道敷設（`build-track`、リアルタイムの複線/複々線プレビューと曲率半径 `R` 表示）、既存エッジへの駅配置時の De Casteljau 正確分割（`splitEdgeAtPoint`）、車庫の自由配置と引込線自動生成、渡り線配置、削除ツールを追加。
- **Simutrans 風の連続ランダム需要マップ（プリセット廃止）**:
  - プリセット選択を廃止し、シードから生成される連続 2D 需要・地形フィールド（`DemandField`、`88×36`・河川/丘陵/fbm ノイズ・6〜8 核の有機的都市群と重複のない町名生成）へ刷新。
  - 駅未設置地域からは最寄り駅まで徒歩（600m 以下）・フィーダーバス（2600m 以下）・滑らかな減衰によるアクセス移動モデルで評価し、Mini Metro 型の旅客滞留・溢れは行わない。
  - 旧形式の `.tnet` v1 ファイル読込時は既存ゾーンから `demandField` を自動合成して後方互換性を維持。
- **車庫収容上限・回送・途中駅始発/終着**:
  - `depot_capacity` 競合検出、車庫ごとのリアルタイム留置状態（`DepotRuntimeState`）、`回送`（`deadhead`）種別と破線スジ描画、任意駅/車庫発着の新規列車作成（`createCustomTrainSchedule`）を実装。
- **定時調整（早着防止）・厳格な発車時刻待ち・各駅発着時刻編集**:
  - 余裕時分を活用して巡航速度を抑え早着を避けるペーシング制御（`pacingActive`、遅延 `delaySec > 15` 秒で解除して回復運転）と、早着時でも `stop.departureSec` まで発車しない待機制御を実装。
  - 下部「時刻表・運用」タブで各駅の着時刻・発時刻・通過・番線・待避設定および後続駅への連動シフト（`cascadeShift`）を直接編集可能に。
- **簡潔・実用重視のフラット CAD / OuDia 調 UI への刷新**:
  - 装飾的な濃紺・真鍮ヘッダーや影・大きなバナーを廃し、`#f2f2ef` / `#ffffff` / `#c8c8c1` / `#26466d` の平面的で情報密度の高い図面・台帳 UI に再設計（1 行トップバー、インライン作図ツール帯、拡大されたマップ領域、4 タブ下部台帳、モバイル `<960px` 対応）。
- `package.json` および `/api/health` のバージョンを `0.3.0` へ同期し、単体テスト・E2E テストと関連ドキュメントを更新。

### 設計決定 (ADR)

#### ADR-007: 詳細配線可視化・連続需要フィールド・自由敷設・定時調整・CAD 調 UI への全面刷新
- **背景**: 初期 MVP（v0.1.0〜v0.2.0）では単一線の簡易表現・プリセット都市・定型ダイヤ中心で、配線検討・都市需要表現・ダイヤ実務感（早着防止・車庫・回送・途中始発）および UI の過剰な装飾が課題となっていた。
- **決定**:
  - 軌道本数（`1 | 2 | 4`）・駅番線構造・車庫留置線・全車両を誇張のない図面表現で描き分け、制御系も複々線の急行/緩行分離に対応する。
  - 需要マップはプリセットを廃止し、シードベースの連続 2D フィールド＋最寄り駅アクセス（徒歩/バス）で評価する。
  - 路線敷設は DeckEleven's Railroads 風の連続点対点入力と De Casteljau 正確分割を採用し、駅・車庫の候補地点制約を設けない。
  - 運転モデルに余裕時分ペーシングと早発防止を組み込み、時刻表エディタで各駅発着時刻・途中発着・回送を扱えるようにする。
  - UI は OuDia や CAD のような平面的で簡素・高視認なライト配色に統一する。
- **影響・利点**:
  - 画面を見るだけで本数・構内構造・留置数・両数が把握でき、より現実的な配線・ダイヤ・運転整理検討が可能になる。
  - 既存 D1 スキーマ（`payload_json`）の変更は不要であり、旧 `.tnet` との互換性も維持される。

---

## [0.2.0] - 2026-12-30

### 変更内容
- 本番カスタムドメイン `https://sujimia.riyoddoo.com` を `cloudflare.config.ts`・`index.html`（JSON-LD `url`）へ設定。
- Cloudflare D1 データベース（本番 `sujimia-db` / Preview `sujimia-db-preview`、APAC リージョン）をプロビジョニングし、`migrations/0001_initial.sql` を適用して `cloudflare.config.ts` にバインド。
- Cloudflare Worker `sujimia` を作成し、GitHub リポジトリ `murozono-aiki/train-simulator` との Cloudflare Workers Builds CD（`main` → 本番自動デプロイ、非 `main` → Preview 自動デプロイ）を連携。
- `package.json` および `/api/health` のバージョンを `0.2.0` へ同期し、関連ドキュメント（`README.md`, `docs/database/schema.md`, `docs/rules/operations.md`）を更新。

### 設計決定 (ADR)

#### ADR-006: 本番ドメイン・Worker 名・D1 リージョンおよび Workers Builds CD 構成
- **背景**: 公開 URL `sujimia.riyoddoo.com` に対し、既存アカウント運用（`bibloom` / `pdfcue`）と整合した Worker 名・D1 分離・GitHub 連携 CD を構築する必要があった。
- **決定**:
  - ゾーン `riyoddoo.com` を保有するアカウント配下に、ドメインおよび既存命名規約と統一した Worker 名 **`sujimia`** を採用する。
  - D1 は日本利用者向けに `APAC` ヒントで本番（`sujimia-db`）と Preview（`sujimia-db-preview`）を分離作成し、`cloudflare.config.ts` の `isPreview` で切り替える。
  - Preview ではカスタムドメインおよび日次 Cron トリガーを付与せず、本番運用・データへの干渉を防ぐ。
  - Workers Builds で `main` マージ時のみ本番デプロイ（`npm run build` / `npx cf deploy --prebuilt`）、作業ブランチ push 時は自動 Preview（`npm run typecheck` / `npx cf previews deploy`）とする。
- **影響・利点**:
  - 手動デプロイ不要かつ本番データ隔離された安全な継続的デリバリーを実現できる。
  - Preview URL（`*-sujimia.murozono-aiki.workers.dev`）は既定でパブリック公開となるため、必要に応じて Cloudflare Access での保護を運用時に判断する。

---

## [0.1.0] - 2026-12-30

### 変更内容
- `/docs` ディレクトリ（構成・フロー・DB・API・UI・運用規約・CHANGELOG）、`README.md`、`AGENTS.md`、`.github/pull_request_template.md`、`.github/workflows/ci.yml` を初期セットアップ。
- **スジミア（Sujimia）** MVP を構築：
  - 純粋 TypeScript コアエンジン（需要マップ・路線/ダイヤ自動生成・3次ベジェ曲率半径 $R$ / 接円計算・渡り線/進路照査・ATS/ATC/CBTC 閉塞制御・トラブル5種と運行整理・`.tnet` v1 gzip/JSON 入出力・10件/1年/90日ライフサイクル判定）。
  - Cloudflare Workers + D1（`cf` CLI + `cloudflare.config.ts`）バックエンド（パスワード / メールマジックリンク / パスキー WebAuthn の複数方式紐づけ・保存路線 CRUD・日次 Cron 削除ジョブ）。
  - クラシック・台帳調の軽量 2D Web UI（HTML5 Canvas 2D + SVG スジ図 + アクセシブル数値編集 + モバイル運行整理対応 + JSON-LD 構造化データ・ファビコン）。
  - 単体テスト・Workers/D1 結合テスト・Playwright E2E テスト一式。

### 設計決定 (ADR)

#### ADR-001: サービス名称の選定「スジミア（Sujimia）」
- **背景**: 仮称「Diagramia / ダイヤミア」から、インターネット上で既存名称と重複せず今後も競合しにくくシンプルな名称を選定する必要があった。
- **調査結果**:
  - 候補 `Sujiku`（韓国語「垂直」）、`Sujigra`（人名）、`Sujime`（酢締め/海藻）、`Senroa`（アパレル）、`Kidoa`（VTuber/アプリ）、`Sujiroku`（ゲームキャラ）は既存一致あり。
  - `Sujimia` / `スジミア` は Web 検索上で既存ブランド・作品・サービスとの重複が確認されなかった。
- **決定**: 正式名称を **スジミア**、英字表記を **Sujimia** とし、JSON-LD の `WebSite` および `WebApplication` に `name` と `alternateName` の両方を出力する。
- **影響・利点**: 鉄道ダイヤ用語「スジ」に由来し簡潔で意味が伝わりやすく、検索性・独自性が高い。

#### ADR-002: Cloudflare `cf` CLI (`cloudflare.config.ts`) + D1 の採用
- **背景**: 新規 Cloudflare Workers + D1 プロジェクトであり、最新の推奨構成を使う必要があった。
- **決定**: `wrangler.jsonc` ではなく `cf` CLI（v1.4.0）＋型付き `cloudflare.config.ts`＋`@cloudflare/vite-plugin` 2.x＋`@cloudflare/vitest-plugin` を採用する。Preview 環境では `sujimia-db-preview` に切り替えて本番 D1 を保護する。
- **影響・利点**: 設定の型安全性と将来の `cf` 機能追従を確保しつつ、単一 Worker で静的アセット・API・Cron を統合管理できる。

#### ADR-003: ゼロフレームワーク軽量 2D 構成（TypeScript + Canvas 2D + SVG）
- **背景**: 高負荷 3D や重量級 UI フレームワークを排除し、60fps/30fps 制御とアイドル時停止による省電力・軽量配信を実現するため。
- **決定**: フロントエンドは Vanilla TypeScript + HTML5 Canvas 2D（路線・曲率半径・接円・列車描画）+ SVG（スジ図）で構成し、物理・幾何・閉塞ロジックを `src/core/*` に純粋関数として分離する。
- **影響・利点**: 初期バンドルサイズを極小化でき、テスト容易性と保守性が高い。

#### ADR-004: 独自軽量フォーマット `.tnet` v1
- **背景**: 路線・需要・ダイヤをローカル保存・復元でき、破損やバージョン不一致時に現行状態を壊さない検証可能な形式が必要だった。
- **決定**: バイナリ形式（マジックヘッダ `TNET` + version `1` + flag `1` + gzip 圧縮 UTF-8 JSON）を標準出力とし、インポート時はバイナリ・プレーン JSON の両方を自動判別・スキーマ検証する。

#### ADR-005: OAuth 不使用のマルチ認証（Password / Email Magic Link / Passkey）
- **背景**: 外部 OAuth 依存を排除しつつ、パスワード・メール・パスキーから 1 つ以上を任意に組み合わせて利用できるようにするため。
- **決定**: Web Crypto PBKDF2-SHA256（100,000 反復）、SHA-256 ハッシュ保存のワンタイムマジックリンク（`dev-log` フォールバック対応）、`@simplewebauthn/server` によるパスキーを `auth_credentials` テーブルで 1 対多管理する。最低 1 方式は解除不可とする。
