# システムアーキテクチャ概要 (Architecture Overview)

本ドキュメントでは、**スジミア（Sujimia）** の目的、スコープ、技術スタック、およびコンポーネント構成について記述します。

---

## 1. システム目的・スコープ

- **目的**:
  - 既存の鉄道ゲーム・シミュレーターに見られる「資金繰り・赤字ゲームオーバー」「事前情報なしの段階的アンロック」「手動信号操作の強要」「長時間拘束・高負荷 3D 描画」を排除する。
  - 需要分布に基づく路線設計・3次ベジェ曲線（曲率半径可視化）・ダイヤ作成・運行観察・現実的なトラブル対応を、軽量な 2D Web アプリケーションとして統合する。
- **想定ユーザー**:
  - 鉄道の配線・曲線半径・ダイヤグラム（スジ図）・運転整理に関心がある個人ユーザー（PC 主体、モバイルでは閲覧・再生・トラブル発生・簡易運行整理を主とする）。
- **対象外（Non-Goals）**:
  - 資金繰り・予算管理・赤字ゲームオーバー
  - ストーリーモード・段階的アンロック・手動信号機クリック必須のゲーム性
  - 3D グラフィック / WebGL / 実写テクスチャ再現
  - マルチプレイ・リアルタイム通信対戦
  - OAuth（Google/GitHub 等）によるソーシャルログイン
  - OGP（`og:*`）メタタグ・専用 OGP 画像生成
  - 多言語対応（初期リリースは日本語のみ）

---

## 2. 技術スタック

| レイヤー / カテゴリ | 採用技術 | 選定理由・役割 |
|---|---|---|
| **言語・ランタイム** | TypeScript 5.8 / Node.js 24+ | コア演算・UI・Workers API を単一言語で型安全に統一 |
| **コア演算エンジン** | 純粋 TypeScript (`src/core/*`) | 幾何計算・閉塞判定・ダイヤ検証・`.tnet`・ライフサイクル判定を副作用なしで UI から完全分離 |
| **フロントエンド** | Vite + HTML5 Canvas 2D / SVG | フラット CAD/OuDia 調 UI・連続需要描画・1/2/4本平行軌道・駅/車庫/全車両描画・DeckEleven風自由敷設・60/30fps制御 |
| **バックエンド / 実行基盤** | Cloudflare Workers (`cf` CLI + `cloudflare.config.ts`) | 静的アセット配信と API・定期 Cron ジョブを単一 Worker で統合運用 |
| **データ永続化** | Cloudflare D1（SQLite） | 認証情報・セッション・保存路線メタデータおよび `.tnet` ペイロードの低コスト管理 |
| **認証** | Web Crypto PBKDF2-SHA256 / マジックリンク / `@simplewebauthn/server` | OAuth 不使用でパスワード・メール・パスキーの複数方式紐づけを実現 |
| **ローカル下書き** | `localStorage` + `.tnet` ファイル入出力 | 未ログイン状態でも全コア機能を完結可能 |
| **テスト** | Vitest / `@cloudflare/vitest-plugin` / Playwright | 純粋関数単体・Workers/D1結合・ブラウザE2E の3層検証 |

---

## 3. コンポーネント構成

```mermaid
graph TD
    Browser["ブラウザ (PC / モバイル)"] --> Assets["静的アセット配信 (Vite build)"]
    Browser --> API["Cloudflare Worker API (/api/*)"]
    Browser --> LocalDraft["localStorage / .tnet ファイル"]

    subgraph Frontend["クライアント層 (src/client/*)"]
      App["main.ts (オーケストレータ / commitDocumentEdit・loadNewDocument)"]
      State["state/* (workspaceState.ts / appLifecycle.ts)"]
      Controllers["controllers/* (canvasEdit / shellBindings / persistence / simLoop / popout)"]
      Views["views/* (topbar / diagram / timetable* / dispatch* / trackEditor)"]
      Canvas["MapCanvas (HTML5 2D) / DiagramSvg / BoxDutySvg / ReachabilitySvg"]
    end

    subgraph Core["純粋コアエンジン (src/core/*)"]
      Bezier["bezier.ts (3次ベジェ・平行オフセット・接線自動反転・LUTキャッシュ)"]
      Topology["topology.ts (物理1線駅/車庫/並設・自動渡り線・経由地探索・運用整合検出)"]
      Demand["demand.ts / autogen{Track,Timeline,Timetable}.ts (42×26km〜大都市圏需要・自動生成)"]
      Control["control.ts (逆向き現示連鎖R/YY/Y/YG/G・SPAD防止・ATS/ATC/CBTC)"]
      Sim["timetable.ts / simulation.ts + sim{Helpers,Routing,Manual,ParkedOps,Turnback,Dispatch}.ts"]
      Tnet["tnet.ts (.tnet gzip/JSON 入出力) / oudia.ts / crew.ts"]
      Lifecycle["lifecycle.ts (10件・1年・90日判定)"]
    end

    subgraph Worker["サーバー層 (worker/*)"]
      Auth["routes/auth.ts (Password/Email/Passkey)"]
      Routes["routes/routes.ts (保存路線CRUD・上限管理)"]
      Cron["cron.ts (定期削除・猶予通知)"]
      Mail["mail.ts (送信/dev-log)"]
      Crypto["crypto.ts / session.ts / webauthn.ts"]
    end

    Browser --> Frontend
    Frontend --> Core
    API --> Worker
    Worker --> Core
    Worker --> D1[("Cloudflare D1")]
    Cron --> D1
    Cron --> Mail
```

- **純粋コアエンジン (`src/core/*`)**: ブラウザ・Workers 両方からそのまま import でき、外部 I/O やグローバル可変状態を持たない。
- **クライアント層 (`src/client/*`)**: 描画・ユーザー入力・アクセシビリティ代替入力・ローカル下書きを担当。一時停止中・アイドル時は `requestAnimationFrame` を完全停止し省電力化する。
- **サーバー層 (`worker/*`)**: 認証・セッション Cookie・クラウド保存・定期 Cron ライフサイクル削除を担当。`ctx.passThroughOnException()` は使わず、明示的なエラーハンドリングと構造化 JSON ログで障害を観測する。
