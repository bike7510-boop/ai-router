/**
 * models — pick a concrete model + reasoning effort for a role, from models.json
 * (written daily by sync-models.js). Claude uses CLI aliases (always the newest model).
 * Two axes: tier (fast < standard < frontier) and effort; escalation raises effort first,
 * then tier.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const FILE = join(homedir(), '.ai-router', 'models.json');
const FALLBACK = {
  codex: { tiers: { frontier: 'gpt-6.2-astra', standard: 'gpt-6.2-sol', efficient: 'gpt-6.1-terra', fast: 'gpt-6-luna' },
           efforts: {} },
  claude: { tiers: { frontier: 'opus', standard: 'sonnet', fast: 'haiku' },
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
};

export function loadModels() {
  try { if (existsSync(FILE)) return JSON.parse(readFileSync(FILE, 'utf8')); } catch { /* fall back */ }
  return FALLBACK;
}

export const TIERS = ['fast', 'standard', 'frontier'];
const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function supported(M, family, tier) {
  if (family === 'claude') return M.claude?.efforts || FALLBACK.claude.efforts;
  const e = M.codex?.efforts?.[tier];
  return e && e.length ? e : EFFORT_LADDER;
}

/** a role assignment: { family, tier, model, effort } */
export function choose(family, tier, effort, M = loadModels()) {
  const tiers = (family === 'codex' ? M.codex?.tiers : M.claude?.tiers) || FALLBACK[family].tiers;
  const model = tiers[tier] || tiers.standard;
  const ok = supported(M, family, tier);
  const eff = ok.includes(effort) ? effort : ok.includes('medium') ? 'medium' : ok[0];
  return { family, tier, model, effort: eff };
}

/** tier + effort for given stakes × difficulty */
export function sizeFor(stakes, difficulty) {
  const rank = { low: 0, medium: 1, high: 2 };
  const n = rank[stakes] + rank[difficulty];             // 0..4
  const tier = n >= 3 ? 'frontier' : n >= 1 ? 'standard' : 'fast';
  const effort = n >= 4 ? 'xhigh' : n >= 3 || stakes === 'high' ? 'high' : n >= 1 ? 'medium' : 'low';   // high stakes: think hard even if easy
  return { tier, effort };
}

/** one step up: effort first, then tier (keeps the cheap model when thinking longer is enough) */
export function escalate(c, M = loadModels()) {
  const e = EFFORT_LADDER.indexOf(c.effort), t = TIERS.indexOf(c.tier);
  if (e < EFFORT_LADDER.indexOf('high')) return choose(c.family, c.tier, EFFORT_LADDER[e + 1], M);  // think longer
  if (t < TIERS.length - 1) return choose(c.family, TIERS[t + 1], 'high', M);                       // bigger model
  if (c.effort === 'high') return choose(c.family, c.tier, 'xhigh', M);                              // last resort
  return c;
}

export const other = family => (family === 'codex' ? 'claude' : 'codex');
export const label = c => `${c.family} ${c.model}/${c.effort}`;
