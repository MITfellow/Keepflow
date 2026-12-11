import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import type { AgentDetail } from "@agentstore/contracts";
import { closeDb, getDb } from "../db/client.js";
import {
  auditEvents,
  agents,
  agentVersions,
} from "../db/schema.js";
import { AGENT_SEEDS, PUBLISHER_SEEDS, buildManifest } from "../db/seed.js";
import { generateSigningKeyPair, signManifest } from "./signing.js";
import {
  ImportError,
  getAgentDetail,
  importPackage,
  listCatalog,
  transitionVersion,
  updateDraftManifest,
} from "./service.js";
import { searchAgents } from "../search/service.js";

/**
 * Import pipeline against the real database (M2): signature checks,
 * idempotent re-import, immutability, lifecycle-gated catalog reads.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const ACTOR = "m2-test-cli";
const SLUG = `svc-agent-${Date.now()}`;

function makeManifest(slug: string, version = "1.0.0"): AgentDetail {
  const seed = AGENT_SEEDS[0];
  if (!seed) throw new Error("seed missing");
  const pub = PUBLISHER_SEEDS.find((p) => p.slug === seed.publisherSlug);
  if (!pub) throw new Error("publisher seed missing");
  const m = buildManifest(seed, "publisher-uuid-1", pub);
  m.slug = slug;
  m.id = slug;
  m.avatarSeed = slug;
  m.version = version;
  m.versions = [
    { version, publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial published version.", current: true },
  ];
  m.evalSuites = m.evalSuites.map((s) => ({ ...s, version }));
  return m;
}

describeDb("catalog import + lifecycle (live DB)", () => {
  const keys = generateSigningKeyPair();
  const trusted = { "test-key-1": keys.publicKeyPem };

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, SLUG));
      const ids = rows.map((r) => r.id);
      await db.delete(auditEvents).where(eq(auditEvents.actor, ACTOR));
      if (ids.length) {
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, ids));
        await db.delete(agents).where(inArray(agents.id, ids));
      }
      // harbor-labs is owned by the seed catalog — imports upsert it but
      // this suite never deletes it.
    }
    await closeDb();
  });

  it("imports a signed package as submitted; re-import is a no-op", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const manifest = makeManifest(SLUG);
    const envelope = signManifest(manifest, keys.privateKeyPem, "test-key-1");

    const first = await importPackage(db, manifest, {
      envelope,
      trustedKeys: trusted,
      requireSignature: true,
      actor: ACTOR,
    });
    expect(first.status).toBe("imported");
    expect(first.state).toBe("submitted");

    const second = await importPackage(db, manifest, {
      envelope,
      trustedKeys: trusted,
      requireSignature: true,
      actor: ACTOR,
    });
    expect(second.status).toBe("unchanged");
    expect(second.contentHash).toBe(first.contentHash);
  });

  it("rejects tampered content, untrusted keys, and missing signatures", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const manifest = makeManifest(SLUG, "1.1.0");
    const envelope = signManifest(manifest, keys.privateKeyPem, "test-key-1");

    const tampered = { ...manifest, tagline: "Tampered tagline" };
    await expect(
      importPackage(db, tampered, { envelope, trustedKeys: trusted, requireSignature: true, actor: ACTOR }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    await expect(
      importPackage(db, manifest, { envelope: { ...envelope, keyId: "evil-key" }, trustedKeys: trusted, requireSignature: true, actor: ACTOR }),
    ).rejects.toMatchObject({ code: "key_untrusted" });

    await expect(
      importPackage(db, manifest, { trustedKeys: trusted, requireSignature: true, actor: ACTOR }),
    ).rejects.toMatchObject({ code: "signature_missing" });
  });

  it("rejects same-version different content (immutability at import)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const original = makeManifest(SLUG, "1.0.0");
    const changed = { ...makeManifest(SLUG, "1.0.0"), tagline: "Different content, same version" };
    // Unsigned local import is allowed by the service when opted in.
    await expect(
      importPackage(db, changed, { requireSignature: false, actor: ACTOR }),
    ).rejects.toMatchObject({ code: "version_conflict" });
    void original;
  });

  it("lifecycle: publish exposes in catalog; published is immutable; suspend hides", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    // Submitted versions are not public yet.
    expect(await getAgentDetail(db, SLUG)).toBeNull();

    // Draft edits are allowed pre-submission only via submitted state here:
    // our import lands in submitted, so content edits must fail now.
    await expect(updateDraftManifest(db, SLUG, "1.0.0", makeManifest(SLUG), ACTOR)).rejects.toThrow(/immutable/);

    const published = await transitionVersion(db, SLUG, "1.0.0", "published", ACTOR);
    expect(published.state).toBe("published");

    const detail = await getAgentDetail(db, SLUG);
    expect(detail?.slug).toBe(SLUG);
    expect(detail?.versions[0]?.current).toBe(true);

    const page = await listCatalog(db, { q: SLUG, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.items[0]?.slug).toBe(SLUG);

    // Published → draft is not a legal transition.
    await expect(transitionVersion(db, SLUG, "1.0.0", "draft", ACTOR)).rejects.toThrow(/Cannot transition/);

    // Suspend hides from public reads; reinstate restores.
    await transitionVersion(db, SLUG, "1.0.0", "suspended", ACTOR);
    expect(await getAgentDetail(db, SLUG)).toBeNull();
    await transitionVersion(db, SLUG, "1.0.0", "published", ACTOR);
    expect((await getAgentDetail(db, SLUG))?.slug).toBe(SLUG);

    expect(ImportError).toBeDefined();
  });

  it("A-01: second published version does not duplicate the agent in catalog or search", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const v2 = { ...makeManifest(SLUG, "2.0.0"), tagline: "Second version zxqwvtagline" };
    await importPackage(db, v2, { requireSignature: false, actor: ACTOR });
    await transitionVersion(db, SLUG, "2.0.0", "published", ACTOR);

    const page = await listCatalog(db, { q: SLUG, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.version).toBe("2.0.0");
    expect(page.items[0]?.tagline).toBe("Second version zxqwvtagline");

    // Search by a unique tagline token (slugs are not searchable text;
    // the token exists only on the v2 manifest, so a duplicate v1 row
    // would also surface as total=2 if dedupe regressed).
    const found = await searchAgents(db, { q: "zxqwvtagline", limit: 10 });
    expect(found.total).toBe(1);
    expect(found.items[0]?.version).toBe("2.0.0");
  });
});
