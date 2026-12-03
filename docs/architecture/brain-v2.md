# Kuro Brain Layer v2.1 — 极简统一控制面架构规范

> **定位**：*Kuro — A unified, self-improving control plane for coding agents.*
> **口号**：*Bring your own harness. Own your context. Improve with every mission.*
> **宪法边界**：[ADR-0001](../adr/0001-pure-control-plane-over-external-harnesses.md)（纯控制面，不自研 Harness）· [ADR-0015](../adr/0015-brain-v2-unified-control-plane.md)（v2 正式修订决策）
> **设计铁律**：**不过度设计就是最好的设计** · **人只面对安静的一对一对话（无群聊噪音）** · **后台静默进化，零人类前台负担**。

本文档定义 Kuro 大脑层（**知识与蓝图库**、**外部上下文引擎**、**星型编排引擎**、**跨 Harness 记忆与静默进化**）的可执行落地规范。

---

## 1. 产品体验闭环与全景架构

### 1.1 Idea-First 核心用户旅程（星型拓扑 · Hub-and-Spoke）

```text
阶段 1（想法孵化）   Human ⇄ 预设主 Agent（Main Agent，可配运行时/技能/参数）
                         ↓  澄清需求 · 评估难度 · 匹配历史小队蓝图
阶段 2（方案确认）   可编辑启动提案卡片（单智能体 或 领队+调研/产品/开发/测试/运营）
                         ↓  人类可手动改表单，也可对话让主 Agent 修改 → 确认许可
阶段 3（星型执行）   Human ⇄ 领队 (Leader) ⇄ 专业成员（彼此不聊天、不互 @）
                         ↓  人类只看领队安静对话流；成员状态与产物折叠在侧栏
阶段 4（交付沉淀）   人类一键验收 · 一键保存小队蓝图复用 · 后台静默自进化
```

### 1.2 系统分层图

```mermaid
flowchart TB
  H["Human\n孵化期：与主 Agent 聊想法 & 微调小队提案\n执行期：只与领队 1 对 1 沟通 & 最终验收"]

  subgraph BRAIN["Kuro Unified Control Plane (@kuro/core + @kuro/daemon)"]
    direction TB
    M1["1. HomeStore (~/kuro-home)\nrules/ · notes/ · skills/ · agents/ (含 main.md) · squads/ · projects/&lt;dir&gt;/"]
    M2["2. ExternalContext + MissionBrief\n静态前缀 (Role + rules/ 硬上限 + 目录索引) + 共享热现场 + 轻量 Provenance"]
    M3["3. Hub-and-Spoke Orchestrator\n1 个 runAgent() · 5 状态机 · Run 级 Permission Gate · 1 Mission = 1 Worktree\n短调用 + Daemon 事件唤醒 + Session Fencing（零轮询、零超时）"]
    M4["4. Memory & Silent Evolution\n历史 MissionBrief FTS5 索引 · 只读 Harness 提案 → Daemon 硬校验原子落盘"]
    CTL["统一本地控制面 HTTP 接口（单次 Session Token）\n双薄入口：MCP (Claude) + 50 行 kuro-ctl CLI (Codex / OpenCode / Pi)\n5 个短调用工具：read_context · search_missions · propose_launch · delegate · ask_human"]
  end

  subgraph EP["Execution Plane（外部 Harness · 原生 Agent Loop / 工具 / 压缩 / 子代理）"]
    CL["Claude Code"]
    CX["Codex"]
    OC["OpenCode"]
    PI["Pi"]
  end

  subgraph ST["双存储底座（零业务仓库污染）"]
    HOME["~/kuro-home (Git 白盒知识与蓝图)"]
    DB["~/.kuro/state.db (SQLite 状态、事件、权限、FTS5)"]
  end

  H <-->|Workbench / HTTP / SSE| M3
  M1 --> M2 --> M3
  M3 <-->|HarnessAdapter + 能力矩阵| EP
  EP <-->|MCP 或 kuro-ctl CLI| CTL
  CTL --> M1 & M2 & M3 & M4
  M3 -->|终态且有证据信号| M4
  M4 -->|Daemon 硬校验后原子 Commit| HOME
  M1 <--> HOME
  M3 <--> DB
  M4 <--> DB
```

### 1.3 明确不做的事（ADR-0001 防越界清单）
- **不做**自研 LLM API 网关、ReAct / Tool-Calling Loop 或自研代码编辑工具；
- **不做**外部 Harness 内部消息窗口接管、工具输出拦截或原生 Compaction 替代；
- **不做**小组群聊消息流与下属成员间的网状互 `@`；
- **不做**同步阻塞等待长耗时 Worker / Review / 人类审批的 MCP 工具调用；
- **不做**自然语言 EN/ZH 安全正则（1,700 行）或前台人工记忆审批收件箱。

---

## 2. 模块一：知识与蓝图库（`HomeStore` · `~/kuro-home`）

### 2.1 目录即作用域（约定优于配置）

```text
~/kuro-home/
├── rules/                     # 全局铁律与偏好（简短，内联进静态外部前缀，受硬上限保护）
├── skills/                    # 个人技能（目录按需读；兼容只读发现 ~/.agents/skills）
├── agents/
│   ├── main.md                # 预设平台主 Agent（可配置 Harness / Model / Skills / 参数）
│   └── <agent-id>.md          # 可复用角色（领队 / 调研 / 产品 / 开发 / 测试 / 运营）
├── squads/
│   └── <squad-id>.md          # 已保存的可复用小队蓝图（领队 + 成员配置 + 协作说明）
└── projects/
    └── <dir>/                 # 保留按 frontmatter `id` 定位，兼容用户重命名目录
        ├── project.md         # 项目绑定、默认 Squad、可选 sharedDirectories / setupHook / verifyCommand
        ├── rules/             # 本项目铁律与架构约束（内联，受硬上限保护）
        └── notes/             # 本项目事实、模块说明、排坑笔记（只列目录，按需读取）
```

### 2.2 极简 Frontmatter 与硬护栏
- `rules/*.md` 与 `notes/*.md` 仅需 `title`（省略时取首行标题或文件名）与可选 `locked?: boolean`（默认 `false`）；`summary` 省略时自动取正文第一行非空文本。
- **`rules/` 确定性硬上限**：全局 + 当前项目内联 `rules/` 总量设硬上限（默认 **≤ 24 KB 或 ≤ 300 行**）。若超限，确定性地将最旧/低优非锁定规则降级移入对应 `notes/`（保留在 Git 且仍可 `read_context`，绝不删除）；进化写边界同样拒绝超限提交。
- **配置与知识硬隔离**：`project.md` 中的 `path / sharedDirectories / setupHook / verifyCommand` 以及 `agents/*.md` frontmatter 中的 `harness / model / args / permissionMode` 仅允许人类修改，后台进化在写边界硬拒绝触碰。
- **薄存储实现**：将 4,486 行的 `homeRepo.ts` 拆分为 `home/store.ts`（文档读写）、`home/git.ts`（串行队列 + 原子 commit/revert）、`home/skills.ts`（本地与只读外部 Skill 合并），保留按 frontmatter `id` 解析 `projects/<dir>/` 的已有机制。

---

## 3. 模块二：外部上下文引擎（`ExternalContext` + 共享 `MissionBrief`）

Kuro 只治理**外部上下文供给与跨会话连续性**，不接管外部 Harness 的内部上下文窗口。

### 3.1 外部上下文装配（`ExternalContextBuilder`）

```ts
export interface BuiltExternalContext {
  /** 字节级稳定的外部前缀（仅保证 Kuro 供给侧稳定，不承诺外部 Harness 内部 KV-Cache 命中）。 */
  staticPrefix: string;
  /** 动态共享现场与本轮输入。 */
  dynamicSuffix: string;
  /** 交付给 HarnessAdapter 的最终外部输入（native_resume 仅传增量）。 */
  prompt: string;
  /** 轻量可观测 Provenance，保留回归归因与自动回滚所需最小字段。 */
  provenance: {
    homeCommit: string | null;
    includedRuleIds: string[];
    catalogedPaths: string[];
  };
}
```

1. **静态外部前缀**：
   - `Agent Role`（角色正文）
   - `rules/*` + 当前项目 `projects/<dir>/rules/*`（受硬上限保护，全量内联）
   - `projects/<dir>/notes/*` + 挂载的 `skills/*`（+ 对 Main Agent 附带 `squads/*`）的**一行目录索引**（`path | title — one-line summary`）
2. **动态后缀与跨会话续传**：
   - **支持 `sessionResume` 且同 Harness 续传（`native_resume`）**：信任外部 Harness 原生会话历史，仅增量送入新消息、新增 `constraints` 或子任务结构化结果；
   - **首次启动 / 切换 Harness / 主动 Fresh Handoff / 不支持 `sessionResume` 的 Harness**：使用 `静态外部前缀 + 共享 MissionBrief + 最近 1–2 轮 canonical turn 尾部` 启动全新干净会话——**彻底淘汰独立的 `HandoffPacket` 模型与数据库表**。

### 3.2 共享热现场（`MissionBrief`）

同一个 `Mission` 内的 **Leader、各专业成员与人类共享同一份持久化 `MissionBrief`**（通过版本号 CAS 或 append-only 写入防并行覆盖）：

```ts
export interface MissionBrief {
  missionId: string;
  projectId: string;
  version: number;
  /** 永不裁剪区：原始/澄清后冻结的目标、验收标准与用户硬约束。 */
  goal: string;
  acceptanceCriteria: string[];
  constraints: string[];
  /** 滚动上限区（超限自动滚动归档进 SQLite 历史表，防止长 Mission 膨胀）。 */
  decisions: string[];
  rejected: string[];
  verification: string | null;
  artifacts: Array<{
    taskId: string;
    agentId: string;
    role: string;
    summary: string;
    paths: string[];        // 产出的文档路径（如 docs/prd.md）或改动文件
    commit: string | null;  // checkpoint / 交付 commit
  }>;
  updatedAt: string;
}
```

- **下属零通信仍可零折损接力**：产品成员写完 `docs/prd.md` 返回结构化摘要后，Daemon 将其落入 `MissionBrief.artifacts`；领队下一棒委派开发成员时，开发直接读到共享 `MissionBrief` 并通过 `read_context` 或本地文件读 `docs/prd.md` 原文，无需领队二次转述。

---

## 4. 模块三：星型编排引擎（`Orchestrator`）

### 4.1 统一控制面运行原语：`runAgent()` 与 Harness 能力矩阵

合并旧版三套重复执行器（`MissionRunner`、`ContinuityRunner`、`WorkerDispatchService`）为单一控制面原语 `runAgent()`，严格委托外部 `HarnessAdapter` 执行，绝不自研 Agent Loop。

#### Harness 能力矩阵（显式声明，绝不假设四家等价）

| Harness | 写入能力 | 原生 `mcpTools` | `sessionResume` | `kuro-ctl` CLI 接入 | 说明 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Claude Code** | ✓ | ✓ | ✓ | ✓（备用） | 优先走原生 MCP + `--resume` |
| **Codex** | ✓ | ✗ | ✗ | ✓ | 经 `kuro-ctl` + 环境变量享同等控制面能力；多轮走 `Brief + 近 1–2 轮尾部` |
| **OpenCode** | ✓ | ✗ | ✗ | ✓ | 同上 |
| **Pi** | 只读/受限 | ✗ | ✗ | ✓（只读工具） | 适合调研 / 评审角色；不可担任可写 Builder |

#### 双薄控制面入口（借鉴 Orca + Multica）
- Daemon 暴露**唯一一套本地鉴权 HTTP 控制面接口**，启动每个外部 Harness 进程时注入单次作用域环境变量：`KURO_API_URL`、`KURO_SESSION_TOKEN`、`KURO_MISSION_ID`、`KURO_RUN_ID`。
- 对外包两层极薄适配：
  1. **MCP Server**：挂给支持 MCP 的 Harness（Claude Code）；
  2. **~50 行 `kuro-ctl` CLI**：挂在 `PATH` 上供所有能执行 Shell 的 Harness（Codex / OpenCode / Pi）直接调用（如 `kuro-ctl read <target>`、`kuro-ctl search <query>`、`kuro-ctl delegate ...`）。
- 彻底消除非 Claude Harness 无法按需拉取上下文或无法担任编排角色的断层；对于连 Shell 也禁用的极简只读 Worker，Daemon 显式降级为在编译期预内联相关 `notes/`。

### 4.2 两阶段编排：主 Agent 孵化 + 星型执行

#### 阶段 A：孵化与交互式启动提案（`IntakeSession`）
1. 用户与预设主 Agent（`~/kuro-home/agents/main.md`）自由对话，澄清软件想法与目标边界；
2. 主 Agent 浏览 `~/kuro-home/squads/` 目录，自动评估任务复杂度，调用短耗时工具 **`propose_launch`** 输出结构化提案：
   - **简单任务**：`mode: "solo"`（1 个可写智能体直接完成，零组队开销）；
   - **复杂任务**：`mode: "squad"`（1 个只读领队 + 按需匹配的调研 / 产品 / 开发 / 测试 / 运营等专业成员，优先推荐已有蓝图）；
3. 前端渲染为**可编辑启动提案卡片**：用户可直接手动修改每个成员的**运行时（Harness/Model）、名字、技能、权限模式**，也可继续在对话里让主 Agent 调整方案；
4. 用户点击确认许可后，Daemon 创建/绑定工作区与 Worktree、冻结初始 `MissionBrief`、正式启动 Mission。

#### 阶段 B：星型执行（`MissionController` · Hub-and-Spoke）
- **唯一拓扑**：`Human ⇄ Leader ⇄ Specialists`。
  - **Solo 模式**：单个可写 Agent 在 Mission Worktree 中直接深扎完成任务；
  - **Squad 模式**：**只读领队（Leader）**是人类唯一的对话窗口与唯一调度者（永不直接写业务仓库）；下属成员各自独立对领队负责，**彼此不聊天、不互 `@`**；成员运行状态与产物折叠在侧边栏，不打扰人类注意力。
- **全链路角色权限分级**（同一套 `runAgent()` + Run 级 `Permission Gate` 统管）：
  - `read-only`：调研 / 审查 / 测试分析（可附带沙箱运行 `verifyCommand`）；
  - `docs-write`：调研 / 产品 / 运营（仅允许读写工作区文档/产物目录，如 `docs/`、`artifacts/`）；
  - `workspace-write`：开发（在 Mission/子 Worktree 内修改源码）。

### 4.3 5 状态机与崩溃恢复

```text
running  ⇄  waiting(reason: "input" | "acceptance")  →  done | failed | interrupted
```

- **取消与失败分离**：每个 Run / Task 保留 `cancelled` 与 `failed` 区分（用户主动取消默认不作为“失败教训”喂给进化）。
- **权限挂起不与 Mission 状态打架**：保留 [ADR-0012](../adr/0012-explicit-permission-gating-and-live-interjection.md) 的 Run 级 `permissionPending` 独立集合——并行多个 Worker 同时请求授权时，Mission 保持 `running`，每个待授权请求独立持久化并推送 UI。
- **启动崩溃恢复**：Daemon 重启时执行 `markInflightAsInterrupted`，将残留 `running` Mission / Run 标记为 `interrupted`；`waiting` 状态与持久化子任务幂等保留，未投递完成的 `delegate` 结果在重启后可安全补投给领队。

### 4.4 5 个短调用控制面工具（绝不阻塞、绝不轮询）

所有控制面工具均为**短耗时调用（毫秒级返回）+ Daemon 异步事件唤醒 + Session Fencing**，彻底消除外部 CLI MCP 超时与 LLM 轮询死循环：

| 工具 | 可用角色 | 调用语义（全部短调用、立刻返回） |
| :--- | :--- | :--- |
| `read_context({ target })` | 全员 | 按路径读 `~/kuro-home` 的 `notes/` / `skills/` 原文，或读本 Mission 某子任务的详细 Diff / 产出文档；Daemon 记录 `fetchedTargets` |
| `search_missions({ query, files?, limit? })` | 全员 | SQLite FTS5 按关键词与文件路径跨 Harness 检索同 Project 历史 `MissionBrief` 摘要 |
| `propose_launch({ mode, workspace, brief, teamDraft })` | 仅 Main Agent | 生成或更新前端可编辑的「工作区 + 单人/小队启动方案卡片」，不直接启动执行，等待人类确认 |
| `delegate({ tasks[], idempotencyKey? })` | 仅 Leader | **立刻返回 `{ batchId, taskIds, status: "dispatched" }`**，同时对当前 Leader turn 执行 **fencing**（结束本轮等待结果）。Daemon 在 SQLite 持久化子任务（带幂等键与防重入锁、全局并发上限）、执行各专家成员（可选在沙箱内运行 `verifyCommand`）、收集结构化返回契约写入 `MissionBrief`；全部结束后以新一轮 Leader turn（`native_resume` 或 `fresh + Brief`）唤醒领队 |
| `ask_human({ question })` | Solo / Leader | **立刻返回终止提示并对当前 session 执行 fencing**（拒绝后续工具调用，本轮结束后挂起），Mission 切入 `waiting("input")`；人类回复后唤醒新一轮继续执行 |

#### Worker 结构化返回契约
每个被 `delegate` 的子任务在结束时输出约定 JSON 块（解析失败时自动降级为 `{ summary: outputText, commit }` 且记录可观测告警）：
```ts
export interface WorkerOutcome {
  summary: string;
  artifacts: string[];       // 产出文档路径或改动文件
  decisions: string[];       // 本次拍板的关键决定
  rejected: string[];        // 本次排除或踩坑的方案
  verification?: string;     // 若执行了沙箱 verifyCommand，由 Daemon 写入真实退出码与摘要
  commit: string | null;     // Daemon 强制 checkpoint commit SHA
}
```

### 4.5 可选审查与验收门禁（不强迫所有人走 AI Review）
- **审查/测试完全按小队配置决定**：
  - 若是 Solo 或小队未配置测试/审查角色：**不强迫跑 AI Review**，零额外 Token；若 `project.md` 配了 `verifyCommand`，交付前可在 OS 沙箱（复用 [ADR-0014](../adr/0014-supervised-tauri-shell-real-cli-smoke-and-benchmark.md) 的 Seatbelt / `bwrap` + 最小环境 + 超时 + 非交互 stdio）中跑一遍展示客观绿灯/红灯；
  - 若小队配置了只读测试/审查角色：领队通过 `delegate` 委派其审查（返工轮次硬上限 ≤ 3 轮，耗尽后转人工并列出未通过项）；人类随时可一键跳过直接验收。
- **进入 `waiting("acceptance")` 的明确判据**（防多轮 Mission 提前弹验收）：
  - 主 Agent / 领队正常结束本轮 + **无任何在途 `delegate` 子任务** + **未调 `ask_human`** + 分支上有新代码提交或产物变更。
- **验收动作**：人类一键 **合并主分支 / 保留分支 / 提 PR / 继续提出修改**；复杂小队可随时一键**保存为 `~/kuro-home/squads/<id>.md` 蓝图**供下次复用。

### 4.6 Worktree 策略：`1 Mission = 1 Worktree` + 脏树保护
- 每个 `Mission` 独占 1 个 Worktree 与分支（`kuro/<mission-id>`），永不污染用户主工作区。
- `project.md` 支持声明 Orca 式 `sharedDirectories`（如 `node_modules`、`.cache`、`.env*`，配合 `.git/info/exclude` 零业务仓库污染），大幅加速 Worktree 初始化。
- **顺序接力**：复用同一个 Mission Worktree；每棒可写成员结束后，Daemon 强制执行 checkpoint commit，脏树未清理拒绝交棒。
- **并行多写**：仅当单次 `delegate` 同时运行 ≥ 2 个 `workspace-write` 成员时，Daemon 从当前 Mission 分支临时派生子 Worktree（并执行 `sharedDirectories` / `setupHook`），结束后自动合回 Mission 分支；若发生冲突，将冲突文件列表结构化返给领队裁决。

---

## 5. 模块四：跨 Harness 记忆与静默自进化

### 5.1 跨 Harness 情景记忆
- 不替代各 Harness 自身的原生会话记忆，只解决跨 Harness / 跨 Mission 割裂；
- 每个终态 `Mission`（`done` 与 `failed`）的 `MissionBrief` 自动索引进 SQLite FTS5，下次无论切到哪家 Harness，都可通过 `search_missions` 按关键词或文件路径找回历史决策与踩坑。

### 5.2 单一静默后台进化循环（零人类前台负担 + Daemon 握死写权）
- **触发与成本护栏**：
  - 仅在终态 `Mission` 出现明确信号（`failed`、返工驳回、人类中途纠偏、关键新决策）时触发；常规无波澜任务零触发；
  - 设每日进化次数与 Token 预算上限，避免“零人类负担”变成“零人类感知的账单”。
- **严格“只读 Harness 提案 → Daemon 硬校验落盘”**（守住 ADR-0001 与写前安全）：
  1. Daemon 在后台串行队列中复用 `runAgent()` 启动一个**严格只读、无网络、无业务仓库访问**的外部 Harness；
  2. 将本次 `Mission` 证据按纯数据块分隔投喂（防 Prompt 注入），同时提供当前 `~/kuro-home` 知识目录清单（遵循 **Search-before-Write**，优先更新/合并已有文件而非新建重复项）；
  3. Harness 仅输出结构化 delta/patch JSON 提案（可增、改、合并、精简或清理过时条目；若无持久价值返回 `null`）；
  4. **Daemon 写前确定性硬校验（~40 行代码，彻底取代 1,700 行 EN/ZH 自然语言正则）**：
     - 路径白名单严格限定为：`rules/**`、`projects/<dir>/rules/**`、`projects/<dir>/notes/**`、`agents/**` 正文（**硬排除 `project.md` 及所有 `setupHook / verifyCommand / permissionMode / harness / args` 字段**）；
     - 拒绝任何 `locked: true` 目标；
     - 校验单次改动大小上限、防整文件重写、校验 `rules/` 总量硬上限；
  5. 校验通过后由 Daemon 执行单次原子 Git commit；结合轻量 Provenance（`includedRuleIds`）支持后续回归自动 `git revert`，平时对用户完全隐形，需要时可在白盒 Git 历史中随时审查或一键撤销。

---

## 6. 迁移策略与代码收敛计划

### 6.1 实事求是的体量目标
保留 [ADR-0012](../adr/0012-explicit-permission-gating-and-live-interjection.md) 的安全承重代码（`permission.ts` 命令分类器 + `permissions.ts` 门禁 + OS 沙箱）与 Worktree 隔离基础，重点砍掉过度防御的巨石存储、重复 Runner、9 状态复杂流转、1,700 行自然语言正则与 1,550 行字面正则 `Dream`：

| 现有模块 | v2.1 去向 | 预估体量 |
| :--- | :--- | ---: |
| `homeRepo.ts`（4,486 行） | 拆分为 `home/store.ts` + `home/git.ts` + `home/skills.ts`（+ 一次性 `habits/ → rules/` 迁移命令） | ~650 行 |
| `compiler.ts` + `continuity.ts` + `missionContext.ts` + `continuityRunner.ts`（1,721 行） | 重写为 `context/builder.ts` + `context/brief.ts` + `context/provenance.ts` | ~650 行 |
| `missionRunner.ts` + `commander/*` + `mission.ts`（11,111 行，含 `permission.ts` 786 行） | 收敛为 `orchestration/runAgent.ts` + `intake.ts` + `missionController.ts` + `worktree.ts` + `controlApi.ts`（MCP + `kuro-ctl` CLI）+ 保留的 `permission` 门禁 | ~3,000–3,500 行 |
| `evolution.ts`（3,358 行）+ `dream.ts`（1,550 行） | 替换为 `evolution/silentEvolution.ts` + 40 行确定性写前校验（保留回归回滚） | ~550 行 |
| `historyScan.ts`（1,396 行） | 保持为独立可选 onboarding 工具，不耦合大脑核心 | 独立保留 |

### 6.2 分阶段安全换血顺序（带回归护栏）

1. **M1 — 术语、存储与外部上下文底座**
   - 同步更新 `CONTEXT.md` 术语表与 `state.db` schema versioning（保留旧 Mission 只读查看）；
   - 落地薄 `HomeStore`（`rules/ + notes/ + squads/ + agents/main.md`，兼容读取旧 `habits/` 一版并提供一次性迁移命令）；
   - 落地 `ExternalContextBuilder`（含 `rules/` 硬上限降级）、`MissionBrief`（含最小写路径与 fake adapter 契约测试）与 SQLite FTS5 历史检索；
   - 落地统一本地 HTTP 控制面接口 + MCP / `kuro-ctl` CLI 双薄入口的只读工具（`read_context`、`search_missions`）。
2. **M2 — 孵化器、星型编排引擎与 UI 适配**
   - 通过 per-Mission feature flag 保证新旧编排器单写者隔离（绝不共用写同一个活跃 Mission）；
   - 落地统一 `runAgent()`、5 状态机、`propose_launch`、`delegate`（短调用 + 持久化幂等 + 事件唤醒）、`ask_human`（fencing）、`1 Mission = 1 Worktree` + `sharedDirectories` + checkpoint commit；
   - 同步适配 Desktop UI（主 Agent 孵化对话 + 可编辑启动提案卡片 + 领队 1 对 1 对话 + 折叠成员抽屉 + 一键保存小队蓝图）；
   - 静默进化以 **Shadow Mode**（只提案校验、不自动 commit）接入验证；
   - **退出门禁**：通过 `pnpm benchmark` 现有四场景回归 parity + Claude 与 Codex 真实 CLI 冒烟测试。
3. **M3 — 开启静默进化与旧代码清场**
   - 正式打开静默后台进化自动提交与回归回滚，验证 `pnpm benchmark` 进化轴学习效果；
   - 整块删除旧版 `MissionRunner` / 10 工具 `Commander` / 1,700 行语义正则 / 1,550 行 `Dream` / 独立 `HandoffPacket` 表与废弃 `compiler.ts` 死代码。
