import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../../worker/crypto";

function extractCookie(res: Response): string {
  const sc = res.headers.get("Set-Cookie") ?? "";
  return sc.split(";")[0];
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

/**
 * テスト用ソフトウェア WebAuthn ES256 オーセンティケータ（@simplewebauthn/server 実検証を通す）
 */
async function createVirtualPasskey(rpId: string) {
  const kp = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  const x = Uint8Array.from(atob(jwk.x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const y = Uint8Array.from(atob(jwk.y!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

  // COSE_Key Map(5): { 1: 2(EC2), 3: -7(ES256), -1: 1(P-256), -2: x, -3: y }
  const coseKey = new Uint8Array([
    0xa5,
    0x01, 0x02,
    0x03, 0x26,
    0x20, 0x01,
    0x21, 0x58, 0x20, ...x,
    0x22, 0x58, 0x20, ...y,
  ]);

  const credId = new Uint8Array(16);
  crypto.getRandomValues(credId);
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));
  let signCount = 0;

  function p1363ToDer(sig: Uint8Array): Uint8Array {
    const trim = (b: Uint8Array) => {
      let i = 0;
      while (i < b.length - 1 && b[i] === 0) i++;
      const s = b.slice(i);
      return s[0] & 0x80 ? concatBytes(new Uint8Array([0]), s) : s;
    };
    const r = trim(sig.slice(0, 32));
    const s = trim(sig.slice(32, 64));
    return new Uint8Array([0x30, 4 + r.length + s.length, 0x02, r.length, ...r, 0x02, s.length, ...s]);
  }

  return {
    credIdB64Url: bytesToBase64Url(credId),
    makeRegistrationResponse(challenge: string, origin: string) {
      const clientDataJSON = new TextEncoder().encode(
        JSON.stringify({ type: "webauthn.create", challenge, origin }),
      );
      const flags = new Uint8Array([0x45]); // UP | UV | AT
      const counter = new Uint8Array([0, 0, 0, 0]);
      const aaguid = new Uint8Array(16);
      const idLen = new Uint8Array([0, credId.length]);
      const authData = concatBytes(rpIdHash, flags, counter, aaguid, idLen, credId, coseKey);

      // CBOR map {"fmt": "none", "attStmt": {}, "authData": bstr}
      const fmtKey = new TextEncoder().encode("fmt");
      const noneVal = new TextEncoder().encode("none");
      const attStmtKey = new TextEncoder().encode("attStmt");
      const authDataKey = new TextEncoder().encode("authData");
      const authDataLen = authData.length;
      const attObj = concatBytes(
        new Uint8Array([0xa3]),
        new Uint8Array([0x60 + fmtKey.length]), fmtKey,
        new Uint8Array([0x60 + noneVal.length]), noneVal,
        new Uint8Array([0x60 + attStmtKey.length]), attStmtKey,
        new Uint8Array([0xa0]),
        new Uint8Array([0x60 + authDataKey.length]), authDataKey,
        authDataLen < 256
          ? new Uint8Array([0x58, authDataLen])
          : new Uint8Array([0x59, (authDataLen >> 8) & 0xff, authDataLen & 0xff]),
        authData,
      );

      return {
        id: bytesToBase64Url(credId),
        rawId: bytesToBase64Url(credId),
        type: "public-key",
        response: {
          attestationObject: bytesToBase64Url(attObj),
          clientDataJSON: bytesToBase64Url(clientDataJSON),
          transports: ["internal"],
        },
        clientExtensionResults: {},
      };
    },
    async makeAuthenticationResponse(challenge: string, origin: string) {
      signCount++;
      const clientDataJSON = new TextEncoder().encode(
        JSON.stringify({ type: "webauthn.get", challenge, origin }),
      );
      const flags = new Uint8Array([0x05]); // UP | UV
      const counter = new Uint8Array([0, 0, 0, signCount]);
      const authData = concatBytes(rpIdHash, flags, counter);
      const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataJSON));
      const signed = concatBytes(authData, clientHash);
      const rawSig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, signed as BufferSource),
      );
      const derSig = p1363ToDer(rawSig);

      return {
        id: bytesToBase64Url(credId),
        rawId: bytesToBase64Url(credId),
        type: "public-key",
        response: {
          authenticatorData: bytesToBase64Url(authData),
          clientDataJSON: bytesToBase64Url(clientDataJSON),
          signature: bytesToBase64Url(derSig),
        },
        clientExtensionResults: {},
      };
    },
  };
}

describe("認証 API（Password / MagicLink / Passkey 複数紐づけ）", () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM saved_routes"),
      env.DB.prepare("DELETE FROM sessions"),
      env.DB.prepare("DELETE FROM magic_links"),
      env.DB.prepare("DELETE FROM webauthn_challenges"),
      env.DB.prepare("DELETE FROM auth_credentials"),
      env.DB.prepare("DELETE FROM users"),
    ]);
  });

  it("パスワード登録・失敗一律401・マジックリンク消費（リプレイ拒否）", async () => {
    const reg = await exports.default.fetch("http://localhost:8787/api/auth/register/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "dispatcher01",
        email: "disp@example.com",
        password: "strong-password-123",
      }),
    });
    expect(reg.status).toBe(201);

    // 誤パスワードと未登録アカウントで一律文言
    const badPw = await exports.default.fetch("http://localhost:8787/api/auth/login/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "dispatcher01", password: "wrong-password" }),
    });
    const noUser = await exports.default.fetch("http://localhost:8787/api/auth/login/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "nobody", password: "wrong-password" }),
    });
    expect(badPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(((await badPw.json()) as { error: string }).error).toBe(
      ((await noUser.json()) as { error: string }).error,
    );

    // マジックリンク発行 -> 検証成功 -> 2回目拒否
    const reqLink = await exports.default.fetch("http://localhost:8787/api/auth/magic-link/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "magic@example.com" }),
    });
    expect(reqLink.status).toBe(200);
    const linkJson = (await reqLink.json()) as { devMagicToken: string };
    expect(linkJson.devMagicToken).toBeTruthy();

    const okVerify = await exports.default.fetch("http://localhost:8787/api/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: linkJson.devMagicToken }),
    });
    expect(okVerify.status).toBe(200);

    const replayVerify = await exports.default.fetch("http://localhost:8787/api/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: linkJson.devMagicToken }),
    });
    expect(replayVerify.status).toBe(400);
  });

  it("パスワード＋パスキーの2方式を紐づけ、いずれか一方でもログイン可能", async () => {
    const reg = await exports.default.fetch("http://localhost:8787/api/auth/register/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "dualuser", password: "secure-pass-2026" }),
    });
    expect(reg.status).toBe(201);
    const cookie = extractCookie(reg);

    // パスキーを追加紐づけ
    const optRes = await exports.default.fetch("http://localhost:8787/api/auth/passkey/register/options", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(optRes.status).toBe(200);
    const { options: regOpts } = (await optRes.json()) as { options: { challenge: string } };

    const passkey = await createVirtualPasskey("localhost");
    const att = passkey.makeRegistrationResponse(regOpts.challenge, "http://localhost:8787");

    const verRes = await exports.default.fetch("http://localhost:8787/api/auth/passkey/register/verify", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ response: att, label: "検証用パスキー" }),
    });
    expect(verRes.status).toBe(201);
    const verJson = (await verRes.json()) as { credentials: Array<{ id: string; type: string }> };
    expect(verJson.credentials.map((c) => c.type).sort()).toEqual(["passkey", "password"]);

    // 1) パスワードのみで再ログイン
    const pwLogin = await exports.default.fetch("http://localhost:8787/api/auth/login/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "dualuser", password: "secure-pass-2026" }),
    });
    expect(pwLogin.status).toBe(200);

    // 2) パスキーのみで再ログイン
    const authOptRes = await exports.default.fetch("http://localhost:8787/api/auth/passkey/login/options", {
      method: "POST",
    });
    const { options: authOpts } = (await authOptRes.json()) as { options: { challenge: string } };
    const assertion = await passkey.makeAuthenticationResponse(authOpts.challenge, "http://localhost:8787");
    const pkLogin = await exports.default.fetch("http://localhost:8787/api/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response: assertion }),
    });
    expect(pkLogin.status).toBe(200);

    // 解除テスト（2方式 -> 1方式は成功、残り1方式は拒否）
    const pkCred = verJson.credentials.find((c) => c.type === "passkey")!;
    const pwCred = verJson.credentials.find((c) => c.type === "password")!;
    const del1 = await exports.default.fetch(`http://localhost:8787/api/auth/credentials/${pkCred.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(del1.status).toBe(200);
    const delLast = await exports.default.fetch(`http://localhost:8787/api/auth/credentials/${pwCred.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    expect(delLast.status).toBe(400);
  });
});
