# プロジェクトドキュメント (Project Documentation)

本ディレクトリ（`/docs`）は、**スジミア（Sujimia）** の技術仕様、アーキテクチャ、設計根拠、データベース設計、API仕様、UI設計方針、および運用ルールを一元管理する「真実の源泉（Single Source of Truth）」です。

---

## ディレクトリ構成

- **`architecture/`**
  - [`overview.md`](./architecture/overview.md): システム全体概要、スコープ・非対象、技術スタック、コンポーネント構成
  - [`system-flow.md`](./architecture/system-flow.md): 主要シーケンス図およびシミュレーション状態遷移図
- **`database/`**
  - [`schema.md`](./database/schema.md): Cloudflare D1 テーブル定義、インデックス、保持期間・削除ポリシー、Preview/本番分離
- **`api/`**
  - [`endpoints.md`](./api/endpoints.md): 認証・保存路線・Cron ライフサイクル API 仕様
- **`web-ui/`**
  - [`design.md`](./web-ui/design.md): デザイン方針（クラシック・台帳調）、レスポンシブ構成、WCAG 2.1 AA 配慮、SEO/JSON-LD 方針
- **`records/`**
  - [`CHANGELOG.md`](./records/CHANGELOG.md): 変更履歴およびアーキテクチャ決定記録（ADR）
  - [`ROADMAP.md`](./records/ROADMAP.md): 競合・実務比較、設計思想との照合、段階的機能改善ロードマップおよび技術検討メモ
- **`rules/`**
  - [`operations.md`](./rules/operations.md): ブランチ・コミット規約、PR 規約、テスト方針、CI/CD・デプロイ制限

---

## ドキュメント運用ポリシー

1. **言語規約**:
   - `/docs` 配下のドキュメントはすべて **日本語** で記述・メンテナンスします。
2. **コードとドキュメントの同期**:
   - 機能の追加・修正、仕様変更、スキーマ変更を行う際は、関連するドキュメントも同一の作業（PR / コミット）内で更新します。
3. **設計決定理由の記録**:
   - 「なぜそのアーキテクチャ・命名・ライブラリ・設計を選んだのか」という判断根拠は、必ず `records/CHANGELOG.md` の ADR セクションに残します。
4. **バージョニング規約**:
   - `records/CHANGELOG.md` には `[Unreleased]` セクションを設けず、`package.json` の `version` と同期した SemVer（`[x.y.z] - YYYY-MM-DD`）を直接記載します。
