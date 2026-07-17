#!/usr/bin/env node
/**
 * ai — Orchestrator that routes tasks to Codex or Claude based on complexity
 *      and task intent, picking the right Claude model per process type.
 *
 * Intent → model mapping:
 *   plan     / strategy / architecture → fable-5    (highest reasoning — token-limited, use sparingly)
 *   security / crypto / audit          → opus-4-6   (high stakes)
 *   develop  / implement / build       → sonnet-4-6 (strong coder)
 *   debug    / investigate / trace     → sonnet-4-6 (reasoning + code)
 *   test     / spec / coverage         → haiku-4-5  (structured, cheap)
 *   explain  / analyse / summarize     → haiku-4-5  (fast read)
 *   edit     / rename / format / typo  → haiku-4-5  (cheapest)
 *   (no intent detected, fallback)     → score-based (haiku / sonnet / opus)
 *
 * Load-shedding thresholds:
 *   Claude < 80% → threshold 40   (normal)
 *   Claude ≥ 80% → threshold 60   (Codex picks up medium tasks)
 *   Claude ≥ 90% → threshold 80   (almost everything → Codex)
 *
 * Usage:
 *   ai "your task"                 → auto-route
 *   ai --codex  "..."              → force Codex
 *   ai --claude "..."              → force Claude
 *   ai --dry    "..."              → show routing decision only
 *   ai --set-load 85               → tell router Claude is at 85% context usage
 *   ai --status                    → show current load + model table
 */

// ── Model map — update IDs here when new versions drop ───────────────────────
const MODELS = {
  // Process-based (intent takes priority over score)
  plan:     "claude-fable-5",            // planning, architecture, strategy — USE SPARINGLY (token-limited)
  security: "claude-opus-4-6",           // security, crypto, audits — high stakes
  develop:  "claude-sonnet-4-6",         // implement, build, create new features
  debug:    "claude-sonnet-4-6",         // debugging, investigation, root-cause
  test:     "claude-haiku-4-5-20251001", // unit tests, specs, coverage, mocks
  explain:  "claude-haiku-4-5-20251001", // explanations, analysis, summaries
  edit:     "claude-haiku-4-5-20251001", // rename, format, small fixes, typos
  // Score-based fallbacks (when no intent detected)
  high:     "claude-opus-4-6",           // score ≥ 80 — opus handles general complexity
  mid:      "claude-sonnet-4-6",         // score 60–79
  low:      "claude-haiku-4-5-20251001", // score < 60 (but above threshold)
};

import { execFileSync, execSync } from "child_process";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const LOAD_FILE   = join(homedir(), ".ai-router", "claude-load");
const FABLE5_FILE = join(homedir(), ".ai-router", "fable5-available");

// ── Fable 5 availability ──────────────────────────────────────────────────────

function isFable5Available() {
  if (!existsSync(FABLE5_FILE)) return true; // default: available
  return readFileSync(FABLE5_FILE, "utf8").trim() !== "false";
}

function writeFable5(available) {
  writeFileSync(FABLE5_FILE, available ? "true" : "false", "utf8");
}

function planModel() {
  return isFable5Available() ? MODELS.plan : "claude-opus-4-8";
}

// ── Claude load helpers ───────────────────────────────────────────────────────

function readLoad() {
  if (!existsSync(LOAD_FILE)) return 0;
  const val = parseInt(readFileSync(LOAD_FILE, "utf8").trim(), 10);
  return isNaN(val) ? 0 : Math.max(0, Math.min(100, val));
}

function writeLoad(pct) {
  writeFileSync(LOAD_FILE, String(pct), "utf8");
}

function thresholdForLoad(load) {
  if (load >= 90) return 80;   // near full — only very complex tasks reach Claude
  if (load >= 80) return 60;   // high load — Codex handles medium tasks too
  return 40;                   // normal
}

function loadLabel(load) {
  if (load >= 90) return "CRITICAL (≥90%)";
  if (load >= 80) return "HIGH (≥80%)";
  return "NORMAL";
}

// ── Intent detector ───────────────────────────────────────────────────────────

const INTENT_PATTERNS = {
  // Priority order (highest → lowest): plan > security > debug > develop > test > explain > edit
  plan:     /\b(plan|design|architect|brainstorm|strategy|roadmap|outline|structure|organiz|scaffold|system design|high.?level)\b/i,
  security: /\b(security|encrypt|decrypt|auth(?:entication|oriz)?|vulnerabilit|threat|attack|ecdh|tls|aes|csrf|xss|injection|audit|pentest|harden|zero.?trust|rbac)\b/i,
  debug:    /\b(debug|why (is|does|isn.t|doesn.t)|broken|not work(?:ing)?|doesn.t work|failing|crash(?:ing)?|error|investigate|trace|root cause|symptom|regression|flaky)\b/i,
  develop:  /\b(implement|build|create|develop|write (a |the )?(feature|endpoint|service|component|module|class|function|api)|add (a |the )?(feature|route|handler|middleware)|integrate|wire up|connect)\b/i,
  test:     /\b(unit tests?|integration tests?|e2e tests?|test for|write (a |the )?tests?|specs?|coverage|mock|stub|fixture|assert|snapshot)\b/i,
  explain:  /\b(explain|how does|what (is|does|are)|understand|analyse|analyze|overview|summarize|describe|clarify|walk me through|tell me about)\b/i,
  edit:     /\b(rename|change|update|remove|delete|insert|set|replace|convert|refactor|extract|move|split|merge|cleanup|simplify|format|lint|typo|comment|docstring|fix (a )?(typo|comment|name|variable))\b/i,
};

/**
 * Detect the primary intent of a task string.
 * Returns the first matching intent key, or null if none match.
 * Priority order: plan > security > debug > develop > test > explain > edit
 */
function detectIntent(task) {
  for (const [intent, pattern] of Object.entries(INTENT_PATTERNS)) {
    if (pattern.test(task)) return intent;
  }
  return null;
}

/**
 * Pick the Claude model for a task.
 * Intent takes priority; score-based fallback when intent is ambiguous.
 */
function claudeModel(task, s) {
  const intent = detectIntent(task);
  if (intent === "plan")     return { model: planModel(),      intent };
  if (intent === "security") return { model: MODELS.security, intent };
  if (intent === "debug")    return { model: MODELS.debug,    intent };
  if (intent === "develop")  return { model: MODELS.develop,  intent };
  if (intent === "test")     return { model: MODELS.test,     intent };
  if (intent === "explain")  return { model: MODELS.explain,  intent };
  if (intent === "edit")     return { model: MODELS.edit,     intent };
  // fallback: score bands
  const model = s >= 80 ? MODELS.high : s >= 60 ? MODELS.mid : MODELS.low;
  return { model, intent: null };
}

// ── Complexity scorer ─────────────────────────────────────────────────────────

const COMPLEX_PATTERNS = [
  // Intent: understand, plan, analyse
  /\b(why|how does|explain|understand|analyse|analyze|brainstorm|design|architect|plan|strategy)\b/i,
  // Scope: whole system, many files
  /\b(refactor|rewrite|migrate|reorgani[sz]e|across|system|all files?)\b/i,
  // Debugging unknown issues
  /\b(debug|broken|not work|doesn.t work|failing|crash|error|issue|investigate)\b/i,
  // Security / crypto
  /\b(security|encrypt|decrypt|auth|vulnerabilit|threat|attack|ecdh|tls|aes)\b/i,
  // Open-ended / soft
  /\b(best (way|practice)|should (i|we)|what (if|about)|trade.?off|compare|vs\.?|pros? and cons?)\b/i,
  // Multi-step
  /\b(first .* then|step[- ]by[- ]step|and (also|then)|multiple)\b/i,
];

const SIMPLE_PATTERNS = [
  // Narrow scope
  /\b(add|fix|rename|change|update|remove|delete|insert|set|replace|convert)\b/i,
  // File-local
  /\b(function|variable|parameter|field|method|class|import|type|interface|const|let|var)\b/i,
  // Tests / formatting
  /\b(unit test|test for|format|lint|typo|comment|docstring|log (line|statement))\b/i,
  // Short task marker
  /^.{0,60}$/,
];

function score(task) {
  let s = 50;
  for (const p of COMPLEX_PATTERNS) if (p.test(task)) s += 12;
  for (const p of SIMPLE_PATTERNS)  if (p.test(task)) s -= 10;
  if (task.length > 200) s += 15;
  if (task.length > 100) s += 8;
  if (task.length < 60)  s -= 10;
  return Math.max(0, Math.min(100, s));
}

// ── CLI arg parsing ───────────────────────────────────────────────────────────

const args = process.argv.slice(2);

let forceCodex   = false;
let forceClaude  = false;
let dryRun       = false;
let setLoad      = null;
let showStatus   = false;
let setFable5    = null; // true = on, false = off
const taskParts  = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--codex")      { forceCodex  = true;  continue; }
  if (arg === "--claude")     { forceClaude = true;  continue; }
  if (arg === "--dry")        { dryRun      = true;  continue; }
  if (arg === "--status")     { showStatus  = true;  continue; }
  if (arg === "--fable5-on")  { setFable5   = true;  continue; }
  if (arg === "--fable5-off") { setFable5   = false; continue; }
  if (arg === "--set-load")   { setLoad = parseInt(args[++i], 10); continue; }
  taskParts.push(arg);
}

// ── --fable5-on / --fable5-off ────────────────────────────────────────────────
if (setFable5 !== null) {
  writeFable5(setFable5);
  const state = setFable5 ? `claude-fable-5  ✓ available` : `claude-opus-4-8  (fable-5 limit reached)`;
  console.log(`\n┌─ AI Router — Fable 5 updated ────────────────────`);
  console.log(`│  Planning → ${state}`);
  console.log(`│  Toggle:  ai --fable5-on  /  ai --fable5-off`);
  console.log(`└──────────────────────────────────────────────────\n`);
  process.exit(0);
}

// ── --set-load ────────────────────────────────────────────────────────────────

if (setLoad !== null) {
  if (isNaN(setLoad) || setLoad < 0 || setLoad > 100) {
    console.error("Usage: ai --set-load <0-100>");
    process.exit(1);
  }
  writeLoad(setLoad);
  const threshold = thresholdForLoad(setLoad);
  console.log(`\n┌─ AI Router — Claude load updated ────────────────`);
  console.log(`│  Claude usage: ${setLoad}%  [${loadLabel(setLoad)}]`);
  console.log(`│  Threshold:    ${threshold}  (score < ${threshold} → Codex)`);
  console.log(`└──────────────────────────────────────────────────\n`);
  process.exit(0);
}

// ── --status ──────────────────────────────────────────────────────────────────

if (showStatus) {
  const load      = readLoad();
  const threshold = thresholdForLoad(load);
  console.log(`\n┌─ AI Router — Status ──────────────────────────────`);
  console.log(`│  Claude usage: ${load}%  [${loadLabel(load)}]`);
  console.log(`│  Threshold:    ${threshold}  (score < ${threshold} → Codex)`);
  console.log(`│`);
  const fable5Status = isFable5Available() ? `${MODELS.plan}  ✓` : `claude-opus-4-8  (fable-5 off)`;
  console.log(`│  Intent-based routing (takes priority over score):`);
  console.log(`│    plan     → ${fable5Status}`);
  console.log(`│    security → ${MODELS.security}`);
  console.log(`│    debug    → ${MODELS.debug}`);
  console.log(`│    develop  → ${MODELS.develop}`);
  console.log(`│    test     → ${MODELS.test}`);
  console.log(`│    explain  → ${MODELS.explain}`);
  console.log(`│    edit     → ${MODELS.edit}`);
  console.log(`│`);
  console.log(`│  Score fallback (no intent detected):`);
  console.log(`│    score ≥ 80  → ${MODELS.high}`);
  console.log(`│    score 60–79 → ${MODELS.mid}`);
  console.log(`│    score < 60  → ${MODELS.low}`);
  console.log(`│`);
  console.log(`│  Update with: ai --set-load <0-100>`);
  console.log(`└──────────────────────────────────────────────────\n`);
  process.exit(0);
}

// ── Require a task ────────────────────────────────────────────────────────────

const task = taskParts.join(" ").trim();

if (!task) {
  console.error(`
ai — AI task router (Codex vs Claude)

Usage:
  ai "your task here"
  ai --codex  "force codex"
  ai --claude "force claude"
  ai --dry    "show routing only, don't run"
  ai --set-load 85     set Claude context usage (0-100)
  ai --status          show current load + threshold
  `);
  process.exit(1);
}

// ── Route ─────────────────────────────────────────────────────────────────────

const load      = readLoad();
const THRESHOLD = thresholdForLoad(load);
const loadNote  = load >= 80 ? `  ⚡ Claude at ${load}% — threshold lowered to ${THRESHOLD}` : "";

let tool;
let reason;
let model  = null;   // only set when routing to Claude
let intent = null;

const s = score(task);

if (forceCodex) {
  tool   = "codex";
  reason = "forced via --codex";
} else if (forceClaude) {
  tool   = "claude";
  ({ model, intent } = claudeModel(task, s));
  reason = `forced via --claude`;
} else {
  // Intent always wins — a detected process type overrides the score threshold.
  // Score-based Codex fallback only applies when no intent is found.
  const detectedIntent = detectIntent(task);
  if (detectedIntent) {
    tool   = "claude";
    ({ model, intent } = claudeModel(task, s));
    reason = `intent:${detectedIntent} (score ${s}/100)`;
  } else if (s >= THRESHOLD) {
    tool   = "claude";
    ({ model, intent } = claudeModel(task, s));
    reason = `score ${s}/100 ≥ ${THRESHOLD}`;
  } else {
    tool   = "codex";
    reason = `score ${s}/100 < ${THRESHOLD}, no intent`;
  }
}

const intentLabel = intent ? `  [${intent}]` : "";
console.log(`\n┌─ AI Router ──────────────────────────────────────`);
console.log(`│  Task:   ${task.slice(0, 72)}${task.length > 72 ? "…" : ""}`);
console.log(`│  Route:  ${tool.toUpperCase()}${model ? `  →  ${model}` : ""}${intentLabel}  (${reason})`);
if (loadNote) console.log(`│ ${loadNote}`);
console.log(`└──────────────────────────────────────────────────\n`);

if (dryRun) process.exit(0);

// ── Execute ───────────────────────────────────────────────────────────────────

const cmd  = tool === "codex" ? "codex" : "claude";
const argv = tool === "codex"
  ? ["exec", "--sandbox", "workspace-write", task]
  : ["--model", model, task];

try {
  execFileSync(cmd, argv, { stdio: "inherit" });
} catch (e) {
  if (e.status) process.exit(e.status);
  console.error(e.message);
  process.exit(1);
}
