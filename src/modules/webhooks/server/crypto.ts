import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const SECRET_PREFIX = "whsec_";
const ENCRYPTED_PREFIX = "enc:v1:";
const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
const AES_256_GCM_IV_LENGTH = 12;
const AES_256_GCM_AUTH_TAG_LENGTH = 16;

export function maskWebhookSecret(secret: string): string {
  if (secret.length <= 14) {
    return `${SECRET_PREFIX}****`;
  }
  return `${secret.slice(0, 10)}...${secret.slice(-4)}`;
}

export function generateWebhookSecret(): {
  secret: string;
  secretPrefix: string;
} {
  const secret = `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    secret,
    secretPrefix: maskWebhookSecret(secret),
  };
}

/**
 * Resolve the symmetric encryption key used for stored webhook signing secrets.
 *
 * Production requires a dedicated `WEBHOOK_ENCRYPTION_KEY` so rotating
 * `BETTER_AUTH_SECRET` (auth sessions) never breaks decryption of existing
 * webhook subscription secrets. See `docs/WEBHOOK_ENCRYPTION_ROTATION.md`.
 */
function resolveEncryptionKey(keyMaterial?: string): Buffer {
  const explicit = keyMaterial?.trim();
  const dedicated = process.env.WEBHOOK_ENCRYPTION_KEY?.trim();
  const isProduction = process.env.NODE_ENV === "production";
  const fallback = isProduction
    ? undefined
    : process.env.BETTER_AUTH_SECRET?.trim();

  const raw = explicit || dedicated || fallback;

  if (!raw) {
    if (isProduction) {
      throw new Error(
        "WEBHOOK_ENCRYPTION_KEY is required in production for webhook secret encryption"
      );
    }
    throw new Error(
      "Missing WEBHOOK_ENCRYPTION_KEY or BETTER_AUTH_SECRET for webhook secret encryption"
    );
  }

  return createHash("sha256")
    .update(`integra-webhook-secret-v1:${raw}`, "utf8")
    .digest();
}

export function encryptWebhookSecret(
  plaintextSecret: string,
  keyMaterial?: string
): string {
  const key = resolveEncryptionKey(keyMaterial);
  const iv = randomBytes(AES_256_GCM_IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: AES_256_GCM_AUTH_TAG_LENGTH,
  });
  const ciphertext = Buffer.concat([
    cipher.update(plaintextSecret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    "enc",
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

export function decryptWebhookSecret(
  stored: string,
  keyMaterial?: string
): string {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) {
    throw new Error("Unsupported encrypted webhook secret format");
  }

  const parts = stored.split(":");
  if (parts.length !== 5) {
    throw new Error("Malformed encrypted webhook secret");
  }

  const [, , ivB64, tagB64, dataB64] = parts;
  const key = resolveEncryptionKey(keyMaterial);
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const ciphertext = Buffer.from(dataB64, "base64url");

  if (iv.length !== AES_256_GCM_IV_LENGTH) {
    throw new Error("Invalid encrypted webhook secret IV length");
  }

  if (tag.length !== AES_256_GCM_AUTH_TAG_LENGTH) {
    throw new Error(
      "Invalid encrypted webhook secret authentication tag length"
    );
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv, {
    authTagLength: AES_256_GCM_AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

export interface SignedWebhookPayload {
  timestamp: number;
  signatureHex: string;
  signatureHeader: string;
}

export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000)
): SignedWebhookPayload {
  const timestamp = Math.floor(timestampSeconds);
  const signedContent = `${timestamp}.${rawBody}`;
  const signatureHex = createHmac("sha256", secret)
    .update(signedContent, "utf8")
    .digest("hex");

  return {
    timestamp,
    signatureHex,
    signatureHeader: `t=${timestamp},v1=${signatureHex}`,
  };
}

export interface VerifyWebhookSignatureResult {
  valid: boolean;
  reason?: string;
  timestamp?: number;
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  options?: {
    toleranceSeconds?: number;
    nowSeconds?: number;
  }
): VerifyWebhookSignatureResult {
  if (!signatureHeader || !secret) {
    return { valid: false, reason: "Missing signature header or secret" };
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key === "t") {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === "v1" && /^[0-9a-f]+$/i.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return { valid: false, reason: "Malformed signature header" };
  }

  const tolerance =
    options?.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor(options?.nowSeconds ?? Date.now() / 1000);
  if (Number.isFinite(tolerance) && Math.abs(nowSeconds - timestamp) > tolerance) {
    return { valid: false, reason: "Signature timestamp outside tolerance window", timestamp };
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();

  for (const candidateHex of signatures) {
    const candidate = Buffer.from(candidateHex, "hex");
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    ) {
      return { valid: true, timestamp };
    }
  }

  return { valid: false, reason: "Signature mismatch", timestamp };
}
