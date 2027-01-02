# 開発・運用ルール (Operations & Development Rules)

本ドキュメントでは、**スジミア（Sujimia）** における開発フロー、運用ルール、および CI/CD・デプロイ制限について記述します。

---

## 1. ブランチ・コミット規約

- **主要ブランチ**:
  - `main`: 常に安定して動作する本番・リリース用ブランチ（Git 連携 CD 設定時はマージで本番自動デプロイ）。
  - `feature/<name>` / `feat/<name>` / `fix/<name>` / `docs/<name>`: 機能追加・バグ修正・ドキュメント整備用ブランチ（push 時に CI および Preview 環境が自動実行・生成）。
- **PR 記述規約**:
  - Pull Request の作成・更新時は `.github/pull_request_template.md` をベースに、簡潔でレビューしやすい説明文（**概要 / 背景・原因（任意） / 変更内容 / プレビュービルド / 検証結果 / 確認事項・影響範囲**）を必ず記載します。
  - Preview 環境（Cloudflare Workers Builds の `*-sujimia.murozono-aiki.workers.dev` 等）の URL が発行・確認できる場合は、「プレビュービルド」欄に**アクセス用 URL**（および認証が必要な場合はアクセス手順）を必ず記載します。未発行・取得不可の場合はその旨を明記します。
  - PR へ追加コミットを積んだ場合は、タイトル・description・Preview URL が最新の変更全体を表すよう更新します。
  - `gh` CLI で PR を作成・更新する際は UTF-8 ファイル経由の `--body-file` を使用し、`gh pr view <番号> --json title,body` で反映を確認します。
- **コミット・プッシュ運用・メッセージ規約**:
  - 原則 `feature/*`・`feat/*`・`fix/*`・`docs/*` ブランチで作業し、テスト・検証に問題がないことを確認した上で、**ユーザーからの指示を待たずに**適切な作業量（意味のある区切り）ごとに Conventional Commits（`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`）でコミットし、リモート設定時はプッシュまで自動で行います。

---

## 2. ドキュメント更新ルール

- コード変更に伴って以下が発生した場合、**同一の作業内で関連ドキュメントを更新**してください。
  1. 全体構成・処理フローの変更 → `docs/architecture/`
  2. D1 スキーマ・保持期間の変更 → `docs/database/schema.md`
  3. API 仕様・画面 UI の変更 → `docs/api/endpoints.md` / `docs/web-ui/design.md`
  4. 設計上の重要な判断 → `docs/records/CHANGELOG.md`（ADR）
- **CHANGELOG バージョニング規約**:
  - `[Unreleased]` セクションは設けず、作業・PR 単位で具体的な SemVer（`[x.y.z] - YYYY-MM-DD`）を直接記載し、`package.json` の `version` と同期します。
- **ユーザーの手動編集に対する追従**:
  - ユーザーが直接コードや設定ファイルを修正してドキュメントと乖離した場合、明らかな誤りがある場合を除き、ユーザーの編集を正として `/docs` 側を追従更新します。

---

## 3. テスト・品質保証方針

- 実装完了時は以下を順に実行し、すべて通過することを確認します。
  1. `npm run lint`（コード保守性・アーキテクチャ規約の静的ガードレール検査）
  2. `npm run typecheck`
  3. `npm run test:unit`
  4. `npm run test:integration`（`@cloudflare/vitest-plugin` + Miniflare / D1）
  5. `npm run build`（`cf build`）
  6. `npm run test:e2e`（Playwright）

---

## 4. CI/CD・デプロイ方針

- **CI（GitHub Actions）**:
  - `.github/workflows/ci.yml` で push / PR 時に静的ガードレール検査・型チェック・単体テスト・結合テスト・ビルド・Playwright E2E を自動実行します。
- **CD（Cloudflare Workers Builds 連携済）**:
  - 本プロジェクトは `cf` CLI（`cloudflare.config.ts`）を採用し、Cloudflare Worker **`sujimia`** と GitHub リポジトリ **`murozono-aiki/train-simulator`** を Workers Builds で連携しています。
  - **本番環境**: `main` ブランチへのマージをトリガーに `npm run build` → `npx cf deploy --prebuilt` を自動実行し、`https://sujimia.riyoddoo.com` へデプロイします。
  - **Preview 環境**: 非 `main` ブランチへの push / PR をトリガーに `npm run typecheck` → `npx cf previews deploy` を自動実行し、`*-sujimia.murozono-aiki.workers.dev` へデプロイします。
  - Preview 環境では本番と完全分離した D1 データベース（`sujimia-db-preview`）を使用します。Preview URL は既定でパブリック公開されるため、必要に応じて Cloudflare Access で保護してください。
- **本番デプロイの自動実行禁止**:
  - ユーザーから特段の指定がない限り、手動での本番デプロイコマンド（`cf deploy`, `wrangler deploy` 等）の自動実行、および本番自動デプロイを発火させる `main` ブランチへの直接プッシュは絶対に行いません。
