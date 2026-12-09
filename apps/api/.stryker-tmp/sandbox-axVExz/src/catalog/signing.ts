// @ts-nocheck
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { canonicalJson } from "./canonical.js";

/**
 * Ed25519 package signing (spec §4): sign canonical manifest JSON.
 * Keys come from env/config only — never from the package itself.
 */
export interface SignatureEnvelope {
  keyId: string;
  alg: "ed25519";
  sig: string; // base64
}

export function generateSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function toKey(pem: string, kind: "private" | "public"): KeyObject {
  return kind === "private" ? createPrivateKey(pem) : createPublicKey(pem);
}

export function signManifest(
  manifest: unknown,
  privateKeyPem: string,
  keyId: string,
): SignatureEnvelope {
  const key = toKey(privateKeyPem, "private");
  const sig = cryptoSign(null, Buffer.from(canonicalJson(manifest), "utf8"), key);
  return { keyId, alg: "ed25519", sig: sig.toString("base64") };
}

export function verifyManifest(
  manifest: unknown,
  envelope: SignatureEnvelope,
  trustedPublicKeyPem: string,
): boolean {
  try {
    if (envelope.alg !== "ed25519") return false;
    const key = toKey(trustedPublicKeyPem, "public");
    const sig = Buffer.from(envelope.sig, "base64");
    return cryptoVerify(
      null,
      Buffer.from(canonicalJson(manifest), "utf8"),
      key,
      sig,
    );
  } catch {
    return false;
  }
}
