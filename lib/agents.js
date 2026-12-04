/**
 * agents — run Codex or Claude headless, on their subscriptions.
 *
 *   run(choice, { prompt, schema?, write?, cwd?, timeoutMs? })
 *     → { ok, text, json, ms, family, model, effort, error, limited }
 *
 * Codex:  codex exec -m <model> -c model_reasoning_effort=… --sandbox read-only|workspace-write
 *         [--output-schema f] -o f   (stdin closed: codex exec waits on a non-TTY stdin)
 * Claude: claude -p "<prompt>" --model <alias> --effort … --output-format json [--json-schema]
 *         read-only = Edit/Write/NotebookEdit/Bash disallowed (NOT --permission-mode plan:
 *         plan mode overrides the chosen model); write = --permission-mode acceptEdits.
 *         No MCP servers (--strict-mcp-config) → fast start. AI_ROUTER_CHILD=1 silences the
 *         router hook inside the child run.
 * Usage-limit errors mark the side limited (quota.js) so later protocols route around it.
 */
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LIMIT_RE, markLimited } from './quota.js';

const DEFAULT_TIMEOUT = 15 * 60 * 1000;

function exec(cmd, args, { cwd, timeoutMs, env }) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd, env: { ...process.env, AI_ROUTER_CHILD: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', killed = false;
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { killed = true; p.kill('SIGTERM'); }, timeoutMs);
    p.on('close', code => { clearTimeout(timer); resolve({ code, out, err, killed, ms: Date.now() - t0 }); });
    p.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e), killed, ms: Date.now() - t0 }); });
  });
}

function parseJSON(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* maybe fenced */ }
  const m = s.match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

async function runCodex(c, { prompt, schema, write, cwd, timeoutMs }) {
  const tmp = mkdtempSync(join(tmpdir(), 'ai-router-'));
  const outFile = join(tmp, 'last.txt');
  const args = ['exec', '--skip-git-repo-check', '--ephemeral',
    '-m', c.model, '-c', `model_reasoning_effort="${c.effort}"`,
    '--sandbox', write ? 'workspace-write' : 'read-only', '-C', cwd, '-o', outFile, '--json'];
  if (schema) { const f = join(tmp, 'schema.json'); writeFileSync(f, JSON.stringify(schema)); args.push('--output-schema', f); }
  args.push(prompt);
  const r = await exec('codex', args, { cwd, timeoutMs });
  const text = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : '';
  rmSync(tmp, { recursive: true, force: true });
  const errText = r.killed ? 'timeout' : r.code !== 0 ? (r.err.split('\n').filter(l => /error/i.test(l)).slice(-2).join(' ') || `exit ${r.code}`) : '';
  // --json event stream: sum the turn usage (input incl. cached, output incl. reasoning)
  let tokens = 0;
  for (const line of r.out.split('\n')) {
    if (!line.includes('turn.completed')) continue;
    const u = parseJSON(line)?.usage;
    if (u) tokens += (u.input_tokens || 0) + (u.output_tokens || 0);
  }
  return { ok: !errText && !!text, text, json: schema ? parseJSON(text) : null, ms: r.ms, error: errText, raw: r.err, tokens };
}

async function runClaude(c, { prompt, schema, write, cwd, timeoutMs }) {
  const args = ['-p', prompt, '--model', c.model, '--effort', c.effort, '--output-format', 'json',
    '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  if (write) args.push('--permission-mode', 'acceptEdits');
  else args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash');
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  const r = await exec('claude', args, { cwd, timeoutMs });
  const d = parseJSON(r.out) || {};
  const text = typeof d.result === 'string' ? d.result.trim() : '';
  const errText = r.killed ? 'timeout' : d.is_error ? (text || d.subtype || 'error') : r.code !== 0 ? (r.err.trim().slice(-300) || `exit ${r.code}`) : '';
  return { ok: !errText && (!!text || !!d.structured_output), text, json: schema ? (d.structured_output || parseJSON(text)) : null,
           ms: r.ms, error: errText, raw: r.err, model: Object.keys(d.modelUsage || {})[0],
           tokens: (u => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0))(d.usage || {}) };
}

export async function run(c, opts) {
  const o = { cwd: process.cwd(), timeoutMs: DEFAULT_TIMEOUT, ...opts };
  const r = c.family === 'codex' ? await runCodex(c, o) : await runClaude(c, o);
  const limited = !r.ok && LIMIT_RE.test(`${r.error} ${r.raw || ''}`);
  if (limited) markLimited(c.family, 60, r.error);
  return { ...r, family: c.family, model: r.model || c.model, effort: c.effort, limited };
}
