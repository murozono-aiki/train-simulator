import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64UrlToBytes, bytesToBase64Url } from "./crypto";

const RP_NAME = "スジミア（Sujimia）";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export function deriveRpContext(requestUrl: string, appOrigin?: string) {
  const reqUrl = new URL(requestUrl);
  const origin = reqUrl.origin;
  const rpID = reqUrl.hostname;
  const expectedOrigins = appOrigin && appOrigin !== origin ? [origin, appOrigin] : [origin];
  return { rpID, rpName: RP_NAME, expectedOrigins };
}

export async function createPasskeyRegistrationChallenge(
  db: D1Database,
  params: {
    userId: string | null;
    userHandle: string;
    userName: string;
    rpID: string;
    excludeCredentialIds?: string[];
  },
  nowIso = new Date().toISOString(),
) {
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: params.rpID,
    userID: new TextEncoder().encode(params.userHandle),
    userName: params.userName,
    attestationType: "none",
    excludeCredentials: (params.excludeCredentialIds ?? []).map((id) => ({ id })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
    },
  });

  const expiresAt = new Date(Date.parse(nowIso) + CHALLENGE_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at, created_at)
       VALUES (?, ?, ?, 'register', ?, ?)`,
    )
    .bind(crypto.randomUUID(), params.userId, options.challenge, expiresAt, nowIso)
    .run();

  return options;
}

export async function consumePasskeyChallenge(
  db: D1Database,
  challenge: string,
  purpose: "register" | "login",
  nowIso = new Date().toISOString(),
): Promise<{ userId: string | null } | null> {
  const row = await db
    .prepare(
      `SELECT id, user_id, expires_at FROM webauthn_challenges
       WHERE challenge = ? AND purpose = ?`,
    )
    .bind(challenge, purpose)
    .first<{ id: string; user_id: string | null; expires_at: string }>();

  if (!row) return null;
  await db.prepare(`DELETE FROM webauthn_challenges WHERE id = ?`).bind(row.id).run();
  if (Date.parse(row.expires_at) <= Date.parse(nowIso)) {
    return null;
  }
  return { userId: row.user_id };
}

export async function verifyPasskeyRegistration(params: {
  response: RegistrationResponseJSON;
  expectedChallenge: string;
  expectedOrigins: string[];
  expectedRPID: string;
}) {
  const result = await verifyRegistrationResponse({
    response: params.response,
    expectedChallenge: params.expectedChallenge,
    expectedOrigin: params.expectedOrigins,
    expectedRPID: params.expectedRPID,
    requireUserVerification: false,
  });

  if (!result.verified) {
    return { verified: false as const };
  }

  return {
    verified: true as const,
    credentialId: result.registrationInfo.credential.id,
    publicKeyBase64Url: bytesToBase64Url(result.registrationInfo.credential.publicKey),
    counter: result.registrationInfo.credential.counter,
    transports: params.response.response.transports ?? result.registrationInfo.credential.transports ?? [],
  };
}

export async function createPasskeyAuthenticationChallenge(
  db: D1Database,
  rpID: string,
  allowCredentialIds?: string[],
  nowIso = new Date().toISOString(),
) {
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "preferred",
    allowCredentials:
      allowCredentialIds && allowCredentialIds.length > 0
        ? allowCredentialIds.map((id) => ({ id }))
        : undefined,
  });

  const expiresAt = new Date(Date.parse(nowIso) + CHALLENGE_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO webauthn_challenges (id, user_id, challenge, purpose, expires_at, created_at)
       VALUES (?, NULL, ?, 'login', ?, ?)`,
    )
    .bind(crypto.randomUUID(), options.challenge, expiresAt, nowIso)
    .run();

  return options;
}

export async function verifyPasskeyAssertion(params: {
  response: AuthenticationResponseJSON;
  expectedChallenge: string;
  expectedOrigins: string[];
  expectedRPID: string;
  credentialId: string;
  publicKeyBase64Url: string;
  counter: number;
  transports?: AuthenticatorTransport[];
}) {
  const result = await verifyAuthenticationResponse({
    response: params.response,
    expectedChallenge: params.expectedChallenge,
    expectedOrigin: params.expectedOrigins,
    expectedRPID: params.expectedRPID,
    requireUserVerification: false,
    credential: {
      id: params.credentialId,
      publicKey: base64UrlToBytes(params.publicKeyBase64Url) as Uint8Array<ArrayBuffer>,
      counter: params.counter,
      transports: params.transports,
    },
  });

  return result;
}
