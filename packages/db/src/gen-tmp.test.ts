import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";

const migrationsDir = fileURLToPath(new URL("./migrations", import.meta.url));
const schemaDir = fileURLToPath(new URL("./schema", import.meta.url));

async function importSchemaModules(): Promise<Record<string, unknown>> {
  const files = (await readdir(schemaDir)).filter((f) => f.endsWith(".ts")).sort();
  const exports: Record<string, unknown> = {};
  const seen = new Set<unknown>();
  for (const file of files) {
    const module = (await import(pathToFileURL(path.join(schemaDir, file)).href)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(module)) {
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) continue;
        seen.add(value);
      }
      exports[`${file}#${name}`] = value;
    }
  }
  return exports;
}

it("generates the agents.short_name migration", async () => {
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const newest = journal.entries.at(-1)!;
  const prevSnapPath = path.join(migrationsDir, "meta", `${String(newest.idx).padStart(4, "0")}_snapshot.json`);
  const prev = JSON.parse(await readFile(prevSnapPath, "utf8")) as Record<string, unknown>;

  const current = generateDrizzleJson(await importSchemaModules(), prev.id as string);
  const statements = await generateMigration(
    prev as Parameters<typeof generateMigration>[0],
    current as Parameters<typeof generateMigration>[1],
  );
  console.log("STATEMENTS:", JSON.stringify(statements));
  if (statements.length !== 1 || !statements[0]!.includes("short_name")) {
    throw new Error(`unexpected diff: ${JSON.stringify(statements)}`);
  }

  const idx = newest.idx + 1;
  const tag = `${String(idx).padStart(4, "0")}_agent_short_name`;
  await writeFile(path.join(migrationsDir, `${tag}.sql`), statements.join("--> statement-breakpoint\n") + "\n");
  await writeFile(
    path.join(migrationsDir, "meta", `${String(idx).padStart(4, "0")}_snapshot.json`),
    JSON.stringify(current, null, 2),
  );
  journal.entries.push({ idx, version: newest.version, when: Date.now(), tag, breakpoints: true });
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  console.log("WROTE", tag);
});
