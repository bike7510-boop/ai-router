/**
 * quota — which subscription can take work right now.
 * A side is "limited" after it returned a usage/rate-limit error (cool-down) or when its load
 * was set high by hand (`ai --set-load` for Claude, as in v1). Policy (docs §5, decision 3):
 *   near limit  → that side only reviews, at lower effort
 *   exhausted   → the other side works solo and the run is marked UNVERIFIED
 *   high stakes and no cross-check possible → ask the human instead of silently skipping it
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { lastSnapshot } from './usage.js';
import { join } from 'path';
import { homedir } from 'os';

const DIR = join(homedir(), '.ai-router');
const STATE = join(DIR, 'state.json');
const LOAD = join(DIR, 'claude-load');

export const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|quota|limit (has been )?reached|credits? (exhausted|depleted)/i;

function read() {
  try { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}; } catch { return {}; }
}

export function claudeLoad() {
  try { const v = parseInt(readFileSync(LOAD, 'utf8'), 10); return isNaN(v) ? 0 : v; } catch { return 0; }
}
export function setClaudeLoad(pct) { writeFileSync(LOAD, String(pct)); }

export const NEAR = { session: 75, week: 85 }, OUT = { session: 95, week: 97 };

/** 'ok' | 'near' | 'out' — measured plan usage (usage.json, ≤ 30 min old), a usage-limit error
    seen in the last hour (state.json), or the manual Claude load override, whichever is worst */
export function status(family, now = Date.now(), snap = lastSnapshot()) {
  const s = read()[family];
  if (s && s.until > now) return 'out';
  let level = 'ok';
  const l = snap && snap[family];
  if (l && l.ok) {
    const ses = l.session?.usedPercent ?? 0, wk = l.week?.usedPercent ?? 0;
    if (l.allowed === false || ses >= OUT.session || wk >= OUT.week) return 'out';
    if (ses >= NEAR.session || wk >= NEAR.week) level = 'near';
  }
  if (family === 'claude') {
    const ld = claudeLoad();
    if (ld >= 90) return 'out';
    if (ld >= 80) level = 'near';
  }
  return level;
}

/** {claude, codex} headroom 0..1 from the last measurement (null when unknown) */
export function room(snap = lastSnapshot()) {
  return snap?.headroom || { claude: null, codex: null };
}

export function markLimited(family, minutes = 60, reason = '') {
  const s = read();
  s[family] = { until: Date.now() + minutes * 60000, reason: String(reason).slice(0, 200) };
  writeFileSync(STATE, JSON.stringify(s, null, 1));
}
