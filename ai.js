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
 *   ai --usage                      plan usage of both subscriptions + where the tokens go (measured)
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
import { snapshot, lastSnapshot, projected } from './lib/usage.js';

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
  else if (a === '--usage') opts.cmd = 'usage';
  else if (a === '--usage-refresh') opts.cmd = 'usage-refresh';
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
if (opts.cmd === 'usage-refresh') {          // quiet refresh for the hook (limits only, fast)
  await snapshot({ tokens: false });
  process.exit(0);
}
if (opts.cmd === 'usage') {
  const u = await snapshot();
  const bar = p => { if (p == null) return '   ?     '; const n = Math.round(p / 10); return `${'█'.repeat(n)}${'░'.repeat(10 - n)} ${String(p).padStart(3)}%`; };
  const when = t => { if (!t) return '?'; const h = (t - Date.now()) / 36e5; return h < 24 ? `in ${h.toFixed(1)} h` : new Date(t).toLocaleString('sk-SK', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(0) + 'k' : String(n);
  box('AI Router — plan usage (measured, 0 tokens)', () => {
    for (const [name, l] of [['Claude', u.claude], ['Codex', u.codex]]) {
      if (!l.ok) { line(`${name.padEnd(7)} unavailable: ${l.error}`); continue; }
      line(`${name.padEnd(7)} ${l.plan || ''}  · status ${quotaStatus(name.toLowerCase())} · headroom at today's pace ${Math.round((u.headroom[name.toLowerCase()] ?? 0) * 100)}%`);
      const pj = (w, k) => { const p = projected(w, k); return p == null ? '' : `  → ${Math.round(p)}% by reset at this pace${p >= 100 ? ' ⚠ runs out early' : ''}`; };
      line(`  5-hour  ${bar(l.session?.usedPercent)}  resets ${when(l.session?.resetsAt)}${pj(l.session, 'session')}`);
      line(`  week    ${bar(l.week?.usedPercent)}  resets ${when(l.week?.resetsAt)}${pj(l.week, 'week')}`);
    }
    if (u.claude.ok) {
      line('');
      line(`Claude Code: ${u.claude.requests24h} requests / 24 h, ${u.claude.requests7d} / 7 days`);
      const rows = Object.entries(u.claudeTokens7d || {}).sort((a, b) => (b[1].output + b[1].cacheWrite) - (a[1].output + a[1].cacheWrite));
      for (const [m, t] of rows.slice(0, 5))
        line(`  ${m.padEnd(20)} ${String(t.requests).padStart(5)} req · in ${fmt(t.input + t.cacheWrite)} · cache-read ${fmt(t.cacheRead)} · out ${fmt(t.output)}`);
      for (const tip of u.claude.tips.slice(0, 3)) line(`  tip: ${tip}`);
      if (u.claude.topMcp) line(`  MCP share: ${u.claude.topMcp}`);
    }
    const rf = u.router7d.byFamily, rp = u.router7d.byProtocol;
    if (Object.keys(rf).length) {
      line('');
      line('Router runs (7 days):');
      for (const [f, v] of Object.entries(rf)) line(`  ${f.padEnd(7)} ${v.calls} calls · ${Math.round(v.ms / 1000)} s · ${fmt(v.tokens)} tokens${v.limited ? ` · ${v.limited}× hit limit` : ''}`);
      for (const [p, v] of Object.entries(rp)) line(`  ${p.padEnd(7)} ${v.runs} runs · partner changed the result ${Math.round(100 * v.partnerChanged / v.runs)}%`);
    }
    line('');
    const hc = u.headroom.claude, hx = u.headroom.codex;
    if (hc != null && hx != null) line(Math.abs(hc - hx) > 0.25
      ? `routing: easy work goes to ${hc > hx ? 'Claude' : 'Codex'} (headroom gap ${Math.round(Math.abs(hc - hx) * 100)} pts)`
      : 'routing: both plans have similar headroom — tasks follow strengths');
  });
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
