# スジミア（Sujimia）

需要分布に基づいた**路線設計・3次ベジェ曲線（曲率半径可視化）・ダイヤ作成・運行観察・トラブル対応（運行整理）**を軽量な 2D Web アプリケーションとして統合した、鉄道運行シミュレーターです。

> 名称「**スジミア / Sujimia**」は、鉄道ダイヤグラム（列車運行図表）を指す実務用語「**スジ（suji）**」に落ち着いた接尾辞「**-mia**」を組み合わせた造語です。既存Webサービス・商標・固有作品との重複を避け、短く覚えやすく、今後も競合しにくいシンプルな名称として選定しました。
>
> - 本番URL: `https://sujimia.riyoddoo.com`（Cloudflare Worker: `sujimia`）
> - CD: GitHub（`murozono-aiki/train-simulator`）連携 Cloudflare Workers Builds（`main` マージで本番自動デプロイ、非 `main` ブランチ push で Preview 自動生成）

## 主な特徴

- **資金繰り・ゲームオーバーなし**: 純粋に配線・曲線幾何・ダイヤ・運転整理の検討へ集中できます。
- **段階的アンロックなし / 自動生成の併用・省略自由**: 「路線自動生成」「ダイヤ自動生成」を独立して実行・省略でき、全手動・一部省略・全自動を切り替え可能です。
- **連続ランダム需要マップ（プリセット廃止）**: Simutrans のようにシードから滑らかな 2D 需要・地形フィールド（河川・丘陵・有機的な都市群）を生成。未設置地域は最寄り駅への徒歩/バスアクセスで評価し、Mini Metro 型の滞留・溢れはありません。
- **詳細配線・駅構内・車庫・全車両描画 & 自由敷設**: 単線（1本）・複線（2本）・複々線（4本）が目で数えられる平行軌道、駅ホーム・喉元分岐器・渡り線、車庫の留置線・梯子分岐・留置編成、全両数連結の列車描画を搭載。DeckEleven's Railroads 風に点対点で自由に敷設し、駅・車庫を任意位置に配置できます（既存線への駅配置は De Casteljau 法で正確分割）。
- **3次ベジェ軌道 & 曲率半径 $R$ 可視化**: 軌道中心線を3次ベジェ曲線で保持し、曲率ヒートマップ・最小半径 $R$ ラベル・接円（曲率円）ガイド・制限速度をリアルタイムに表示します。最小半径を下回った場合も接続拒否ではなく「警告＋補正案提示」を行います。
- **渡り線・閉塞・列車制御モデル**: 片渡り・両渡り（シーサスクロッシング）・分岐器（`#8/#10/#12/#16`）の進路鎖錠、複々線の急行/緩行分離閉塞、線区ごとの保安装置（ATS / ATC / 簡易CBTC移動閉塞）を実装。
- **スジ図（ダイヤグラム）・定時調整・車庫/回送/途中発着**: 余裕時分で巡航速度を抑える早着防止ペーシング（遅延時は回復運転）と発車時刻厳守を実装。下部タブで各駅の発着時刻編集・連動シフト・任意駅/車庫発着・回送（`回送`破線スジ）に対応し、需要に対する輸送達成率・移動時間目標達成率をリアルタイム集計します。
- **トラブル発生 & 運行整理**: 旅客集中・車両故障・非常停止ボタン・信号/ポイント故障・線区不通をランダム（または種別指定）発生させ、抑止・待避変更・順序変更・山切り（途中折返し）・全運休・車両差替（回送）・安全確認解除で復旧または車庫帰着へ導きます。
- **軽量入出力（`.tnet`）**: マジックヘッダ `TNET` + バージョン + gzip 圧縮 UTF-8 JSON（プレーン JSON および旧 `.tnet` v1 互換読込にも対応）で路線・需要・ダイヤをローカル保存・復元可能。
- **認証 & クラウド保存（OAuth 不使用）**: パスワード・メール（マジックリンク）・パスキー（WebAuthn）から 1 つ以上を任意に組み合わせ可能。ユーザーあたり最大 10 路線、最終使用から 1 年で自動削除、保存路線 0 件が 90 日継続でユーザー情報ごと自動削除。
- **簡潔な CAD / OuDia 調 UI & レスポンシブ対応**: 過剰な装飾を廃したフラットなライト UI。デスクトップは自由敷設〜ダイヤ編集〜観察、モバイルは閲覧・再生・トラブル発生・運行整理に最適化。

## 技術スタック

| レイヤー | 技術 |
|---|---|
| コア演算エンジン | 純粋 TypeScript（副作用なし・UI非依存） |
| フロントエンド | TypeScript + Vite + HTML5 Canvas 2D / SVG（軽量・ゼロフレームワーク） |
| バックエンド / API | Cloudflare Workers（`cf` CLI + `cloudflare.config.ts`） |
| データベース | Cloudflare D1（SQLite） |
| 認証 | Web Crypto PBKDF2-SHA256 / マジックリンク / `@simplewebauthn/server`（WebAuthn パスキー） |
| テスト | Vitest（単体） / `@cloudflare/vitest-plugin` + Miniflare D1（結合） / Playwright（E2E） |

## セットアップと主要コマンド

```bash
# 依存パッケージインストール
npm install

# ローカル D1 へマイグレーション適用
npm run db:migrate:local

# ローカル開発サーバー起動（cf dev）
npm run dev

# 型チェック
npm run typecheck

# 単体テスト + 結合テスト（Miniflare / D1）
npm test

# ビルド（型チェック + cf build）
npm run build

# E2E テスト（初回のみ npx playwright install chromium）
npm run test:e2e
```

## メール送信設定（任意）

メールマジックリンクおよび保存期限の猶予通知は、デフォルトでは `MAIL_MODE = "dev-log"` として動作し、Workers の構造化 JSON ログ（および開発モードの API 応答 `devPreviewUrl`）へ出力します。本番で実メール送信を行う場合は、`MAIL_MODE` を `"webhook"` 等に切り替え、`MAIL_PROVIDER_URL` とシークレット `MAIL_API_KEY` を環境変数に設定してください。

## ドキュメント

詳細な設計書・仕様・運用ルールはすべて [`/docs`](./docs/README.md) 配下（**日本語**で記述）に集約しています。

- [ドキュメント目次 (`docs/README.md`)](./docs/README.md)
- [アーキテクチャ概要 (`docs/architecture/overview.md`)](./docs/architecture/overview.md)
- [システムフロー・状態遷移 (`docs/architecture/system-flow.md`)](./docs/architecture/system-flow.md)
- [データベース設計 (`docs/database/schema.md`)](./docs/database/schema.md)
- [API仕様 (`docs/api/endpoints.md`)](./docs/api/endpoints.md)
- [UIデザイン・アクセシビリティ (`docs/web-ui/design.md`)](./docs/web-ui/design.md)
- [開発・運用ルール (`docs/rules/operations.md`)](./docs/rules/operations.md)
- [変更履歴・ADR (`docs/records/CHANGELOG.md`)](./docs/records/CHANGELOG.md)

## 免責・注記

現実の鉄道保安装置・運転整理・既存シミュレーターの細部仕様は設計思想の参考としており、特定事業者の実運用システムと完全一致するものではありません。
