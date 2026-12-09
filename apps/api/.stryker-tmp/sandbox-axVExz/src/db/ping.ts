// @ts-nocheck
import { pingDb, closeDb } from "./client.js";

/** Connectivity probe: `pnpm db:ping` (requires DATABASE_URL). */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(JSON.stringify({ msg: "db:ping requires DATABASE_URL" }));
    process.exit(1);
  }
  const ok = await pingDb(url);
  console.log(JSON.stringify({ msg: "db ping", ok }));
  await closeDb();
  process.exit(ok ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(JSON.stringify({ msg: "db ping failed", error: String(err).slice(0, 300) }));
  process.exit(1);
});
