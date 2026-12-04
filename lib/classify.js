/**
 * classify — what kind of task is this, how much is at stake, how hard is it.
 * Heuristic cold-start classifier (v1's regexes + stakes/difficulty signals). Every run is
 * recorded with these features, so a learned router can replace this later (docs §8).
 */

export const INTENT_PATTERNS = {
  // priority order: plan > security > debug > develop > test > explain > edit
  plan:     /\b(plan|design|architect\w*|brainstorm|strategy|roadmap|outline|structure|organiz\w*|scaffold|system design|high.?level)\b/i,
  security: /\b(security|encrypt|decrypt|auth(?:entication|oriz\w*)?|vulnerabilit\w*|threat|attack|ecdh|tls|aes|csrf|xss|injection|audit|pentest|harden|zero.?trust|rbac)\b/i,
  debug:    /\b(debug|why (is|does|isn.t|doesn.t)|broken|not work(?:ing)?|doesn.t work|failing|crash(?:ing)?|error|investigate|trace|root cause|symptom|regression|flaky)\b/i,
  develop:  /\b(implement|build|create|develop|write (a |the )?(feature|endpoint|service|component|module|class|function|api)|add (a |the )?(feature|route|handler|middleware)|integrate|wire up|connect)\b/i,
  test:     /\b(unit tests?|integration tests?|e2e tests?|test for|write (a |the )?tests?|specs?|coverage|mock|stub|fixture|assert|snapshot)\b/i,
  explain:  /\b(explain|how does|what (is|does|are)|understand|analy[sz]e|overview|summari[sz]e|describe|clarify|walk me through|tell me about)\b/i,
  edit:     /\b(rename|change|update|remove|delete|insert|set|replace|convert|refactor|extract|move|split|merge|cleanup|simplify|format|lint|typo|comment|docstring)\b/i,
};

const COMPLEX = [
  /\b(why|how does|explain|understand|analy[sz]e|brainstorm|design|architect|plan|strategy)\b/i,
  /\b(refactor|rewrite|migrate|reorgani[sz]e|across|system|all files?)\b/i,
  /\b(debug|broken|not work|doesn.t work|failing|crash|error|issue|investigate)\b/i,
  /\b(security|encrypt|decrypt|auth|vulnerabilit|threat|attack|ecdh|tls|aes)\b/i,
  /\b(best (way|practice)|should (i|we)|what (if|about)|trade.?off|compare|vs\.?|pros? and cons?)\b/i,
  /\b(first .* then|step[- ]by[- ]step|and (also|then)|multiple)\b/i,
];
const SIMPLE = [
  /\b(add|fix|rename|change|update|remove|delete|insert|set|replace|convert)\b/i,
  /\b(function|variable|parameter|field|method|class|import|type|interface|const|let|var)\b/i,
  /\b(unit test|test for|format|lint|typo|comment|docstring|log (line|statement))\b/i,
  /^.{0,60}$/,
];

// high blast radius / irreversible areas
const RISKY = /\b(auth\w*|login|password|secret|token|payment|billing|checkout|invoice|migration|schema|database|db|deploy|production|prod|delete|drop|rm -rf|permissions?|crypto\w*|privacy|gdpr|public api)\b/i;
// open questions where a single model is most likely to be confidently wrong
const AMBIGUOUS = /\b(best (way|approach|practice)|should (i|we)|which (one|approach|library|option)|trade.?offs?|vs\.?|versus|compare|pros? and cons?|architecture|design|approach|strategy)\b/i;
const PROSE = /\b(copy|wording|text|translat\w*|docs?|documentation|readme|blog|email|message|i18n|ux writing)\b/i;

export function detectIntent(task) {
  for (const [intent, re] of Object.entries(INTENT_PATTERNS)) if (re.test(task)) return intent;
  return null;
}

export function score(task) {
  let s = 50;
  for (const p of COMPLEX) if (p.test(task)) s += 12;
  for (const p of SIMPLE) if (p.test(task)) s -= 10;
  if (task.length > 200) s += 15;
  if (task.length > 100) s += 8;
  if (task.length < 60) s -= 10;
  return Math.max(0, Math.min(100, s));
}

const LEVELS = ['low', 'medium', 'high'];
const up = (l, n = 1) => LEVELS[Math.min(2, LEVELS.indexOf(l) + n)];

/** → { intent, score, kind, stakes, difficulty, risky, ambiguous, prose } */
export function assess(task) {
  const intent = detectIntent(task);
  const s = score(task);
  const risky = RISKY.test(task);
  const ambiguous = AMBIGUOUS.test(task);
  const prose = PROSE.test(task);

  const kind =
    intent === 'plan' || (ambiguous && !['develop', 'debug', 'edit', 'test'].includes(intent)) ? 'decision'
    : ['develop', 'debug', 'edit', 'test', 'security'].includes(intent) ? 'code'
    : intent === 'explain' ? 'question'
    : s >= 60 ? 'decision' : 'question';

  let stakes = ['security', 'plan'].includes(intent) ? 'high'
    : ['develop', 'debug'].includes(intent) || s >= 60 ? 'medium' : 'low';
  if (risky) stakes = up(stakes);

  let difficulty = s >= 75 || task.length > 400 ? 'high' : s >= 50 ? 'medium' : 'low';
  if (ambiguous) difficulty = up(difficulty);

  return { intent, score: s, kind, stakes, difficulty, risky, ambiguous, prose };
}
