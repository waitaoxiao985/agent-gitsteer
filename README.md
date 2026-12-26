<div align="center">

<img src="assets/banner.svg" alt="agent-gitsteer Banner" width="100%" />

<p>
  <strong>Give running AI coding agents ears, deterministic guardrails, and Git-versioned steering rules.</strong>
</p>

<p>
  <a href="https://github.com/waitaoxiao985/agent-gitsteer/actions/workflows/ci.yml"><img src="https://github.com/waitaoxiao985/agent-gitsteer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34d399.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22.13" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-38bdf8.svg" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/protocol-MCP%20%2B%20Hooks-6366f1.svg" alt="MCP + Hooks" />
</p>

<p>
  <strong>English</strong> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#why-gitsteer">Why GitSteer</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#host-support">Host Support</a> ·
  <a href="#measured-latency">Benchmarks</a> ·
  <a href="#security">Security</a>
</p>

</div>

---

## Why GitSteer?

When you open a side-chat command like `/btw`, most coding agents fork a **read-only snapshot**. The running main agent never hears your side-chat conclusions—leaving you to either wait, slam `Esc`, lose prompt cache, or manually copy-paste instructions back in.

| Pain Point | Without GitSteer | With GitSteer |
| :--- | :--- | :--- |
| **Side-chat isolation** | `/btw` answers never reach the running main turn | Send compact (`≤300` char) `hint` / `redirect` / `abort` steers injected **once** at the next Hook checkpoint |
| **Prompt cache churn** | Stopping & restarting discards warm KV cache and progress | Idle hooks return `{}` (zero tokens added); each event is atomically claimed once |
| **Unsafe mid-flight edits** | Redirecting halfway leaves mixed "half-A / half-B" files | `redirect` & `abort` automatically take a **non-destructive Git snapshot** (`refs/gitsteer/snapshots/*`) |
| **Runaway loops & secret leaks** | Caught only after burning tokens or committing credentials | Synchronous local rules in `.steer/rules.yaml` block `.env`/`.pem`/API keys & warn after repeated tool errors |
| **Repeated corrections** | Same reminder typed in every new session and PR | Promote any correction into `.steer/rules.yaml` — versioned, reviewed, and shared via Git |

> Built strictly on **documented MCP and lifecycle Hook APIs**. Zero runtime npm dependencies (uses Node.js built-in `node:sqlite` in WAL mode), no host internals hacking, no tmux screen scraping, and no hidden LLM calls inside synchronous hooks.

---

## Architecture

```mermaid
flowchart LR
    H["Human / CLI / Web UI\n(Bearer Token)"] -->|"privileged: human"| D
    P[".steer/rules.yaml\n(Protected paths / Secrets / Loop cap)"] -->|"privileged: policy"| D
    A["Side Chat / Peer Agent\n(MCP steer_send)"] -->|"untrusted: peer_note"| D

    subgraph D["GitSteer Local Daemon (127.0.0.1 only)"]
      direction TB
      Q[("SQLite WAL Queue\nIdempotent · TTL · 1x Claim")]
      G["Non-Destructive Git Snapshot\ngit stash create + update-ref"]
    end

    D -->|"PreInvocation / PreToolUse / Stop\n({} when idle)"| AGY["Antigravity\nhooks.json + rootConversationId"]
    D -->|"UserPromptSubmit / Pre/PostToolUse / Stop"| CC["Claude Code\n.claude/settings.json"]
    Q -.->|"MCP pull fallback\n(steer_peek / steer_ack)"| OTHER["Codex · Cursor · OpenCode"]
```

### Trust-Tier Isolation (Prompt-Injection Defense)

| Source | Channel in Antigravity | Channel in Claude Code | Allowed Lanes |
| :--- | :--- | :--- | :--- |
| `human` / `policy` | `injectSteps.systemMessage` | `hookSpecificOutput.additionalContext` | `hint`, `redirect`, `abort` |
| `peer_note` *(MCP callers)* | `injectSteps.userMessage` wrapped in `<<<UNTRUSTED_PEER_NOTE>>>` | Explicitly tagged `<<<UNTRUSTED_PEER_DATA>>>` | `hint`, `redirect` *(never `abort` or `systemMessage`)* |

---

## Quick Start

**Requirements:** Node.js `>= 22.13.0` (verified on `v24.14.0` Windows 11). Git is optional (enables `redirect`/`abort` snapshots).

```bash
git clone https://github.com/waitaoxiao985/agent-gitsteer.git
cd agent-gitsteer
npm install
npm run build
npm test
```

### 1. Initialize in a target repository

```bash
# Default mode (zero tokens in repo, includes offline .steer/rules.yaml fallback)
node dist/src/cli.js init --repo "/path/to/your-repo"

# Low-latency mode (PowerShell / Bash with curl, reads token from ~/.gitsteer/auth.hdr)
node dist/src/cli.js init --repo "/path/to/your-repo" --fast-curl --port 43120
```

This creates `.steer/rules.yaml` and safely merges hooks into `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code), backing up existing configs as `*.gitsteer.bak`.

### 2. Start the daemon & open the local Web UI

```bash
node dist/src/cli.js daemon --port 43120
node dist/src/cli.js ui
```

### 3. Steer a running agent & capture reusable rules

```bash
# Soft hint (does not break flow)
node dist/src/cli.js send "Check src/gateway/auth.ts first." --lane hint

# Course correction (auto-creates a non-destructive git snapshot first)
node dist/src/cli.js send "Switch auth check to gateway; do not touch middleware/." --lane redirect

# Hard stop (terminates PreInvocation / denies PreToolUse)
node dist/src/cli.js send "Pause refactor — wrong target branch." --lane abort

# Promote a recurring lesson into .steer/rules.yaml for the whole team
node dist/src/cli.js rule-add "Always run targeted unit tests before finishing."
node dist/src/cli.js rule-add "infra/prod/**" --path-rule --reason "Prod IaC requires human approval."

# Inspect sessions, savings metrics & snapshots
node dist/src/cli.js status
node dist/src/cli.js snapshots
```

---

## Host Support

| Host | Tier | Integration |
| :--- | :--- | :--- |
| **Antigravity** | Tier 1 | `hooks.json` (`PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) + `rootConversationId` (groups subagents with root) + MCP |
| **Claude Code** | Tier 1 | `.claude/settings.json` (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) + MCP |
| **Codex / Cursor / OpenCode** | Tier 2 *(fallback)* | Standard stdio MCP (`steer_send` / `steer_peek` / `steer_ack`) + shared `.steer/rules.yaml` |

### MCP Configuration Snippet

```json
{
  "mcpServers": {
    "gitsteer": {
      "command": "node",
      "args": ["/absolute/path/to/agent-gitsteer/dist/src/cli.js", "mcp"]
    }
  }
}
```

| MCP Tool | Description |
| :--- | :--- |
| `steer_send` | Send a compact (`≤300` char) `peer_note` to a target `rootSessionId` or `*` |
| `steer_peek` | Check or atomically claim (`claim: true`) pending steering events |
| `steer_ack` | Acknowledge an applied steering event and update savings metrics |
| `steer_list_sessions` | List active sessions tracked by GitSteer |
| `steer_rule_add` | Append a `steering_note` or `protected_path` rule directly into `.steer/rules.yaml` |

---

## `.steer/rules.yaml` Example

```yaml
version: 1

limits:
  max_consecutive_errors: 3
  max_steps_per_session: 120
  max_steer_body_chars: 300

protected_paths:
  - pattern: ".env"
    action: deny
    reason: "Do not modify .env files directly without explicit human approval."
  - pattern: ".env.*" # .env.example / .env.sample / .env.template stay allowed
    action: deny
    reason: "Environment secret files are protected by .steer/rules.yaml."
  - pattern: "**/*.pem"
    action: deny
    reason: "Private keys and certificates are protected."
  - pattern: ".git/**"
    action: deny
    reason: "Never mutate .git internals directly."

secret_patterns:
  - name: "openai_or_sk_key"
    regex: "sk-[A-Za-z0-9_-]{20,}"
    action: deny
  - name: "aws_access_key"
    regex: "AKIA[0-9A-Z]{16}"
    action: deny
  - name: "github_pat"
    regex: "ghp_[A-Za-z0-9]{30,}"
    action: deny

steering_notes:
  - "Prefer minimal, reversible edits and verify with targeted tests."
```

---

## Measured Latency

Empty-queue `PreInvocation` hook latency measured with `npm run bench` against an isolated daemon subprocess (**Windows 11, Node `v24.14.0`, n=25**):

| Path | P50 | P95 | P99 |
| :--- | ---: | ---: | ---: |
| Daemon HTTP loopback (`/v1/hook-raw/antigravity`) | **5.17 ms** | **7.30 ms** | **13.13 ms** |
| `curl.exe` direct (`--fast-curl` mode) | **36.46 ms** | **54.96 ms** | **68.74 ms** |
| Zero-dep `hook-fast.js` *(default, includes offline fallback)* | **203.11 ms** | **278.77 ms** | **307.53 ms** |

---

## Security Guarantees

- **Loopback-only & constant-time auth**: daemon binds exclusively to `127.0.0.1` and validates Bearer tokens with `timingSafeEqual`. The Web UI exchanges `?t=<token>` for an `HttpOnly; SameSite=Strict` cookie and rejects non-loopback `Host` headers.
- **No secrets committed to Git**: `--fast-curl` references `~/.gitsteer/auth.hdr` (`0600`) via `curl -H @file`, keeping tokens out of `.agents/hooks.json` and `.claude/settings.json`.
- **Fail-open vs explicit `deny`**: user/workspace hooks in Antigravity fail open on crashes; GitSteer catches errors and always exits `0` with explicit `{"decision":"deny"}` when blocking a rule violation (optional `--strict-deny` mode for security gates).
- **Non-destructive snapshots**: uses `git stash create` + `git update-ref refs/gitsteer/snapshots/<id>`—never alters your working tree or stash stack.
- **Anti-loop Stop handling**: checks `continuationActive` (Antigravity) and `stop_hook_active` (Claude Code) before continuing a stopped turn.

---

## Roadmap

- [x] **v0.1.0** — `SteerEvent IR`, SQLite WAL queue, `.steer/rules.yaml` guardrails, non-destructive Git snapshots, Antigravity + Claude Code adapters, stdio MCP server, CLI & local Web UI, CI matrix (Windows/Linux × Node 22/24).
- [ ] **v0.2.0** — Tiny native single-binary hook shim (Go/Rust) targeting `<15 ms` P99 with offline fallback, plus `npm` package publishing & Glama/MCP Registry listing.
- [ ] **v0.3.0** — Optional async sidecar supervisor (out-of-band diff/drift review) and IM relays (Slack / Feishu / mobile) keeping code & secrets local.
- [ ] **Team / Enterprise** — Shared `.steer/` pack registry, RBAC & SSO, hard budget circuit breakers, and tamper-evident `prompt → steer → diff` audit vault.

## Contributing & License

Issues and PRs are welcome! See [LICENSE](LICENSE) — released under the **MIT License**.
