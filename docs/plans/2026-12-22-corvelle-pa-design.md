# DS-Bot 个人智能体（PA）魔改总体设计与实现参考

> **文档状态**：设计草案（未改动任何业务代码）
> **基线版本**：DS-Bot `v0.4.15` / DSH `0.2.2-rc.5`（含本地已完成的自建账号登录、唯一持久 Bot 与回收站、Docker 覆盖及多模态中转）
> **首要使用端**：Docker 自托管 Web 端（桌面/移动浏览器访问）

---

## 一、目标定位与现状基线

### 1.1 一句话定位

把 DS-Bot 从「多 Bot 团队聊天工具」演进为长期运行在个人服务器上的**单主核个人智能体（Personal Agent）**：

* **主 PA（唯一持久 Bot）** 记得你想要什么，保持一条连续对话，负责理解上下文、决策、组织任务与收口汇报。
* **Envisager（许愿树）** 作为独立选配入口，帮你在需求还不清晰时，通过点选分支把模糊想法或抱怨探索成具体方案。
* **临时工团队（Ephemeral Agents）** 随任务动态招募、在隔离环境中执行并由独立角色验收，完成后自动沉淀知识并立即回收。

### 1.2 与 DS-Bot 现有能力的映射

DS-Bot 上游与已完成的本地改动已经铺好了约一半基础设施，魔改聚焦在**复用底座、补齐上层闭环**：

| 能力域 | 现有基础（可直接复用） | 本方案要补齐的改造 |
|---|---|---|
| 常驻主核 | Main Bot、`persistentBotId`、`steward.js` 自动压缩换段 | 强化主 PA 总控与收口角色，日常聊天保持零打扰 |
| 临时工机制 | `bot-retention.js`（72h 回收站）、Main Bot 创建 Bot/群、`delegate_work`、24 种 Local Agent CLI | 任务级招募契约、工作区隔离、结项自动提炼与**即时回收**、侧边栏折叠隐身 |
| 需求探索 | `DeepView` 交互卡片、`Side App`（`open_canvas` 预览）、`goal-grill` 技能 | **全新 Envisager 许愿树**：独立模型、5 模式、DAG 节点树、负面排除、一键转项目群 Goal / Canvas 原型 |
| 长期知识 | `memory.js`（Markdown + `[[topic]]` + `journal`）、`learning.js`（Skill 提炼 + `declined`） | 显式「项目」对象、按“人 + 项目”组织的四维 **Living Wiki**、结构化**负面记忆** |
| 主动与执行 | `goals.js`（分阶段验收）、`inbox.js`（`decide / fix / suggest`）、`schedules.js`、`Bot Browser`、`usage.js` | 静默优先项目巡检、零历史「局外人体验」、5 档通知节制、项目三档审批、角色路由与闲置任务池、半月自维护 |

---

## 二、总体架构与工程红线

### 2.1 系统闭环

```mermaid
flowchart LR
    U["用户 · Web 端"]
    PA["主 PA · 唯一持久 Bot"]
    E["Envisager · 独立许愿树"]
    O["主动巡检 & 局外人体验"]
    W["Projects & Living Wiki<br/>(+ 负面记忆)"]
    I["Inbox 待决中心<br/>(通知节制 / 早晚汇总)"]
    G["临时项目群 + group_goal"]
    T["动态临时工团队<br/>(执行工 + 独立验收工)"]
    R["30 天可恢复回收站"]

    U <-->|日常对话| PA
    U <-->|可选进入| E
    U <-->|审批 / 决策 / 建议| I

    W --> PA
    W --> E
    W --> O

    O -->|有价值发现| I
    I -->|按需展开| E

    E -->|立即实现| G
    E -->|先做原型| PA
    PA -->|复杂任务派发| G

    G --> T
    T -->|待确认 / A-B 对比| I
    T -->|结项自动沉淀| W
    T -->|结项即时回收| R
```

### 2.2 工程红线（保证长期可同步上游）

1. **绝不 patch DSH**：所有服务端能力作为独立模块放入 `ds-bot/src/host/`，仅在 `ds-bot/index.js` 的 `MODULES` 中注册一行，路由通过 `registerChannelRoutes` 挂载，避免修改 `channel.js` 内联 `switch`。
2. **独立数据目录，不污染 `state.json`**：新模块数据按目录独立存于 `<home>/` 下（`envisager/`、`projects/`、`wiki/`、`proactive/`），天然随 Docker `/data` 持久化，且不破坏上游 `state.json` 结构。
3. **遵守 UI 与测试守卫**：Web 前端全部复用 `ds-bot/src/client/ui/index.js` 规范原语（`DeepView`、`Dialog`、`Segmented`、`SelectMenu`、`SPRING_*` 动效），补齐 6 套 `locales/*.js` 文案，每次改动保证 `npm test`、`npm run lint`、`npm run build`、`rt-contract` 及 UI 架构守卫通过。
4. **持续维护文档**：每完成一个阶段同步更新 [CUSTOMIZATION.md](file:///opt/stacks/ds-bot/repo/CUSTOMIZATION.md)，便于后续半月上游同步检查。

---

## 三、模块一：Envisager（许愿树）—— 第一阶段

> 本模块核心交互取向已初步确认：
> 1. **完全独立选配**：不强制先许愿再干活，自带独立模型选择器（与主 PA 模型解耦）。
> 2. **零侵入聊天**：平时在主 PA 对话里吐槽/抱怨时，主 PA 不主动弹卡片拉人进许愿树。
> 3. **实现出口**：点击「立即实现」后，自动新建一个**临时项目群 + `group_goal` 草稿**，把排除项自动写入 `constraints`。

### 3.1 功能设计

1. **入口与双视图**
   * 侧边栏顶部（与 `New…`、`Inbox` 并列）增加 **✦ Envisager** 入口，点击后打开全主区视图 `EnvisagerPane`（与 `InboxPane` 同模式覆盖对话区，切回任意聊天不丢草稿）。
   * 顶部两个标签页：**「探索」**（当前树 / 新建树）与 **「愿望库」**（已收藏愿望、历史树、已落地项目群链接、可撤销的负面排除清单）。
   * 顶部右侧提供**独立模型选择器**（持久化保存 Envisager 专用模型；未设置时回退当前可用默认模型）。

2. **五种开局模式（均支持选择绑定某个工作目录/Bot/群聊，或空白开局）**
   * **项目许愿**：零输入，扫描目标项目上下文直接生成 5 个探索方向。
   * **抱怨许愿**：输入一句吐槽，从 5 种完全不同的解决思路展开。
   * **目标许愿**：输入想达成的结果，反推 5 条路径。
   * **空白许愿**：零输入，结合主 PA 长期记忆和已有项目抛出 5 个方向。
   * **自由探索**：提高发散权重，探索非常规/跨界方向。

3. **许愿树工作台（核心交互）**
   * **路径面包屑与分叉切换**：显示 `根 › 层1 › 层2 › 当前`，点击任意祖先节点瞬间回溯；在历史节点改选其他泡泡会创建**新分叉**而非覆盖旧分支。
   * **5 个许愿泡泡**：全部使用普通用户可理解的体验语言（屏蔽数据库/缓存/架构重构等底层实现术语）；支持 `A–E` 键盘快捷键。
   * **节点操作**：
     * **单点继续生长**：生成下一层 5 个更具体的泡泡。
     * **多选合并**：勾选 ≥2 个泡泡，合并方向后共同生长下一层。
     * **换一批**：保留当前父节点，避开已展示和已排除项重新生成 5 个。
     * **自由补充**：随时输入一句话揉进下一层生成。
     * **★ 收藏**：保留单个节点或路径到愿望库。
     * **🚫 排除**：划掉该方向并写入负面记忆（可选填原因），后续同作用域生成强约束避开。

4. **收敛与落地出口**
   * 探索到第 3–4 层（或随时点击「收敛成愿望」）生成结构化的**「你的愿望」卡片**，支持手动微调：
     * 原始愿望与体验描述 / 核心范围 / **明确排除项** / 建议验收标准。
   * 三个出口按钮：
     1. **✨ 立即实现**：自动创建临时项目群（主 PA 为管理员，继承绑定的工作目录）→ 调用 `goalDraft` 写入完整愿望规格与排除约束 → 唤醒主 PA 组织执行 → 自动跳入该群。
     2. **🧪 先做个原型（Canvas）**：向主 PA 派发原型任务，生成独立可交互 HTML 并用现有 `open_canvas` 侧栏预览。
     3. **★ 保存愿望**：留存在愿望库待后续探索或实施。

### 3.2 可能的实现方案

#### 存储结构（`<home>/envisager/`）
* `config.json`：`{ modelRef?: string }`（独立模型配置）。
* `index.json`：树摘要列表、收藏愿望索引、已落地映射 `{ treeId, roomId, goalId }`。
* `trees/<treeId>.json`：DAG 节点图结构，天然支持回溯、分叉与多选合并：
  ```json
  {
    "id": "wish-xxx",
    "mode": "project | complaint | goal | blank | explore",
    "scope": { "projectId": "...", "folder": "/path", "botId": "...", "roomId": "..." },
    "rootId": "n0",
    "activeNodeId": "n3",
    "nodes": {
      "n1": {
        "id": "n1",
        "parentIds": ["n0"],
        "depth": 1,
        "title": "改善首次上手体验",
        "summary": "...",
        "rationale": "...",
        "status": "active | excluded | saved | implemented",
        "rerollHistory": ["..."]
      }
    }
  }
  ```
* `exclusions.json`：`[{ id, scopeKey, label, reason?, treeId?, createdAt }]`（按 `global` 和目录/项目分桶，后续阶段三直接接入 Living Wiki）。

#### 服务端模块与路由
* 新增 `ds-bot/src/host/envisager.js`（辅助拆出 `envisager-context.js` 与 `envisager-prompt.js`）：
  * **上下文采集器**：只读扫描绑定目录（2 层目录树、`README*` / `AGENTS.md`、最近 15 条 `git log --oneline`），读取 `memory.js` 摘要，强制注入同作用域 `exclusions` 与当前树已看过/已排除节点，总上下文严格截断在固定字符预算内。
  * **辅助模型调用**：复用 `models.js` / `learning.js` 的 `assembleLlmStream` 独立请求链路（不走主 PA 的 DSH Session，不污染聊天记录），解析严格 JSON（5 个正交泡泡），格式异常自动重试一次。
  * **路由注册**：通过 `registerChannelRoutes` 挂载 `envisager` 域：
    * `envisager-state` / `envisager-config`（读取列表、愿望库、负面排除与独立模型设置）
    * `envisager-tree`（读取单棵树详情）
    * `envisager-start` / `envisager-grow` / `envisager-reroll`
    * `envisager-exclude` / `envisager-unexclude` / `envisager-save` / `envisager-delete`
    * `envisager-synthesize`（收敛生成可编辑愿望规格卡）
    * `envisager-dispatch`（`mode: 'goal'` 调用 `rt.createRoom` + `rt.goalDraft`；`mode: 'prototype'` 派发 Canvas 原型生成）
  * 同步登记到 `ds-bot/src/shared/remote-endpoints.js` 与 `browser-endpoints.js`。

#### 前端实现（Web 端）
* 新增 `ds-bot/src/client/envisager.js`：
  * 挂载方式完全对齐 `InboxPane`：在 `overlays.js` 的 `coversConversation` 中纳入 `ui.envisager === true`，在 `sidebar.js` 顶部添加入口按钮，在 `team-core` 补 `openEnvisager / closeEnvisager`。
  * 全部使用 `ui/index.js` 规范组件（`DeepView` 渲染愿望规格卡、`Segmented` 切模式与标签、`SelectMenu` 选独立模型与上下文、`Dialog` 确认删除等）。

---

## 四、模块二：临时工完整闭环（Ephemeral Agents）—— 第二阶段

紧接已完成的基础回收站（[bot-retention.js](file:///opt/stacks/ds-bot/repo/ds-bot/src/host/bot-retention.js)），把临时工升级为「按任务生灭、铁打知识流水人」。

### 4.1 功能设计

1. **任务级招募契约**：主 PA 招募临时 Bot 时可声明任务绑定关系（所属项目群、Goal ID、角色、工作分支/目录、预算上限、`recycleOnComplete: true`）。
2. **执行与验收隔离**：明确区分执行工与验收工（验收工不改实现代码，只跑测试/核对产物与边界条件）。
3. **工作区隔离（可选）**：对并行改代码的临时执行工，支持自动从项目仓库创建独立 `git worktree` 和临时分支，验收通过后再由主分支合并并清理 worktree。
4. **结项自动化流水线**：当项目群 `group_goal` 进入 `completed`（或用户点「结项收工」）：
   * 自动触发一次结项提炼：总结成果与变更 → 写回项目 Wiki / 团队记忆；有价值的排坑流程沉淀为 Skill；失败尝试写入负面记忆。
   * 对该 Goal 专属、且无其他活跃任务的临时工，**跳过 72 小时等待直接触发 `recycleBot`** 进入 30 天可恢复回收站。
   * 临时项目群自动归入「已归档项目群」折叠区，保留完整记录与验收证据可回查。
5. **侧边栏视觉瘦身**：日常侧栏突出主 PA 与活跃项目群；临时工默认折叠在独立抽屉（或在项目群详情中查看进度与 Token 消耗）。

### 4.2 可能的实现方案

* **状态扩展**：
  * `bot.ephemeral`: `{ roomId, goalId, role, recycleOnComplete, worktreePath?, budgetTokens? }`（在 `roster.js` 的 `createBot` 允许 Main Bot 传入，旧数据无此字段完全兼容）。
  * `room.ephemeral` / `room.archivedAt`: 标记临时项目群及归档状态，支持一键归档与取消归档。
* **结项钩子**：
  * 在 `goals.js` 的 `complete` 路径抛出内部事件（或调用 `rt.onGoalCompleted?.(room, goal)`），由新增模块 `ds-bot/src/host/ephemeral-lifecycle.js` 监听并异步执行「提炼沉淀 → 清理 worktree → 批量调用 `rt.recycleBot` → 标记群归档 → 向 Inbox/主 PA 写入结项简报」。
* **安全护栏**：
  * 复用 `bot-retention.js` 现有保护逻辑：如果该临时工仍参与其他未结束的 Goal、审批、协调任务或定时任务，自动跳过即时回收，退回 72 小时常规回收机制。
  * worktree 清理前检查是否存在未提交改动，有未提交改动时保留目录并在简报里提示。

---

## 五、模块三：项目上下文 + Living Wiki + 负面记忆 —— 第三阶段

把目前分散在单个 Bot 身上的记忆，升级为**以「人 + 项目」为中心、不随临时工销毁而流失**的长期知识系统。

### 5.1 功能设计

1. **显式「项目（Project）」对象**
   * 每个项目包含：`id`、`name`、`rootDir`、一句话愿景、默认三档审批策略、巡检配置。
   * 串联 Envisager、愿望库、临时项目群、Living Wiki 和定时巡检——所有模块统一按 `projectId` 绑定上下文。
2. **四维 Living Wiki（纯 Markdown，模型无关）**
   * **Personal Memory**：你的工作习惯、审美偏好、技术栈偏好、红线约束。
   * **Project Memory**：项目愿景、架构概览、数据结构、构建测试命令、已知问题。
   * **Decision Memory**：历史重要决策、原因、放弃的备选方案。
   * **Procedural Memory**：直接复用 DS-Bot 现有共享 Skill 目录，沉淀验证过的复杂排坑方法。
3. **负面记忆（Negative Memory）一等公民化**
   * 汇总三大来源：Envisager 点 `🚫 排除` 的方向、`learning.js` 被拒绝的提案、临时工实践证伪的坑/库/方案。
   * 按 `global` + `projectId` 分层管理，允许随时查看、编辑与解除。
4. **自动注入与受控写入**
   * 主 PA、Envisager、临时工启动时按项目自动注入精简 Wiki 索引 + 负面记忆硬约束（带 Token 预算上限，避免破坏前缀缓存）。
   * 事实类增量更新自动写入并保留 `journal` 历史可回滚；修改项目愿景或推翻历史决策的变更进 Inbox 审批。
5. **Web 端 Wiki 面板**
   * 提供项目与 Wiki 浏览/搜索/编辑视图（复用现有 Markdown 渲染与记忆面板交互模式）。

### 5.2 可能的实现方案

* **目录组织（两种方案可选，默认推荐方案 A）**：
  * **方案 A（推荐 · 集中托管）**：统一存于 `<home>/projects/index.json` 与 `<home>/wiki/{personal, projects/<id>, negative}/`，完全不污染用户代码仓库的 Git 工作树；同时只读引用仓库内已有 `README.md` / `AGENTS.md`。
  * **方案 B（随仓托管）**：项目 Wiki 存在仓库内 `.corvelle/wiki/`，便于随 Git 跨机器同步，但会对代码库产生额外提交。
* **模块与复用**：
  * 新增 `ds-bot/src/host/projects.js` 与 `ds-bot/src/host/wiki.js`。
  * 复用 `memory.js` 的 Markdown 条目解析、`journal.jsonl` 变更追踪和 `memory-search.js` 关键词召回，避免重复造搜索引擎。
  * 在 `prompt.js` 的系统上下文拼装阶段增加一个轻量的项目 Wiki + 负面记忆块（按会话冻结一次以保持 LLM Prompt Prefix Cache 命中）。
  * 阶段一的 `<home>/envisager/exclusions.json` 在本阶段平滑升格/链接为 `wiki/negative/` 的一部分，数据无缝衔接。

---

## 六、模块四：主动感知 + Inbox 节制推送 + 资源池与自维护 —— 第四阶段

让 PA 在你关掉浏览器后能在授权边界内持续运转，同时保证**克制、可审计、可控成本**。

### 6.1 功能设计

1. **主动感知系统**
   * **项目定期体检**：按项目勾选开启巡检维度（潜在 Bug / 测试状态 / 文档与代码一致性 / 依赖更新 / 长期半成品 / 目标偏离）。**静默优先**：没发现真问题直接结束不发消息；有价值发现才生成摘要卡片进入 Inbox `suggest`。
   * **局外人模式（Outsider Review）**：支持手动或发版后触发——创建一个**刻意屏蔽项目历史与 Wiki 的白纸临时 Bot**，只给角色人设（如“首次接触的新用户”/“资深挑剔老用户”）和可访问入口，借助 `Bot Browser` 或实操体验后输出困惑清单，主 PA 汇总去重为“待验证假设”。
   * **主动机会发现**：巡检发现现有模块可组合出新价值时，在 Inbox `suggest` 给出提案卡片，支持一键操作：`去 Envisager 展开` / `先做原型` / `以后再说` / `🚫 不感兴趣（记入负面记忆）`。

2. **Inbox 升级与通知节制引擎**
   * 复用 [inbox.js](file:///opt/stacks/ds-bot/repo/ds-bot/src/host/inbox.js) 的 `decide / fix / suggest` 体系，增加 **5 档全局通知模式**（可配勿扰时段）：
     * `安静`（仅高风险审批与严重异常）
     * `日常`（高风险即时提醒 + 每日早晚合并简报）
     * `积极`（主动建议与发现也可即时提醒）
     * `自主工作`（中低风险尽量自己闭环，早晚汇总成果与待决策清单）
     * `请勿打扰`（暂存全部非紧急推送，退出时段统一汇总）
   * **按项目三档授权**：
     * 低风险（只读分析、测试、文档、沙盒原型）→ 自动执行；
     * 中风险（开发分支改代码、加依赖、构建预览）→ 按项目授权自动执行并汇总；
     * 高风险（合并主分支/发布、生产数据变更、对外发消息、付费）→ 强制进 Inbox `decide` 审批。
   * **异步决策收口**：临时工禁止直接单独骚扰用户，所有 A/B 对比、进度与阻塞统一经由主 PA / Inbox 汇总。

3. **多模型分工与「有空再做」任务池**
   * **按角色模型路由表**：在 Settings 配置不同角色首选模型（构思、长程编码、审查验收、轻量巡检），招募临时工时自动匹配。
   * **「有空再做」闲置任务池**：独立于常规任务的低优先级队列（补单测、清理废弃代码、刷新 Wiki、跑探索性原型、跟进上游变动）。结合 `usage.js` 统计与用户设定的每日/每周预算红线及空闲时段（如夜间）自动调度，触及余量保护线自动暂停。

4. **半月一次的 DS-Bot 上游自维护**
   * 依据 [CUSTOMIZATION.md](file:///opt/stacks/ds-bot/repo/CUSTOMIZATION.md) 的检查清单，每 15 天自动（或手动）拉起维护小队：
     1. 拉取上游新提交，读取真实代码 Diff 与 PR；
     2. 逐项评估与本地魔改模块的兼容/冲突情况；
     3. 在独立维护分支上合并/重实现适用更新，跑通 `npm test`、`lint`、`build` 全套回归检查；
     4. **绝不自动替换线上运行镜像**，只向 Inbox 发送「半月维护报告 + 改动摘要 + 测试结果 + 是否体验/上线」待决策卡。

### 6.2 可能的实现方案

* **巡检与局外人引擎**：新增 `ds-bot/src/host/proactive.js`，基于 `schedules.js` / `script-schedules.js` 触发只读临时工；通过 `inbox.js` 现有的自定义 source 机制（`sources` Set）注册巡检/机会/维护报告条目，无需重写 Inbox 前端渲染主链路。
* **局外人上下文隔离**：创建临时体验 Bot 时显式设置 `ephemeral.outsider = true`，在 `prompt.js` 和 `memory.js` 注入阶段跳过项目 Wiki、历史决策与团队共享记忆，仅保留本次体验人设与目标入口。
* **通知节制层**：新增 `ds-bot/src/host/notification-policy.js`，统一拦截汇总发往 Web 通知、Mobile 推送和 IM 桥接的消息，维护 `digestQueue` 定时合并发送早晚简报。
* **资源池调度**：新增 `ds-bot/src/host/idle-pool.js`，读取 `usage.js` 的 SQLite 窗口消耗，结合 `config.json` 的角色路由表、预算红线与时间窗决定是否拉起队列中的下一项低优任务（不强依赖不可靠的外部套餐余额接口）。
* **自维护工作流**：封装为受限脚本 + 独立维护 Skill，固定操作隔离 git worktree，输出结构化 Markdown 报告与产物路径进 Inbox。

---

## 七、分阶段实施路线与验收门禁

### 7.1 推荐开发顺序

| 阶段 | 核心交付 | 完成标志（可独立投入日常使用） |
|---|---|---|
| **阶段 1 · Envisager v1** | 独立模块、独立模型、5 模式树状探索、愿望库、负面排除、一键转临时项目群+`group_goal` & Canvas 原型 | 在 Docker Web 端零输入点选 3–4 层生成清晰愿望，排除项自动落入新项目群的 `goal.constraints` |
| **阶段 2 · 临时工闭环** | 招募契约、worktree 隔离、Goal 结项自动提炼+即时回收、临时工与已归档群侧栏折叠 | 跑完一个愿望 Goal 后，经验自动沉淀、临时工自动进回收站、侧栏保持清爽 |
| **阶段 3 · 项目与 Living Wiki** | 显式项目表、四维 Markdown Wiki、统一负面记忆、按项目注入与 Web Wiki 视图 | Envisager 与临时工按项目共享同一份 Wiki 和负面约束，不再重复提否决过的点子 |
| **阶段 4 · 主动巡检与自维护** | 定时静默体检、局外人体验、Inbox 5 档节制+早晚报、三档授权、角色路由与闲置池、半月自维护 | 夜间自动完成低风险巡检/闲置任务，早起在 Inbox 收到一条清晰汇总与待决事项 |

### 7.2 每阶段统一验证门禁

```sh
cd ds-bot
npm test
npm run lint
npm run build
node scripts/build-client.mjs --check
node scripts/build-link.mjs --check
```

以及 Docker 端验证：重建镜像并刷新数据卷内 `node_modules/ds-bot` 后，在浏览器端实测核心交互链路，并同步更新 [CUSTOMIZATION.md](file:///opt/stacks/ds-bot/repo/CUSTOMIZATION.md)。

---

## 八、进入后续阶段前待确认的 3 个偏好

* **阶段 2（侧栏展示）**：临时工默认折叠隐藏、结项项目群自动入「已归档」折叠区，是否符合习惯？
* **阶段 3（Wiki 存放路径）**：默认选 **方案 A（统一存 `<home>/wiki/`，不污染代码仓库）** 还是 **方案 B（放项目仓库内 `.corvelle/wiki/`）**？
* **阶段 4（离线触达渠道）**：早晚简报与高风险审批以 **Web 端 Inbox** 为主，还是后续同步接入某个 **IM 通道**（Telegram / 微信 / 飞书等）？
