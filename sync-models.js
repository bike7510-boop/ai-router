#!/usr/bin/env node
/**
 * sync-models — keep the router on the newest models of both CLIs, without hardcoded IDs.
 *
 *   node sync-models.js            refresh models.json (upgrades Codex CLI if a newer one exists)
 *   node sync-models.js --check    report only: no upgrade, no write
 *   node sync-models.js --if-stale run only if models.json is older than MAX_AGE (used by hook.sh)
 *
 * Codex: the CLI ships and refreshes its own model catalog (`codex debug models`, live when
 *        logged in, else the catalog bundled with the binary). Models are sorted into tiers
 *        by family (astra / sol / terra / luna) and, if OpenAI renames families, by the
 *        catalog's own descriptions. Legacy / hidden models are ignored.
 * Claude: Claude Code resolves the aliases opus / sonnet / haiku to the newest model itself,
 *        so the router stores aliases; this script only records the CLI version.
 *
 * Writes  ~/.ai-router/models.json          (read by ai.js)
 * Appends ~/.ai-router/models-changelog.md  (one line per change: new/retired/re-tiered model, CLI upgrade)
 */
import { execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync, appendFileSync, statSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const DIR = join(homedir(), ".ai-router");
const OUT = join(DIR, "models.json");
const LOG = join(DIR, "models-changelog.md");
const MAX_AGE_H = 24;
const args = new Set(process.argv.slice(2));
const CHECK = args.has("--check");

if (args.has("--if-stale") && existsSync(OUT)) {
  const ageH = (Date.now() - statSync(OUT).mtimeMs) / 3.6e6;
  if (ageH < MAX_AGE_H) process.exit(0);
}

const run = (cmd, argv, opts = {}) => {
  try {
    return execFileSync(cmd, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000, ...opts }).trim();
  } catch { return null; }
};
const semver = s => (s || "").match(/\d+\.\d+\.\d+/)?.[0] || null;
const newer = (a, b) => {               // is a > b ?
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// ── Codex CLI version ────────────────────────────────────────────────────────
const changes = [];
let codexVersion = semver(run("codex", ["--version"]));
const codexLatest = semver(run("npm", ["view", "@openai/codex", "version"]));
if (codexVersion && codexLatest && newer(codexLatest, codexVersion)) {
  if (CHECK) {
    console.log(`codex CLI ${codexVersion} → ${codexLatest} available`);
  } else {
    const ok = run("npm", ["i", "-g", `@openai/codex@${codexLatest}`], { timeout: 300000 }) !== null;
    const now = semver(run("codex", ["--version"]));
    if (ok && now === codexLatest) {
      changes.push(`codex CLI ${codexVersion} → ${codexLatest}`);
      codexVersion = now;
    } else {
      changes.push(`codex CLI upgrade to ${codexLatest} FAILED (still ${now || codexVersion})`);
    }
  }
}

// ── Codex model catalog → tiers ──────────────────────────────────────────────
let source = "live";
let raw = run("codex", ["debug", "models"]);
if (!raw || !raw.startsWith("{")) { source = "bundled"; raw = run("codex", ["debug", "models", "--bundled"]); }
let catalog = [];
try { catalog = JSON.parse(raw).models || []; } catch { /* keep empty */ }

const live = catalog.filter(m =>
  m.visibility === "list" && !/\b(legacy|previous generation|deprecated)\b/i.test(m.description || ""));
const version = slug => parseFloat((slug.match(/(\d+(?:\.\d+)?)/) || [])[1] || "0");
const family = m => (m.slug.match(/\b(astra|sol|terra|luna|mini|nano)\b/i) || [])[1]?.toLowerCase() || null;
const newest = list => list.sort((a, b) => version(b.slug) - version(a.slug) || a.priority - b.priority)[0] || null;
const byFamily = f => newest(live.filter(m => family(m) === f));
const byWords = re => newest(live.filter(m => re.test(m.description || "")));
const fallbackDefault = [...live].sort((a, b) => a.priority - b.priority)[0] || null;

// family names first (stable today), catalog descriptions as the fallback if names change
const tiers = {
  frontier:  byFamily("astra") || byWords(/most capable|frontier|hardest/i),
  standard:  byFamily("sol")   || byWords(/go-to|everyday|coding/i) || fallbackDefault,
  efficient: byFamily("terra") || byWords(/efficient|balanced/i),
  fast:      byFamily("luna")  || byFamily("mini") || byWords(/fast and affordable|easier|cheap|lightweight/i),
};
for (const k of Object.keys(tiers)) if (!tiers[k]) tiers[k] = tiers.standard || fallbackDefault;

const efforts = m => (m?.supported_reasoning_levels || []).map(e => e.effort);
const codex = {
  cliVersion: codexVersion,
  catalogSource: source,
  default: fallbackDefault?.slug || null,
  tiers: Object.fromEntries(Object.entries(tiers).map(([k, m]) => [k, m?.slug || null])),
  efforts: Object.fromEntries(Object.entries(tiers).map(([k, m]) => [k, efforts(m)])),
  models: live.map(m => ({ slug: m.slug, description: m.description, priority: m.priority, efforts: efforts(m) })),
};

// ── Claude ───────────────────────────────────────────────────────────────────
const claude = {
  cliVersion: semver(run("claude", ["--version"])),
  // aliases always resolve to the newest model of each tier inside Claude Code
  tiers: { frontier: "opus", standard: "sonnet", fast: "haiku" },
  efforts: ["low", "medium", "high", "xhigh", "max"],
};

// ── Diff, write, log ─────────────────────────────────────────────────────────
const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : null;
if (prev?.codex) {
  const was = new Set((prev.codex.models || []).map(m => m.slug));
  const is = new Set(codex.models.map(m => m.slug));
  for (const s of is) if (!was.has(s)) changes.push(`codex model added: ${s}`);
  for (const s of was) if (!is.has(s)) changes.push(`codex model retired/legacy: ${s}`);
  for (const [k, v] of Object.entries(codex.tiers))
    if (prev.codex.tiers?.[k] !== v) changes.push(`codex tier ${k}: ${prev.codex.tiers?.[k]} → ${v}`);
}
if (prev?.claude?.cliVersion && prev.claude.cliVersion !== claude.cliVersion)
  changes.push(`claude CLI ${prev.claude.cliVersion} → ${claude.cliVersion}`);

const out = { updatedAt: new Date().toISOString(), codex, claude };
if (CHECK) {
  console.log(JSON.stringify({ codex: codex.tiers, claude: claude.tiers, source, changes }, null, 1));
  process.exit(0);
}
if (!codex.models.length) {
  console.error("sync-models: no Codex catalog (is codex installed?) — models.json left unchanged");
  process.exit(1);
}
writeFileSync(OUT, JSON.stringify(out, null, 1));
if (!prev) changes.push(`initial sync: codex ${JSON.stringify(codex.tiers)}`);
if (changes.length) appendFileSync(LOG, changes.map(c => `- ${out.updatedAt.slice(0, 10)} ${c}`).join("\n") + "\n");
console.log(`models.json updated (${source} catalog)${changes.length ? "\n  " + changes.join("\n  ") : ", no changes"}`);
