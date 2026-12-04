#!/bin/bash
# Claude Code UserPromptSubmit hook
# Claude Code pipes hook data as JSON on stdin.
# Shape: { "session_id": "...", "transcript_path": "...", "prompt": "..." }

PROMPT=$(node -e "
  let d = '';
  process.stdin.on('data', c => d += c);
  process.stdin.on('end', () => {
    try {
      const o = JSON.parse(d);
      const p = o.prompt || o.message || o.userMessage || o.content || '';
      process.stdout.write(typeof p === 'string' ? p : JSON.stringify(p));
    } catch { process.stdout.write(''); }
  });
" 2>/dev/null)

# runs spawned by the router itself (claude -p inside a protocol) get no routing block
if [ -n "$AI_ROUTER_CHILD" ]; then
  exit 0
fi

if [ -z "$PROMPT" ]; then
  exit 0
fi

# harness events (background task finished, system notices) aren't tasks — don't route them
case "$PROMPT" in
  "<task-notification>"*|"<system-reminder>"*|*"[SYSTEM NOTIFICATION"*) exit 0 ;;
esac

# keep models.json current: at most once a day, in the background, never blocks the prompt
( node /Users/andrejbetak/.ai-router/sync-models.js --if-stale >/dev/null 2>&1 & ) 2>/dev/null
# plan usage of both subscriptions (0 tokens): refresh at most every 10 minutes, in the background
U=/Users/andrejbetak/.ai-router/usage.json
if [ ! -f "$U" ] || [ -n "$(find "$U" -mmin +10 2>/dev/null)" ]; then
  ( node /Users/andrejbetak/.ai-router/ai.js --usage-refresh >/dev/null 2>&1 & ) 2>/dev/null
fi

node /Users/andrejbetak/.ai-router/ai.js --dry "$PROMPT" 2>/dev/null
exit 0
