# Agent Auto-Recover for Orca

Event-driven, zero-polling automatic recovery for stalled AI coding sessions in [Orca](https://onorca.dev).

When an AI agent stops mid-task due to transient API/network errors (`ECONNRESET`, `502/503/529`, stream disconnects, timeouts) or **false-positive safety filter blocks** on authorized software engineering / defensive security work (such as Gemini's *"This request was blocked by Gemini's filters... Please try rephrasing your prompt"*), **Agent Auto-Recover** keeps your workflow moving with a disciplined **3-tier recovery policy**:

1. **L1 · In-Place Smart Retry**
   - **API / network errors**: retries with configurable backoff (`5s → 15s → 30s`, up to 3 attempts) and sends a continuation prompt.
   - **Safety-filter false positives**: sends escalating **neutral engineering rephrase prompts** (up to 2 attempts) instead of blindly repeating the exact same phrase.
2. **L2 · Fresh-Context Restart (1x) → Cross-Model Fallback Chain**
   - First restarts **once** in a fresh, clean context using the **same model** (clearing poisoned history/trigger phrases) with a sanitized task-handoff brief.
   - If the fresh session still hits the limit, automatically hands off in the same workspace down your configurable fallback chain (default: **Gemini (`antigravity`) → Kimi (`kimi`) → DeepSeek (`claude:deepseek-v4-pro`)**).
3. **L3 · Per-Session Circuit Breaker & Account Failover Coordination**
   - Caps retries per session, dedupes repeated errors with cooldowns, and trips a visible circuit breaker with a desktop notification once the chain is exhausted — preventing runaway token loops.
   - **Zero conflict with [Account Failover](https://github.com/Mel0day/account-failover)**: recognizes 5-hour / weekly / monthly quota errors and yields them to Account Failover by default (or optionally hands off directly if `handoffOnQuota` is enabled).

## Features

- **Both Chat & Terminal Agents**: Reads native Orca chat transcripts (`orca agent read`) and terminal panes (`terminal.read`), sending prompts via `terminal.sendText` or `orca terminal send`.
- **Native Sidebar Control Panel & Status Bar**: Bilingual **Simplified Chinese / English** UI (auto-detects Orca locale with one-click `中文 / EN` switching in the header), clearly separating active recoveries from monitored sessions with real conversation titles and workspace names. Toggle recovery on/off globally, mute/unmute individual sessions, trigger a one-click manual model handoff, reset tripped circuit breakers, and browse recent recovery events.
- **Fully Customizable**: Edit retry prompts, escalating rephrase templates, custom regex rules (`filter:<regex>` / `api:<regex>`), backoff timings, escalation mode (`fresh-then-fallback`, `fallback-only`, `notify-only`), and your ordered fallback chain (`<agent>` or `<agent>:<model>`).

## Installation

Install from Orca **Settings → Plugins** (Community Catalog) or directly from GitHub:

```bash
orca plugin install https://github.com/Mel0day/agent-auto-recover.git
```

## Configuration

Open **Settings → Plugins → Agent Auto-Recover**:

| Setting | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master toggle for automatic recovery |
| `escalateMode` | `fresh-then-fallback` | `fresh-then-fallback` (1x clean same-model restart then fallback), `fallback-only`, or `notify-only` |
| `fallbackChain` | `antigravity, kimi, claude:deepseek-v4-pro` | Ordered `<agent>` or `<agent>:<model>` targets |
| `maxFilterRetries` | `2` | In-place escalating rephrase retries on safety-filter false positives |
| `maxApiRetries` | `3` | In-place retries on transient API/network errors |
| `backoffSeconds` | `5, 15, 30` | Delay schedule (seconds) before each retry |
| `cooldownSeconds` | `15` | Per-session debounce window |
| `apiRetryPrompt` | *(built-in)* | Prompt sent after API/network drops |
| `filterRetryPrompts` | *(built-in 2-step)* | Escalating neutral rephrase prompts (`||` or newline separated) |
| `customPatterns` | `""` | Extra regex patterns (`filter:<re>` or `api:<re>`) |
| `handoffOnQuota` | `false` | Leave off when pairing with `mel0day.account-failover` |

## License

MIT
