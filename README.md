# ai-router

CLI orchestrator that automatically routes tasks to **OpenAI Codex** or **Anthropic Claude** based on task complexity — and shifts more work to Codex when Claude's context window is running high.

## Install

```bash
npm install -g ai-router
```

Requires `codex` and `claude` CLIs to be installed and authenticated:

```bash
npm install -g @openai/codex
npm install -g @anthropic-ai/claude-code
```

## How it works

Every task is scored 0–100 using keyword and length heuristics. Routing happens in two layers:

**1. Intent detection (takes priority)**

The task is matched against intent patterns first. Each intent maps to the most appropriate Claude model:

| Intent | Trigger keywords | Model |
|--------|-----------------|-------|
| `plan` | design, architect, brainstorm, strategy, roadmap, scaffold | `claude-opus-4-5` |
| `security` | security, encrypt, auth, vulnerability, threat, audit, pentest | `claude-opus-4-5` |
| `debug` | why, broken, not working, crash, investigate, root cause | `claude-sonnet-4-6` |
| `explain` | explain, how does, analyse, understand, overview, summarize | `claude-sonnet-4-6` |
| `edit` | add, fix, rename, change, update, remove, refactor, extract | `claude-haiku-4-5` |
| `test` / `format` | unit test, lint, typo, format, mock, coverage | `claude-haiku-4-5` |

**2. Score-based fallback (no intent detected)**

| Score | Model |
|-------|-------|
| ≥ 80  | `claude-opus-4-5` |
| 60–79 | `claude-sonnet-4-6` |
| < 60  | `claude-haiku-4-5` |

Tasks that score below the routing threshold go to **Codex** regardless of intent.

**3. Load-shedding**

The routing threshold shifts automatically when Claude's context usage is high:

| Claude load | Threshold | Effect |
|-------------|-----------|--------|
| < 80%       | 40        | Normal routing |
| ≥ 80%       | 60        | Codex handles medium-complexity tasks |
| ≥ 90%       | 80        | Almost everything goes to Codex |

## Usage

```bash
# Auto-route based on complexity
ai "add a null check to the confirm handler"       # → Codex
ai "why is the serial handshake timing out"        # → Claude
ai "brainstorm an encryption strategy"             # → Claude

# Force a specific tool
ai --codex  "write a unit test for deriveDigest"
ai --claude "design the auth flow"

# Preview routing without running
ai --dry "your task here"

# Set Claude context usage (0–100)
ai --set-load 85

# Show current load + threshold
ai --status
```

## Load management

When your Claude session is approaching its context limit, tell the router:

```bash
ai --set-load 85   # Claude at 85% → threshold raises to 60
ai --set-load 92   # Claude at 92% → threshold raises to 80
ai --set-load 0    # Back to normal
```

The load value is stored in `~/.ai-router/claude-load` and persists across sessions.

## Routing examples

| Task | Score | Intent | Model | At 85% | At 92% |
|------|-------|--------|-------|--------|--------|
| `rename function` | 10 | edit | — | Codex | Codex |
| `add a null check` | 20 | edit | — | Codex | Codex |
| `explain the escrow flow` | 42 | explain | `sonnet-4-6` | Codex | Codex |
| `debug serial timeout` | 74 | debug | `sonnet-4-6` | `sonnet-4-6` | Codex |
| `design an encryption strategy` | 86 | security | `opus-4-5` | `opus-4-5` | `opus-4-5` |
| `architect the payment flow` | 78 | plan | `opus-4-5` | `opus-4-5` | Codex |
| `why is the handshake failing` | 62 | debug | `sonnet-4-6` | `sonnet-4-6` | Codex |

## Future improvements

- Per-project `.ai-router.json` config (custom patterns + thresholds)
- Auto-detect Claude context usage via API
- Support additional AI CLI tools
