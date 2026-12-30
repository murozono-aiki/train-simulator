# システムフロー (System Flow)

本ドキュメントでは、**スジミア（Sujimia）** における主要シーケンスおよびフェーズ状態遷移を記述します。

---

## 1. フェーズ状態遷移（設計 → ダイヤ達成 → 運行観察・トラブル対応 → 完了）

```mermaid
stateDiagram-v2
    [*] --> DemandReady: 需要マップ選択・生成
    DemandReady --> TrackEditing: 手動配線 / 路線自動生成
    TrackEditing --> TimetableEditing: 手動ダイヤ / ダイヤ自動生成
    TimetableEditing --> Phase1Complete: 輸送達成率 >= 目標 かつ 移動時間達成率 >= 目標 かつ 致命競合0
    Phase1Complete --> Operating: 運行シミュレーション再生
    TrackEditing --> Operating: 任意タイミングで試運転
    TimetableEditing --> Operating: 任意タイミングで試運転
    Operating --> IncidentActive: 「トラブル発生」実行
    IncidentActive --> IncidentActive: 運行整理 (抑止/待避変更/順序変更/山切り/運休/差替/安全確認解除)
    IncidentActive --> Phase2Complete: 定時運行率 >= 85% かつ 平均遅延 <= 90秒 を維持
    IncidentActive --> Phase2Complete: 全列車が車庫帰着 / 運用終了
    Phase2Complete --> Operating: 再観察・追加トラブル訓練
    Phase2Complete --> TrackEditing: 配線・ダイヤ改善へ戻る
```

---

## 2. 認証・クラウド保存シーケンス

```mermaid
sequenceDiagram
    autonumber
    actor User as ユーザー
    participant Client as ブラウザ (src/client)
    participant Worker as Worker API (/api/*)
    participant D1 as Cloudflare D1
    participant Mail as メール送信 / dev-log

    User->>Client: 認証操作（パスワード / マジックリンク / パスキー）
    Client->>Worker: POST /api/auth/...
    alt マジックリンク要求
        Worker->>D1: token_hash (SHA-256, 15分TTL) 保存
        Worker->>Mail: ワンタイムURL送信（開発時はログ出力）
        Worker-->>Client: 一律 200 応答
    else パスワード / パスキー / リンク検証
        Worker->>D1: 認証情報検証・セッション作成
        Worker-->>Client: Set-Cookie (HttpOnly; SameSite=Lax; Secure*)
    end

    User->>Client: 「クラウド保存」押下
    Client->>Worker: POST /api/routes (payload: .tnet JSON)
    Worker->>Worker: parseTnet() でスキーマ検証・サイズ検証
    Worker->>D1: 保存件数確認（上限10件）
    alt 10件未満または上書き指定
        Worker->>D1: INSERT/UPDATE saved_routes (expires_at = now + 365日)
        Worker->>D1: UPDATE users SET zero_routes_since = NULL
        Worker-->>Client: 201 Created / 200 OK
    else 10件到達（新規保存）
        Worker-->>Client: 409 ROUTE_LIMIT_REACHED + 既存一覧
        Client->>User: 上書き・削除モーダルを表示
    end
```

\* `Secure` 属性は `https:` リクエスト時に自動付与します。

---

## 3. 定期 Cron ライフサイクル処理

毎日 UTC 03:00（`0 3 * * *`）に `scheduled()` ハンドラが `runLifecycleMaintenance()` を冪等に実行します。

1. **保存期限 14 日前の猶予通知**: `expiry_notified_at IS NULL` かつ `expires_at <= now + 14日` かつメール認証済みのユーザーに通知送信し、`expiry_notified_at` を記録。
2. **期限切れ保存路線の削除**: `expires_at <= now` の `saved_routes` を削除。
3. **保存路線 0 件開始日時の記録**: `saved_routes` が 0 件で `zero_routes_since IS NULL` のユーザーに `zero_routes_since = now` を記録。
4. **長期非アクティブユーザー完全削除**: `saved_routes` が 0 件で `zero_routes_since <= now - 90日` のユーザーを削除（外部キー `ON DELETE CASCADE` により `auth_credentials` / `sessions` / `magic_links` / `webauthn_challenges` も完全削除）。
5. **期限切れ一時トークン清掃**: 失効済み `sessions`・`magic_links`・`webauthn_challenges` を削除。

---

## 4. 例外・エラーハンドリング方針

- **幾何接続不能・曲率逸脱**: 最小半径 $R_{\min}$ を下回る接続も拒否せず、キャンバス上で警告表示と補正案（制御点・半径引き上げ）を提示する。
- **デッドロック・進路競合**: 単線行き違い不能・番線競合・閉塞循環を検出し、スジ図とマップ上でハイライト警告する。
- **`.tnet` インポート不正**: バージョン不一致・破損・スキーマ違反時は詳細理由を表示し、現行キャンバス状態を一切破壊しない。
- **認証エラー**: パスワード誤り・未登録アカウントともに一律の `401` メッセージを返し、アカウント列挙攻撃を防止する。
