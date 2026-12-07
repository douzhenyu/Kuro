# Kuro 统一 Agent 控制面架构设计

> **对应决策**：[ADR-0016](../adr/0016-unified-agent-control-plane.md)  
> **核心定位**：一个本地优先（Local-First）、跨 Harness（Claude Code / Codex / OpenCode / Pi）的 **统一 Agent 控制面与开发工作台**，聚焦日常编码工作流体验（对标 T3 Code / Orca 的 80–90% 核心闭环）。

---

## 1. 目标与边界

### 1.1 我们聚焦做好的 5 个核心闭环

1. **零摩擦工作台（Workspace-First）**：注册任意本地 Git 仓库 → 选当前目录或一键建隔离 Worktree → 选 Harness / 模型 / 权限模式 → 直接发消息启动 `Thread`，无强制前置审批流。
2. **强交互时间线（Event-Sourced Timeline）**：流式文本、结构化 Tool Call 折叠卡（文件读写/搜索/命令状态）、行内权限审批卡、**中途打断（Interrupt）**、运行中**追问排队（Queue）**、Token 用量统计。
3. **跨 Harness 统一运行时**：Claude Code / Codex / OpenCode / Pi 统一协议与能力矩阵；支持原生会话恢复（`native_resume`），以及同一线程切换 Harness 时的 Daemon 侧自动上下文交接（`handoff`）。
4. **代码可见与随时回退（Orca + T3 Code 核心体验）**：右侧实时 **Git Diff 面板**、**Turn 级 Checkpoint 快照与一键回退**、Worktree 交付边界（`merge` / `keep_branch` / `pr_handoff`）、绑定到当前 Worktree 的 **内嵌 PTY 终端**。
5. **轻量控制面双投影（MCP + `kuro-ctl`）**：保留统一本地控制面，向 Agent 暴露少量短调用工具（`delegate`、`ask_human`、`read_context`、`search_threads`），支持线程内按需派生子 Agent（共享或独立 Worktree）。

### 1.2 明确剥离（当前阶段不做）

- **自进化系统（Self-Evolution）**：删除反思循环、自动回滚、`evolutions` 表与 Evolution Timeline。
- **历史记录扫描（HistoryScan / Onboarding）**：删除本地 Claude/Codex 历史扫描与导入流。
- **独立 Git 知识库（Home Repo）**：删除 `~/kuro-home`、`kuro-home.yaml`、Markdown frontmatter 读写/锁机制/starter 种子；项目与偏好配置全部收敛到单一 `state.db`。项目自身约定直接读取目标仓库标准文件（如 `AGENTS.md`）。
- **强制前置 Intake 流程**：删除 `IntakeSession` 与 `LaunchProposal` 强制卡片门槛；`Thread` 即唯一一等交互会话。

---

## 2. 顶层 Monorepo 分层

```text
Kuro/
├── packages/core/     # 零 I/O 契约层（领域类型、事件协议、Zod Schema、权限判定纯函数、DomainError）
├── apps/daemon/       # 唯一权威运行时（Headless 控制面：SQLite、Harness、Worktree/Diff/PTY、HTTP+WS+MCP）
└── apps/desktop/      # 薄桌面壳（Electron Main/Preload 进程托管 + React 三栏工作台）
```

### 包间铁律

| 包 | 允许依赖 | 严禁出现 |
| :--- | :--- | :--- |
| `@kuro/core` | 仅 `zod`（纯 TypeScript） | 任何 `node:*` I/O、文件系统、Git、SQLite、HTTP、循环依赖 |
| `@kuro/daemon` | `@kuro/core`、`node:*`、后端依赖 | 任何前端/Electron 依赖、循环依赖 |
| `@kuro/desktop` | `@kuro/core`、Electron、React/UI 依赖 | 直接读 SQLite、直接跑 Git/CLI、在 Electron Main 藏业务逻辑 |

### `@kuro/core` 内部严格无环分层

```text
packages/core/src/
├── errors.ts          # DomainError(status, code, message) — 全局唯一错误基类
├── primitives.ts      # HarnessId、PermissionMode、WorkspaceMode、安全参数白名单（无下层依赖）
├── domain.ts          # Project、Thread、Turn、TimelineItem、Subtask、Checkpoint、Diff、Terminal 类型与 Zod
├── events.ts          # RealtimeEvent（带单调 seq）、WS 帧协议（ClientFrame / ServerFrame）
├── harness.ts         # HarnessCapabilities、HarnessDescriptor、HarnessRunRequest、HarnessStreamEvent、HarnessAdapter
├── permission.ts      # 确定性动作分类器（classifyHarnessAction）与 PermissionGate 契约
├── control.ts         # ControlToolName 与短调用输入/输出 Schema（delegate / ask_human / read_context / search_threads）
├── context.ts         # 轻量外部上下文与跨 Harness Handoff 拼装纯函数
└── index.ts           # 统一出口
```

---

## 3. 核心领域模型与状态机

### 3.1 实体关系

```text
Project (1) ──< Thread (N) ──< Turn (N) ──< TimelineItem (N)
                  │               │
                  │               ├── Checkpoint (0..1)   # Turn 前后 Git 快照
                  │               └── Subtask (0..N)      # delegate 派生的子任务
                  ├── PermissionRequest (0..N)            # Run 级挂起审批（独立于 Thread 状态）
                  └── TerminalSession (0..N)              # 绑定到 Thread 工作目录的 PTY
```

### 3.2 `Thread` 生命周期（极简 4 态）

- `idle`：空闲，等待用户发送下一条消息（或刚创建完毕）。
- `running`：当前有活跃 `Turn` 或后台 `Subtask` 正在执行。
- `waiting`：暂停等待人类动作，附带 `waitingReason: "input" | "acceptance"`（Agent 主动 `ask_human`，或 Worktree 有可交付改动待确认）。
- `error`：当前回合异常中止（记录 `lastError`，用户可随时发新消息继续恢复，不锁死线程）。

> **Run 级权限审批解耦**：`PermissionRequest` 挂起时，`Thread` 仍保持 `running`，通过 `pendingPermissionCount` / 行内审批卡片提示用户，避免状态机膨胀。

### 3.3 统一 `TimelineItem` 模型（事件溯源核心）

前端时间线上的每一种元素都是结构化 `TimelineItem`，统一持久化并按 `(threadId, seq)` 严格有序：

| `kind` | 含义 | 核心字段 |
| :--- | :--- | :--- |
| `user_message` | 人类发送的消息 / 追问 | `text`, `turnId` |
| `assistant_text` | Agent 流式/最终回复文本 | `text`, `streaming`, `harnessId`, `model` |
| `tool_call` | 读文件、改文件、搜索、执行命令 | `tool`, `label`, `status ("running" \| "done" \| "error")`, `detail?` |
| `permission` | 行内权限审批请求及决策结果 | `requestId`, `actionKind`, `action`, `reason`, `state ("pending" \| "allowed" \| "denied" \| "expired")` |
| `subtask` | 线程内 `delegate` 派生的子 Agent 卡片 | `subtaskId`, `agentLabel`, `harnessId`, `objective`, `state`, `summary?`, `commit?`, `error?`, `batchId?`, `writeScope?`, `artifacts?`, `decisions?`, `verification?` |
| `checkpoint` | Turn 结束后的可回退代码快照标记 | `checkpointId`, `turnId`, `baseCommit`, `headCommit`, `filesChanged` |
| `system_note` | 打断提示、Harness 切换 Handoff、错误说明 | `level ("info" \| "warn" \| "error")`, `message` |

---

## 4. `apps/daemon` 五模块架构设计

```text
apps/daemon/src/
├── kernel/                      # ① 基础设施内核（零业务依赖）
│   ├── db.ts                    # SQLite 连接、WAL、事务、Schema 迁移、进程独占锁(.kuro-lock)
│   ├── eventLog.ts              # Append-only 持久化事件表 + 全局内存 Pub/Sub（单调 seq + afterSeq 回放）
│   ├── git/                     # 赫尔墨斯级安全 Git 封装（拆分为 4 个小文件）
│   │   ├── exec.ts              # 环境变量清洗、禁 hooks、git / gitProbe / gitWithStdin
│   │   ├── workspace.ts         # topLevel / enclosingRepo / head / status porcelain -z / diff
│   │   ├── indexOps.ts          # add / rm / indexEntries / assume-unchanged
│   │   ├── commit.ts            # commit / commitStaged / revert / patch
│   │   └── index.ts
│   ├── paths.ts                 # 路径规范化、防越界(isPathInside)、数据目录解析
│   ├── processGroup.ts          # 子进程组创建与优雅/强制终止（防僵尸进程）
│   ├── supervision.ts           # --ready-file、--parent-pid、--exit-on-stdin-eof（Electron Main 托管协议）
│   └── auth.ts                  # Loopback Host/Origin 防护、Control Token、Scoped Session Token 签发与围栏
│
├── harness/                     # ② 统一 Harness 适配层（屏蔽外部 CLI 差异）
│   ├── cliAdapter.ts            # 通用 CLI 进程生命周期管理 + 权限 MCP 桥接 + 超时/取消
│   ├── fakeAdapter.ts           # 确定性测试替身（单测唯一替换点）
│   ├── discovery.ts             # 本地 CLI 探测（PATH / version / capability matrix）
│   ├── registry.ts              # HarnessAdapterRegistry
│   ├── events.ts                # JSONL 行缓冲与各 CLI 流式事件归一化
│   ├── consume.ts               # 流式消费聚合器
│   └── specs/                   # 按工具独立拆分，每个文件 ≤ 150 行
│       ├── shared.ts            # 公共类型、MCP 配置构造、Prompt 封装
│       ├── claude.ts            # Claude Code 参数、fail-closed OS 沙箱、MCP/权限提示工具
│       ├── codex.ts             # Codex exec 沙箱参数
│       ├── opencode.ts          # OpenCode --pure + OPENCODE_CONFIG_CONTENT 锁定
│       ├── pi.ts                # Pi 只读工具参数
│       └── index.ts
│
├── workspace/                   # ③ 代码工作区域（对标 Orca 的核心底座）
│   ├── projectStore.ts          # SQLite 项目注册、分支/状态探测、setupHook/sharedDirectories 配置
│   ├── worktreeManager.ts       # Worktree 创建/清理、sharedDirectories symlink、delivery(merge/keep/PR)
│   ├── checkpointService.ts     # Turn 级快照（记录 base/head commit 与未跟踪文件安全提交）与回退
│   ├── diffService.ts           # 实时工作区变更文件列表、逐文件 Unified Diff、放弃单文件改动
│   └── terminalService.ts       # 绑定到 Project/Worktree 目录的 PTY 终端生命周期（create/write/resize/kill）
│
├── runtime/                     # ④ 线程与执行引擎域（对标 T3 Code 的核心控制面）
│   ├── threadStore.ts           # Thread / Turn / TimelineItem / Subtask 的 SQLite 读写
│   ├── runAgent.ts              # 唯一执行原语：签发 Scoped Token、注入 KURO_* 与 MCP、拉起 Harness
│   ├── turnRunner.ts            # 单线程状态机：串行化 Turn、Interrupt、排队追问、Resume/Handoff、自动 Checkpoint
│   ├── permissionGate.ts        # 运行时权限闸门：自动放行规则 + SQLite 持久化 + Promise 挂起等待决策
│   ├── delegator.ts             # 线程内 delegate 委派：幂等键、并发池、sub-worktree 并行执行后串行合并、按 batch / 单 subtask 取消
│   └── contextBuilder.ts        # 轻量上下文拼装（项目 AGENTS.md + Handoff 摘要：更早轮次/子任务结论/变更文件 + 最近 N 轮）
│
├── transport/                   # ⑤ 薄协议投影层（不含业务状态）
│   ├── http/
│   │   ├── app.ts               # Hono 应用组装、Host/Origin 安全中间件、3 行统一 DomainError 映射
│   │   ├── support.ts           # JSON/Zod 读取与 Control Token 鉴权辅助
│   │   ├── projects.ts          # /api/projects/*
│   │   ├── threads.ts           # /api/threads/*（创建、发消息、打断、审批、交付、Checkpoint 回退）
│   │   ├── workspace.ts         # /api/threads/:id/diff、/revert-file、/checkpoints
│   │   ├── permissions.ts       # /api/permissions/*
│   │   ├── control.ts           # /control/*（供 kuro-ctl 调用的 4 个短调用端点）
│   │   └── harnesses.ts         # /health、/api/harnesses
│   ├── ws/
│   │   ├── server.ts            # 单一全局 WebSocket 网关（/ws）：鉴权、心跳、事件订阅与重放
│   │   └── terminalBridge.ts    # /ws 内复用的 PTY 终端帧转发（input / resize / output / exit）
│   ├── mcp/
│   │   └── server.ts            # 供 Claude/ACP 调用的 Mission/Thread 作用域 MCP Server
│   └── bin/
│       └── kuro-ctl.ts          # 供 Codex/OpenCode/Pi 调用的零依赖薄 CLI
│
├── daemon.ts                    # Composition Root（组装 5 个模块、启停生命周期、挂载 HTTP + WS）
├── daemonMain.ts                # CLI 参数解析、Supervision 握手与信号处理
└── main.ts                      # 进程入口（供 dev 与 stage-daemon.mjs 打包）
```

### 严格依赖矩阵（禁止违规）

```text
transport ──▶ runtime ──▶ workspace ──▶ kernel ──▶ @kuro/core
                │                         ▲
                └───────▶ harness ────────┘
```

- `kernel/`：只能依赖 `node:*` 和 `@kuro/core`。
- `harness/` 与 `workspace/`：只能依赖 `kernel/` 和 `@kuro/core`，**二者互不依赖**。
- `runtime/`：可依赖 `kernel/`、`harness/`、`workspace/` 和 `@kuro/core`，**禁止依赖 `transport/`**。
- `transport/`：可依赖下层模块，但**不持有业务状态**，仅做协议验证、鉴权和结果序列化。
- `daemon.ts`：唯一装配点，负责实例化所有服务并将 HTTP Server 与 WebSocket Upgrade 挂载在同一端口。

---

## 5. SQLite 数据存储设计（单库权威状态）

全部状态持久化于 `~/.kuro/state.db`（WAL 模式 + `foreign_keys = ON` + 独立 `.kuro-lock` 进程独占锁），不再依赖第二个 Git 仓库：

| 表名 | 职责 | 关键字段 |
| :--- | :--- | :--- |
| `projects` | 已注册的本地 Git 项目 | `id`, `name`, `path` (UNIQUE), `default_harness`, `setup_hook`, `shared_dirs_json`, `created_at` |
| `threads` | 一等对话线程 | `id`, `project_id`, `title`, `state`, `waiting_reason`, `waiting_prompt`, `workspace_mode`, `worktree_path`, `branch`, `base_commit`, `harness_id`, `model`, `permission_mode`, `native_session_id`, `input_tokens`, `output_tokens`, `last_error`, `created_at`, `updated_at` |
| `turns` | 线程内的每一轮执行 | `id`, `thread_id`, `seq`, `harness_id`, `model`, `state`, `user_prompt`, `base_commit`, `head_commit`, `started_at`, `finished_at` |
| `timeline_items` | 统一时间线项目 | `id`, `thread_id`, `turn_id`, `seq`, `kind`, `payload_json`, `created_at`, `updated_at` |
| `subtasks` | 线程内 `delegate` 子任务 | `id`, `batch_id`, `thread_id`, `idempotency_key`, `agent_label`, `harness_id`, `objective`, `state`, `outcome_json`, `error`, `created_at`, `finished_at` |
| `permission_requests` | Run 级权限审批记录 | `id`, `thread_id`, `turn_id`, `kind`, `action`, `reason`, `state`, `decision_note`, `created_at`, `decided_at` |
| `events` | 全局有序事件日志（断线重放依据） | `seq` (INTEGER PRIMARY KEY AUTOINCREMENT), `thread_id`, `type`, `payload_json`, `created_at` |

> **启动恢复**：Daemon 重启时，事务性将遗留的 `running` Thread/Turn 标记为 `idle`（附加一条 `system_note` 说明进程重启），将遗留 `queued`/`running` Subtask 与 `pending` Permission 标记为 `cancelled`/`expired`，保证无僵尸运行态。

---

## 6. 通信协议设计（方案 A：HTTP REST + 统一 WebSocket）

### 6.1 HTTP REST（无状态读写与控制）

- **健康与探测**：
  - `GET /health`
  - `GET /api/harnesses`
- **项目管理**：
  - `GET /api/projects` / `POST /api/projects` / `PATCH /api/projects/:id` / `DELETE /api/projects/:id`
- **线程与交互**：
  - `GET /api/threads?projectId=...` / `POST /api/threads` / `GET /api/threads/:id`（返回 Thread + TimelineItems + PendingPermissions + Checkpoints）/ `DELETE /api/threads/:id`
  - `PATCH /api/threads/:id/config`（随时切换 Harness / 模型 / 权限模式）
  - `POST /api/threads/:id/messages`（发送消息；若正在运行则按 `mode: "queue" | "interrupt"` 处理）
  - `POST /api/threads/:id/interrupt`（立即优雅中断当前 Turn 与 delegated 子任务；被中断的 batch 不再唤醒 follow-up Turn）
  - `POST /api/threads/:id/subtasks/:subtaskId/cancel`（只取消一条 `delegate` 子任务，幂等，已进入终态则原样返回）
  - `POST /api/threads/:id/accept`（Worktree 交付：`merge` / `keep_branch` / `pr_handoff`，需 Control Token）
- **代码工作区（Diff / Checkpoint）**：
  - `GET /api/threads/:id/diff`（变更文件列表 + 逐文件 Unified Diff + ahead/behind）
  - `POST /api/threads/:id/revert-file`（放弃单文件未提交改动）
  - `POST /api/threads/:id/checkpoints/:checkpointId/restore`（回退工作区到指定 Turn 快照）
- **权限审批**：
  - `GET /api/permissions?threadId=...`
  - `POST /api/permissions/:requestId/decide`（`allow` / `deny` + 可选 `note`）
- **Agent 控制面（Scoped Bearer Session Token 鉴权）**：
  - `POST /control/read-context`、`POST /control/search-threads`、`POST /control/delegate`、`POST /control/ask-human`
  - `ALL /mcp/control/:threadId`（Stateless Streamable HTTP MCP）

### 6.2 统一 WebSocket 通道（`GET /ws`）

Desktop 启动后与 Daemon 建立**唯一一条 WebSocket 连接**（握手时校验 Loopback `Host` / `Origin` 与 Control Token），采用轻量 JSON 帧承载两类流量：

**1) 领域事件流与断线重放**
```ts
// Client -> Server
{ type: "subscribe", afterSeq?: number }     // 首次连接或断线重连携带本地最新 seq
{ type: "ping", ts: number }

// Server -> Client
{ type: "hello", latestSeq: number }
{ type: "event", seq: number, threadId: string | null, eventType: RealtimeEventType, payload: unknown, createdAt: string }
{ type: "replay_gap", oldestSeq: number, latestSeq: number } // 游标太旧时通知前端做一次 HTTP 快照刷新
{ type: "pong", ts: number }
```

核心 `RealtimeEventType`：
- `thread.created` / `thread.updated` / `thread.deleted`
- `timeline.item_added` / `timeline.item_delta`（流式文本增量）/ `timeline.item_updated`
- `permission.requested` / `permission.decided`
- `workspace.diff_changed` / `workspace.checkpoint_created`
- `subtask.updated`

**2) 内嵌 PTY 终端多路复用（同一条 WS）**
```ts
// Client -> Server
{ type: "terminal.open", terminalId: string, threadId: string, cols: number, rows: number }
{ type: "terminal.input", terminalId: string, data: string }
{ type: "terminal.resize", terminalId: string, cols: number, rows: number }
{ type: "terminal.close", terminalId: string }

// Server -> Client
{ type: "terminal.opened", terminalId: string, cwd: string, shell: string }
{ type: "terminal.output", terminalId: string, data: string }
{ type: "terminal.exited", terminalId: string, exitCode: number | null }
```

> **为什么这套组合最稳**：所有业务状态变更都经过 `eventLog.append(...)` 落库再广播，前端仅维护一份基于 `seq` 的确定性状态归约器；即使 Desktop WebView 刷新或休眠唤醒，重连发一个 `afterSeq` 即可无缝补全全部漏掉的流式输出与卡片状态；PTY 复用同一连接，无需二次鉴权与多路连接管理。

---

## 7. 安全与隔离边界（保留 Kuro 既有硬核底座）

1. **网络与鉴权**：仅监听 `127.0.0.1`；所有 HTTP 与 WS 请求强制校验 Loopback `Host` + 白名单 `Origin`；高危写操作（交付合并、终端打开、WS 建连）需 `controlToken`；Agent 只能持单次运行的 `Scoped Session Token`（含 `allowedTools` 与 `fenced` 状态，用完即吊销）。
2. **Hermetic Git**：所有 Git 子进程清空继承 `GIT_*`、禁全局/系统配置与 `core.hooksPath=/dev/null`、禁路径通配符注入（`--literal-pathspecs`）。
3. **Harness 沙箱与权限闸门**：
   - `workspace-write` 模式下强制隔离：Claude 启用 fail-closed OS 沙箱 + `--permission-prompt-tool` 接管至 Daemon `PermissionGate`；Codex 使用 `--sandbox workspace-write`；OpenCode 锁定 `OPENCODE_CONFIG_CONTENT` 禁 bash；Pi 仅允许 `read-only`。
   - 任何逃逸工作区、破坏性命令或外网访问动作自动挂起并推送行内审批卡片。
   - 严禁 Harness 读取 Daemon 自身的 `state.db` 与 `controlToken` 文件（`deniedReadPaths`）。

---

## 8. `apps/desktop`（Electron + React）工作台设计

全栈统一为 TypeScript，移除 `src-tauri/` Rust 壳。Electron 严格分层为 **薄主进程（Main）**、**最小暴露预加载桥（Preload）** 与 **React 渲染层（Renderer）**。

### 8.1 Electron 主进程与预加载桥（`apps/desktop/electron/`）

```text
apps/desktop/electron/
├── main.ts            # BrowserWindow 生命周期、应用菜单、单实例锁、退出前优雅停 Daemon
├── supervisor.ts      # 启动并托管 apps/daemon 子进程（ELECTRON_RUN_AS_NODE=1 + --ready-file 握手 + 进程组清理）
├── ipc.ts             # 最小原生系统桥：目录选择框(dialog.showOpenDialog)、在外部编辑器/终端打开、获取 Daemon 连接信息(url + controlToken)
└── preload.ts         # contextIsolation: true + sandbox: true，通过 contextBridge 仅暴露白名单 window.kuroDesktop API
```

> **为什么 Electron + 独立 Daemon 是最佳拍档**：
> 1. **零外部 Node 探测**：打包后直接用 Electron 自带运行时（`ELECTRON_RUN_AS_NODE=1`）拉起打包好的 `daemon/main.mjs`，彻底消灭不同机器寻找 Node 22+ 的兼容问题。
> 2. **Chromium 一致体验**：`xterm.js`（WebGL 渲染）、复杂 Diff 视图、WebSocket、快捷键在 macOS / Windows / Linux 表现完全一致，无 WebKit 兼容坑。
> 3. **Headless 解耦不变**：Electron Main 不触碰 SQLite/Git/Harness，开发态可独立跑 `pnpm dev:daemon` + `pnpm dev:desktop`，便于自动化单测与未来接入 CLI/远端客户端。

### 8.2 React 三栏工作台（`apps/desktop/src/`）

```text
apps/desktop/src/
├── client/                    # 与 Daemon 通信的唯一出口
│   ├── api.ts                 # 类型安全的 HTTP REST 客户端
│   ├── wsClient.ts            # 自动重连、心跳、afterSeq 补发、PTY 帧分发
│   └── store.ts               # 确定性状态投影（projects / threads / timeline / diff / permissions）
├── features/
│   ├── sidebar/               # 左栏：项目树、新建 Thread 入口、线程列表与状态灯/待审批红点
│   ├── thread/                # 中栏：虚拟滚动 Timeline（Markdown/ToolCard/ApprovalCard/SubtaskCard/Checkpoint）
│   │                          #       + 底部 Composer（切换 Harness/Model/PermissionMode/Worktree、打断/排队发送）
│   ├── inspector/             # 右栏：Changes & Unified Diff 查看器、文件回滚、Worktree 交付按钮、Checkpoint 列表
│   ├── terminal/              # 底部可折叠面板：xterm.js 绑定到当前 Thread Worktree 的多标签 PTY 终端
│   └── settings/              # 轻量设置抽屉：本地 Harness 探测状态、项目 setupHook 配置
└── App.tsx                    # 三栏可拖拽布局 + 全局快捷键（Cmd+K / Cmd+N / Cmd+J 开关终端 / Esc 打断）
```

---

## 9. 现有资产复用与分阶段实施路线

### 9.1 现有代码处置清单（基于基线 `37e7eb9`）

| 处置 | 对应模块/文件 |
| :--- | :--- |
| **直接删除** | `apps/desktop/src-tauri/`、`benchmark/sandbox.ts`、`untrackedDiff.ts`、`evolution/`、`evolution.ts`、`evolutionInsight.ts`、`historyScan.ts`、`home/`、`documents.ts`、`starter.ts`、`orchestration/intake.ts`、`packages/core/src/{evolution,evolutionWrite,historyScan,frontmatter,workspace}.ts` |
| **保留并重构迁移** | `git.ts` → `kernel/git/*`；`store.ts`/`paths.ts`/`processGroup.ts`/`supervision.ts` → `kernel/*`；`harness/*` → `harness/*`（拆分 `specs/`）；`orchestration/worktree.ts` → `workspace/worktreeManager.ts`；`orchestration/permissions.ts` → `runtime/permissionGate.ts`；`orchestration/runAgent.ts` → `runtime/runAgent.ts`；`brainV2/controlApi.ts` → `kernel/auth.ts` + `transport/mcp/server.ts`；`bin/kuro-ctl.ts` → `transport/bin/kuro-ctl.ts` |
| **全新构建** | `apps/desktop/electron/{main,supervisor,ipc,preload}.ts`、`kernel/eventLog.ts`、`workspace/{projectStore,checkpointService,diffService,terminalService}.ts`、`runtime/{threadStore,turnRunner,delegator,contextBuilder}.ts`、`transport/ws/{server,terminalBridge}.ts`、React 三栏工作台（`features/{sidebar,thread,inspector,terminal}`） |

### 9.2 分阶段实施路线

- **Phase 1 — 骨架重塑、Electron 壳切换与直聊控制面闭环**
  1. 清理 `@kuro/core`（去循环依赖、加入 `DomainError`、删除 Evolution/HomeRepo 契约、建立 `Thread / Turn / TimelineItem / RealtimeEvent` 契约）。
  2. 重组 `apps/daemon` 为 5 模块骨架（`kernel / harness / workspace / runtime / transport`），落定 SQLite 新 Schema、`ProjectStore`、`ThreadStore`、`TurnRunner`（直聊 + 流式 Tool Card + 行内 PermissionGate + Interrupt/Queue）、HTTP REST 与 `/ws` 事件流重放。
  3. 用 Electron（`electron/{main,supervisor,ipc,preload}.ts` + Vite）替换 `src-tauri/`，接入新 API 与 `/ws`，跑通“选项目 → 建 Worktree Thread → 选 Harness/模型 → 流式对话 + Tool 卡 + 行内审批 + 中途打断”完整端到端闭环。
- **Phase 2 — 工作台核心体验拉齐（Diff + Checkpoint + PTY + 交付）**
  1. 实现 `workspace/diffService.ts` 与 `workspace/checkpointService.ts`（Turn 前后自动快照、单文件回滚、回退到任意 Turn）。
  2. 实现 `workspace/terminalService.ts` + `/ws` PTY 帧桥接 + 前端 `xterm.js` 内嵌终端面板。
  3. 完成右侧 Inspector 面板（实时 Diff、Checkpoint 列表、Worktree 一键 `merge / keep_branch / pr_handoff`）与 Electron 打包配置（`electron-builder`）。
- **Phase 3 — 跨 Harness 协同与线程内编排**
  1. 同一 Thread 中途切换 Harness 自动生成 `Handoff` 上下文无缝续跑。
  2. 完善线程内 `delegate` 子 Agent 委派（MCP + `kuro-ctl`、并行 sub-worktree 串行合并）与时间线内的子任务折叠卡片。
