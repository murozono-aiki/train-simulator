# データベース設計 (Cloudflare D1 Schema)

本ドキュメントでは、Cloudflare D1（SQLite）のテーブル設計、インデックス、およびライフサイクル管理方針を定義します。

マイグレーションファイル: [`migrations/0001_initial.sql`](../../migrations/0001_initial.sql)

---

## 1. 環境分離方針

| 環境 | D1 データベース名 | リージョン | Database ID | 備考 |
|---|---|---|---|---|
| 本番（`isPreview === false`） | `sujimia-db` | `APAC` | `41c9afda-b432-4256-8cf8-b22b77037f6a` | `main` マージ時の本番 Worker が利用 |
| Preview（`isPreview === true`） | `sujimia-db-preview` | `APAC` | `2b5caf51-c1be-47c8-97f0-8976e457372a` | 非 `main` ブランチの Preview Worker 用（本番データと完全隔離） |
| ローカル開発 | `.cloudflare/state/` | ローカル | — | `cf dev` / `--local` のローカル SQLite 模擬 |

---

## 2. テーブル定義

### `users` — ユーザーアカウント
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `display_name` | TEXT | NOT NULL | 表示名 |
| `username` | TEXT | UNIQUE | ユーザー名（パスワード/パスキー登録時） |
| `email` | TEXT | UNIQUE | メールアドレス（任意・小文字正規化） |
| `email_verified` | INTEGER | NOT NULL DEFAULT 0 | メール認証済みフラグ（0/1） |
| `created_at` | TEXT | NOT NULL | ISO 8601 UTC |
| `last_active_at` | TEXT | NOT NULL | 最終アクセス日時 |
| `zero_routes_since` | TEXT | NULL | 保存路線 0 件状態の開始日時（90日削除判定用） |

### `auth_credentials` — 認証方式紐づけ（1対多）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `user_id` | TEXT | NOT NULL REFERENCES `users(id)` ON DELETE CASCADE | ユーザー ID |
| `type` | TEXT | NOT NULL CHECK (`'password'`, `'email_magic'`, `'passkey'`) | 認証方式種別 |
| `secret_hash` | TEXT | NULL | PBKDF2-SHA256 ハッシュ（`salt$iterations$hash`） |
| `credential_id` | TEXT | UNIQUE NULL | WebAuthn credentialId (base64url) |
| `public_key` | TEXT | NULL | WebAuthn 公開鍵 (base64url) |
| `counter` | INTEGER | NOT NULL DEFAULT 0 | WebAuthn 署名カウンタ |
| `transports` | TEXT | NULL | JSON 配列（例: `["internal","hybrid"]`） |
| `label` | TEXT | NOT NULL | 認証方式表示ラベル |
| `created_at` | TEXT | NOT NULL | 登録日時 |

### `magic_links` — ワンタイムマジックリンク
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `user_id` | TEXT | NULL REFERENCES `users(id)` ON DELETE CASCADE | 既存ユーザー紐づけ時 |
| `email` | TEXT | NOT NULL | 送信先メールアドレス |
| `token_hash` | TEXT | UNIQUE NOT NULL | SHA-256 ハッシュ（平文は保存しない） |
| `purpose` | TEXT | NOT NULL CHECK (`'login'`, `'register'`, `'link'`) | 用途 |
| `expires_at` | TEXT | NOT NULL | 有効期限（発行 + 15分） |
| `consumed_at` | TEXT | NULL | 消費日時（使い回し防止） |
| `created_at` | TEXT | NOT NULL | 発行日時 |

### `webauthn_challenges` — パスキーチャレンジ一時保管
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `user_id` | TEXT | NULL REFERENCES `users(id)` ON DELETE CASCADE | 認証済みユーザーの登録時 |
| `challenge` | TEXT | UNIQUE NOT NULL | WebAuthn チャレンジ |
| `purpose` | TEXT | NOT NULL CHECK (`'register'`, `'login'`) | 用途 |
| `expires_at` | TEXT | NOT NULL | 有効期限（発行 + 5分） |
| `created_at` | TEXT | NOT NULL | 発行日時 |

### `sessions` — サーバー側セッション
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `user_id` | TEXT | NOT NULL REFERENCES `users(id)` ON DELETE CASCADE | ユーザー ID |
| `token_hash` | TEXT | UNIQUE NOT NULL | Cookie トークンの SHA-256 ハッシュ |
| `expires_at` | TEXT | NOT NULL | 有効期限（30日） |
| `created_at` | TEXT | NOT NULL | 作成日時 |

### `saved_routes` — クラウド保存路線（最大 10 件 / ユーザー）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | TEXT | PRIMARY KEY | UUID |
| `user_id` | TEXT | NOT NULL REFERENCES `users(id)` ON DELETE CASCADE | 所有ユーザー ID |
| `name` | TEXT | NOT NULL | 路線名 |
| `summary_json` | TEXT | NOT NULL | 駅数・区間数・列車数などの軽量サマリ JSON |
| `payload_json` | TEXT | NOT NULL | `.tnet` v1 JSON 本体（200 KB 超は `gz:<base64>` 形式で gzip 透過圧縮保存。上限: 圧縮後 512 KB / 展開後 4 MB） |
| `created_at` | TEXT | NOT NULL | 作成日時 |
| `updated_at` | TEXT | NOT NULL | 更新日時 |
| `last_used_at` | TEXT | NOT NULL | 最終使用日時（取得・保存で更新） |
| `expires_at` | TEXT | NOT NULL | 有効期限（`last_used_at` + 365日） |
| `expiry_notified_at` | TEXT | NULL | 猶予通知送信済み日時 |

---

## 3. インデックス

- `idx_saved_routes_user_id` ON `saved_routes(user_id)`
- `idx_saved_routes_expires_at` ON `saved_routes(expires_at)`
- `idx_users_zero_routes_since` ON `users(zero_routes_since)`
- `idx_sessions_token_hash` ON `sessions(token_hash)`
- `idx_magic_links_token_hash` ON `magic_links(token_hash)`
- `idx_auth_credentials_user_id` ON `auth_credentials(user_id)`
- `idx_webauthn_challenges_challenge` ON `webauthn_challenges(challenge)`
