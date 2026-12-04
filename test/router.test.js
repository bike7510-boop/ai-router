// node --test   (no model calls: protocols run against stub agents)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../lib/classify.js';
import { planRun, execute, judge } from '../lib/protocols.js';
import { escalate, choose, sizeFor } from '../lib/models.js';
import { status } from '../lib/quota.js';

const NOROOM = { claude: null, codex: null };   // tests don't depend on today's measured usage

const ok = () => 'ok';
const rec = () => { const r = { calls: [], files: {}, call: (role, x) => r.calls.push(role), write: (n, c) => { r.files[n] = c; } }; return r; };

// ── classification ──────────────────────────────────────────────────────────
test('classify: kinds, stakes, difficulty', () => {
  const plan = assess('plan the architecture for multi-tenant checkout');
  assert.equal(plan.kind, 'decision'); assert.equal(plan.stakes, 'high');
  const bug = assess('debug why the cart total is broken after adding a coupon');
  assert.equal(bug.kind, 'code'); assert.equal(bug.stakes, 'medium');
  const sec = assess('fix the auth token refresh');
  assert.equal(sec.risky, true); assert.equal(sec.stakes, 'high');
  const q = assess('what is a closure');
  assert.equal(q.kind, 'question'); assert.equal(q.stakes, 'low');
  const choice = assess('should we use postgres or sqlite for the shop, trade-offs?');
  assert.equal(choice.kind, 'decision'); assert.notEqual(choice.difficulty, 'low');   // ambiguity lifts it
});

// ── planning ────────────────────────────────────────────────────────────────
test('plan: code → verify, Codex implements, Claude tests+reviews', () => {
  const p = planRun(assess('implement a coupon endpoint for the cart API'), {}, ok, NOROOM);
  assert.equal(p.protocol, 'verify');
  assert.equal(p.roles.implementer.family, 'codex');
  assert.equal(p.roles.tester.family, 'claude');
});
test('plan: prose code task → Claude leads', () => {
  const p = planRun(assess('update the README wording for the install section'), {}, ok, NOROOM);
  assert.equal(p.roles.lead.family, 'claude');
});
test('plan: hard decision → dual with cross-family judges', () => {
  const p = planRun(assess('should we use postgres or sqlite for the shop, trade-offs?'), {}, ok, NOROOM);
  assert.equal(p.protocol, 'dual');
  assert.deepEqual(p.roles.judges.map(j => j.family).sort(), ['claude', 'codex']);
});
test('plan: easy question → solo on the fast tier', () => {
  const p = planRun(assess('what is a closure'), {}, ok, NOROOM);
  assert.equal(p.protocol, 'solo'); assert.equal(p.roles.lead.tier, 'fast');
});
test('quota: partner out → solo UNVERIFIED; high stakes → ask', () => {
  const codexOut = f => (f === 'codex' ? 'out' : 'ok');
  const mid = planRun(assess('implement a coupon endpoint for the cart API'), {}, codexOut, NOROOM);
  assert.equal(mid.protocol, 'solo'); assert.equal(mid.unverified, true); assert.equal(mid.roles.lead.family, 'claude');
  const high = planRun(assess('implement password reset for login'), {}, f => (f === 'claude' ? 'out' : 'ok'), NOROOM);
  assert.ok(high.ask);
  const forced = planRun(assess('implement password reset for login'), { force: true }, f => (f === 'claude' ? 'out' : 'ok'), NOROOM);
  assert.equal(forced.ask, null);
});
test('quota: near limit → partner one effort lower', () => {
  const p = planRun(assess('implement a coupon endpoint for the cart API with validation and tests'), {}, f => (f === 'claude' ? 'near' : 'ok'), NOROOM);
  const order = ['low', 'medium', 'high', 'xhigh'];
  assert.ok(order.indexOf(p.roles.tester.effort) < order.indexOf(p.roles.implementer.effort) || p.roles.implementer.effort === 'low');
});

// ── models ──────────────────────────────────────────────────────────────────
test('escalate: effort first, then tier', () => {
  const c = choose('codex', 'standard', 'medium');
  const e1 = escalate(c); assert.equal(e1.tier, 'standard'); assert.equal(e1.effort, 'high');
  const e2 = escalate(e1); assert.equal(e2.tier, 'frontier');
  assert.deepEqual(sizeFor('low', 'low'), { tier: 'fast', effort: 'low' });
  assert.equal(sizeFor('high', 'high').tier, 'frontier');
});

// ── protocols with stub agents ──────────────────────────────────────────────
const stub = handler => async (c, o) => ({ ok: true, family: c.family, model: c.model, effort: c.effort, ms: 1, ...handler(c, o) });

test('dual: independent drafts agree → done without cross-exam', async () => {
  const p = planRun(assess('should we use postgres or sqlite for the shop, trade-offs?'), {}, ok, NOROOM);
  const deps = { cwd: '.', run: stub((c, o) => o.schema ? { json: { agree: true, differences: [], merged: 'sqlite' } } : { text: 'sqlite' }) };
  const r = rec();
  const res = await execute('pick a db', p, deps, r);
  assert.equal(res.outcome, 'agreed'); assert.equal(res.answer, 'sqlite');
  assert.ok(!r.calls.some(c => c.startsWith('critique')));
});

test('dual: disagreement → cross-exam → unanimous swapped judges', async () => {
  const p = planRun(assess('should we use postgres or sqlite for the shop, trade-offs?'), {}, ok, NOROOM);
  let round = 0;
  const deps = { cwd: '.', run: stub((c, o) => {
    if (!o.schema) return { text: c.family === 'claude' ? 'postgres' : 'sqlite' };
    if ('agree' in o.schema.properties) return { json: { agree: false, differences: ['db choice'], merged: '' } };
    if ('verdict' in o.schema.properties) { round++; return { json: { verdict: 'revise', strongest_objection: 'x', failure_modes: [], evidence: round <= 2 ? [`bench.txt:${round}`] : [], alternative: '', confidence: .7, what_would_change_my_mind: '', new_evidence: round <= 2 } }; }
    if ('changed' in o.schema.properties) return { json: { answer: c.family === 'claude' ? 'postgres' : 'sqlite', changed: false, because_of_evidence: [], rebuttal: 'no' } };
    // judges: "postgres" text sits in A for the AB run and in B for the BA run → consistent pick
    return { json: { winner: o.prompt.indexOf('postgres') < o.prompt.indexOf('sqlite') ? 'A' : 'B', why: 'w', rejected_alternative: '', open_disagreements: [], confidence: .8 } };
  }) };
  const res = await execute('pick a db', p, deps, rec());
  assert.equal(res.outcome, 'judged'); assert.equal(res.answer, 'postgres');
  assert.equal(res.verdict.runs.length, 2);
});

test('judge: position bias (always "A") is caught as inconsistent → ask human', async () => {
  const p = planRun(assess('should we use postgres or sqlite?'), {}, ok, NOROOM);
  const deps = { cwd: '.', run: stub(() => ({ json: { winner: 'A', why: '', rejected_alternative: '', open_disagreements: [], confidence: .9 } })) };
  const v = await judge('t', 'postgres', 'sqlite', p, deps, rec());
  assert.equal(v.consistent, false);
});

test('cross-exam: a flip without evidence is ignored', async () => {
  const p = planRun(assess('should we use postgres or sqlite for the shop, trade-offs?'), {}, ok, NOROOM);
  let crit = 0;
  const deps = { cwd: '.', run: stub((c, o) => {
    if (!o.schema) return { text: c.family === 'claude' ? 'postgres' : 'sqlite' };
    if ('agree' in o.schema.properties) return { json: { agree: false, differences: [], merged: '' } };
    if ('verdict' in o.schema.properties) { crit++; return { json: { verdict: 'reject', strongest_objection: 'x', failure_modes: [], evidence: crit <= 2 ? ['doc.md:1'] : [], alternative: '', confidence: .6, what_would_change_my_mind: '', new_evidence: crit <= 2 } }; }
    if ('changed' in o.schema.properties) return { json: { answer: 'caved', changed: true, because_of_evidence: [], rebuttal: '' } };
    return { json: { winner: 'tie', why: '', rejected_alternative: '', open_disagreements: ['db'], confidence: .4 } };
  }) };
  const r = rec();
  const res = await execute('pick a db', p, deps, r);
  assert.equal(res.flips, 0);
  assert.equal(r.files['final-a.md'], 'postgres');
  assert.equal(res.outcome, 'ask-human');
});

test('verify: failing blind tests → fix loop (escalates) → pass; big diff → cross-review', async () => {
  const p = planRun(assess('implement a coupon endpoint for the cart API'), {}, ok, NOROOM);
  let runs = 0;
  const deps = {
    cwd: '.', testCommand: 'npm test',
    run: stub((c, o) => (o.schema ? { json: { verdict: 'accept', strongest_objection: '', failure_modes: [], evidence: [], alternative: '', confidence: .9, what_would_change_my_mind: '', new_evidence: false } } : { text: 'done' })),
    runTests: () => ({ ok: ++runs >= 3, output: runs >= 3 ? 'pass' : 'FAIL x' }),
    diffStat: () => ({ lines: 120, files: 3, untracked: [], names: ['api/coupon.js'] }),
    diffText: () => '+++ b/api/coupon.js\n+code',
    detectTests: () => 'npm test',
  };
  const r = rec();
  const res = await execute('add coupon endpoint', p, deps, r);
  assert.equal(res.outcome, 'verified'); assert.equal(res.fixes, 2); assert.equal(res.reviewed, true);
  assert.ok(r.calls.includes('tests') && r.calls.includes('review'));
});

test('verify: small diff, no risky path → no cross-review', async () => {
  const p = planRun(assess('fix the typo in the cart total label'), { protocol: 'verify' }, ok, NOROOM);
  const deps = { cwd: '.', testCommand: 'npm test', run: stub(() => ({ text: 'done' })),
    runTests: () => ({ ok: true, output: 'pass' }), diffStat: () => ({ lines: 4, files: 1, untracked: [], names: ['a.js'] }),
    diffText: () => '+++ b/src/label.js', detectTests: () => 'npm test' };
  const res = await execute('typo', p, deps, rec());
  assert.equal(res.reviewed, false); assert.equal(res.outcome, 'verified');
});

test('plan: writing tests → solo; high-stakes code → effort ≥ high', () => {
  assert.equal(planRun(assess('write unit tests for the cart module'), {}, ok, NOROOM).protocol, 'solo');
  const sec = planRun(assess('fix the auth token refresh in login'), {}, ok, NOROOM);
  assert.equal(sec.protocol, 'verify'); assert.equal(sec.roles.implementer.effort, 'high');
});

test('load balancing: easy work moves to the plan with clearly more headroom', () => {
  const q = assess('what is a closure');
  assert.equal(planRun(q, {}, ok, { claude: 0.2, codex: 0.9 }).roles.lead.family, 'codex');
  assert.equal(planRun(q, {}, ok, { claude: 0.7, codex: 0.8 }).roles.lead.family, 'claude');   // gap too small
  // a hard, high-stakes decision keeps its default lead regardless of load
  const d = assess('plan the architecture for multi-tenant checkout');
  assert.equal(planRun(d, {}, ok, { claude: 0.1, codex: 0.9 }).roles.a.family, 'claude');
});

test('quota from measured usage: near / out thresholds', () => {
  const snap = (s, w, extra = {}) => ({ codex: { ok: true, session: { usedPercent: s }, week: { usedPercent: w }, ...extra } });
  assert.equal(status('codex', Date.now(), snap(10, 20)), 'ok');
  assert.equal(status('codex', Date.now(), snap(80, 20)), 'near');
  assert.equal(status('codex', Date.now(), snap(10, 90)), 'near');
  assert.equal(status('codex', Date.now(), snap(96, 20)), 'out');
  assert.equal(status('codex', Date.now(), snap(10, 10, { allowed: false })), 'out');
});

test('headroom is pace-aware: early heavy use counts as running out', async () => {
  const { headroom, projected } = await import('../lib/usage.js');
  const now = Date.UTC(2026, 11, 4, 20);                    // 15 h into a 168 h week
  const week = { usedPercent: 26, resetsAt: now + 153 * 36e5 };
  assert.ok(projected(week, 'week', now) > 100);            // early: damped, still over budget
  assert.equal(headroom({ ok: true, week }, now), 0);
  const calm = { usedPercent: 26, resetsAt: now + 40 * 36e5 };   // 128 h in → on pace
  assert.ok(headroom({ ok: true, week: calm }, now) > 0.6);
});
