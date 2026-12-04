# ai-router v2.1 — Claude ⇄ Codex

Routes every task to a **protocol** in which Claude and Codex check each other, and picks the
model + reasoning effort for every role. Both run on their subscriptions (Claude plan, ChatGPT
plan) — no API keys. Design and research: [`docs/ARCHITECTURE-v2.md`](docs/ARCHITECTURE-v2.md).

## Protocols

| Protocol | What happens | Chosen for |
|---|---|---|
| `solo` | one agent, cheapest tier that fits | questions, easy edits, writing tests |
| `verify` | spec → Codex implements → **Claude writes tests blind from the spec** → run → fix loop (escalating) → cross-family review if ≥ 30 lines / ≥ 2 files / risky paths / high stakes | code changes |
| `dual` | both answer **independently** → agree ⇒ merged answer; disagree ⇒ **cross-exam**: evidence-only critiques, a side may change only on new evidence, stop at evidence saturation (≤ 3 rounds) → both families judge, each twice with A/B swapped; split verdict ⇒ you decide | decisions, plans, trade-offs |
| `bake-off` | both implement in worktrees, same tests decide | designed, not built yet |

Quota policy: near the limit a side only reviews (one effort lower); out of quota → the other
side works alone and the run is marked **UNVERIFIED**; high stakes without a cross-check → asks you.

## Plan usage → routing (measured, 0 tokens)

`ai --usage` shows both subscriptions side by side: Claude via `claude -p "/usage"`, Codex via
`codex app-server` → `account/rateLimits/read` (5-hour and weekly windows, reset times, plan),
plus Claude Code tokens per model (transcripts, 7 days) and router calls/tokens per family.
The hook refreshes `usage.json` every 10 minutes in the background.

The router uses it:
- **status** near / out from measured % (near: session ≥ 75 % or week ≥ 85 %; out: ≥ 95 / 97 %),
  plus usage-limit errors and the manual `--set-load` override;
- **pace-aware headroom**: projected % at the end of each window at today's pace (26 % used
  9 % into the week ⇒ runs out early ⇒ 0 headroom); when one plan has ≥ 25 pts more headroom,
  easy / solo work moves to it. Hard decisions and risky code keep their strength-based roles.

## Models (always newest)

- **Claude**: CLI aliases `opus` / `sonnet` / `haiku` (Claude Code resolves them to the newest model) + `--effort`.
- **Codex**: `sync-models.js` runs daily from the hook: upgrades `@openai/codex`, reads
  `codex debug models`, maps families to tiers (astra → frontier, sol → standard, terra →
  efficient, luna → fast) → `models.json`; changes logged to `models-changelog.md`.
- Size = stakes × difficulty → tier (fast / standard / frontier) + effort; escalation raises
  effort first, then the tier.

## Usage

```bash
ai "task"                        # plan + run
ai --dry "task"                  # plan only (what the Claude Code hook prints)
ai --solo | --verify | --dual "task"
ai --codex | --claude "task"     # who leads (solo by default)
ai --tier frontier --effort high "task"
ai --verify --test "npm test" --cwd ~/proj "task"
ai --status                      # models, quota
ai --stats                       # per protocol: how often the partner changed the result
ai --usage                       # plan usage of both subscriptions + where tokens go
ai --sync                        # refresh models now
ai --set-load 85                 # Claude load (v1 load-shedding)
```

Every run is recorded in `runs/<date>-<slug>/` (task, spec, drafts, critiques, tests, verdict,
metrics) — the data for a learned router later.

## Setup

```bash
git clone https://github.com/bike7510-boop/ai-router ~/.ai-router
codex login                                        # ChatGPT plan
claude mcp add codex -s user -- codex mcp-server   # Codex as a tool inside Claude Code
node ~/.ai-router/sync-models.js
cd ~/.ai-router && node --test                     # unit tests, no model calls (stub agents)
```

Claude Code hook (`~/.claude/settings.json` → `UserPromptSubmit`): `~/.ai-router/hook.sh`.
Runs spawned by the router set `AI_ROUTER_CHILD=1`, which silences the hook inside them.

## Files

| Path | Purpose |
|---|---|
| `ai.js` | CLI |
| `lib/classify.js` | intent, kind, stakes, difficulty |
| `lib/models.js` | tiers × effort, escalation |
| `lib/protocols.js` | solo / verify / dual / cross-exam / judge |
| `lib/agents.js` | headless Codex + Claude adapters |
| `lib/verify.js` | test detection/runs, diff size |
| `lib/quota.js` | usage-limit state |
| `lib/schemas.js` | critique / revision / compare / judge JSON schemas |
| `lib/record.js` | run records + stats |
| `sync-models.js` | daily model + CLI refresh |
| `hook.sh` | Claude Code hook |
