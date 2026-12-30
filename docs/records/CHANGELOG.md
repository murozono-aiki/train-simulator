# 変更履歴・設計決定記録 (CHANGELOG & ADR)

本ドキュメントは、プロジェクトの変更履歴と、その変更に至った設計判断（Architecture Decision Records: ADR）を記録します。
フォーマットは [Keep a Changelog](https://keepachangelog.com/ja/1.0.0/) をベースに、ADR セクションを付加しています。

> [!NOTE]
> バージョニング方針: `[Unreleased]` セクションは設けず、作業・PR 単位で具体的な SemVer（`[x.y.z] - YYYY-MM-DD`）を直接記載し、`package.json` の `version` と同期します。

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
