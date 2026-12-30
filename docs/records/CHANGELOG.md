# 変更履歴・設計決定記録 (CHANGELOG & ADR)

本ドキュメントは、プロジェクトの変更履歴と、その変更に至った設計判断（Architecture Decision Records: ADR）を記録します。
フォーマットは [Keep a Changelog](https://keepachangelog.com/ja/1.0.0/) をベースに、ADR セクションを付加しています。

> [!NOTE]
> バージョニング方針: `[Unreleased]` セクションは設けず、作業・PR 単位で具体的な SemVer（`[x.y.z] - YYYY-MM-DD`）を直接記載し、`package.json` の `version` と同期します。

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
