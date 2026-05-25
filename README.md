# pi-hybrid-dcp

> **Warning**
> This is a **half-finished prototype** and has **not been fully tested**.
> It is being published for backup/collaboration purposes and should **not** be treated as production-ready.

A Pi package that combines two ideas:

1. **Auto-compaction triggers** using either **absolute token limits**, **context-window percentages**, or **both**.
2. **DCP-style context pruning** that trims stale tool chatter from the LLM payload **without mutating your session history**.

It is inspired by OpenCode DCP, but implemented for Pi using Pi's extension hooks and Pi's built-in compaction pipeline.

## What it does

### Auto-compaction
- Trigger Pi compaction when context crosses an **absolute token threshold**.
- Trigger Pi compaction when context crosses a **percentage of the active model's context window**.
- Support `mode: "absolute" | "percent" | "either"`.
- Mid-loop auto-compaction support.
- Auto-resume after compaction where possible.

### DCP-style pruning
On every `context` event, the extension builds a **temporary transformed context** for the next LLM request.
It can:

- deduplicate repeated tool outputs
- replace large stale tool outputs with tombstones
- purge old error payloads
- prune write/edit outputs after later file operations supersede them
- protect recent turns, protected tools, and protected file patterns
- apply persistent **compression blocks** that replace raw message ranges with synthetic summary messages

Your `.jsonl` session file is **not modified**. Only the in-flight LLM payload is trimmed.

## Install

### Local package
```bash
pi install /home/youngshine/pi-hybrid-dcp
```

### Temporary one-run test
```bash
pi -e /home/youngshine/pi-hybrid-dcp/index.js
```

## Configuration

The extension looks for layered config files in this order:

1. `~/.pi/agent/extensions/pi-hybrid-dcp.jsonc`
2. `~/.pi/agent/extensions/pi-hybrid-dcp.json`
3. `<project>/.pi/extensions/pi-hybrid-dcp.jsonc`
4. `<project>/.pi/extensions/pi-hybrid-dcp.json`

Project config overrides global config.

### Example config

```jsonc
{
  "enabled": true,
  "debug": false,
  "auto": {
    "enabled": true,
    "mode": "either",
    "maxContextTokens": 150000,
    "maxContextPercent": 0.85,
    "cooldownMs": 15000,
    "continueAfterCompact": true,
    "continuePrompt": "Continue with the current task.",
    "customInstructions": "Focus on the active task, recent decisions, unfinished work, and what remains to be done.",
    "checkOnTurnStart": true,
    "checkOnTurnEnd": true,
    "checkOnSessionResume": true
  },
  "pruning": {
    "enabled": true,
    "recentUserTurnsProtect": 8,
    "deduplicate": true,
    "replaceLargeOutputs": true,
    "largeOutputMinChars": 2000,
    "purgeErrors": true,
    "purgeErrorAfterUserTurns": 4,
    "supersedeWrites": true,
    "protectedTools": ["subagent", "task", "todo"],
    "protectedFilePatterns": ["**/CHANGELOG.md", "**/*.plan.md"]
  }
}
```

## Tools

The extension registers:

- `context_info` — inspect current token usage and active thresholds
- `compact_context` — schedule Pi built-in compaction after the current turn

## Commands

```text
/dcp help                Show command help
/dcp status              Show effective status
/dcp context             Show context + pruning info
/dcp compact [focus]     Trigger Pi built-in compaction immediately
/dcp sweep [N]           Sweep tool outputs from active context
/dcp compress [N]        Create a persistent compression block from recent messages
/dcp decompress [id]     List or disable active compression blocks
/dcp recompress <id>     Re-enable a disabled block
/dcp reload              Reload config from disk
/dcp enable              Enable DCP for this session
/dcp disable             Disable DCP for this session
```

## Compression blocks

This package now supports **persistent compression blocks**.

A compression block:
- records a message range using timestamps
- stores a synthetic summary string
- remains in session custom entries via `pi.appendEntry()`
- can be turned off with `/dcp decompress <id>`
- can be turned back on with `/dcp recompress <id>`

Current implementation detail:
- `/dcp compress [N]` creates a simple summary block from either the last `N` messages or the span since the last user message.
- This is intentionally lighter than OpenCode DCP's full LLM-driven range compression tool, but the storage model is now in place.

## Session persistence

The plugin persists three kinds of custom entries:

- `pi-hybrid-dcp-block` — compression block add/decompress/recompress events
- `pi-hybrid-dcp-prune` — manual sweep state
- `pi-hybrid-dcp-settings` — session enable/disable toggles

On `session_start`, state is rebuilt by replaying custom entries from the session tree.

## Notes

- This package uses **Pi's built-in compaction**. It changes **when** compaction happens; it does not replace Pi's compaction storage format.
- Pruning is **payload-only**. The real session tree stays intact.
- Compression blocks currently use **lightweight synthetic summaries**, not full LLM-generated range summaries yet.
- If you want a different summary model or custom compaction summarizer, you can pair this with a `session_before_compact` extension.

## Current status

This is now a **second-pass prototype** with:

- dual threshold auto-compaction
- payload pruning
- manual sweep support
- persistent compression blocks
- block decompress/recompress commands
- context inspection tooling

Still not fully implemented yet compared to OpenCode DCP:

- no model-invoked `compress` range tool with explicit message IDs
- no nested compression summaries
- no advanced per-model pressure-band nudging
- no full detailed pruning stats persistence
- no LLM-authored high-fidelity range summaries yet
