import { api, type AuthCredentialMeta, type AuthUser } from "../api";
import { escapeHtml } from "../format";

function bufToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBuf(b64url: string): ArrayBuffer {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function runPasskeyCreate(options: Record<string, unknown>) {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error("このブラウザはパスキー（WebAuthn）に対応していません。");
  }
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(options as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64UrlToBuf(String(options.challenge)),
    user: {
      ...(options.user as { id: string; name: string; displayName: string }),
      id: base64UrlToBuf(String((options.user as { id: string }).id)),
    },
    excludeCredentials: Array.isArray(options.excludeCredentials)
      ? options.excludeCredentials.map((c: { id: string; type: PublicKeyCredentialType }) => ({
          ...c,
          id: base64UrlToBuf(c.id),
        }))
      : undefined,
  };
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error("パスキー登録がキャンセルされました。");
  const res = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bufToBase64Url(cred.rawId),
    type: cred.type,
    response: {
      attestationObject: bufToBase64Url(res.attestationObject),
      clientDataJSON: bufToBase64Url(res.clientDataJSON),
      transports: typeof res.getTransports === "function" ? res.getTransports() : [],
    },
    clientExtensionResults: cred.getClientExtensionResults(),
  };
}

async function runPasskeyGet(options: Record<string, unknown>) {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error("このブラウザはパスキー（WebAuthn）に対応していません。");
  }
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(options as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64UrlToBuf(String(options.challenge)),
    allowCredentials: Array.isArray(options.allowCredentials)
      ? options.allowCredentials.map((c: { id: string; type: PublicKeyCredentialType }) => ({
          ...c,
          id: base64UrlToBuf(c.id),
        }))
      : undefined,
  };
  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error("パスキー認証がキャンセルされました。");
  const res = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufToBase64Url(cred.rawId),
    type: cred.type,
    response: {
      authenticatorData: bufToBase64Url(res.authenticatorData),
      clientDataJSON: bufToBase64Url(res.clientDataJSON),
      signature: bufToBase64Url(res.signature),
      userHandle: res.userHandle ? bufToBase64Url(res.userHandle) : null,
    },
    clientExtensionResults: cred.getClientExtensionResults(),
  };
}

export interface AuthModalCallbacks {
  onAuthChange: (user: AuthUser | null, credentials: AuthCredentialMeta[]) => void;
  onClose: () => void;
}

export function openAuthModal(
  currentUser: AuthUser | null,
  currentCreds: AuthCredentialMeta[],
  cb: AuthModalCallbacks,
) {
  let activeTab: "login" | "register" | "manage" = currentUser ? "manage" : "login";
  let statusMsg = "";
  let statusKind: "info" | "warn" | "ok" = "info";
  let user = currentUser;
  let creds = currentCreds;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", "アカウント認証管理");

  function render() {
    const noticeHtml = statusMsg
      ? `<div class="notice-banner ${statusKind === "warn" ? "danger" : statusKind}" style="margin-bottom:10px">${escapeHtml(statusMsg)}</div>`
      : "";

    let bodyHtml = "";
    if (activeTab === "login") {
      bodyHtml = `
        <form id="auth-login-form">
          <div class="field" style="margin-bottom:8px">
            <label for="login-id">ユーザー名 または メールアドレス</label>
            <input id="login-id" type="text" required autocomplete="username" />
          </div>
          <div class="field" style="margin-bottom:10px">
            <label for="login-pw">パスワード</label>
            <input id="login-pw" type="password" required autocomplete="current-password" />
          </div>
          <div class="btn-row">
            <button type="submit" class="primary">パスワードでログイン</button>
            <button type="button" id="btn-passkey-login" class="brass">パスキーでログイン</button>
          </div>
        </form>
        <hr style="border:none;border-top:1px solid var(--rule);margin:12px 0"/>
        <form id="auth-magic-form">
          <div class="field" style="margin-bottom:8px">
            <label for="magic-email">メール（マジックリンク）でログイン / 新規登録</label>
            <input id="magic-email" type="email" required placeholder="user@example.com" />
          </div>
          <button type="submit">認証リンクを送信</button>
        </form>
      `;
    } else if (activeTab === "register") {
      bodyHtml = `
        <form id="auth-reg-form">
          <div class="field" style="margin-bottom:8px">
            <label for="reg-user">ユーザー名（2〜40文字）</label>
            <input id="reg-user" type="text" required minlength="2" maxlength="40" />
          </div>
          <div class="field" style="margin-bottom:8px">
            <label for="reg-email">メールアドレス（任意・期限通知/リンク復旧用）</label>
            <input id="reg-email" type="email" />
          </div>
          <div class="field" style="margin-bottom:10px">
            <label for="reg-pw">パスワード（10文字以上）</label>
            <input id="reg-pw" type="password" required minlength="10" autocomplete="new-password" />
          </div>
          <div class="btn-row">
            <button type="submit" class="primary">パスワードで登録</button>
            <button type="button" id="btn-passkey-reg" class="brass">パスキーのみで登録</button>
          </div>
        </form>
      `;
    } else if (user) {
      const credRows = creds
        .map(
          (c) => `<tr>
            <td>${escapeHtml(c.label)}</td>
            <td>${escapeHtml(c.type)}</td>
            <td><button type="button" data-unlink-id="${escapeHtml(c.id)}" ${creds.length <= 1 ? "disabled" : ""}>解除</button></td>
          </tr>`,
        )
        .join("");
      bodyHtml = `
        <div class="info-box">
          ログイン中: <strong>${escapeHtml(user.displayName)}</strong>
          ${user.email ? `（${escapeHtml(user.email)}）` : ""}
        </div>
        <table class="ledger-table" style="margin-bottom:10px">
          <thead><tr><th>認証方式</th><th>種別</th><th>操作</th></tr></thead>
          <tbody>${credRows}</tbody>
        </table>
        <div class="section-block">
          <h3 class="section-title">認証方式を追加紐づけ（複数併用可）</h3>
          <div class="btn-row">
            <button type="button" id="btn-add-passkey" class="brass">パスキーを追加</button>
            <button type="button" id="btn-logout">ログアウト</button>
          </div>
          <form id="link-pw-form" style="margin-top:8px">
            <div class="field-grid">
              <div class="field"><label for="link-pw">パスワード追加/更新（10文字以上）</label><input id="link-pw" type="password" minlength="10" required/></div>
              <div class="field" style="justify-content:flex-end"><button type="submit">パスワードを紐づけ</button></div>
            </div>
          </form>
          <form id="link-email-form" style="margin-top:6px">
            <div class="field-grid">
              <div class="field"><label for="link-email">メールアドレスを追加紐づけ</label><input id="link-email" type="email" required/></div>
              <div class="field" style="justify-content:flex-end"><button type="submit">確認リンク送信</button></div>
            </div>
          </form>
        </div>
        <p style="font-size:0.74rem;color:var(--muted);margin:6px 0 0">
          OAuthは使用していません。保存路線が0件の状態が90日継続すると、アカウント・認証情報は定期処理で完全削除されます。
        </p>
      `;
    }

    backdrop.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-header">
          <h2>認証・アカウント管理</h2>
          <button type="button" id="auth-close" class="ghost-dark">閉じる</button>
        </div>
        <div class="modal-body">
          <div class="modal-tabs">
            ${
              user
                ? `<button type="button" class="active">認証方式の管理</button>`
                : `<button type="button" id="tab-login" class="${activeTab === "login" ? "active" : ""}">ログイン</button>
                   <button type="button" id="tab-register" class="${activeTab === "register" ? "active" : ""}">新規登録</button>`
            }
          </div>
          ${noticeHtml}
          ${bodyHtml}
        </div>
      </div>
    `;

    backdrop.querySelector("#auth-close")?.addEventListener("click", () => {
      backdrop.remove();
      cb.onClose();
    });
    backdrop.querySelector("#tab-login")?.addEventListener("click", () => {
      activeTab = "login";
      statusMsg = "";
      render();
    });
    backdrop.querySelector("#tab-register")?.addEventListener("click", () => {
      activeTab = "register";
      statusMsg = "";
      render();
    });

    backdrop.querySelector("#auth-login-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const identifier = (backdrop.querySelector("#login-id") as HTMLInputElement).value;
      const password = (backdrop.querySelector("#login-pw") as HTMLInputElement).value;
      const res = await api.loginPassword({ identifier, password });
      if (!res.ok || !res.data) {
        statusKind = "warn";
        statusMsg = res.error ?? "ログインに失敗しました。";
        render();
        return;
      }
      user = res.data.user;
      creds = res.data.credentials;
      activeTab = "manage";
      statusKind = "ok";
      statusMsg = "ログインしました。";
      cb.onAuthChange(user, creds);
      render();
    });

    backdrop.querySelector("#auth-reg-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const username = (backdrop.querySelector("#reg-user") as HTMLInputElement).value;
      const email = (backdrop.querySelector("#reg-email") as HTMLInputElement).value || undefined;
      const password = (backdrop.querySelector("#reg-pw") as HTMLInputElement).value;
      const res = await api.registerPassword({ username, email, password });
      if (!res.ok || !res.data) {
        statusKind = "warn";
        statusMsg = res.error ?? "登録に失敗しました。";
        render();
        return;
      }
      user = res.data.user;
      creds = res.data.credentials;
      activeTab = "manage";
      statusKind = "ok";
      statusMsg = "新規登録してログインしました。";
      cb.onAuthChange(user, creds);
      render();
    });

    backdrop.querySelector("#auth-magic-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = (backdrop.querySelector("#magic-email") as HTMLInputElement).value;
      const res = await api.requestMagicLink({ email, purpose: "login" });
      if (!res.ok || !res.data) {
        statusKind = "warn";
        statusMsg = res.error ?? "送信に失敗しました。";
        render();
        return;
      }
      statusKind = "ok";
      statusMsg = res.data.devPreviewUrl
        ? `${res.data.message}（開発モードURL: ${res.data.devPreviewUrl}）`
        : res.data.message;
      render();
    });

    backdrop.querySelector("#btn-passkey-login")?.addEventListener("click", async () => {
      try {
        const optRes = await api.passkeyLoginOptions();
        if (!optRes.ok || !optRes.data) throw new Error(optRes.error ?? "オプション取得失敗");
        const assertion = await runPasskeyGet(optRes.data.options);
        const verifyRes = await api.passkeyLoginVerify(assertion);
        if (!verifyRes.ok || !verifyRes.data) throw new Error(verifyRes.error ?? "認証失敗");
        user = verifyRes.data.user;
        creds = verifyRes.data.credentials;
        activeTab = "manage";
        statusKind = "ok";
        statusMsg = "パスキーでログインしました。";
        cb.onAuthChange(user, creds);
        render();
      } catch (err) {
        statusKind = "warn";
        statusMsg = err instanceof Error ? err.message : String(err);
        render();
      }
    });

    backdrop.querySelector("#btn-passkey-reg")?.addEventListener("click", async () => {
      try {
        const username = (backdrop.querySelector("#reg-user") as HTMLInputElement)?.value || "sujimia-user";
        const optRes = await api.passkeyRegisterOptions({ username });
        if (!optRes.ok || !optRes.data) throw new Error(optRes.error ?? "オプション取得失敗");
        const att = await runPasskeyCreate(optRes.data.options);
        const verifyRes = await api.passkeyRegisterVerify({ response: att, username, label: "パスキー" });
        if (!verifyRes.ok || !verifyRes.data) throw new Error(verifyRes.error ?? "登録失敗");
        user = verifyRes.data.user;
        creds = verifyRes.data.credentials;
        activeTab = "manage";
        statusKind = "ok";
        statusMsg = "パスキーを登録しログインしました。";
        cb.onAuthChange(user, creds);
        render();
      } catch (err) {
        statusKind = "warn";
        statusMsg = err instanceof Error ? err.message : String(err);
        render();
      }
    });

    backdrop.querySelector("#btn-add-passkey")?.addEventListener("click", async () => {
      try {
        const optRes = await api.passkeyRegisterOptions({});
        if (!optRes.ok || !optRes.data) throw new Error(optRes.error ?? "オプション取得失敗");
        const att = await runPasskeyCreate(optRes.data.options);
        const verifyRes = await api.passkeyRegisterVerify({ response: att, label: "追加パスキー" });
        if (!verifyRes.ok || !verifyRes.data) throw new Error(verifyRes.error ?? "追加失敗");
        creds = verifyRes.data.credentials;
        statusKind = "ok";
        statusMsg = "パスキーを追加紐づけしました。";
        cb.onAuthChange(user, creds);
        render();
      } catch (err) {
        statusKind = "warn";
        statusMsg = err instanceof Error ? err.message : String(err);
        render();
      }
    });

    backdrop.querySelector("#link-pw-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw = (backdrop.querySelector("#link-pw") as HTMLInputElement).value;
      const res = await api.linkPassword({ password: pw });
      if (!res.ok || !res.data) {
        statusKind = "warn";
        statusMsg = res.error ?? "紐づけに失敗しました。";
        render();
        return;
      }
      creds = res.data.credentials;
      statusKind = "ok";
      statusMsg = "パスワード認証を紐づけました。";
      cb.onAuthChange(user, creds);
      render();
    });

    backdrop.querySelector("#link-email-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = (backdrop.querySelector("#link-email") as HTMLInputElement).value;
      const res = await api.requestMagicLink({ email, purpose: "link" });
      if (!res.ok || !res.data) {
        statusKind = "warn";
        statusMsg = res.error ?? "送信に失敗しました。";
        render();
        return;
      }
      statusKind = "ok";
      statusMsg = res.data.devPreviewUrl
        ? `確認リンクを送信しました（開発URL: ${res.data.devPreviewUrl}）`
        : res.data.message;
      render();
    });

    backdrop.querySelectorAll<HTMLButtonElement>("[data-unlink-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.unlinkId!;
        const res = await api.deleteCredential(id);
        if (!res.ok || !res.data) {
          statusKind = "warn";
          statusMsg = res.error ?? "解除に失敗しました。";
          render();
          return;
        }
        creds = res.data.credentials;
        statusKind = "ok";
        statusMsg = "認証方式を解除しました。";
        cb.onAuthChange(user, creds);
        render();
      });
    });

    backdrop.querySelector("#btn-logout")?.addEventListener("click", async () => {
      await api.logout();
      user = null;
      creds = [];
      cb.onAuthChange(null, []);
      backdrop.remove();
      cb.onClose();
    });
  }

  render();
  document.body.appendChild(backdrop);
}
