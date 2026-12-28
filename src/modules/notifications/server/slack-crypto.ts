import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export type SlackStoredCredentials =
  | { authMode: "webhook"; webhookUrl: string }
  | { authMode: "oauth"; botToken: string };

export interface SlackOAuthStatePayload {
  userId: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

const CIPHERTEXT_PREFIX = "v1";
const IV_BYTES = 12;

function deriveAesKey(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error("Slack credentials encryption secret is missing.");
  }
  return createHash("sha256")
    .update(`integra-slack-credentials-v1:${trimmed}`, "utf8")
    .digest();
}

function deriveOAuthStateKey(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error("Slack OAuth state signing secret is missing.");
  }
  return createHash("sha256")
    .update(`integra-slack-oauth-state-v1:${trimmed}`, "utf8")
    .digest();
}

export function getSlackEncryptionSecret(): string {
  const secret =
    process.env.SLACK_CREDENTIALS_ENCRYPTION_KEY?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    "";
  if (!secret) {
    throw new Error(
      "SLACK_CREDENTIALS_ENCRYPTION_KEY (or BETTER_AUTH_SECRET) must be configured."
    );
  }
  return secret;
}

export function getSlackOAuthStateSecret(): string {
  const secret =
    process.env.SLACK_CREDENTIALS_ENCRYPTION_KEY?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    "";
  if (!secret) {
    throw new Error(
      "SLACK_CREDENTIALS_ENCRYPTION_KEY (or BETTER_AUTH_SECRET) must be configured for OAuth state signing."
    );
  }
  return secret;
}

/**
 * Encrypts Slack webhook or OAuth credentials with AES-256-GCM.
 */
export function encryptSlackCredentials(
  credentials: SlackStoredCredentials,
  secret: string
): string {
  const key = deriveAesKey(secret);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify(credentials);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    CIPHERTEXT_PREFIX,
    iv.toString("base64url"),
    tag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

/**
 * Decrypts and validates stored Slack credentials. Fails closed on malformed,
 * empty, or tampered ciphertext.
 */
export function decryptSlackCredentials(
  ciphertext: string,
  secret: string
): SlackStoredCredentials {
  if (!ciphertext || typeof ciphertext !== "string") {
    throw new Error("Stored Slack credentials are missing.");
  }

  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== CIPHERTEXT_PREFIX) {
    throw new Error("Unsupported Slack credential ciphertext format.");
  }

  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveAesKey(secret);
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const encrypted = Buffer.from(dataB64, "base64url");

  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Invalid Slack credential envelope.");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]).toString("utf8");

  const parsed = JSON.parse(decrypted) as Partial<SlackStoredCredentials>;
  if (
    parsed.authMode === "webhook" &&
    typeof parsed.webhookUrl === "string" &&
    parsed.webhookUrl.length > 0
  ) {
    return { authMode: "webhook", webhookUrl: parsed.webhookUrl };
  }
  if (
    parsed.authMode === "oauth" &&
    typeof parsed.botToken === "string" &&
    parsed.botToken.length > 0
  ) {
    return { authMode: "oauth", botToken: parsed.botToken };
  }

  throw new Error("Decrypted Slack credentials payload is invalid.");
}

/**
 * Signs an OAuth state token bound to the initiating user and expiry timestamp.
 */
export function signSlackOAuthState(
  payload: SlackOAuthStatePayload,
  secret: string
): string {
  const key = deriveOAuthStateKey(secret);
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  const signature = createHmac("sha256", key)
    .update(body, "utf8")
    .digest("base64url");
  return `${body}.${signature}`;
}

export type VerifySlackOAuthStateResult =
  | { ok: true; payload: SlackOAuthStatePayload }
  | { ok: false; error: string };

/**
 * Verifies an HMAC-signed OAuth state token in constant time and enforces TTL.
 */
export function verifySlackOAuthState(
  token: string,
  secret: string,
  nowMs: number = Date.now()
): VerifySlackOAuthStateResult {
  const trimmed = token.trim();
  const dotIndex = trimmed.indexOf(".");
  if (dotIndex <= 0 || dotIndex === trimmed.length - 1) {
    return { ok: false, error: "Malformed OAuth state." };
  }

  const body = trimmed.slice(0, dotIndex);
  const providedSig = trimmed.slice(dotIndex + 1);
  if (trimmed.indexOf(".", dotIndex + 1) !== -1) {
    return { ok: false, error: "Malformed OAuth state." };
  }

  let key: Buffer;
  try {
    key = deriveOAuthStateKey(secret);
  } catch {
    return { ok: false, error: "OAuth state verification is unavailable." };
  }

  const expectedSig = createHmac("sha256", key)
    .update(body, "utf8")
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { ok: false, error: "Invalid OAuth state signature." };
  }

  let parsed: Partial<SlackOAuthStatePayload>;
  try {
    parsed = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8")
    ) as Partial<SlackOAuthStatePayload>;
  } catch {
    return { ok: false, error: "Invalid OAuth state payload." };
  }

  if (
    typeof parsed.userId !== "string" ||
    !parsed.userId.trim() ||
    typeof parsed.nonce !== "string" ||
    !parsed.nonce.trim() ||
    typeof parsed.issuedAt !== "number" ||
    typeof parsed.expiresAt !== "number" ||
    !Number.isFinite(parsed.expiresAt)
  ) {
    return { ok: false, error: "Incomplete OAuth state payload." };
  }

  if (nowMs > parsed.expiresAt) {
    return { ok: false, error: "OAuth state has expired." };
  }

  return {
    ok: true,
    payload: {
      userId: parsed.userId,
      nonce: parsed.nonce,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
    },
  };
}
