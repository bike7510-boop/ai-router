# ai-router

A CLI that routes AI tasks to **Codex** or **Claude** based on task complexity and intent, automatically picking the right Claude model per task type.

## How it works

Every task is scored (0–100) and its intent is detected. Intent always wins over the score — if a task matches a known pattern, it goes straight to the right model.

### Intent → model mapping

| Intent | Keywords | Model |
|--------|----------|-------|
| `plan` | plan, design, architect, strategy, roadmap… | `claude-fable-5` *(falls back to `claude-opus-4-8` when token limit hit)* |
| `security` | security, encrypt, auth, vulnerability, audit… | `claude-opus-4-6` |
| `develop` | implement, build, create, feature, endpoint… | `claude-sonnet-4-6` |
| `debug` | debug, broken, not working, crash, error… | `claude-sonnet-4-6` |
| `test` | unit test, spec, coverage, mock, fixture… | `claude-haiku-4-5` |
| `explain` | explain, how does, summarize, overview… | `claude-haiku-4-5` |
| `edit` | rename, format, refactor, typo, cleanup… | `claude-haiku-4-5` |

When no intent is detected, the score decides:

| Score | Model |
|-------|-------|
| ≥ 80 | `claude-opus-4-6` |
| 60–79 | `claude-sonnet-4-6` |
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
ai --fable5-on                  # enable Fable 5 for planning tasks
ai --fable5-off                 # fall back to claude-opus-4-8 (when token limit hit)
```

### Examples

```bash
ai "debug why the API returns 500 on POST /users"
# → CLAUDE  →  claude-sonnet-4-6  [debug]

ai "plan the architecture for a multi-tenant SaaS platform"
# → CLAUDE  →  claude-fable-5  [plan]

ai "rename variable userObj to user in auth.ts"
# → CODEX  (score 20/100 < 40, no intent)

ai --set-load 90
ai "add error handling to fetchUser"
# → CODEX  ⚡ Claude at 90% — threshold raised to 80
```

## Fable 5 token limit

Fable 5 has a strict token budget. When it runs out:

```bash
ai --fable5-off   # planning falls back to claude-opus-4-8
ai --fable5-on    # re-enable once the limit resets
```

State is stored in `~/.ai-router/fable5-available`.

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
| `fable5-available` | Fable 5 on/off flag (`true`/`false`) |
| `hook.sh` | Shell hook for Claude Code integration |
