/**
 * record — one folder per run (~/.ai-router/runs/<date>-<slug>/): the task, every draft,
 * critique and verdict, plus metrics.json, so `ai --stats` can tell whether the second model
 * actually changes outcomes (and a learned router can later be fitted on these features).
 */
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export const RUNS = join(homedir(), '.ai-router', 'runs');

export function createRun(task, meta) {
  const slug = task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
  const dir = join(RUNS, `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${slug}`);
  mkdirSync(dir, { recursive: true });
  const rec = {
    dir,
    calls: [],
    write(name, content) { writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content, null, 1)); },
    call(role, r) { rec.calls.push({ role, family: r.family, model: r.model, effort: r.effort, ms: r.ms, ok: r.ok, limited: r.limited || false, tokens: r.tokens || 0 }); },
    finish(result) {
      const metrics = { ...meta, ...result, calls: rec.calls.length, ms: rec.calls.reduce((a, c) => a + (c.ms || 0), 0),
        tokens: rec.calls.reduce((a, c) => a + (c.tokens || 0), 0), callLog: rec.calls, at: new Date().toISOString() };
      rec.write('metrics.json', metrics);
      return metrics;
    },
  };
  rec.write('task.md', `# Task\n\n${task}\n\n## Assessment\n\n\`\`\`json\n${JSON.stringify(meta, null, 1)}\n\`\`\`\n`);
  return rec;
}

export function allMetrics() {
  if (!existsSync(RUNS)) return [];
  return readdirSync(RUNS).map(d => {
    try { return JSON.parse(readFileSync(join(RUNS, d, 'metrics.json'), 'utf8')); } catch { return null; }
  }).filter(Boolean);
}
