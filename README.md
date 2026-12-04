# ai-router

A CLI that routes AI tasks to **Codex** or **Claude** based on task complexity and intent, automatically picking the right Claude model per task type.

## How it works

Every task is scored (0–100) and its intent is detected. Intent always wins over the score — if a task matches a known pattern, it goes straight to the right model.

### Intent → model mapping

| Intent | Keywords | Model |
|--------|----------|-------|
| `plan` | plan, design, architect, strategy, roadmap… | `claude-opus-5-5` |
| `security` | security, encrypt, auth, vulnerability, audit… | `claude-opus-5-5` |
| `develop` | implement, build, create, feature, endpoint… | `claude-sonnet-5-5` |
| `debug` | debug, broken, not working, crash, error… | `claude-sonnet-5-5` |
| `test` | unit test, spec, coverage, mock, fixture… | `claude-haiku-5-5` |
| `explain` | explain, how does, summarize, overview… | `claude-haiku-5-5` |
| `edit` | rename, format, refactor, typo, cleanup… | `claude-haiku-5-5` |

When no intent is detected, the score decides:

| Score | Model |
|-------|-------|
| ≥ 80 | `claude-opus-5-5` |
| 60–79 | `claude-sonnet-5-5` |
| < threshold | Codex |

### Load-shedding

Set Claude's context usage to raise the Codex threshold and shed load:

| Claude load | Threshold (score < X → Codex) |
|-------------|-------------------------------|
| < 80% | 40 (normal) |
| ≥ 80% | 60 (Codex handles medium tasks) |
| ≥ 90% | 80 (almost everything → Codex) |

## Installation

Requires `codex` and `claude` CLIs to be installed and authenticated.

```bash
git clone https://github.com/bike7510-boop/ai-router ~/.ai-router
cd ~/.ai-router
npm install
chmod +x ai.js
```

Add to your shell config (`~/.zshrc` or `~/.bashrc`):

```bash
export PATH="$HOME/.ai-router:$PATH"
```

## Usage

```bash
ai "your task"                  # auto-route
ai --codex  "..."               # force Codex
ai --claude "..."               # force Claude
ai --dry    "..."               # show routing decision only, don't run
ai --status                     # show current load + model table
ai --set-load 85                # tell router Claude is at 85% context usage
```

### Examples

```bash
ai "debug why the API returns 500 on POST /users"
# → CLAUDE  →  claude-sonnet-5-5  [debug]

ai "plan the architecture for a multi-tenant SaaS platform"
# → CLAUDE  →  claude-opus-5-5  [plan]

ai "rename variable userObj to user in auth.ts"
# → CODEX  (score 20/100 < 40, no intent)

ai --set-load 90
ai "add error handling to fetchUser"
# → CODEX  ⚡ Claude at 90% — threshold raised to 80
```

## Load management

```bash
ai --set-load 85   # Claude at 85% → threshold raises to 60
ai --set-load 92   # Claude at 92% → threshold raises to 80
ai --set-load 0    # back to normal
```

Load value persists in `~/.ai-router/claude-load` across sessions.

## Files

| File | Purpose |
|------|---------|
| `ai.js` | Main router script |
| `claude-load` | Persisted Claude context usage (0–100) |
| `hook.sh` | Shell hook for Claude Code integration |
