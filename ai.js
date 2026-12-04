#!/usr/bin/env node
/**
 * ai — Claude ⇄ Codex router v2.1: picks a PROTOCOL (how the two check each other) and the
 * model + reasoning effort for every role. Design: docs/ARCHITECTURE-v2.md.
 *
 *   ai "task"                       plan + run (protocol chosen by stakes × difficulty × kind)
 *   ai --dry "task"                 show the plan only (this is what the Claude Code hook prints)
 *   ai --solo|--verify|--dual "…"   force a protocol
 *   ai --codex|--claude "…"         force who leads (with --solo: only that agent)
 *   ai --tier fast|standard|frontier --effort low|medium|high|xhigh "…"
 *   ai --test "npm test" --cwd DIR  test command / working directory for --verify
 *   ai --force                      run high-stakes work even if no cross-check is possible
 *   ai --status                     models, quota, thresholds
 *   ai --stats                      does the second model change outcomes? (from runs/)
 *   ai --set-load 85                Claude context load (v1 load-shedding, still honoured)
 *   ai --sync                       refresh models.json now (normally daily from the hook)
 */
import { execFileSync } from 'child_process';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { assess } from './lib/classify.js';
import { loadModels, label } from './lib/models.js';
import { status as quotaStatus, setClaudeLoad, claudeLoad } from './lib/quota.js';
import { planRun, execute, sessionHint } from './lib/protocols.js';
import { run } from './lib/agents.js';
import { detectTestCommand, runTests, diffStat, diffText } from './lib/verify.js';
import { createRun, allMetrics } from './lib/record.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opts = {};
const words = [];
let dry = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--dry') dry = true;
  else if (['--solo', '--verify', '--dual', '--bake-off'].includes(a)) opts.protocol = a.slice(2);
  else if (a === '--codex' || a === '--claude') { opts.family = a.slice(2); opts.protocol = opts.protocol || 'solo'; }
  else if (a === '--tier') opts.tier = argv[++i];
  else if (a === '--effort') opts.effort = argv[++i];
  else if (a === '--test') opts.test = argv[++i];
  else if (a === '--cwd') opts.cwd = argv[++i];
  else if (a === '--force') opts.force = true;
  else if (a === '--status') opts.cmd = 'status';
  else if (a === '--stats') opts.cmd = 'stats';
  else if (a === '--sync') opts.cmd = 'sync';
  else if (a === '--set-load') { opts.cmd = 'set-load'; opts.load = parseInt(argv[++i], 10); }
  else words.push(a);
}
const line = s => console.log(`│  ${s}`);
const box = (title, body) => { console.log(`\n┌─ ${title} ${'─'.repeat(Math.max(2, 46 - title.length))}`); body(); console.log(`└${'─'.repeat(50)}\n`); };

// ── commands ────────────────────────────────────────────────────────────────
if (opts.cmd === 'set-load') {
  if (isNaN(opts.load) || opts.load < 0 || opts.load > 100) { console.error('Usage: ai --set-load <0-100>'); process.exit(1); }
  setClaudeLoad(opts.load);
  box('AI Router — Claude load', () => line(`${opts.load}% → claude ${quotaStatus('claude')}`));
  process.exit(0);
}
if (opts.cmd === 'sync') {
  execFileSync('node', [join(HERE, 'sync-models.js')], { stdio: 'inherit' });
  process.exit(0);
}
if (opts.cmd === 'status') {
  const M = loadModels();
  box('AI Router v2.1 — Status', () => {
    line(`models.json: ${M.updatedAt || 'fallback'}  (codex CLI ${M.codex?.cliVersion || '?'}, claude CLI ${M.claude?.cliVersion || '?'})`);
    line(`codex  tiers: ${Object.entries(M.codex?.tiers || {}).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    line(`claude tiers: ${Object.entries(M.claude?.tiers || {}).map(([k, v]) => `${k}=${v}`).join('  ')}  (aliases → newest)`);
    line(`quota: codex ${quotaStatus('codex')} · claude ${quotaStatus('claude')} (load ${claudeLoad()}%)`);
    line('protocols: solo · verify (code) · dual → cross-exam (decisions) · bake-off (planned)');
    line('review threshold: ≥30 lines or ≥2 files or risky paths or high stakes');
  });
  process.exit(0);
}
if (opts.cmd === 'stats') {
  const m = allMetrics();
  box(`AI Router — ${m.length} runs`, () => {
    const by = {};
    for (const r of m) (by[r.protocol] ||= []).push(r);
    for (const [p, rs] of Object.entries(by)) {
      const changed = rs.filter(r => r.changedByPartner).length;
      const avgMs = Math.round(rs.reduce((a, r) => a + (r.ms || 0), 0) / rs.length / 1000);
      const outcomes = rs.reduce((o, r) => ((o[r.outcome] = (o[r.outcome] || 0) + 1), o), {});
      line(`${p.padEnd(9)} ${String(rs.length).padStart(3)} runs · partner changed the result in ${Math.round(100 * changed / rs.length)}% · avg ${avgMs}s · ${JSON.stringify(outcomes)}`);
    }
    if (!m.length) line('no runs yet');
  });
  process.exit(0);
}

const task = words.join(' ').trim();
if (!task) {
  console.error('Usage: ai [--dry] [--solo|--verify|--dual] [--codex|--claude] [--tier T] [--effort E] "task"   (ai --status, --stats)');
  process.exit(1);
}

// ── plan ────────────────────────────────────────────────────────────────────
const a = assess(task);
const p = planRun(a, opts);
const R = p.roles;
const who = p.protocol === 'verify'
  ? `implement ${label(R.implementer)} · tests+review ${label(R.tester)}${R.planner ? ` · spec ${label(R.planner)}` : ''}`
  : p.protocol === 'dual'
    ? `A ${label(R.a)} ⇄ B ${label(R.b)} · judges ${R.judges.map(label).join(' + ')}`
    : label(R.lead);

box('AI Router v2.1', () => {
  line(`Task:     ${task.slice(0, 70)}${task.length > 70 ? '…' : ''}`);
  line(`Protocol: ${p.protocol.toUpperCase()}${p.unverified ? ' (UNVERIFIED — partner out of quota)' : ''}  · ${a.kind} · stakes ${a.stakes} · difficulty ${a.difficulty}${a.intent ? ` · ${a.intent}` : ''}`);
  line(`Roles:    ${who}`);
  line(`Session:  ${sessionHint(p)}`);
});
if (dry) process.exit(0);

// ── run ─────────────────────────────────────────────────────────────────────
const cwd = opts.cwd || process.cwd();
const rec = createRun(task, { protocol: p.protocol, ...a, tier: p.tier, effort: p.effort, unverified: p.unverified });
const deps = { run, cwd, testCommand: opts.test, detectTests: detectTestCommand, runTests, diffStat, diffText };
try {
  const res = await execute(task, p, deps, rec);
  const m = rec.finish({ ...res, answer: undefined, alternatives: undefined });
  box(`Result — ${res.outcome}`, () => {
    if (res.question) line(`QUESTION: ${res.question}`);
    if (res.tests !== undefined && res.tests !== null) line(`tests (${res.testCommand}): ${res.tests ? 'pass' : 'FAIL'} after ${res.fixes} fix round(s)`);
    if (res.reviewed) line(`cross-review: ${res.review || 'n/a'}`);
    if (res.verdict) line(`judges: ${res.verdict.consistent ? `unanimous → ${res.verdict.winner}` : 'split → your call'}; flips ${res.flips}, rounds ${res.rounds}`);
    if (res.verdict?.open_disagreements?.length) line(`open: ${res.verdict.open_disagreements.slice(0, 3).join(' | ')}`);
    line(`${m.calls} calls · ${Math.round(m.ms / 1000)}s · record: ${rec.dir}`);
  });
  if (res.answer) console.log(res.answer);
  if (res.alternatives) console.log(`\n=== A ===\n${res.alternatives.a}\n\n=== B ===\n${res.alternatives.b}`);
} catch (e) {
  rec.finish({ outcome: 'error', error: e.message });
  console.error(`✖ ${e.message}${e.limited ? `  (${e.family} hit its usage limit — marked out for 60 min; rerun to route around it)` : ''}`);
  process.exit(1);
}
