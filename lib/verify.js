/**
 * verify — executable checks beat any judge (docs §0). Detect and run the project's tests,
 * and measure a change (for the cross-review threshold, docs §5 decision 2).
 */
import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export function detectTestCommand(cwd) {
  const pkg = join(cwd, 'package.json');
  if (existsSync(pkg)) {
    try {
      const t = JSON.parse(readFileSync(pkg, 'utf8')).scripts?.test;
      if (t && !/no test specified/.test(t)) return 'npm test --silent';
    } catch { /* ignore */ }
  }
  if (['pytest.ini', 'conftest.py'].some(f => existsSync(join(cwd, f))) ||
      (existsSync(join(cwd, 'pyproject.toml')) && /pytest/.test(readFileSync(join(cwd, 'pyproject.toml'), 'utf8')))) return 'python3 -m pytest -q';
  if (existsSync(join(cwd, 'Cargo.toml'))) return 'cargo test --quiet';
  if (existsSync(join(cwd, 'go.mod'))) return 'go test ./...';
  return null;
}

export function runTests(cmd, cwd, timeoutMs = 10 * 60 * 1000) {
  const t0 = Date.now();
  try {
    const out = execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, encoding: 'utf8' });
    return { ok: true, output: out.slice(-4000), ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, output: `${e.stdout || ''}\n${e.stderr || ''}`.slice(-4000), ms: Date.now() - t0 };
  }
}

/** lines + files changed vs HEAD (staged + unstaged + untracked) */
export function diffStat(cwd) {
  try {
    const num = execSync('git diff HEAD --numstat', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    let lines = 0, files = 0;
    const names = [];
    for (const l of num.trim().split('\n').filter(Boolean)) {
      const [a, d, name] = l.split('\t');
      lines += (parseInt(a, 10) || 0) + (parseInt(d, 10) || 0); files++; names.push(name);
    }
    const untracked = execSync('git ls-files --others --exclude-standard', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split('\n').filter(Boolean);
    return { lines, files: files + untracked.length, untracked, names: names.concat(untracked) };
  } catch { return { lines: 0, files: 0, untracked: [], names: [] }; }
}

export function diffText(cwd, max = 60000) {
  try { return execSync('git diff HEAD', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }).slice(0, max); }
  catch { return ''; }
}

export const RISKY_PATH = /(auth|login|password|secret|token|payment|billing|checkout|migrat|schema|\.sql|deploy|docker|\.github\/workflows|permission|security|crypto|\.env)/i;
