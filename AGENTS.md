# プロジェクトガイドライン (Project Guidelines)

このファイルは、AIエージェントおよび開発者がこのプロジェクト（スジミア / Sujimia）で従うべき行動規範と開発ルールを定義します。

## 1. ドキュメント管理・真実の源泉 (Single Source of Truth)
- **ドキュメント配置場所**: システム設計、アーキテクチャ、データベース設計、API仕様、UI設計、運用規約はすべて `/docs` 配下で一元管理します。
- **記述言語ポリシー**:
  - `/docs/` 配下の公式ドキュメントおよびルート `README.md` は **日本語** で記述します。
  - `AGENTS.md` やコミットメッセージは、既存の慣例に合わせて日本語または英語（Conventional Commits）を使用します。
- **手動編集時の同期方針 (User-First Rule)**:
  - ユーザーが直接コードや設定ファイルを編集し、`/docs` の記載と乖離が生じた場合、ユーザーの編集内容に明らかな誤りや不都合がある場合を除き、**ユーザーの編集内容を正（意図的な変更）とみなし、`/docs` 側をコードに合わせて更新**してください。勝手にコードを元に戻してはいけません。

## 2. 変更履歴と設計決定 (CHANGELOG & ADR)
- **記録の義務化**:
  - ルーティング、アーキテクチャ、API仕様、データスキーマ、物理モデルなどに変更を加える場合は、必ず `/docs/records/CHANGELOG.md` を更新してください。
  - `[Unreleased]` セクションは設けず、作業・PR 単位で具体的な SemVer と日付（`[x.y.z] - YYYY-MM-DD`）を直接記載し、`package.json` の `version` ともバージョンを同期してください。
  - 単なる「何を変更したか」だけでなく、「なぜその変更を行ったのか（背景・設計決定理由 / ADR）」をセットで記録してください。

## 3. 開発および検証コマンド
プロジェクトの開発サイクルで利用する主要コマンドです：

| コマンド | 用途 |
|---|---|
| `npm run dev` | ローカル開発サーバー起動（`cf dev` / Workers + D1 ローカル模擬） |
| `npm run lint` | コード保守性・アーキテクチャ規約の静的ガードレール検査（`scripts/check-code-health.mjs`） |
| `npm run typecheck` | フロントエンドおよび Worker の TypeScript 型チェック |
| `npm run build` | 型チェック + Cloudflare Build Output 生成（`cf build`） |
| `npm test` | 単体テスト（Vitest）＋結合テスト（Miniflare / D1）の実行 |
| `npm run test:unit` | 純粋コアエンジンの単体テスト実行 |
| `npm run test:integration` | Workers API / D1 / Cron の結合テスト実行 |
| `npm run test:e2e` | Playwright による E2E テスト実行 |
| `npm run db:migrate:local` | ローカル D1 へのマイグレーション適用 |

## 4. Git コミット・ブランチ・CI/CD・デプロイ方針
- **Git 連携 CD・ブランチ運用・自動コミット＆プッシュ (Conventional Commits)**:
  - 原則 `feature/*`・`feat/*`・`fix/*`・`docs/*` ブランチで作業し、テストや検証に問題がないことを確認した上で、**ユーザーからの指示を待たずに**適切な作業量・意味のある区切りごとに Conventional Commits（`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:` 等）に基づいたコミットを自動で行い、リモートリポジトリが設定されている場合はプッシュ（`git push`）まで自動で行って CI 検証および Preview 環境を確認してください。
  - Git 連携 CD（Cloudflare Workers Builds）を構成している場合、`main` ブランチへのマージ（ユーザー承認・操作）をトリガーに本番自動デプロイを実行します。
- **PR 説明文（Description）の記述ルール（GitHub 利用時）**:
  - PR 作成・更新時は `.github/pull_request_template.md` に沿って、簡潔で過不足のない説明文（概要・背景/原因・変更内容・プレビュービルド・検証結果・確認事項/影響範囲）を必ず記載してください。
  - **プレビュービルドの URL 記載**: Cloudflare Workers Builds 等で Preview 環境の URL が発行・確認できる場合は、PR の「プレビュービルド」欄に**アクセス用 URL**（および認証が必要な場合はアクセス手順）を必ず記載してください。未発行または取得できない場合はその旨を明記します。
  - PR へ追加コミットを行った場合は、タイトル・description・Preview URL も最新の変更全体に合わせて更新してください。
  - `gh pr create` / `gh pr edit` ではシェルでの改行・エスケープ欠落を防ぐため UTF-8 ファイル経由の `--body-file` を使用し、反映後に `gh pr view <PR番号> --json title,body` で内容を確認してください。
- **本番デプロイの制限 (No Auto-Deploy)**:
  - **ユーザーから特段の指定・指示がない限り、手動での本番デプロイコマンド（`cf deploy`, `wrangler deploy` 等）の自動実行、および本番自動デプロイを発火させる `main` ブランチへの直接プッシュを行わないでください。**

## 5. エージェントへの特記事項
- コード変更を行う前に、関連する `/docs` 配下のドキュメント（特に `architecture/`・`database/`・`rules/`）を確認してください。
- 以下の禁止事項を厳守してください：
  - OAuth プロバイダ SDK の導入禁止（認証はパスワード / メールマジックリンク / パスキーのみ）。
  - OGP（`og:*`）および Twitter Card メタタグの付与禁止。
  - 3D/WebGL 描画エンジンや重量級 UI フレームワークの導入禁止。
  - `wrangler.jsonc` / `wrangler.toml` の新規追加禁止（本プロジェクトは `cf` CLI + `cloudflare.config.ts` を使用）。
  - 認証情報・シークレットのクライアントコード・リポジトリ埋め込み禁止。
- 破壊的変更や外部依存関係の追加を行う際は、事前にユーザーへ確認を行ってください。
- **コード保守性・AIエージェント実装規約（回帰バグ防止）**:
  - `src/client/main.ts` は状態・ライフサイクルのオーケストレータに限定し（上限 1,500 行）、画面描画・イベント処理は必ず `src/client/views/*.ts`（各 900 行以内を目安）、操作・永続化・ループ制御は `src/client/controllers/*.ts`、純粋状態ロジックは `src/client/state/*.ts` へ分離する。
  - 路線・ダイヤの編集は原則 `commitDocumentEdit(...)`、新規マップ・`.tnet`・クラウド読込は `loadNewDocument(...)` を経由し、Undo 履歴・解析キャッシュ・`simSnapshots`・`baselineSnapshot` 整合・下書き保存を手動でバラバラに呼ばない。
  - ワークスペース表示状態は `src/client/state/workspaceState.ts` の単一ソース（`workspace.primaryView` / `secondaryView` / `mobileTab`）で管理し、廃止済みの `bottomTab` を再導入しない。
  - ポップアウト可能なビュー内の DOM 検索には `this.root.querySelector` を使わず、必ず `getPanelEl(view)` 経由で参照する。
  - `worker/index.ts` にバージョン番号をハードコードしない（`package.json` から単一参照）。
  - コア機能（`src/core/*`）の追加・修正時は肥大化した単一関数へ追記せず、責務ごとの純粋モジュール・関数へ分割する。
  - 変更後は `npm run lint`・`npm run typecheck`・`npm test`・`npm run build`・`npm run test:e2e` を通して回帰がないことを確認する。
- **大幅な機能追加時の複雑化防止・拡張設計ルール**:
  - **リファクタリング先行（Make the change easy first）**: 既存ファイルへ機能を追加した結果、ファイルが目安上限（ビュー 900 行・コア/コントローラ 1,000〜1,500 行）や単一関数 100 行を超えそうな場合は、機能追加の**前に**責務ごとにモジュール・純粋関数へ分割してから実装する。
  - **責務レイヤー境界の厳守**: ドメイン演算（`src/core/*`）・純粋 UI 状態（`src/client/state/*`）・コントローラ（`src/client/controllers/*`）・画面描画（`src/client/views/*`）・サーバー（`worker/*`）の依存方向を崩さず、UI ビュー内に物理・トポロジ計算や直接的な状態副作用を混ぜ込まない。
  - **設計先行と不変条件の明文化**: 複数モジュールに跨る大型機能は、実装前にデータモデル・状態遷移・既存機能との不変条件（ワープ禁止・Undo 整合・ポップアウト対応など）を整理し、必要なら既存ファサード（再エクスポート）を維持して破壊的変更を避ける。
  - **二重状態・局所ハックの禁止**: 新機能のために既存状態と重複するフラグや一時回避策を増やさず、真実の源泉（Single Source of Truth）を拡張・統合する。廃止したフィールドや互換コードは移行完了後に必ず撤去する。
  - **ガードレールと不変条件テストの同時追加**: 新しい設計ルール・禁止パターン・状態遷移を増やした場合は、`scripts/check-code-health.mjs`（`npm run lint`）と純粋単体テスト（`tests/unit/*`）へ同時に追加し、将来の変更でも壊れない仕組みを残す。
