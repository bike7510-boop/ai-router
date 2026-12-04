/**
 * schemas — structured outputs both CLIs enforce (codex --output-schema, claude --json-schema).
 * Codex needs strict schemas: every property required, no additional properties.
 */
const str = { type: 'string' };
const strs = { type: 'array', items: { type: 'string' } };
const num = { type: 'number' };
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

/** a critic's attack on an answer — uncited claims are discarded by the orchestrator */
export const CRITIQUE = obj({
  verdict: { type: 'string', enum: ['accept', 'revise', 'reject'] },
  strongest_objection: str,
  failure_modes: strs,
  evidence: strs,                 // file:line, command + output, URL — each item one piece
  alternative: str,
  confidence: num,                // 0..1
  what_would_change_my_mind: str,
  new_evidence: { type: 'boolean' },   // did this round bring evidence not seen before?
});

/** does a revision hold its ground or change — and on what evidence */
export const REVISION = obj({
  answer: str,
  changed: { type: 'boolean' },
  because_of_evidence: strs,      // must quote evidence from the critique when changed
  rebuttal: str,
});

/** are two independent answers the same decision? */
export const COMPARE = obj({
  agree: { type: 'boolean' },
  differences: strs,
  merged: str,                    // when they agree: one answer combining both
});

/** a judge's pick between anonymised A and B */
export const JUDGE = obj({
  winner: { type: 'string', enum: ['A', 'B', 'tie'] },
  why: str,
  rejected_alternative: str,
  open_disagreements: strs,
  confidence: num,
});

/** a reviewer's verdict on a diff */
export const REVIEW = CRITIQUE;
