<div align="center">

<img src="assets/banner.svg" alt="agent-gitsteer Banner" width="100%" />

<p>
  <strong>给运行中的 AI 编码 Agent 装上“耳朵”、确定性护栏与 Git 可版本化的防跑偏规则。</strong>
</p>

<p>
  <a href="https://github.com/waitaoxiao985/agent-gitsteer/actions/workflows/ci.yml"><img src="https://github.com/waitaoxiao985/agent-gitsteer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-34d399.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22.13" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-38bdf8.svg" alt="零运行时依赖" />
  <img src="https://img.shields.io/badge/protocol-MCP%20%2B%20Hooks-6366f1.svg" alt="MCP + Hooks" />
</p>

<p>
  <a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="#为什么需要-gitsteer">核心价值</a> ·
  <a href="#架构设计">架构设计</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#宿主兼容性">宿主兼容性</a> ·
  <a href="#实测延迟基准">延迟基准</a> ·
  <a href="#安全保障">安全保障</a>
</p>

</div>

---

## 为什么需要 GitSteer？

当你打开 `/btw` 等侧对话功能时，大多数编码 Agent 只是**克隆一份只读快照**。正在运行的主 Agent 根本听不到侧对话的结论——你只能干等、按 `Esc` 打断重来（击穿 Prompt Cache），或者手动把结论复制粘贴回主窗口。

| 痛点 | 没有 GitSteer | 使用 GitSteer |
| :--- | :--- | :--- |
| **侧对话孤岛** | `/btw` 结论无法传回正在跑的主回合 | 通过 CLI / Web 面板 / MCP 发送精简差分（`≤300` 字）`hint` / `redirect` / `abort`，在下一个 Hook 检查点**单次注入** |
| **Prompt Cache 损耗** | 中途停掉重跑直接丢失缓存与半成品进度 | 空队列返回 `{}`（零额外 Token 注入）；每条事件原子消费仅投递一次 |
| **中途改向留脏代码** | 改到一半换方案容易留下“半套 A + 半套 B” | 发送 `redirect` / `abort` 前自动执行**非破坏性 Git 快照**（`refs/gitsteer/snapshots/*`） |
| **死循环与密钥泄漏** | 烧完 Token 或提交密钥后才事后发现 | 同步本地规则 `.steer/rules.yaml` 拦截 `.env`/`.pem`/API 密钥，连续报错自动告警 |
| **重复纠偏** | 每次开新会话、新 PR 都要重复叮嘱同一句话 | 一键把纠偏经验沉淀进 `.steer/rules.yaml`，随 Git 审阅并在团队间复用 |

> 仅使用**公开、官方文档化的 MCP 与生命周期 Hook 接口**。零运行时 npm 依赖（基于 Node.js 内置 `node:sqlite` WAL 模式），不 hack 宿主私有进程、不做 `tmux` 抓屏、同步 Hook 内绝不调 LLM。

---

## 架构设计

```mermaid
flowchart LR
    H["开发者 / CLI / Web 面板\n(Bearer Token)"] -->|"高信任: human"| D
    P[".steer/rules.yaml\n(禁改路径 / 密钥 / 连错阈值)"] -->|"高信任: policy"| D
    A["侧对话 / 其他 Agent\n(MCP steer_send)"] -->|"非特权: peer_note"| D

    subgraph D["GitSteer 本地守护进程 (仅绑定 127.0.0.1)"]
      direction TB
      Q[("SQLite WAL 队列\n幂等去重 · TTL · 单次消费")]
      G["非破坏性 Git 快照\ngit stash create + update-ref"]
    end

    D -->|"PreInvocation / PreToolUse / Stop\n(空队列返回 {})"| AGY["Antigravity\nhooks.json + rootConversationId"]
    D -->|"UserPromptSubmit / Pre/PostToolUse / Stop"| CC["Claude Code\n.claude/settings.json"]
    Q -.->|"MCP Pull 降级模式\n(steer_peek / steer_ack)"| OTHER["Codex · Cursor · OpenCode"]
```

### 信任分层隔离（防提示词提权注入）

| 来源 (`source`) | Antigravity 注入通道 | Claude Code 注入通道 | 允许级别 |
| :--- | :--- | :--- | :--- |
| `human` / `policy` | `injectSteps.systemMessage` | `hookSpecificOutput.additionalContext` | `hint`, `redirect`, `abort` |
| `peer_note` *（MCP 外部调用）* | `injectSteps.userMessage` 并包裹 `<<<UNTRUSTED_PEER_NOTE>>>` | 显式标注 `<<<UNTRUSTED_PEER_DATA>>>` | 仅 `hint`, `redirect` *（严禁 `abort` 或进入 `systemMessage`）* |

---

## 快速上手

**环境要求：** Node.js `>= 22.13.0`（已在 Windows 11 + `v24.14.0` 实测验证）。Git 为可选（用于 `redirect`/`abort` 自动快照）。

```bash
git clone https://github.com/waitaoxiao985/agent-gitsteer.git
cd agent-gitsteer
npm install
npm run build
npm test
```

### 1. 在目标仓库初始化

```bash
# 默认模式（仓库内零 Token，支持 Daemon 离线时本地规则兜底拦截）
node dist/src/cli.js init --repo "F:\你的项目目录"

# 低延迟模式（直连本地 Daemon，通过 ~/.gitsteer/auth.hdr 读取令牌，绝不将密钥写进 Git）
node dist/src/cli.js init --repo "F:\你的项目目录" --fast-curl --port 43120
```

命令会自动创建 `.steer/rules.yaml`，并将 Hook 安全合并进 `.agents/hooks.json`（Antigravity）和 `.claude/settings.json`（Claude Code），同时为已有配置生成 `*.gitsteer.bak` 备份。

### 2. 启动本地 Daemon 并打开 Web 面板

```bash
node dist/src/cli.js daemon --port 43120
node dist/src/cli.js ui
```

### 3. 给运行中的 Agent 纠偏并沉淀规则

```bash
# 软提示（不打断当前计划）
node dist/src/cli.js send "先排查 src/gateway/auth.ts" --lane hint

# 改向（发送前自动创建非破坏性 Git 快照）
node dist/src/cli.js send "鉴权统一走 gateway，禁止修改 middleware/" --lane redirect

# 硬熔断（终止 PreInvocation / 拦截 PreToolUse）
node dist/src/cli.js send "立即暂停重构，目标分支选错了" --lane abort

# 把高频纠偏固化为项目级 .steer/rules.yaml（随 Git PR 共享）
node dist/src/cli.js rule-add "提交前必须先运行对应模块单测"
node dist/src/cli.js rule-add "infra/prod/**" --path-rule --reason "生产 IaC 需人工确认"

# 查看活跃会话、省返工指标与快照
node dist/src/cli.js status
node dist/src/cli.js snapshots
```

---

## 宿主兼容性

| 宿主 | 等级 | 接入机制 |
| :--- | :--- | :--- |
| **Antigravity** | Tier 1（完整支持） | 原生 `hooks.json`（`PreInvocation`、`PreToolUse`、`PostToolUse`、`Stop`）+ `rootConversationId`（主从会话自动归组）+ MCP |
| **Claude Code** | Tier 1（完整支持） | 原生 `.claude/settings.json`（`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`）+ MCP |
| **Codex / Cursor / OpenCode** | Tier 2（诚实降级） | 标准 stdio MCP（`steer_send` / `steer_peek` / `steer_ack`）+ 共享 `.steer/rules.yaml` |

### MCP 配置示例

```json
{
  "mcpServers": {
    "gitsteer": {
      "command": "node",
      "args": ["/你的绝对路径/agent-gitsteer/dist/src/cli.js", "mcp"]
    }
  }
}
```

| MCP 工具 | 作用 |
| :--- | :--- |
| `steer_send` | 向指定 `rootSessionId`（或 `*` 广播）发送精简 `peer_note`（≤300 字） |
| `steer_peek` | 查看或原子消费（`claim: true`）待处理的纠偏事件 |
| `steer_ack` | 回执已采纳的纠偏事件并计入止损统计 |
| `steer_list_sessions` | 列出 GitSteer 追踪中的活跃会话 |
| `steer_rule_add` | 向 `.steer/rules.yaml` 追加 `steering_note` 或 `protected_path` 规则 |

---

## `.steer/rules.yaml` 示例

```yaml
version: 1

limits:
  max_consecutive_errors: 3
  max_steps_per_session: 120
  max_steer_body_chars: 300

protected_paths:
  - pattern: ".env"
    action: deny
    reason: "未经人工明确批准，禁止直接修改 .env 文件。"
  - pattern: ".env.*" # .env.example / .env.sample / .env.template 默认放行
    action: deny
    reason: "环境密钥文件受 .steer/rules.yaml 保护。"
  - pattern: "**/*.pem"
    action: deny
    reason: "私钥与证书文件受保护。"
  - pattern: ".git/**"
    action: deny
    reason: "禁止直接修改 .git 内部文件。"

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
  - "优先采用最小、可逆的修改，并用针对性单测验证。"
```

---

## 实测延迟基准

使用 `npm run bench` 对独立子进程 Daemon 压测空队列 `PreInvocation` Hook（**Windows 11, Node `v24.14.0`, n=25**）：

| 路径 | P50 | P95 | P99 |
| :--- | ---: | ---: | ---: |
| Daemon HTTP 环回本体（`/v1/hook-raw/antigravity`） | **5.17 ms** | **7.30 ms** | **13.13 ms** |
| `curl.exe` 直连（`--fast-curl` 模式） | **36.46 ms** | **54.96 ms** | **68.74 ms** |
| 零依赖 `hook-fast.js`（默认模式，含离线规则兜底） | **203.11 ms** | **278.77 ms** | **307.53 ms** |

---

## 安全保障

- **仅环回监听 + 恒定时间鉴权**：Daemon 只绑定 `127.0.0.1`，所有 `/v1/*` 接口使用 `timingSafeEqual` 校验 Bearer Token；Web 面板通过 `?t=<token>` 兑换 `HttpOnly; SameSite=Strict` Cookie，并拒绝非环回 `Host` 头。
- **零密钥入仓**：`--fast-curl` 通过 `curl -H @file` 读取本机 `~/.gitsteer/auth.hdr`（`0600`），绝不把令牌硬编码进 `.agents/hooks.json` 或 `.claude/settings.json`。
- **安全门禁显式 `exit 0` + `deny`**：Antigravity 用户/工作区 Hook 在异常崩溃时默认 fail-open；GitSteer 捕获异常后一律正常退出并输出 `{"decision":"deny"}`（可选 `--strict-deny` 模式）。
- **非破坏性快照**：基于 `git stash create` + `git update-ref refs/gitsteer/snapshots/<id>`，不动工作区也不污染用户的 stash 栈。
- **Stop 防无限续跑**：自动检测 `continuationActive`（Antigravity）和 `stop_hook_active`（Claude Code）。

---

## 路线图

- [x] **v0.1.0** — `SteerEvent IR`、SQLite WAL 队列、`.steer/rules.yaml` 护栏、非破坏性 Git 快照、Antigravity + Claude Code 适配器、stdio MCP Server、CLI 与本地 Web 面板、CI 矩阵（Windows/Linux × Node 22/24）。
- [ ] **v0.2.0** — 极小原生单二进制 Hook Shim（Go/Rust），将含离线兜底的默认 P99 压进 `<15 ms`；发布 npm 包并上架 MCP Registry / Glama。
- [ ] **v0.3.0** — 可选异步旁路监督（不阻塞主循环的偏航复核）与 IM 远程遥控中继（Slack / 飞书 / 移动端，代码与密钥留本地）。
- [ ] **团队 / 企业版** — 共享 `.steer/` 规则包市场、SSO/RBAC、预算硬熔断、不可篡改的 `prompt → steer → diff` 合规审计金库。

## 贡献与协议

欢迎提交 Issue 与 PR！详见 [LICENSE](LICENSE) —— 本项目基于 **MIT License** 开源。
