# API 仕様 (API Endpoints)

すべての API エンドポイントは `/api/*` 配下で Cloudflare Worker から提供されます。
認証には `HttpOnly; SameSite=Lax; Path=/` Cookie（`https:` 時は `; Secure` を自動付与）を使用します。
エラーレスポンスは一貫した JSON 形式 `{ "error": "<日本語メッセージ>", "code"?: "<識別子>" }` を返却します。

---

## 1. 認証 API (`/api/auth/*`)

OAuth は使用しません。**パスワード・メールマジックリンク・パスキー（WebAuthn）**の 3 方式を独立または組み合わせて利用できます。

| メソッド | パス | 認証 | 概要 |
|---|---|---|---|
| `GET` | `/api/auth/me` | 任意 | 現在のユーザー情報と紐づけ済み認証方式一覧を返却（未ログイン時は `{ "user": null }`） |
| `POST` | `/api/auth/register/password` | 不要 | ユーザー名・任意メール・パスワード（10文字以上）で新規登録しログイン |
| `POST` | `/api/auth/login/password` | 不要 | ユーザー名またはメール＋パスワードでログイン（失敗時は一律 `401`「認証情報が正しくありません。」） |
| `POST` | `/api/auth/magic-link/request` | 不要 | ワンタイムマジックリンクを発行し送信（開発時は `dev-log` 出力＋応答内にプレビューURL） |
| `POST` | `/api/auth/magic-link/verify` | 不要/任意 | トークン検証・1回限り消費。ログイン/新規作成/既存アカウントへのメール紐づけを実行 |
| `POST` | `/api/auth/passkey/register/options` | 不要/任意 | パスキー新規登録または既存アカウント追加のオプション生成 |
| `POST` | `/api/auth/passkey/register/verify` | 不要/任意 | WebAuthn 登録応答の検証・資格情報保存 |
| `POST` | `/api/auth/passkey/login/options` | 不要 | パスキー認証オプション生成 |
| `POST` | `/api/auth/passkey/login/verify` | 不要 | WebAuthn 認証応答の検証・カウンタ更新・セッション発行 |
| `POST` | `/api/auth/credentials/password` | 必須 | ログイン中アカウントへパスワード認証を追加紐づけ |
| `DELETE` | `/api/auth/credentials/:id` | 必須 | 認証方式の解除（最低 1 方式残る場合のみ許可） |
| `POST` | `/api/auth/logout` | 任意 | セッション破棄および Cookie クリア |

---

## 2. 保存路線 API (`/api/routes/*`)

すべてログイン必須です（未認証時は `401`）。

| メソッド | パス | 概要 |
|---|---|---|
| `GET` | `/api/routes` | 保存路線一覧（メタデータ・最終使用日・有効期限・件数・上限 `10`）を返却 |
| `POST` | `/api/routes` | 路線を保存。`.tnet` JSON 検証（展開後上限 4 MB）を実施し、200 KB 超は gzip + base64（`gz:<base64>`・圧縮後上限 512 KB）で D1 へ透過圧縮保存。<br>`overwriteId` 未指定かつ 10 件到達時は `409` `{ code: "ROUTE_LIMIT_REACHED", existingRoutes: [...] }` |
| `GET` | `/api/routes/:id` | 保存路線本体を取得（`gz:` 圧縮保存分は透過展開して返却）し、`last_used_at` と `expires_at`（+365日）を更新 |
| `DELETE` | `/api/routes/:id` | 保存路線を削除。残件数が 0 になった場合は `users.zero_routes_since` に現在時刻を記録 |

---

## 3. セキュリティ要件

- パスワードハッシュ: Web Crypto `PBKDF2-SHA256`（100,000 反復 + 16バイトランダムソルト）。
- シークレット比較: 両辺を SHA-256 で固定長化し `crypto.subtle.timingSafeEqual()` で定数時間比較。
- トークン生成: `crypto.getRandomValues()` による 32 バイト乱数。
- D1 保存時はセッション・マジックリンクともに平文を保持せず SHA-256 ハッシュのみを格納。
- ユーザー列挙対策: パスワード失敗時は理由を分けず一律文言、マジックリンク要求時は常に `200`。
