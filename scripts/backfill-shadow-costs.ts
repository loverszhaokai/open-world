import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { backfillShadowCosts } from "../server/src/services/shadow-pricing.js";

// Usage: tsx scripts/backfill-shadow-costs.ts [--company <id>] [--apply]
// Dry-run by default. Safe to repeat: writes only the shadow_* columns.
function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;

  const db = createDb(dbUrl);
  const result = await backfillShadowCosts(db, {
    companyId: parseFlag("--company") ?? undefined,
    apply: process.argv.includes("--apply"),
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.applied) console.log("Dry run; pass --apply to write shadow_* columns.");
}

void main().then(() => process.exit(), (error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Shadow cost backfill failed: ${message}`);
  process.exit(1);
});
