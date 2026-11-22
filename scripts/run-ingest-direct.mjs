/**
 * Run news ingest directly (no HTTP). Uses GITHUB_DOCS_* / TURSO_* from env or .env.local.
 * Usage: node --import tsx scripts/run-ingest-direct.mjs
 */
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

const envPath = resolve(process.argv[2] || ".env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    const key = line.slice(0, i);
    if (process.env[key]) continue;
    let v = line.slice(i + 1);
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    process.env[key] = v;
  }
}

process.env.GITHUB_DOCS_REPO =
  process.env.GITHUB_DOCS_REPO || "fmheartradio-cloud/fmheart-data";

const { runNewsIngest } = await import("../src/lib/newsbot/ingest.ts");
const result = await runNewsIngest({ maxPerSource: 6 });
console.log(
  JSON.stringify(
    {
      ok: result.ok,
      created: result.createdIds.length,
      createdIds: result.createdIds.slice(0, 20),
      results: result.results.slice(0, 30),
      facebookPosted: result.facebookPosted,
    },
    null,
    2,
  ),
);
