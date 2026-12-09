import { readFileSync, writeFileSync } from "node:fs";
import { closeDb, getDb } from "../db/client.js";
import {
  generateSigningKeyPair,
  signManifest,
  verifyManifest,
  type SignatureEnvelope,
} from "../catalog/signing.js";
import { PackageValidationError, validatePackage } from "../catalog/validate.js";
import {
  ImportError,
  importArchive,
  importPackage,
  listCatalog,
  transitionVersion,
} from "../catalog/service.js";
import { LifecycleError } from "../catalog/lifecycle.js";

/**
 * Admin CLI (M2): the operator pipeline for packages. Agents enter the
 * store only through here (roadmap: no publisher UI).
 *
 *   pnpm admin sign <manifest.json> --key <private.pem> --key-id <id>
 *   pnpm admin import <manifest.json> [--sig <sig.json>] [--allow-unsigned]
 *   pnpm admin publish|suspend|archive|submit|reject|request-changes <slug> <version>
 *   pnpm admin list
 *   pnpm admin verify <manifest.json> [--sig <sig.json>]
 *   pnpm admin keygen   (prints a dev Ed25519 keypair — store keys safely)
 *
 * Trusted public keys come from SIGNING_KEYS_JSON env (map keyId → PEM).
 * Import requires a valid signature unless --allow-unsigned is passed
 * for local fixtures (audited as signed:false).
 */

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function trustedKeys(): Record<string, string> {
  const raw = process.env.SIGNING_KEYS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    return parsed;
  } catch {
    throw new Error("SIGNING_KEYS_JSON is not valid JSON (map of keyId to public PEM).");
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function fail(code: string, message: string, extra?: Record<string, unknown>): never {
  console.error(JSON.stringify({ error: { code, message }, ...extra }));
  process.exit(1);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  if (command === "keygen") {
    const kp = generateSigningKeyPair();
    console.log(JSON.stringify({ publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem }));
    return;
  }

  if (command === "sign") {
    const file = rest[0];
    const keyPath = flag(rest, "--key");
    const keyId = flag(rest, "--key-id") ?? "dev-1";
    if (!file || !keyPath) fail("usage", "sign <manifest.json> --key <private.pem> [--key-id <id>]");
    const manifest = readJson(file as string);
    validatePackage(manifest);
    const envelope = signManifest(manifest, readFileSync(keyPath as string, "utf8"), keyId as string);
    const out = `${file}.sig.json`;
    writeFileSync(out, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ msg: "signed", file, signatureFile: out, keyId }));
    return;
  }

  const url = process.env.DATABASE_URL;
  if (!url) fail("not_configured", "DATABASE_URL is required.");
  const db = getDb(url);
  if (!db) fail("not_configured", "Database is not configured.");

  try {
    if (command === "import") {
      const file = rest[0];
      if (!file) fail("usage", "import <manifest.json|.zip> [--sig <sig.json>] [--allow-unsigned]");
      const sigPath = flag(rest, "--sig");
      const envelope = sigPath ? (readJson(sigPath as string) as SignatureEnvelope) : undefined;
      const isZip = String(file).toLowerCase().endsWith(".zip");
      const result = isZip
        ? await importArchive(db, new Uint8Array(readFileSync(file as string)), {
            envelope,
            trustedKeys: trustedKeys(),
            requireSignature: !rest.includes("--allow-unsigned"),
            actor: "admin-cli",
          })
        : await importPackage(db, readJson(file as string), {
            envelope,
            trustedKeys: trustedKeys(),
            requireSignature: !rest.includes("--allow-unsigned"),
            actor: "admin-cli",
          });
      console.log(JSON.stringify({ msg: "import complete", ...result }));
    } else if (command === "verify") {
      const file = rest[0];
      if (!file) fail("usage", "verify <manifest.json> [--sig <sig.json>]");
      const manifest = validatePackage(readJson(file as string));
      const sigPath = flag(rest, "--sig");
      let signature: "not_checked" | "valid" | "invalid" = "not_checked";
      if (sigPath) {
        const envelope = readJson(sigPath as string) as SignatureEnvelope;
        const pub = trustedKeys()[envelope.keyId];
        if (!pub) fail("key_untrusted", `Signing key "${envelope.keyId}" is not trusted.`);
        signature = verifyManifest(manifest, envelope, pub) ? "valid" : "invalid";
        if (signature === "invalid") fail("signature_invalid", "Signature does not match the manifest.");
      }
      console.log(JSON.stringify({ msg: "package valid", slug: manifest.slug, version: manifest.version, signature }));
    } else if (command === "list") {
      const page = await listCatalog(db, { limit: 50 });
      console.log(JSON.stringify({ total: page.total, items: page.items.map((i) => ({ slug: i.slug, version: i.version, name: i.name })) }));
    } else if (
      command === "publish" ||
      command === "suspend" ||
      command === "archive" ||
      command === "submit" ||
      command === "reject" ||
      command === "request-changes"
    ) {
      const [slug, version] = rest;
      if (!slug || !version) fail("usage", `${command} <slug> <version>`);
      const to = {
        publish: "published",
        suspend: "suspended",
        archive: "archived",
        submit: "submitted",
        reject: "rejected",
        "request-changes": "changes_requested",
      }[command] as string;
      const result = await transitionVersion(db, slug as string, version as string, to, "admin-cli");
      console.log(JSON.stringify({ msg: "transition complete", ...result }));
    } else {
      fail("usage", `Unknown command "${command ?? ""}". Use: sign | import | verify | list | publish | suspend | archive | submit | reject | request-changes | keygen`);
    }
  } catch (e) {
    if (e instanceof PackageValidationError) {
      fail(e.code, e.message, { issues: e.issues });
    }
    if (e instanceof ImportError) fail(e.code, e.message);
    if (e instanceof LifecycleError) fail(e.code, e.message);
    fail("server_error", String(e).slice(0, 300));
  } finally {
    await closeDb();
  }
}

main().catch((e: unknown) => {
  console.error(JSON.stringify({ error: { code: "server_error", message: String(e).slice(0, 300) } }));
  process.exit(1);
});
