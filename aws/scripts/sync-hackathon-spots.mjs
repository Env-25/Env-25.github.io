/**
 * Snapshot hackathon availability into src/data/hackathon-spots.json so the
 * static site shows "~N spots left" without hitting the API on every page load.
 * Run by the 6-hourly "Sync inventory CSVs" workflow; pages read it at build time.
 *
 * Usage: node aws/scripts/sync-hackathon-spots.mjs
 * Env:   PUBLIC_HACKATHON_API_URL (the hackathon Function URL; also read from .env)
 *
 * Prints CHANGED=1 if the JSON was updated, CHANGED=0 otherwise.
 * Never fails the job: if the API is unreachable the existing snapshot is kept.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(ROOT, "src/data/hackathon-spots.json");

function apiUrl() {
  if (process.env.PUBLIC_HACKATHON_API_URL) return process.env.PUBLIC_HACKATHON_API_URL;
  const envFile = join(ROOT, ".env");
  if (!existsSync(envFile)) return "";
  const m = /^PUBLIC_HACKATHON_API_URL=(.+)$/m.exec(readFileSync(envFile, "utf8"));
  return m ? m[1].trim() : "";
}

const base = apiUrl().replace(/\/$/, "");
if (!base) {
  console.log("PUBLIC_HACKATHON_API_URL unset — keeping existing snapshot.");
  console.log("CHANGED=0");
  process.exit(0);
}

let spots;
try {
  const res = await fetch(`${base}/?status=1`);
  const body = await res.json();
  spots = body?.spots;
  if (!res.ok || !spots) throw new Error(`HTTP ${res.status}`);
} catch (err) {
  console.log(`Could not read hackathon status (${err.message}) — keeping existing snapshot.`);
  console.log("CHANGED=0");
  process.exit(0);
}

const next = {
  firstYearTeams: Math.max(0, Math.floor(Number(spots.firstYearTeams) || 0)),
  upperYear: Math.max(0, Math.floor(Number(spots.upperYear) || 0)),
};
const nextText = JSON.stringify(next, null, 2) + "\n";
const prevText = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";

console.log(`First-year team spots: ${next.firstYearTeams}  Upper-year spots: ${next.upperYear}`);
if (prevText === nextText) {
  console.log("CHANGED=0");
} else {
  writeFileSync(OUT, nextText);
  console.log("CHANGED=1");
}
