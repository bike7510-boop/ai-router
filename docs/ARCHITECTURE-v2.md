# ai-router v2.1 — Claude ⇄ Codex: verify, then challenge

**Status:** built 2026-12-04 (solo, verify, dual + cross-exam, swapped cross-family judging; bake-off still planned). Revised after a literature + product review (sources at the end).
v1 (`ai.js`) picks ONE agent per task by keyword score. v2 makes two models from different labs
check each other. v2.1 changes *how*: the research says naive multi-round debate mostly buys
what a vote would, and can make answers worse — so the design leans on **independent work,
executable verification and evidence-gated disagreement**, not on conversation.

---

## 0. What the research changed (v2 → v2.1)

| Finding | Source | Design consequence |
|---|---|---|
| Majority voting over independent answers explains most of the gains attributed to multi-agent debate; extra rounds cost tokens (+57 % in one study) for no extra accuracy | Choi et al., *Debate or Vote*, NeurIPS 2025; *Not All Flips Are Conformity*, 2026 | Default is **two independent drafts + compare**, not a debate. Rounds only when they disagree. |
| Debate can **degrade** answers: agents flip correct → incorrect, disagreement collapses into premature consensus (sycophancy, conformity) | Wynn et al., *Talk Isn't Always Cheap*, 2025; Yao et al., *Peacemaker or Troublemaker*, 2025 | Agents may change position **only when shown new evidence**; every flip is logged and audited. |
| Models share training data → **correlated errors**; the majority suppresses a correct minority ("minority truth") | *Minority Sentinel*, 2026 | With two agents there is no majority: a lone dissent backed by evidence is escalated, never outvoted. Cross-family pairing (Anthropic × OpenAI) is the point. |
| Grounding debate in explicit evidence and stopping at **evidence saturation** beats fixed-round / judge / consensus stopping | *DISSENT*, Kong et al., Dec 2026 | Critiques must cite evidence; the loop stops when a round adds no new evidence (max 3). |
| LLM judges prefer their own / lower-perplexity text (self-preference) and a position (A vs B); biases are strong in software-engineering judging | Panickssery et al. 2024; *Self-Preference Bias*, 2024; *Judging the Judges*, 2025; *Bias in the Loop (SE)*, 2026 | **Verifier before judge.** When an LLM must judge: anonymise + normalise both answers, judge twice with A/B swapped, use a cross-family pair of judges, and require agreement — else ask the human. |
| Difficulty-aware routing and cascades (cheap first, escalate on doubt/verification failure) cut cost at equal quality; learned routers beat hand rules once you have data | *Dynamic Model Routing and Cascading*, survey 2026; RouteLLM; FrugalGPT | Two axes: **model tier × reasoning effort**, picked by stakes and difficulty, escalated on failure. Log everything so a learned router can replace the regexes later. |

---

## 1. Connection layer (subscriptions only, no API keys)

| Bridge | How | Use |
|---|---|---|
| Codex inside Claude Code | `claude mcp add codex -s user -- codex mcp-server` ✅ registered | Claude gets an independent Codex draft / critique mid-session |
| Claude inside Codex | `codex mcp add claude -- claude mcp serve` | the reverse |
| Headless | `codex exec --json --output-schema … -o … --sandbox read-only </dev/null` · `claude -p --model <alias> --effort <lvl> --output-format json` | the `ai` CLI running protocols unattended |
| Native review | `codex review --uncommitted / --base <br>` · Claude `/code-review` | cross-family diff review |

Auth: `codex login` (ChatGPT plan) · Claude Code (Claude plan). Note: `codex exec` waits on
stdin when it isn't a TTY — always close it (`</dev/null`).

## 2. Always-current models (no hardcoded IDs)

- **Claude**: the CLI resolves the aliases `opus` / `sonnet` / `haiku` to the newest model, and
  `--effort low…max` sets depth → the router stores aliases only.
- **Codex**: `sync-models.js` (runs from the hook at most once a day, in the background):
  upgrades `@openai/codex` when npm has a newer version, reads the model catalog
  (`codex debug models`, live when logged in, else bundled), drops hidden/legacy models, and
  maps families to tiers (astra → frontier, sol → standard, terra → efficient, luna → fast),
  falling back to the catalog's own descriptions if OpenAI renames families.
  Output `models.json`; every change (new/retired model, tier move, CLI upgrade) is appended
  to `models-changelog.md`.

Current mapping (2026-12-04):

| Tier | Claude (alias → model) | Codex | Typical effort |
|---|---|---|---|
| frontier | opus → Opus 5.5 | gpt-6.2-astra | high … max/ultra |
| standard | sonnet → Sonnet 5.5 | gpt-6.2-sol | medium |
| efficient (visual, computer use) | — | gpt-6.1-terra | medium |
| fast | haiku → Haiku 5.5 | gpt-6-luna | low |

## 3. Roles (division of labour)

Assign by **role**, then pick the model for the role; the two families take opposite roles so
every check is cross-family.

| Role | Does | Default | Why |
|---|---|---|---|
| **Planner** | turns the task into a spec + acceptance criteria (testable) | Opus (high) | best at structure/synthesis |
| **Implementer** | writes the change | Codex Sol (medium) for code-heavy work, Sonnet for prose/UI copy | Codex is a fast agentic coder; alternate by measured win rate |
| **Adversarial tester** | writes tests **from the spec only, never seeing the implementation** | the other family | independent tests are the cheapest strong cross-check |
| **Reviewer** | reviews the diff against spec + tests; must cite file:line | the other family | cross-family review avoids self-preference |
| **Judge** | only for choices tests can't settle | cross-family pair, A/B swapped | bias control |
| **Scout** | quick lookups, summaries, classification | Haiku / Luna (low) | cheap |
| **Visual checker** | screenshots, UI, computer use | Terra | its strength |

## 4. Protocols

| Protocol | Flow | When |
|---|---|---|
| `solo` | one agent, cheapest tier that fits, + automatic checks (tests/lint) | low stakes, easy |
| `verify` | implementer → **other family writes tests blind** → run → fix loop until green | default for code changes |
| `dual` | both families solve **independently** → compare: agree (same answer / equivalent diff / both pass the same tests) ⇒ done, high confidence; disagree ⇒ `cross-exam` | decisions, plans, tricky bugs |
| `cross-exam` | evidence-gated rounds: each side attacks the other's answer with evidence (repro, test, file:line, doc); a side may change position only on new evidence; stop at evidence saturation (≤3 rounds) → verifier or judge | only after a disagreement |
| `bake-off` | both implement in separate git worktrees → same test suite/benchmarks → evidence decides | two viable approaches, measurable |

**Agreement-gated escalation** is the core: independent drafts are cheap insurance; the
expensive interaction happens only where the two labs actually disagree — which is exactly
where a single model would have been wrong half the time.

## 5. Escalation policy (`ai.js --plan`)

```
stakes     = intent (security, plan > develop, debug > edit, explain)
           + blast radius (files, migrations, auth, money, deletes, public API)
           + irreversibility (deploy, schema, data)
difficulty = ambiguity ("best way", "should we", trade-off), novelty (unfamiliar lib), size
confidence = agreement of independent drafts · test results · self-consistency

tier/effort:  start at the cheapest tier+effort that fits stakes×difficulty;
              escalate one step (effort first, then tier) on failed verification or low confidence
protocol:     solo (low) → verify (code) → dual (decision/high difficulty) → cross-exam (on disagreement)
              → bake-off (two approaches, measurable) → ask the human (values, low judge agreement)
```

Overrides: `ai --solo | --verify | --dual | --bake-off | --tier frontier | --effort max "task"`.
Budget: `--budget low|normal|high` caps calls/time per run; near a plan's quota the busy side
drops to reviewer-only (v1 load-shedding generalised to both plans).

## 6. Honesty mechanics

1. **Blind first drafts**; share *artifacts* (spec, diff, test output), never transcripts — less anchoring.
2. **Structured critique** (`schemas/critique.json`, Codex `--output-schema`): `verdict`,
   `strongest_objection`, `failure_modes[]`, `evidence[]` (file:line / command + output / URL),
   `alternative`, `confidence`, `what_would_change_my_mind`. Uncited claims are discarded.
3. **Flip safety**: a position change must reference evidence introduced in that round;
   unjustified flips are reverted and logged.
4. **Judge protocol**: normalise formatting, anonymise as A/B, judge twice (A/B and B/A),
   two cross-family judges; accept only consistent agreement, otherwise escalate to the human
   with both options and the evidence.
5. **Disagreement is surfaced, not averaged**: the summary always lists open disagreements.

## 7. Safety

Critique/test-writing rounds run read-only (Codex `--sandbox read-only`, Claude plan mode);
only the implementer writes, in its own worktree for `dual`/`bake-off`. No push/deploy/delete
inside a protocol. Shared context excludes `.env`, `auth.json`, keys.

## 8. Records and learning

`~/.ai-router/runs/<date>-<slug>/`: `task.md`, drafts, tests, critiques, `verdict.json`,
`summary.md`, `metrics.json` (protocol, models, efforts, calls, tokens, wall time, tests
pass/fail, flips, did the second family change the outcome, did you accept it).
`ai --stats` shows per-protocol value; after ~200 runs, fit a small learned router on these
features (RouteLLM-style) and keep the regex classifier only as a cold-start fallback.

## 9. Decisions taken (2026-12-04)

1. **Judge** — verification first; otherwise both families judge, each twice with A/B swapped;
   only a consistent unanimous verdict stands, else the human decides (no single-family judge:
   self-preference bias).
2. **Review** — automatic tests on every code change; cross-family review at ≥ 30 lines or
   ≥ 2 files, risky paths (auth, payments, migrations, deploy, secrets…) or high stakes.
3. **Quota** — near limit: reviewer-only, one effort lower; out: the other side solo, run marked
   UNVERIFIED; high stakes without a cross-check: ask instead of silently skipping.

Implementation notes: `claude -p --permission-mode plan` overrides the chosen model, so
read-only Claude runs disallow Edit/Write/NotebookEdit/Bash instead; `--mcp-config` is
variadic, so the prompt goes first; child runs set `AI_ROUTER_CHILD=1` to silence the hook.

## 10. Build plan

1. ✅ Codex CLI 0.174 + `sync-models.js` + daily hook refresh + Codex MCP in Claude Code.
2. `codex login` (expired token), smoke-test both bridges.
3. Refactor `ai.js` → `classify.js`, `models.js` (reads models.json), `agents/{codex,claude}.js`
   (exec, JSON, timeouts, stdin closed), `protocols/{solo,verify,dual,crossexam,bakeoff}.js`,
   `judge.js`, `record.js`, `schemas/`.
4. Hook prints the protocol card + role/model/effort; in-session Claude follows it via the codex MCP tool.
5. Tests: classifier table, protocol dry-runs with stub agents, judge swap-consistency.
6. `ai --stats`; later the learned router.

## Sources

- Choi, Zhu, Li — *Debate or Vote: Which Yields Better Decisions in Multi-Agent LLMs?* NeurIPS 2025 (arXiv 2508.17536)
- Wynn, Satija, Hadfield — *Talk Isn't Always Cheap: Understanding Failure Modes in Multi-Agent Debate* (arXiv 2509.05396)
- *Peacemaker or Troublemaker: How Sycophancy Shapes Multi-Agent Debate* (arXiv 2509.23055)
- *Minority Sentinel: When to Overturn Majority Voting in Multi-Agent LLM Debates* (arXiv 2606.29270)
- *Not All Flips Are Conformity: Decomposing Stance Convergence in Multi-Agent LLM Debate* (arXiv 2606.00820)
- Kong et al. — *DISSENT: Breaking False Consensus in Multi-Agent Debate via Evidence-Grounded Adaptive Control* (arXiv 2612.03780)
- *Self-Preference Bias in LLM-as-a-Judge* (arXiv 2410.21819); *Judging the Judges: Position Bias* (arXiv 2406.07791); *Bias in the Loop: Auditing LLM-as-a-Judge for SE* (arXiv 2604.16790)
- *Dynamic Model Routing and Cascading for Efficient LLM Inference: A Survey* (arXiv 2603.04445)
- OpenAI Codex changelog (learn.chatgpt.com/docs/changelog), GPT-6.2 Astra/Sol and GPT-6.1 Terra announcements
