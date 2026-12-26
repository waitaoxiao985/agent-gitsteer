# GitSteer

Cross-harness **mid-flight steering bus**, **deterministic local guardrails**, and **Git-versioned `.steer/rules.yaml`** for AI coding agents.

MIT-licensed, zero runtime npm dependencies (uses Node.js built-in `node:sqlite` in WAL mode), strictly using documented MCP & lifecycle Hook APIs—no host hacking, no screen scraping, no hidden LLM calls inside synchronous hooks.

## Why GitSteer?

Side-chat commands like `/btw` fork an isolated snapshot: the running main agent never hears side-chat advice unless you manually interrupt or paste text back. Meanwhile, workflow/subagent mid-flight corrections often force a full stop and lose prompt cache.

GitSteer bridges that gap with three primitives:
1. **Cross-harness Steering Inbox (`SteerEvent IR`)**: send compact (`≤300` char) `hint` / `redirect` / `abort` corrections from CLI, local Web UI, or another agent via MCP. Injected **once** at the next safe Hook checkpoint; idle queues return `{}` to preserve prompt cache.
2. **Deterministic Local Guardrails**: `.steer/rules.yaml` blocks writes to protected paths (`.env`, `*.pem`, `.git/**`), detects leaked secret patterns (`sk-...`, `AKIA...`, `ghp_...`), and warns on consecutive tool error loops—with non-destructive git snapshots (`git stash create` + `refs/gitsteer/snapshots/*`) created automatically before `redirect`/`abort`.
3. **Trust-Tier Isolation**: `human` / `policy` events enter privileged channels (`systemMessage` / `additionalContext`), while cross-agent `peer_note` messages are always downgraded and wrapped as untrusted peer data (`<<<UNTRUSTED_PEER_DATA>>>`) to prevent prompt-injection privilege escalation.

## Host Support Matrix

| Host | Tier | Mechanism |
| :--- | :--- | :--- |
| **Antigravity** | Tier 1 | Native `hooks.json` (`PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) + `rootConversationId` + MCP |
| **Claude Code** | Tier 1 | Native `.claude/settings.json` hooks (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) + MCP |
| **Codex / Cursor / OpenCode** | Tier 2 (honest fallback) | Standard stdio MCP (`steer_peek` / `steer_ack` / `steer_send`) + `.steer/rules.yaml` |

## Requirements

- Node.js `>= 22.13.0` (verified on `v24.14.0` Windows 11)
- Git (optional, for non-destructive `redirect`/`abort` snapshots)

## Quick Start

```powershell
npm install
npm run build
npm test

# 1) Initialize .steer/rules.yaml + Antigravity & Claude Code hooks in a target repo
node dist/src/cli.js init --repo "F:\path\to\your-repo"
# Optional ultra-fast mode (uses local ~/.gitsteer/auth.hdr, never commits tokens to Git):
# node dist/src/cli.js init --repo "F:\path\to\your-repo" --fast-curl --port 43120

# 2) Start the loopback daemon (127.0.0.1 only, Bearer token auth)
node dist/src/cli.js daemon --port 43120

# 3) Open the local Web control panel
node dist/src/cli.js ui

# 4) Send a mid-flight correction from CLI
node dist/src/cli.js send "Use src/gateway/auth.ts instead of middleware/" --lane redirect

# 5) Promote a recurring lesson into .steer/rules.yaml (commit & share in Git PRs)
node dist/src/cli.js rule-add "Always run targeted unit tests before finishing."

# 6) Inspect active sessions, events, savings metrics & snapshots
node dist/src/cli.js status
node dist/src/cli.js snapshots
```

## Measured Empty-Queue Hook Latency (Windows 11, Node v24.14.0, n=25)

Measured with `npm run bench` against an isolated daemon subprocess:

| Path | P50 | P95 | P99 |
| :--- | ---: | ---: | ---: |
| Daemon HTTP loopback (`/v1/hook-raw/antigravity`) | **5.17 ms** | **7.30 ms** | **13.13 ms** |
| `curl.exe` direct (`--fast-curl` mode) | **36.46 ms** | **54.96 ms** | **68.74 ms** |
| Zero-dep `hook-fast.js` (default, includes offline guardrail fallback) | **203.11 ms** | **278.77 ms** | **307.53 ms** |

> Roadmap v0.2: optional tiny Go/Rust single-binary shim to bring default P99 latency under 15 ms with offline fallback included.

## Security Guarantees

- Daemon binds exclusively to `127.0.0.1` and enforces constant-time Bearer token auth on `/v1/*` (Web UI exchanges `?t=<token>` for an `HttpOnly; SameSite=Strict` cookie).
- `--fast-curl` references `~/.gitsteer/auth.hdr` (`mode 0o600`), never committing tokens into `.agents/hooks.json` or `.claude/settings.json`.
- Antigravity user/workspace hooks fail open on execution errors; GitSteer always exits `0` with explicit `{"decision":"deny"}` when a rule blocks a call.
- Non-destructive snapshots use `git stash create` + `git update-ref refs/gitsteer/snapshots/*` without touching the working tree or user stash stack.

## License

[MIT](LICENSE)
