#!/usr/bin/env node
/**
 * Claude Code status line: both subscriptions' usage at the bottom of the terminal.
 *
 *   Claude 5h ███░░ 25% →125% · wk 26% →130% │ Codex 5h ░░░░░ 0% · wk 0% │ Opus · ctx 38% · 4m
 *
 * Reads ~/.ai-router/usage.json (written by `ai --usage` / the prompt hook) so it renders
 * instantly with no network; if the data is older than 10 minutes it starts a background
 * refresh (0 tokens) for the next render. Colour = projected % at the end of the window at
 * today's pace: green < 70, yellow < 100, red ≥ 100 (would run out before the reset).
 *
 * settings.json:  "statusLine": { "type": "command", "command": "node ~/.ai-router/statusline.js" }
 */
import { readFileSync, statSync } from 'fs';
import { spawn } from 'child_process';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = join(homedir(), '.ai-router', 'usage.json');
const WINDOW_MIN = { session: 300, week: 10080 };
const C = { dim: '\x1b[2m', reset: '\x1b[0m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', bold: '\x1b[1m' };

let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no stdin */ }

function projected(w, kind) {
  if (!w || w.usedPercent == null || !w.resetsAt) return null;
  const len = (w.windowMins || WINDOW_MIN[kind]) * 60000;
  const elapsed = Math.max(0, Math.min(1, 1 - (w.resetsAt - Date.now()) / len));
  return w.usedPercent / Math.max(elapsed, 0.2);
}
const colour = p => (p == null ? C.dim : p >= 100 ? C.red : p >= 70 ? C.yellow : C.green);
const bar = (pct, n = 5) => { const f = Math.round(Math.min(100, pct || 0) / (100 / n)); return '█'.repeat(f) + '░'.repeat(n - f); };

function windowText(label, w, kind, withBar) {
  if (!w) return `${C.dim}${label} ?${C.reset}`;
  const pr = projected(w, kind);
  const col = colour(Math.max(pr ?? 0, w.usedPercent));
  const pace = pr != null && pr >= 70 && Math.round(pr) !== w.usedPercent ? `${C.dim}→${C.reset}${col}${Math.round(pr)}%` : '';
  return `${C.dim}${label}${C.reset} ${withBar ? col + bar(w.usedPercent) + ' ' : col}${w.usedPercent}%${pace}${C.reset}`;
}

function plan(name, l) {
  if (!l) return `${C.dim}${name} ?${C.reset}`;
  if (!l.ok) return `${C.dim}${name} n/a${C.reset}`;
  return `${C.bold}${name}${C.reset} ${windowText('5h', l.session, 'session', true)} ${C.dim}·${C.reset} ${windowText('wk', l.week, 'week', false)}`;
}

let u = null, ageMin = null;
try {
  u = JSON.parse(readFileSync(USAGE, 'utf8'));
  ageMin = (Date.now() - statSync(USAGE).mtimeMs) / 60000;
} catch { /* not measured yet */ }

if (ageMin == null || ageMin > 10) {               // refresh for the next render, never block this one
  try {
    spawn('node', [join(HERE, 'ai.js'), '--usage-refresh'], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* ignore */ }
}

const parts = [];
parts.push(u ? plan('Claude', u.claude) : `${C.dim}Claude …${C.reset}`);
parts.push(u ? plan('Codex', u.codex) : `${C.dim}Codex …${C.reset}`);

const model = input.model?.display_name || input.model?.id;
const ctx = input.context_window?.used_percentage ?? input.context_window?.usedPercentage;
const tail = [model, ctx != null ? `ctx ${Math.round(ctx)}%` : null, ageMin != null ? `${Math.round(ageMin)}m` : null].filter(Boolean);
if (tail.length) parts.push(`${C.dim}${tail.join(' · ')}${C.reset}`);

process.stdout.write(parts.join(` ${C.dim}│${C.reset} `));
