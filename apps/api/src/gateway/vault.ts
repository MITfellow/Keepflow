import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

/**
 * Credential vault (M6): envelope encryption with AES-256-GCM.
 * Each secret gets a fresh data-encryption key (DEK), wrapped by the
 * key-encryption key (KEK) from VAULT_MASTER_KEY (base64, 32 bytes).
 * Only the envelope (base64 JSON) is ever stored — a DB dump contains
 * no plaintext. KEK rotation re-wraps DEKs without touching data.
 *
 * When VAULT_MASTER_KEY is unset (local dev/tests), a clearly-labeled
 * deterministic dev key is derived so flows still work — production
 * MUST set VAULT_MASTER_KEY.
 */
export interface VaultEnvelope {
  v: 1;
  dek: { iv: string; ct: string; tag: string };
  data: { iv: string; ct: string; tag: string };
}

const DEV_KEK = createHash("sha256").update("agentstore-dev-vault-key-v1").digest();

export function isDevKeyInUse(): boolean {
  return !process.env.VAULT_MASTER_KEY?.trim();
}

export function getKek(explicit?: Buffer): Buffer {
  if (explicit) return explicit;
  const raw = process.env.VAULT_MASTER_KEY?.trim();
  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("VAULT_MASTER_KEY must be set in production (refusing dev fallback).");
    }
    return DEV_KEK;
  }
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) {
    throw new Error("VAULT_MASTER_KEY must be base64-encoded 32 bytes (44 chars).");
  }
  return buf;
}

function gcmEncrypt(key: Buffer, plaintext: Buffer): { iv: string; ct: string; tag: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function gcmDecrypt(key: Buffer, part: { iv: string; ct: string; tag: string }): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(part.iv, "base64"));
  decipher.setAuthTag(Buffer.from(part.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(part.ct, "base64")),
    decipher.final(),
  ]);
}

export function encryptSecret(plaintext: string, kek: Buffer = getKek()): string {
  const dek = randomBytes(32);
  const data = gcmEncrypt(dek, Buffer.from(plaintext, "utf8"));
  const wrapped = gcmEncrypt(kek, dek);
  const envelope: VaultEnvelope = { v: 1, dek: wrapped, data };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
}

export function parseEnvelope(stored: string): VaultEnvelope {
  const parsed = JSON.parse(Buffer.from(stored, "base64").toString("utf8")) as VaultEnvelope;
  if (parsed.v !== 1 || !parsed.dek || !parsed.data) {
    throw new Error("vault envelope malformed");
  }
  return parsed;
}

export function decryptSecret(stored: string, kek: Buffer = getKek()): string {
  const envelope = parseEnvelope(stored);
  const dek = gcmDecrypt(kek, envelope.dek);
  return gcmDecrypt(dek, envelope.data).toString("utf8");
}

/** Re-wrap the DEK under a new KEK (key rotation); data ciphertext unchanged. */
export function rotateEnvelope(stored: string, oldKek: Buffer, newKek: Buffer): string {
  const envelope = parseEnvelope(stored);
  const dek = gcmDecrypt(oldKek, envelope.dek);
  const rewrapped = gcmEncrypt(newKek, dek);
  return Buffer.from(
    JSON.stringify({ v: 1, dek: rewrapped, data: envelope.data }),
    "utf8",
  ).toString("base64");
}
