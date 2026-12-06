import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import {
  buildGoalAttributionReport,
  loadGoalAttributionSnapshot,
  renderGoalAttributionMarkdown,
} from "../server/src/services/goal-attribution-dryrun.js";

// Usage: tsx scripts/goal-attribution-dryrun.ts [--company <id>] [--out <dir>] [--limit <n>]
// Report only: reads inside a READ ONLY transaction and never writes the
// database. There is deliberately no --apply. Without --out, prints Markdown
// then JSON to stdout; with --out, writes goal-attribution-dryrun.{json,md}.
function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  if (process.argv.includes("--apply")) {
    throw new Error("--apply is not supported: this script only reports and never changes goal attribution.");
  }
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;

  const db = createDb(dbUrl);
  const snapshot = await loadGoalAttributionSnapshot(db);
  const report = buildGoalAttributionReport(snapshot, {
    companyId: parseFlag("--company") ?? undefined,
  });
  const limitFlag = Number(parseFlag("--limit"));
  const markdown = renderGoalAttributionMarkdown(report, {
    listLimit: Number.isFinite(limitFlag) && limitFlag > 0 ? limitFlag : undefined,
  });
  const json = JSON.stringify(report, null, 2);

  const outDir = parseFlag("--out");
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, "goal-attribution-dryrun.json"), `${json}\n`);
    writeFileSync(path.join(outDir, "goal-attribution-dryrun.md"), `${markdown}\n`);
    console.log(`Wrote goal-attribution-dryrun.{json,md} to ${outDir}`);
  } else {
    console.log(markdown);
    console.log(json);
  }
  console.log("Dry run only; the database was opened read-only and nothing was changed.");
}

void main().then(() => process.exit(), (error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Goal attribution dry run failed: ${message}`);
  process.exit(1);
});
