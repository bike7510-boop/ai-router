/**
 * quota — which subscription can take work right now.
 * A side is "limited" after it returned a usage/rate-limit error (cool-down) or when its load
 * was set high by hand (`ai --set-load` for Claude, as in v1). Policy (docs §5, decision 3):
 *   near limit  → that side only reviews, at lower effort
 *   exhausted   → the other side works solo and the run is marked UNVERIFIED
 *   high stakes and no cross-check possible → ask the human instead of silently skipping it
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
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

/** 'ok' | 'near' | 'out' */
export function status(family, now = Date.now()) {
  const s = read()[family];
  if (s && s.until > now) return 'out';
  if (family === 'claude') {
    const l = claudeLoad();
    if (l >= 90) return 'out';
    if (l >= 80) return 'near';
  }
  return 'ok';
}

export function markLimited(family, minutes = 60, reason = '') {
  const s = read();
  s[family] = { until: Date.now() + minutes * 60000, reason: String(reason).slice(0, 200) };
  writeFileSync(STATE, JSON.stringify(s, null, 1));
}
