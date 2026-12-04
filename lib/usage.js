/**
 * usage — how much of each subscription is used, measured (not guessed), at zero token cost.
 *
 *   Claude: `claude -p "/usage"` → current 5-hour session % + weekly % (+ reset times, what eats it)
 *   Codex:  `codex app-server` JSON-RPC `account/rateLimits/read` → 5-hour (primary) and weekly
 *           (secondary) % + reset times + plan type
 *   Tokens: Claude Code transcripts (~/.claude/projects, last 7 days) per model; router runs
 *           (runs/*\/metrics.json) per family and protocol.
 *
 * snapshot() writes usage.json (read by quota.js to route around a busy plan) and appends a
 * line to usage-history.jsonl (trend). Refresh: `ai --usage`, or the hook every 10 minutes.
 */
import { spawn, execFileSync } from 'child_process';
import { createReadStream, existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'fs';
import { createInterface } from 'readline';
import { join } from 'path';
import { homedir } from 'os';
import { allMetrics } from './record.js';

const DIR = join(homedir(), '.ai-router');
export const USAGE_FILE = join(DIR, 'usage.json');
const HISTORY = join(DIR, 'usage-history.jsonl');
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

// ── Claude: /usage (no tokens spent) ────────────────────────────────────────
function parseReset(s) {
  // "Dec 5 at 12:10am" (local time) → epoch ms
  const m = s && s.match(/([A-Z][a-z]{2}) (\d{1,2}) at (\d{1,2})(?::(\d{2}))?(am|pm)/);
  if (!m) return null;
  let h = parseInt(m[3], 10) % 12; if (m[5] === 'pm') h += 12;
  const now = new Date(), d = new Date(now.getFullYear(), MONTHS[m[1]], +m[2], h, +(m[4] || 0));
  if (d < now - 864e5) d.setFullYear(d.getFullYear() + 1);
  return d.getTime();
}

export function claudeLimits() {
  try {
    const out = execFileSync('claude', ['-p', '/usage', '--output-format', 'json', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
      { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, AI_ROUTER_CHILD: '1' } });
    const text = JSON.parse(out).result || '';
    const grab = re => { const m = text.match(re); return m ? { usedPercent: +m[1], resetsAt: parseReset(m[2]) } : null; };
    const tips = [...text.matchAll(/^\s+(\d+)%\s+(.+)$/gm)].slice(0, 4).map(m => `${m[1]}% ${m[2].trim()}`);
    const mcp = (text.match(/Top MCP servers: (.+)/) || [])[1] || null;
    return {
      ok: true, plan: /subscription/.test(text) ? 'subscription' : 'api',
      session: grab(/Current session: (\d+)% used · resets ([^(\n]+)/),
      week: grab(/Current week \(all models\): (\d+)% used · resets ([^(\n]+)/),
      requests24h: +((text.match(/Last 24h · (\d+) requests/) || [])[1] || 0),
      requests7d: +((text.match(/Last 7d · (\d+) requests/) || [])[1] || 0),
      tips, topMcp: mcp,
    };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
}

// ── Codex: app-server rate limits (no tokens spent) ─────────────────────────
export function codexLimits(timeoutMs = 20000) {
  return new Promise(resolve => {
    const p = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '', done = false;
    const finish = r => { if (done) return; done = true; clearTimeout(t); p.kill(); resolve(r); };
    const t = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    const send = o => p.stdin.write(JSON.stringify(o) + '\n');
    p.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ jsonrpc: '2.0', method: 'initialized', params: {} }); send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }); }
        if (m.id === 2) {
          const r = m.result?.rateLimits;
          if (!r) return finish({ ok: false, error: m.error?.message || 'no rateLimits' });
          const w = x => x ? { usedPercent: x.usedPercent, resetsAt: x.resetsAt * 1000, windowMins: x.windowDurationMins } : null;
          finish({ ok: true, plan: r.planType, session: w(r.primary), week: w(r.secondary),
                   allowed: m.result.ordinaryUsageAllowed !== false, reached: r.rateLimitReachedType || null });
        }
      }
    });
    p.on('error', e => finish({ ok: false, error: String(e) }));
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ai-router', version: '2.1' } } });
  });
}

// ── Claude Code tokens by model (transcripts, last N days) ──────────────────
export async function claudeTokens(days = 7) {
  const root = join(homedir(), '.claude', 'projects');
  const since = Date.now() - days * 864e5, day = Date.now() - 864e5;
  const by = {};
  const add = (k, u, recent) => {
    const r = (by[k] ||= { requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, last24h: 0 });
    r.requests++; r.input += u.input_tokens || 0; r.cacheWrite += u.cache_creation_input_tokens || 0;
    r.cacheRead += u.cache_read_input_tokens || 0; r.output += u.output_tokens || 0;
    if (recent) r.last24h += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
  };
  if (!existsSync(root)) return by;
  const files = [];
  for (const d of readdirSync(root)) {
    let sub; try { sub = readdirSync(join(root, d)); } catch { continue; }
    for (const f of sub) if (f.endsWith('.jsonl')) {
      const p = join(root, d, f);
      try { if (statSync(p).mtimeMs >= since) files.push(p); } catch { /* gone */ }
    }
  }
  for (const f of files) {
    const rl = createInterface({ input: createReadStream(f), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const m = o.message; if (!m?.usage || !m.model) continue;
      const ts = Date.parse(o.timestamp || 0); if (ts < since) continue;
      add(m.model.replace(/-\d{8}$/, ''), m.usage, ts >= day);
    }
  }
  return by;
}

// ── router runs: calls and time per family / protocol ───────────────────────
export function routerRuns(days = 7) {
  const since = Date.now() - days * 864e5;
  const fam = {}, proto = {};
  for (const r of allMetrics()) {
    if (Date.parse(r.at || 0) < since) continue;
    (proto[r.protocol] ||= { runs: 0, partnerChanged: 0 }).runs++;
    if (r.changedByPartner) proto[r.protocol].partnerChanged++;
    for (const c of r.callLog || []) {
      const f = (fam[c.family] ||= { calls: 0, ms: 0, tokens: 0, limited: 0 });
      f.calls++; f.ms += c.ms || 0; f.tokens += c.tokens || 0; if (c.limited) f.limited++;
    }
  }
  return { byFamily: fam, byProtocol: proto };
}

/* Windows: Claude reports reset times only, so its window lengths are the plan's known ones;
   Codex reports them. */
const WINDOW_MIN = { session: 300, week: 10080 };

/** projected % used at the end of the window if the current pace continues */
export function projected(w, kind, now = Date.now()) {
  if (!w || w.usedPercent == null || !w.resetsAt) return null;
  const len = (w.windowMins || WINDOW_MIN[kind]) * 60000;
  const elapsed = Math.max(0, Math.min(1, 1 - (w.resetsAt - now) / len));
  // early in a window one busy hour would extrapolate wildly: treat < 20 % elapsed as 20 %
  return w.usedPercent / Math.max(elapsed, 0.2);
}

/** 0..1 — room left by the END of each window at today's pace; the scarcer window wins.
    Raw % hides the real risk: 26 % used 9 % into the week means the week runs out in ~2.5 days. */
export function headroom(l, now = Date.now()) {
  if (!l?.ok) return null;
  const room = (w, k) => {
    if (!w) return 1;
    const p = projected(w, k, now) ?? w.usedPercent;
    return Math.max(0, 1 - Math.max(p, w.usedPercent) / 100);
  };
  return Math.min(room(l.session, 'session'), room(l.week, 'week'));
}

export async function snapshot({ tokens = true } = {}) {
  const [claude, codex] = await Promise.all([Promise.resolve(claudeLimits()), codexLimits()]);
  const out = {
    at: new Date().toISOString(),
    claude, codex,
    headroom: { claude: headroom(claude), codex: headroom(codex) },
    claudeTokens7d: tokens ? await claudeTokens(7) : undefined,
    router7d: routerRuns(7),
  };
  writeFileSync(USAGE_FILE, JSON.stringify(out, null, 1));
  appendFileSync(HISTORY, JSON.stringify({ at: out.at,
    claude: { s: claude.session?.usedPercent, w: claude.week?.usedPercent },
    codex: { s: codex.session?.usedPercent, w: codex.week?.usedPercent } }) + '\n');
  return out;
}

export function lastSnapshot(maxAgeMs = 30 * 60000) {
  try {
    const u = JSON.parse(readFileSync(USAGE_FILE, 'utf8'));
    return Date.now() - Date.parse(u.at) <= maxAgeMs ? u : null;
  } catch { return null; }
}
