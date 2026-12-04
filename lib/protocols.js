/**
 * protocols — how Claude and Codex check each other (docs/ARCHITECTURE-v2.md §3–§6).
 *
 *   planRun(assessment, opts)   → which protocol, which model in which role
 *   execute(task, plan, deps)   → runs it; deps are injectable (tests use stubs)
 *
 * Decisions (2026-12-04):
 *   judge  — verification first; when an LLM must judge: BOTH families judge, each twice with
 *            A/B swapped; only a consistent unanimous verdict stands, else the human decides.
 *   review — automatic checks (tests) on every code change; cross-family review when the change
 *            is ≥ 30 lines or ≥ 2 files, touches risky paths, or stakes are high.
 *   quota  — near limit: that side only reviews, one effort lower; exhausted: the other side
 *            works alone and the run is UNVERIFIED; high stakes without a cross-check → ask.
 */
import { choose, sizeFor, escalate, other, label } from './models.js';
import { status, room as measuredRoom } from './quota.js';
import { CRITIQUE, REVISION, COMPARE, JUDGE } from './schemas.js';
import { RISKY_PATH } from './verify.js';

export const REVIEW_LINES = 30, REVIEW_FILES = 2, MAX_ROUNDS = 3, MAX_FIX = 2;

const lower = e => ({ xhigh: 'high', high: 'medium', medium: 'low' }[e] || e);

// ── planning ────────────────────────────────────────────────────────────────

/* when either family could lead, prefer the one with clearly more plan headroom —
   spreads load across both subscriptions instead of draining one */
export const HEADROOM_GAP = 0.25;
function preferByRoom(fam, room) {
  const o = other(fam);
  return room && room[fam] != null && room[o] != null && room[o] - room[fam] > HEADROOM_GAP ? o : fam;
}

export function planRun(a, opts = {}, quota = status, room = measuredRoom()) {
  const size = sizeFor(a.stakes, a.difficulty);
  const tier = opts.tier || size.tier, effort = opts.effort || size.effort;

  let protocol = opts.protocol ||
    (a.intent === 'test' ? 'solo'                 // writing tests IS the verification — no tests-for-tests
      : a.kind === 'code' ? 'verify'
      : a.kind === 'decision' && (a.stakes === 'high' || a.difficulty !== 'low') ? 'dual'
      : 'solo');

  // who leads: Codex is the fast agentic coder; Claude leads prose, plans and decisions
  let lead = opts.family || (a.kind === 'code' && !a.prose ? 'codex' : 'claude');
  // strengths decide by default; only easy work moves for load (hard decisions keep Claude/Opus
  // as lead, risky code keeps the cross-family split anyway)
  if (!opts.family && (a.stakes === 'low' || protocol === 'solo')) lead = preferByRoom(lead, room);
  let unverified = false, ask = null;

  const q = { codex: quota('codex'), claude: quota('claude') };
  if (q[lead] === 'out' && q[other(lead)] !== 'out') lead = other(lead);
  const partner = other(lead);
  if (protocol !== 'solo' && q[partner] === 'out') {
    if (a.stakes === 'high' && !opts.force) {
      ask = `${partner} is out of quota and this is high-stakes — run unverified with ${lead} alone (--solo --force), or wait?`;
    }
    protocol = 'solo'; unverified = true;
  }
  if (q.codex === 'out' && q.claude === 'out') ask = 'both subscriptions are out of quota';

  const leadC = choose(lead, tier, effort);
  const partnerEffort = q[partner] === 'near' ? lower(effort) : effort;
  const partnerC = choose(partner, tier, partnerEffort);
  const roles = { lead: leadC };
  if (protocol === 'verify') Object.assign(roles, {
    planner: a.stakes !== 'low' ? choose('claude', a.stakes === 'high' ? 'frontier' : 'standard', 'high') : null,
    implementer: leadC, tester: partnerC, reviewer: partnerC,
  });
  if (protocol === 'dual' || protocol === 'bake-off') Object.assign(roles, {
    a: choose('claude', tier, effort), b: choose('codex', tier, q.codex === 'near' ? lower(effort) : effort),
    comparer: choose('claude', 'fast', 'low'),
    judges: [choose('claude', 'frontier', 'high'), choose('codex', 'frontier', 'high')],
  });
  return { protocol, roles, unverified, ask, tier, effort, quota: q, room, assessment: a };
}

/** the in-session instruction the hook prints. In Claude Code the session itself is Claude, so
    whenever Codex should lead (or Claude's plan is over pace) the hint is an explicit DELEGATE
    command — "handle directly" would silently keep everything on the Claude plan. */
export function sessionHint(p) {
  if (p.ask) return `ASK FIRST: ${p.ask}`;
  const R = p.roles, lead = R.lead || R.implementer;
  const claudeTight = p.quota?.claude !== 'ok' || (p.room?.claude != null && p.room.codex != null && p.room.codex - p.room.claude > 0.25);
  const tag = claudeTight ? ' — Claude over pace: keep your own turn short' : '';
  switch (p.protocol) {
    case 'verify':
      return lead.family === 'codex'
        ? `DELEGATE: node ~/.ai-router/ai.js --verify "<task>" (Codex implements, you review the diff)${tag}`
        : 'implement, then have Codex write tests from the spec without seeing your diff; cross-review if >=30 lines/2 files/risky';
    case 'dual': return `before answering, get Codex's independent answer (node ~/.ai-router/ai.js --dual or codex exec); agree -> done, disagree -> cross-examine with evidence${tag}`;
    case 'bake-off': return 'both implement in separate git worktrees; the same tests decide';
    default:
      if (lead?.family === 'codex') return `DELEGATE: node ~/.ai-router/ai.js --codex "<task>" (or codex exec) — answer from its result${tag}`;
      return p.unverified ? 'solo — partner out of quota: say the result is unverified' : claudeTight
        ? 'Claude over pace: delegate anything self-contained (research, review, scripts, docs) to Codex'
        : 'handle directly';
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

const anonymise = s => String(s || '').replace(/\b(claude|anthropic|codex|openai|gpt[-\w.]*|opus|sonnet|haiku|astra|sol|terra|luna)\b/gi, 'the author');

async function call(deps, rec, role, choice, opts) {
  const r = await deps.run(choice, opts);
  rec.call(role, r);
  if (!r.ok) throw Object.assign(new Error(`${role} (${label(choice)}) failed: ${r.error}`), { limited: r.limited, family: choice.family });
  return r;
}

const critiqueOK = c => c && Array.isArray(c.evidence) && c.evidence.some(e => String(e).trim().length > 3);

// ── solo ────────────────────────────────────────────────────────────────────

async function solo(task, p, deps, rec, write) {
  const r = await call(deps, rec, 'solo', p.roles.lead, { prompt: task, write, cwd: deps.cwd });
  rec.write('answer.md', r.text);
  return { outcome: p.unverified ? 'unverified' : 'done', answer: r.text, changedByPartner: false };
}

// ── verify: implement → blind tests from the other family → fix loop → cross-review ─────────

async function verify(task, p, deps, rec) {
  const R = p.roles;
  let spec = task;
  if (R.planner) {
    const s = await call(deps, rec, 'planner', R.planner, { cwd: deps.cwd,
      prompt: `Write a short implementation spec for this task: goal, constraints, and 3–8 ACCEPTANCE CRITERIA that a test can check. No code.\n\nTask:\n${task}` });
    spec = s.text; rec.write('spec.md', spec);
  }
  let impl = R.implementer;
  await call(deps, rec, 'implement', impl, { write: true, cwd: deps.cwd,
    prompt: `Implement this in the current repository. Keep the change minimal and focused. Don't write tests (someone else will, independently).\n\nSpec:\n${spec}` });

  const before = deps.diffStat(deps.cwd);
  let testCmd = deps.testCommand || deps.detectTests(deps.cwd);
  let tests = null, fixes = 0, changedByPartner = false;
  if (testCmd) {
    await call(deps, rec, 'tests', R.tester, { write: true, cwd: deps.cwd,
      prompt: `Write automated tests for the spec below, using this project's existing test setup (run with: ${testCmd}). Test the ACCEPTANCE CRITERIA and edge cases from the spec only — do NOT read or rely on the files listed as changed; test behaviour, not implementation. Only add or edit test files.\n\nChanged files (don't open): ${(before.names || []).join(', ') || '(see git status)'}\n\nSpec:\n${spec}` });
    tests = deps.runTests(testCmd, deps.cwd);
    rec.write('tests-1.txt', tests.output);
    while (!tests.ok && fixes < MAX_FIX) {
      fixes++; changedByPartner = true;
      if (fixes === MAX_FIX) impl = escalate(impl);          // second fix: think harder / bigger model
      await call(deps, rec, `fix-${fixes}`, impl, { write: true, cwd: deps.cwd,
        prompt: `Tests written independently from the spec fail. Fix the IMPLEMENTATION (not the tests) unless a test clearly contradicts the spec — then say so explicitly.\n\nSpec:\n${spec}\n\nTest output:\n${tests.output}` });
      tests = deps.runTests(testCmd, deps.cwd);
      rec.write(`tests-${fixes + 1}.txt`, tests.output);
    }
  }

  const stat = deps.diffStat(deps.cwd);
  const diff = deps.diffText(deps.cwd);
  const riskyPath = RISKY_PATH.test(diff.split('\n').filter(l => l.startsWith('+++ ')).join('\n'));
  const needReview = p.assessment?.stakes === 'high' || stat.lines >= REVIEW_LINES || stat.files >= REVIEW_FILES || riskyPath;
  let review = null;
  if (needReview) {
    const r = await call(deps, rec, 'review', R.reviewer, { cwd: deps.cwd, schema: CRITIQUE,
      prompt: `Review this change against the spec. Attack it: the strongest objection, failure modes, a better alternative. Every claim needs evidence (file:line, a command and its output, or a doc URL) — claims without evidence are discarded. Verdict accept only if you found nothing that needs changing.\n\nSpec:\n${spec}\n\nTests: ${tests ? (tests.ok ? 'pass' : 'FAIL') : 'none found'}\n\nDiff:\n${diff}` });
    review = r.json; rec.write('review.json', review || r.text);
    if (review && review.verdict !== 'accept' && critiqueOK(review)) {
      changedByPartner = true;
      await call(deps, rec, 'address-review', impl, { write: true, cwd: deps.cwd,
        prompt: `An independent reviewer raised this (with evidence). Fix what the evidence supports; for anything you disagree with, leave the code and explain why in your reply.\n\n${JSON.stringify(review, null, 1)}` });
      if (testCmd) { tests = deps.runTests(testCmd, deps.cwd); rec.write('tests-final.txt', tests.output); }
    }
  }
  const outcome = tests && !tests.ok ? 'tests-failing' : !testCmd && !review ? 'unverified' : 'verified';
  return { outcome, tests: tests ? tests.ok : null, testCommand: testCmd, fixes, review: review?.verdict || null,
           reviewed: needReview, diff: stat, changedByPartner };
}

// ── dual → cross-exam → judge ──────────────────────────────────────────────────

async function dual(task, p, deps, rec) {
  const R = p.roles;
  const prompt = `${task}\n\nAnswer independently and concretely. State your recommendation first, then reasoning, risks, and what evidence would change your mind.`;
  const [A, B] = await Promise.all([
    call(deps, rec, 'draft-a', R.a, { prompt, cwd: deps.cwd }),
    call(deps, rec, 'draft-b', R.b, { prompt, cwd: deps.cwd }),
  ]);
  rec.write('draft-a.md', A.text); rec.write('draft-b.md', B.text);

  const cmp = await call(deps, rec, 'compare', R.comparer, { cwd: deps.cwd, schema: COMPARE,
    prompt: `Two independent answers to the same task. Do they reach the SAME decision/recommendation (wording and minor details don't matter)? If they agree, merge them into one answer keeping the best points of both.\n\nTask:\n${task}\n\n--- Answer 1 ---\n${anonymise(A.text)}\n\n--- Answer 2 ---\n${anonymise(B.text)}` });
  rec.write('compare.json', cmp.json || cmp.text);
  if (cmp.json?.agree) {
    rec.write('answer.md', cmp.json.merged);
    return { outcome: 'agreed', answer: cmp.json.merged, rounds: 0, changedByPartner: false };
  }
  return crossExam(task, { a: A.text, b: B.text }, p, deps, rec, cmp.json?.differences || []);
}

async function crossExam(task, drafts, p, deps, rec, differences) {
  const R = p.roles;
  let a = drafts.a, b = drafts.b, flips = 0, rounds = 0;
  const seen = new Set();
  for (rounds = 1; rounds <= MAX_ROUNDS; rounds++) {
    const ask = (mine, theirs) => `Task:\n${task}\n\nKnown differences: ${differences.join('; ') || '(see answers)'}\n\nYour answer:\n${mine}\n\nThe other answer:\n${anonymise(theirs)}\n\nAttack the OTHER answer. Only evidence counts: file:line, a command and its output, a doc URL, a concrete counter-example. Set new_evidence=true only if you bring evidence not already discussed.`;
    const [ca, cb] = await Promise.all([
      call(deps, rec, `critique-a-${rounds}`, R.a, { prompt: ask(a, b), schema: CRITIQUE, cwd: deps.cwd }),
      call(deps, rec, `critique-b-${rounds}`, R.b, { prompt: ask(b, a), schema: CRITIQUE, cwd: deps.cwd }),
    ]);
    rec.write(`critique-a-on-b-${rounds}.json`, ca.json || ca.text);
    rec.write(`critique-b-on-a-${rounds}.json`, cb.json || cb.text);
    const fresh = [ca.json, cb.json].filter(c => critiqueOK(c) && c.new_evidence &&
      !c.evidence.every(e => seen.has(e)));
    [ca.json, cb.json].forEach(c => (c?.evidence || []).forEach(e => seen.add(e)));
    if (!fresh.length) break;                                 // evidence saturation

    // each side may change ONLY on the other's evidence (flip safety)
    const revise = (mine, crit) => `Your answer:\n${mine}\n\nCritique of it (with evidence):\n${JSON.stringify(crit, null, 1)}\n\nRevise ONLY where the evidence shows you are wrong; otherwise keep your answer and rebut. If you change, list the exact evidence that changed it.`;
    const [ra, rb] = await Promise.all([
      critiqueOK(cb.json) ? call(deps, rec, `revise-a-${rounds}`, R.a, { prompt: revise(a, cb.json), schema: REVISION, cwd: deps.cwd }) : null,
      critiqueOK(ca.json) ? call(deps, rec, `revise-b-${rounds}`, R.b, { prompt: revise(b, ca.json), schema: REVISION, cwd: deps.cwd }) : null,
    ]);
    for (const [r, side] of [[ra, 'a'], [rb, 'b']]) {
      const v = r?.json;
      if (!v) continue;
      if (v.changed && !(v.because_of_evidence || []).length) continue;   // unjustified flip: ignored
      if (v.changed) flips++;
      if (side === 'a') a = v.answer; else b = v.answer;
    }
  }
  rec.write('final-a.md', a); rec.write('final-b.md', b);
  const verdict = await judge(task, a, b, p, deps, rec);
  rec.write('verdict.json', verdict);
  const answer = verdict.consistent ? (verdict.winner === 'B' ? b : a) : null;
  if (answer) rec.write('answer.md', answer);
  return { outcome: verdict.consistent ? 'judged' : 'ask-human', answer, rounds: Math.min(rounds, MAX_ROUNDS), flips,
           verdict, alternatives: verdict.consistent ? null : { a, b }, changedByPartner: true };
}

/** both families judge, each twice with A/B swapped; only a consistent unanimous verdict stands */
export async function judge(task, a, b, p, deps, rec) {
  const prompt = (x, y) => `Pick the better answer to the task on correctness and evidence — not on length, tone or confidence. If neither is clearly better, say tie.\n\nTask:\n${task}\n\n--- A ---\n${anonymise(x)}\n\n--- B ---\n${anonymise(y)}`;
  const runs = [];
  for (const j of p.roles.judges) {
    const [ab, ba] = await Promise.all([
      call(deps, rec, `judge-${j.family}-ab`, j, { prompt: prompt(a, b), schema: JUDGE, cwd: deps.cwd }),
      call(deps, rec, `judge-${j.family}-ba`, j, { prompt: prompt(b, a), schema: JUDGE, cwd: deps.cwd }),
    ]);
    const flip = w => (w === 'A' ? 'B' : w === 'B' ? 'A' : 'tie');
    runs.push({ judge: j.family, ab: ab.json?.winner, ba: flip(ba.json?.winner), why: ab.json?.why, confidence: ab.json?.confidence,
                open: [...(ab.json?.open_disagreements || []), ...(ba.json?.open_disagreements || [])] });
  }
  const picks = runs.flatMap(r => [r.ab, r.ba]);
  const consistent = picks.every(w => w && w === picks[0]) && picks[0] !== 'tie';
  return { consistent, winner: consistent ? picks[0] : null, runs, open_disagreements: [...new Set(runs.flatMap(r => r.open))] };
}

// ── entry ───────────────────────────────────────────────────────────────────

export async function execute(task, p, deps, rec) {
  if (p.ask) return { outcome: 'ask-human', question: p.ask };
  const writeSolo = p.assessment?.kind === 'code';
  switch (p.protocol) {
    case 'verify': return verify(task, p, deps, rec);
    case 'dual': return dual(task, p, deps, rec);
    case 'bake-off': throw new Error('bake-off is designed but not built yet (docs §4) — use --dual or --verify');
    default: return solo(task, p, deps, rec, writeSolo);
  }
}
