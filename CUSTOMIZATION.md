# 本地魔改说明

本仓库包含针对自有部署的本地改动，不完全等同于上游 DS Bot。**每次从上游同步代码后，必须检查并可能重新适配这里的改动**，否则升级会覆盖或破坏登录、Bot 保留策略等功能。

## 当前本地改动

### 1. 自建账号登录（替换 DSH 自带登录）

- 入口模块：`ds-bot/src/host/account-auth.js`
- 注册位置：`ds-bot/index.js` 的 `MODULES` 列表（`accountAuth`）
- 测试：`ds-bot/test/account-auth.test.js`
- 环境变量示例：`docker/.env.example`
- 行为：
  - 浏览器访问站点时不再使用 `dsh web` 每次启动生成的 `?token=...` 登录，也不再接受 DSH 自带签名的浏览器 Cookie。
  - 未登录访问页面会跳转到 `/login`，使用环境变量中配置的账号密码登录；登录成功后颁发 HttpOnly 的 `ds_bot_session` 会话 Cookie。
  - 提供 `/logout` 清除会话。
  - 保留 DSH 原有的 Host/Origin 信任校验（不受信任的 Host 仍返回 403），但会拒绝旧的 `/connect?token=...` 流程。
  - 启动日志中的 `dsh web:` URL 不再带 `?token=...`。
  - 如果没有配置任何账号环境变量，会自动保持 DSH 自带登录不生效，并在日志里提示，避免把自己锁在门外。
  - 密码只从环境变量读取，不写入代码、配置文件或日志。

#### 登录环境变量

| 变量 | 说明 |
|---|---|
| `DS_BOT_AUTH_PASSWORD` | 单账号密码；设置后启用自建登录。未设置 `DS_BOT_AUTH_USERNAME` 时用户名为 `admin` |
| `DS_BOT_AUTH_USERNAME` | 单账号用户名，默认 `admin` |
| `DS_BOT_AUTH_ACCOUNTS` | 多账号，优先于单账号配置。支持 JSON 对象 `{"alice":"pass","bob":"pass2"}`，也支持 `alice:pass,bob:pass2`（逗号或换行分隔）。支持特殊字符时建议用 JSON |
| `DS_BOT_AUTH_SECRET` | 可选，会话 Cookie 的 HMAC 签名密钥。不设置时每次重启随机生成，重启后需要重新登录 |
| `DS_BOT_AUTH_SESSION_DAYS` | 可选，会话有效期天数，默认 30，最大 365 |

`docker/.env`（或根目录部署使用的 env 文件）里至少要配置 `DS_BOT_AUTH_PASSWORD` 或 `DS_BOT_AUTH_ACCOUNTS`，否则仍然是 DSH 自带 token 登录。配置后请**重新构建并重启容器**：

```sh
docker compose build
docker compose up -d
```

如果前面还有 Caddy 的 `basic_auth`，自建登录生效后可以按需移除那一层，避免浏览器连续弹两次登录；保留也可以作为额外保护。

#### 已存在数据卷时刷新 profile 里的插件

上游 Docker 镜像重建后不会自动升级 `/data/profiles/web` 里已经安装的插件（见 `docker/README.md` 的 Updating 一节）。如果沿用已有的 `DATA_DIR`，只 `docker compose build && up -d` 仍会运行旧版 `ds-bot`，表现为启动日志里还有 `?token=`、`/login` 返回 404。需要把新镜像里的插件同步到现有 profile（保留数据，只更新 `node_modules/ds-bot`）：

```sh
cd docker
docker compose stop
docker run --rm --entrypoint sh \
  -v "$PWD/data":/data \
  ds-bot:local -c 'cp -a /opt/dsh-template/profiles/web/node_modules/ds-bot/. /data/profiles/web/node_modules/ds-bot/ && chown -R 1000:1000 /data/profiles/web/node_modules/ds-bot'
docker compose up -d
```

其中 `1000:1000` 换成实际的 `PUID:PGID`。如果希望不用手动操作，也可以在本仓库自行修改 `docker/entrypoint.sh`，在每次启动时检查镜像版 `ds-bot` 与 profile 内是否一致并同步；这同样属于本地魔改，需要写入下面“以后更新上游时必须做的事”。

### 2. 持久 Bot 与回收站

- 唯一持久 Bot 由 `state.persistentBotId` 标识，与 Main Bot 角色相互独立，可以在 Settings → Bots → Retention 中切换。旧数据迁移时默认选择首个 Main Bot；没有 Main Bot 时选择最早创建的 Bot。
- 非持久、非 Private 的 Bot 在 72 小时没有任何私聊、群聊或 Bot 间会话活动后，会进入回收站。有进行中的任务、审批、群目标或协调调用时暂不回收；没有可接替的公开 Bot 时，最后一个 Main Bot 也暂不回收。
- `autoRecycle: false` 只豁免自动回收，仍可手动回收。Private Bot 不自动也不手动回收。持久 Bot 不能回收或永久删除，必须先把持久标记转移给另一个 Bot。
- 手动回收和回收站内的永久删除都沿用“4 秒内再次点击确认”的交互，双击不会直接触发危险操作。
- 回收会保留会话、记忆和群成员关系，默认 30 天内可以恢复。启动 30 秒后以及之后每小时执行清理，过期条目通过现有 `deleteBot` 路径永久删除；只读主机跳过清理。
- 新增状态字段：`persistentBotId`、`recycleBin`、Bot 的 `lastActivityAt` 和 `autoRecycle`。旧存档会自动迁移。

#### 保留期环境变量

| 变量 | 说明 |
|---|---|
| `DS_BOT_RECYCLE_DAYS` | 自动回收前允许的空闲天数，默认 `3` |
| `DS_BOT_RECYCLE_PURGE_DAYS` | 回收后允许恢复的天数，默认 `30` |

两个值都接受 `0`–`3650` 的数值，非法值回退到默认值。`0` 没有宽限期，因此生产环境通常应保留正数。示例见 `docker/.env.example`；修改后需重启容器。

### 3. Docker 部署覆盖与中转模型原生多模态

- 部署覆盖：`docker/compose.override.yml`（已纳入仓库）给 `ds-bot` 设置最多 2 核 CPU，并把 UI 端口只绑定到 `127.0.0.1:${DSH_PORT:-3080}:3080`，由宿主机 Caddy 反向代理提供 HTTPS。Compose 会自动加载这个文件；如果上游以后也新增同名文件，需要把两边的内容合并而不是直接覆盖。
- 自定义模型中转：`docker/data/cordis.patch.yml` 是运行时 `DATA_DIR` 下的 DSH home 级 patch（不在 Git 中），声明 OpenAI 兼容中转 `AMR Link`（`llm-pi-ai` / `providers.relay`）和默认模型 `agent-default-model`。密钥只从环境变量 `RELAY_API_KEY` 读取，不写入该文件。
- 多模态：中转模型 `deepseek-v4.1-flash-eco-1214` 的 `input` 设为 `[text, image]`，让 DSH 和 DS Bot 把它视为原生支持图片输入的模型。**不要改回 `[text]`**，否则上传图片会被当作模型不支持，转而只能依赖 DeepSeek 官方 OCR 服务；已实测该中转接受 `image_url` 数据并返回 `HTTP 200`。DeepSeek 服务里的图片/文档 OCR 仍保持可选，不要求开启。
- 重建镜像不会覆盖已有的 `docker/data`；如果重建或迁移 `DATA_DIR`，需要保留或重新放入 `cordis.patch.yml`，并重启容器让 patch 生效。

#### 已纳入 Git 的最近本地修改

- `8726954 Add local account login and deployment overrides`：自建账号登录、`docker/compose.override.yml` 和部署环境变量示例。
- `d10d9ab Add persistent Bot retention and recycle bin`：持久 Bot 与回收站（含桌面端 Settings 接线）。
- 本次补记：`docker/data/cordis.patch.yml` 的中转模型改为 `[text, image]` 原生多模态配置。

### 4. Envisager（许愿树）v1

- 独立选配的需求探索模块：侧边栏 `EnvisagerEntry`（`InboxEntry` 旁）进入全主区 `EnvisagerPane`，不强制在对话前许愿，也不会在普通聊天中主动插入许愿推荐卡片。
- 独立模型配置：顶栏提供独立模型选择器，持久化于 `<home>/envisager/config.json`（与主 Bot 模型解耦，自动跳过本地 Agent CLI 路由）。
- 数据存储：完全独立于 `state.json`，保存在 `<home>/envisager/`（`config.json`、`index.json`、`exclusions.json`、`trees/<treeId>.json`），随 Docker `/data` 卷持久化。
- 核心模块：
  - `ds-bot/src/host/envisager-context.js`（只读项目上下文采集，严格屏蔽隐私 Bot）
  - `ds-bot/src/host/envisager-prompt.js`（5 模式提示词、JSON 解析校验与派发格式器）
  - `ds-bot/src/host/envisager.js`（DAG 许愿树存储、独立 `rt.assembleLlm` 调用、负面记忆管理、落地派发）
  - `ds-bot/src/client/envisager-entry.js`（侧边栏轻量入口）
  - `ds-bot/src/client/envisager.js`（Web 端许愿工作台、愿望库与排除规则页）
- 落地出口：
  - `goal`（立即实现）：自动创建临时项目群（主 PA 任管理员；若团队仅剩 1 名非隐私 Bot 则自动招募一名可回收的临时执行 Bot），挂载工作目录，调用 `rt.goalDraft` 写入不超过 1950 字符的愿望规格与全部明确排除约束。
  - `prototype`（先做原型）：调用 `rt.sendUser` 向目标 Bot（或主 PA）派发独立 HTML 原型指令并用 `open_canvas` 预览。
- 路由：通过 `registerChannelRoutes('envisager', envisagerRoutes(rt))` 注册 13 个 `envisager-*` 端点，同步分类于 `ds-bot/src/shared/remote-endpoints.js` 与 `ds-bot/src/shared/browser-endpoints.js`。
- 桌面端同步：`ds-bot/src/client/inbox.js` 复用既有跨包白名单重导出 `EnvisagerPane` / `ENVISAGER_CSS`，`app/ui/src/overlays-lazy.js` 以 `lazyOverlay` 按需加载并动态安装 `ENVISAGER_CSS`（未扩充 `cross-package-boundary` 白名单）。
- 测试：`ds-bot/test/envisager.test.js`。

### 5. 临时工完整闭环（Ephemeral Agents）

- 任务级临时契约：`bot.ephemeral`（`{ roomId, goalId, role, createdFor, recycleOnComplete, worktreePath, worktreeBranch, worktreeBaseDir }`）与 `room.ephemeral`（`{ source, treeId, archiveOnComplete }`）以及 `room.archivedAt`。将临时 Bot 设为持久 Bot 时自动清除 `ephemeral`。
- 隔离 Git Worktree：`ds-bot/src/host/ephemeral-worktree.js` 支持为并行修改代码的临时工在 `<home>/worktrees/` 创建独立分支 `ephemeral/<slug>-<id>`；清理时仅移除干净工作区，保留有未提交改动的工作区并采用安全 `git branch -d`。
- 结项自动流水线：`ds-bot/src/host/ephemeral-lifecycle.js` 监听 `goals.js` 的 `action === 'complete'`（仅对临时项目群或绑定了临时工的群生效），自动执行：① 辅助模型提炼经验写入 `<home>/ephemeral/lessons.md` 并将失败尝试送入 Envisager 负面排除库；② 清理干净 worktree 并立即调用 `rt.recycleBot` 回收专属临时工（遇瞬时 `busy` 重试，遇其它保护原因则降级留给 72h 回收）；③ 归档临时项目群并写入 `<home>/ephemeral/reports/` 结项报告。
- 工具与派发联动：`create_bot` 新增 `ephemeral`、`ephemeral_room`、`ephemeral_role`、`recycle_on_complete`、`isolated_worktree` 参数；Envisager `goal` 派发创建的临时项目群与自动招募助手自动附带临时契约。
- 路由：`registerChannelRoutes('ephemeral', ephemeralRoutes(rt))` 注册 `ephemeral-wrap-up`、`ephemeral-archive-room`、`ephemeral-reports`，并同步加入 `remote-endpoints.js` 与 `browser-endpoints.js`。
- 前端瘦身：`sidebar.js` 将非主、非持久的临时工收进默认折叠的「临时工」抽屉，将已归档群收进默认折叠的「已归档群聊」抽屉；`context-menu.js` 群聊右键新增「结项并归档」「归档群聊」「取消归档」。
- 测试：`ds-bot/test/ephemeral-lifecycle.test.js`。

### 6. 项目上下文 + Living Wiki + 统一负面记忆

- **项目与 DSH 工作区统一**：项目列表以 DeepSeek Harness 的 `ctx.workspaceRegistry`（`/data/storages/workspace.json`）为唯一事实源，项目的 `id` / `name` / `rootDir` / 时间直接取 workspace 的 `id` / `title` / `path` / 时间；DS Bot 仅在 `<home>/projects/index.json`（`version: 2`）保存 `vision` 与 `riskPolicy` sidecar 元数据。DSH 侧新增、重命名、删除工作区会自动反映到 Bot 项目列表；在 Living Wiki 中新增/重命名/删除项目也会同步注册/更新/删除 DSH workspace（删除只移除注册，保留文件夹、会话与 Wiki）。团队默认工作区（`state.workspaceId`）在 Bot 项目列表中隐藏。`projectUpdate` 不允许修改文件夹路径（DSH workspace path 不可变），编辑时路径输入框只读。旧版 `proj-*` 项目记录会在启动时按目录映射到 workspace id，并迁移 Wiki 目录、journal、proposals、negative、proactive、envisager 里的项目引用。
- **零仓库污染**：所有项目元数据与 Wiki Markdown 文件集中保存在 `<home>/projects/` 与 `<home>/wiki/`（随 Docker `/data` 持久化），绝不在任何用户代码仓库内创建文件。
- 核心模块：
  - `ds-bot/src/host/projects.js`（基于 `rt.ctx.workspaceRegistry` 的 CRUD、sidecar 元数据、旧项目迁移、`projectForWorkDir` 最长前缀匹配、`projectForSession` 严格排除隐私 Bot、`projectsReady` 迁移就绪钩子）
  - `ds-bot/src/host/wiki.js`（`personal.md`、项目四维文档 `vision`/`architecture`/`decisions`/`known-issues`、统一 `negative.json` 自动幂等迁移旧 `<home>/envisager/exclusions.json`、`proposals.json` 待审提案、`journal.jsonl` 历史与一键回滚，以及同步按会话冻结的 `wikiPromptBlock`；项目 ID 同时接受 DSH workspace UUID 与旧 `proj-*`）
  - `ds-bot/src/client/wiki-entry.js` & `ds-bot/src/client/wiki.js`（侧栏独立入口与「项目 / 知识库 / 排除项 / 待审提案」四页工作台；项目页文案说明与 DSH 双向同步，编辑时文件夹路径只读）
- 三端联动：
  - `prompt.js` 在非隐私 Bot 的 `identityFor` 末尾注入按会话冻结的 `<living_wiki>` 块（≤ 3,500 chars，保持前缀缓存稳定）；
  - `envisager` 增加 `project:<id>` 上下文选项，读写统一负面记忆并自动读取项目 Wiki；`wiki.js` / `envisager-context.js` 同时只读适配项目自带的 OpenWiki 文档（见第 11 节）；
  - `ephemeral-lifecycle.js` 结项提炼时把经验追加写入项目 `architecture.md`、把关键决策提交 `decisions.md` 待审提案、把失败尝试写入统一负面记忆。
- 路由：`registerChannelRoutes('projects', ...)` 与 `registerChannelRoutes('wiki', ...)` 共 14 个端点，同步加入 `remote-endpoints.js` 与 `browser-endpoints.js`；桌面端经 `inbox.js` 重导出并由 `overlays-lazy.js` 按需懒加载（未扩充跨包白名单）。
- 测试：`ds-bot/test/wiki-projects.test.js`。

### 7. 主动感知、节制推送、角色路由、闲置池与半月自维护（仅 Web 端）

- 数据目录：全部保存于 `<home>/proactive/`（`config.json`、`findings.json`、`idle-pool.json`），不修改 `state.json` 或代码仓库，暂不接入 IM。
- 核心模块：
  - `ds-bot/src/host/proactive-policy.js`（5 档通知节制 `quiet / daily / active / autonomous / dnd`、跨午夜免打扰判定、`idlePool` 时段与每日 Token 红线闸门、角色模型路由）
  - `ds-bot/src/host/proactive.js`（静默优先项目体检、零历史局外人体验、每日简报汇总、闲置任务池、只读半月上游维护报告，并经 `rt.addInboxSource` 动态受节制策略过滤注入 Inbox）
  - `ds-bot/src/client/proactive-entry.js` & `ds-bot/src/client/proactive.js`（侧栏独立入口与「动态 / 体检与体验 / 闲置池 / 策略与模型」四页工作台）
- 联动改动：
  - `roster.js` / `wiki.js` / `tools.js`：支持 `ephemeral.outsider`（`wikiPromptBlock` 对局外人临时工严格返回空字符串）及 `create_bot` 自动读取 `rt.modelForRole(ephemeral_role)`；
  - `envisager.js` 支持 `initialTreeId` 从主动发现卡片一键跳转到新建许愿树；
  - `host/inbox.js` 允许全局无 `botId`/`roomId` 的 `proactive` 条目受节制策略过滤注入 Inbox，`shared/inbox-text.js` 添加 `Proactive` 标签，`client/inbox.js` 为 `proactive` 提供「打开主动巡检」直达按钮且不重复显示「在聊天中打开」；并重导出 `ProactivePane` / `PROACTIVE_CSS` 供桌面端 `overlays-lazy.js` 按需懒加载（零跨包白名单扩充）；
  - `sidebar.js` 保持 `.bt-side-top` 与上游一致，在展开侧栏顶栏下方新增紧凑三格 `.bt-pa-bar`（许愿 / 知识库 / 主动巡检），防止 280px 默认侧栏溢出；窄轨模式保持图标入口；
  - `proactive.js` 修正 `todayTokensUsed()` 异步调用 `rt.usageDayRows('YYYY-MM-DD')` 并累计 `input / output / cacheRead / cacheWrite`，定期定时器同步调度已启用的 `inspectionsByProject`，`proactive-finding-act` 透传界面语言，策略数值与自维护 `repoDir` 改为失焦/点击保存，并提供按项目自动体检开关；
  - `ephemeral-lifecycle.js` 结项提炼补入 `goal.evidence`；
  - 全链路端到端集成测试：`ds-bot/test/corvelle-e2e.test.js`。
- 路由：`registerChannelRoutes('proactive', proactiveRoutes(rt))` 共 12 个端点，同步加入 `remote-endpoints.js` 与 `browser-endpoints.js`。
- 测试：`ds-bot/test/proactive.test.js`、`ds-bot/test/corvelle-e2e.test.js`。

### 8. 本地定制模块通用加固（本轮优化）

在不改动上游共享文件的前提下，对上述本地模块做了一轮通用整理与并发加固：

- 新增 `ds-bot/src/host/local-store.js`：统一提供 `isPrivateBot`、`clipText`、原子写入（`writeTextAtomic` / `writeJsonAtomic`）、串行写队列（`createWriteQueue`）、JSON 对象解析（`parseJsonObject`）与有界前缀读取（`readTextPrefix`）。`projects.js`、`wiki.js`、`proactive.js`、`envisager.js`、`ephemeral-lifecycle.js` 已复用这些工具，去掉各自重复实现。
- `proactive.js`：
  - 同一项目并发体检会被拒绝；重复 `checks` 自动去重；定时器 tick 增加单飞保护并按顺序执行维护与到期体检。
  - `proactive-config` 的 `inspectionsByProject` 改为按项目合并（传 `null` 删除、传对象合并字段，不再整表覆盖其它项目），并拒绝 `__proto__` / `constructor` / `prototype` 键；`proactive-policy.js` 同步过滤。
  - 闲置任务执行改为单飞 + 状态领取（先落盘 `running` 与 `startedAt` / `attempts`），超时遗留的 `running` 任务自动回到 `queued` 并标记 `interrupted`；运行中的任务禁止删除；结果写入走统一的 `updateIdleTask` 串行更新，避免并发覆盖。
  - 局外人审阅按需有界读取 README；自维护报告按需有界读取 `CUSTOMIZATION.md`，并增加单飞保护。
  - `proactive-finding-act` 在串行写队列内重新读取并只合并状态字段，避免覆盖并发变更。
- `wiki.js`：文档写入/追加/回滚/提案审批统一在串行写队列内基于最新内容执行，提案审批幂等（重复审批不会重复追加文档，文档写入失败会回滚提案状态）；`frozenBlocks` 按最近使用淘汰（上限 500）；统一负面记忆写入改用共享原子写入工具。
- `projects.js`：`normalizeDir` 拒绝 NUL 字节和异常长路径；项目注册表改为 DSH `ctx.workspaceRegistry` 单一事实源，保留 sidecar 元数据、团队工作区隐藏与旧 `proj-*` 数据迁移。
- 客户端：`ProactivePane` 修复刷新时闭包状态/默认项目选择问题，补充只读模式下开关/下拉禁用与运行中任务禁止删除；`WikiPane` 搜索增加 250ms 防抖与过期响应丢弃，刷新状态防止旧响应覆盖新响应，并从 `overlays.js` 接收 `roster` 以在只读模式下禁用编辑操作。
- 测试：`ds-bot/test/proactive.test.js` 增加并发体检、配置合并与闲置任务单飞的回归用例。

### 9. 内置 API 与第三方订阅管理（模型中枢 / Provider Hub）

- 目标：把模型 API Key 与第三方订阅（ChatGPT Plan / SpaceXSI Plan 等 OAuth 套餐）从 DSH 官方配置中解耦，由 DS Bot 自己管理；**默认完全空白**，不预置 DeepSeek 或任何 provider/密钥；DeepSeek 只是目录中可选的普通一项（需用户主动添加）。
- 数据存储：
  - 元数据保存在 `<home>/provider-hub.json`（`version: 1`，0600，原子写入，受 team write lease 保护，最多 64 个 provider / 500 个模型）；只存名称、presetId、协议、endpoint、models、计费类型等，**不存 API Key**。
  - API Key 只存 DS Bot 的 secret vault（`secrets.json`），通过 `secret-set` 写入，命名为 `PROVIDER_HUB_<SUFFIX>_KEY`（如 `PROVIDER_HUB_OPENAI_KEY`）；保存、编辑、移除 provider 都不会把真实 key 写入 `provider-hub.json` 或 DSH。
  - 空白状态不创建 `provider-hub.json`、不写任何 secret、不向 DSH 写入任何路由；移除最后一个 provider 会删除 `PROVIDER_HUB_RELAY_KEY` 并关闭本地 relay。
- 核心模块：
  - `ds-bot/src/host/provider-hub.js`：provider CRUD、endpoint/key 校验、secret 同步、模型发现（`ctx.llm.discoverModels`）、连接测试（`probeHttpModel`）、DSH `llm-pi-ai` 路由同步（`settings.mutate` 写入 `hub-<presetId>` / `hub-custom` / `hub-custom-2` 等 profile；无 provider 时清理旧 `hub-*` 路由）。
  - `ds-bot/src/host/provider-hub-relay.js`：只监听 `127.0.0.1:0` 的本地中转；每次启动随机 secret，路径 `/p/<routeId>`；校验 token（Bearer / `x-api-key` / `x-goog-api-key` / `?key=`）、Host、方法、请求体上限与路径穿越；剥离 hop-by-hop、authorization 与 `key`/`api_key`/`access_token` 查询参数；按协议注入上游认证（OpenAI Bearer、Anthropic `x-api-key` + `anthropic-version`、Google `x-goog-api-key`）；拒绝重定向并流式透传 SSE。DSH 只看到本地 relay URL 与一次性 `PROVIDER_HUB_RELAY_KEY`，真实 key 不进入 DSH。
  - `ds-bot/src/host/provider-hub-catalog.js`：从现有 `BUILTIN_PROVIDER_PRESETS` 派生 18 个预设，并补充 10 个核心 API 目录项（OpenAI / Anthropic / Google / DeepSeek / xAI / OpenRouter / Groq / Mistral / Together / Moonshot），包含默认协议、模型上下文与兼容性开关；OAuth 订阅套餐列表（`chatgpt-plan` / `xai-plan`）。
- 路由：`registerChannelRoutes('provider-hub', providerHubRoutes(rt))` 注册 5 个端点：`provider-hub`（只读视图，加入浏览器白名单）、`provider-hub-save`、`provider-hub-remove`、`provider-hub-discover`、`provider-hub-test`；同步加入 `remote-endpoints.js`（写操作仅主机/团队可用）与 `storage-manifest.js`。
- 设置界面：`Settings → Models → API & subscriptions`（页面 id `model-hub`）：
  - 空白态明确说明“尚未配置任何 provider，未预填 DeepSeek”，提供从空白开始与添加 API Key / 订阅账号入口；
  - 目录选择器支持搜索与全部 / API keys / 订阅计划过滤，并提供自定义 endpoint；
  - 编辑页支持名称、endpoint、协议、计费类型（自定义端点）、requireKey、API Key 掩码输入/已保存掩码/移除已保存 key、获取 API Key 链接、测试连接、获取模型列表（discovery）、模型增删、保存/取消与删除确认；
  - OAuth 订阅账号区域复用既有 `ChatGPTSettings` / `XaiPlanSettings` 登录与状态组件；
  - 只读模式下隐藏写操作；所有新增文案已同步 zh / zh-TW（派生）/ ja / ko / es / fr / de。
- 桌面端：`ds-bot/src/client/settings.js` 在 Models 分组首位加入 `model-hub`；`app/ui/src/settings-pages-lazy.js` 懒加载 `ModelHubPage` 并安装 `MODEL_HUB_CSS`，`app/ui/src/settings-entry-lazy.js` 空闲预加载，`app/ui/src/app.js` 加入内置设置页集合；`app/test/cross-package-boundary.test.mjs` 的白名单登记 `ds-bot/src/client/model-hub-page.js`，`app/test/lazy-boundaries-and-styles.test.mjs` 补齐 lazy 导出 stub。
- 测试：`ds-bot/test/provider-hub.test.js`（空白默认、secret 隔离、relay 认证/协议注入/SSE、目录、保存/编辑/删除生命周期）、`ds-bot/test/model-hub-page.test.js`（空白、目录编辑、发现/测试、自定义端点、OAuth 入口与删除确认 UI 流程）。
- 上游风险：依赖 DSH 公开接口 `settings.mutate('llm-pi-ai', ...)`、`credentials.set/delete`、`ctx.llm.discoverModels`、`registerChannelRoutes` 与 `ctx.effect`，未修改 DSH 文件。若上游修改 `llm-pi-ai` provider profile / schema、模型发现 API 或凭证服务，需要更新 `provider-hub.js`，并运行 `ds-bot/test/provider-hub.test.js`、`ds-bot/test/rt-contract.test.js` 与 `app/test/lazy-boundaries-and-styles.test.mjs`。

### 10. browser_exec QuickJS WASM 沙箱（回迁上游 `2f428162e`）

- 来源：上游 `origin/dev` 提交 `2f428162e`（`fix(browser): run browser_exec in QuickJS WASM with shared Node --permission helper`，Refs #4246）。本地基线 `v0.4.15` 的 `browser_exec` 仍使用 `node:vm`；该提交关闭了脚本通过动态 `import()` 逃逸到宿主 V8 realm 的路径。
- 改动：
  - `ds-bot/src/host/browser/script-child.js` 改在 QuickJS WASM 中执行脚本，并补上 `start()` 同步异常快速失败与累计堆内存 OOM 检查。
  - `ds-bot/src/host/browser/script-runner.js` 为子进程启用 Node `--permission` 与只读路径白名单。
  - 新增共享 `ds-bot/src/host/sandbox-permission.js`（含 `windowsHide` 与 `app.asar.unpacked` 路径映射），`ds-bot/src/host/code-mode/sandbox-host.js` 改为复用。
  - `app/electron-builder.yml` 将 sandbox / QuickJS 模块加入 `asarUnpack`。
  - `ds-bot/test/browser-script-runner.test.js` 增加动态 `import()` 错误不泄漏宿主构造器、`start()` 同步抛错快速失败、累计多块分配 OOM 的回归用例。
- 测试：`ds-bot/test/browser-script-runner.test.js`（19/19）、`ds-bot/test/code-mode-sandbox.test.js`（19/19）、`ds-bot/test/browser/*.test.js`（120/120）、`ds-bot/test/install.test.js`（11/11）、`app/test/package.test.mjs`（9/9）均通过；`npm run lint` 0 错误。
- 上游风险：仅使用已在 `ds-bot/package.json` 声明的官方依赖 `quickjs-emscripten-core` / `@jitl/quickjs-ng-wasmfile-release-sync`。后续同步上游若已包含 `2f428162e`，保留该实现即可，不要退回 `node:vm`。

### 11. 新功能自动清理与 OpenWiki 只读适配（本轮优化）

- **自动清理（自动删除）**：新增 `ds-bot/src/host/local-retention.js` 统一读取清理策略、定时执行（启动约 30 秒后执行一次，之后每小时，可由 `config.localSweepMs` / `config.localStartupDelayMs` 调整；只读主机跳过），并注册 `rt.sweepLocalRetention`、`rt.localRetentionPolicy`、`rt.localRetentionStatus`。所有清理都在各自模块已有的串行写队列内执行，不改动 `state.json`，不与上游 Bot 回收站策略冲突。
  - `envisager.js` 新增 `rt.envisagerSweep`：删除超过保留期且未收藏、无收藏节点、未派发（无 `dispatch`）的许愿树，同时移除失效索引项与孤儿 `trees/*.json`；收藏树/节点或已派发树始终保留。
  - `ephemeral-lifecycle.js` 新增 `rt.ephemeralSweepReports`：按 `at` 清理过期结项报告（同步删除报告文件、清理超出 100 上限的条目及过期孤儿报告文件）。报告索引仍由 `ephemeralReports` 读取。
  - `proactive.js` 新增 `rt.proactiveSweep`：清理超过保留期的 findings（按 `updatedAt ?? createdAt`）以及 `done`/`failed` 状态的闲置任务（按 `finishedAt ?? createdAt`）；`queued`/`running` 任务、无日期记录始终保留，删除 findings 后会调用 `rt.inboxChanged()` 刷新 Inbox。
  - `wiki.js` 新增 `rt.wikiSweep`：清理 `journal.jsonl` 中超过保留期的条目（格式损坏的行保留），以及已审批/已拒绝且超过保留期的提案；`pending` 提案始终保留。文档正文本体、负面记忆、Living Wiki 项目文档不会被自动删除。
  - 清理策略环境变量（示例见 `docker/.env.example`）：`DS_BOT_WISH_TREE_DAYS`（默认 30）、`DS_BOT_EPHEMERAL_REPORT_DAYS`（默认 90）、`DS_BOT_PROACTIVE_DAYS`（默认 30）、`DS_BOT_WIKI_JOURNAL_DAYS`（默认 180）。均接受 `0`–`3650`，非法值回退默认值；**这里的 `0` 表示关闭该类自动清理**（不同于回收站 `DS_BOT_RECYCLE_DAYS` 的 0 天宽限期）。也可用 `rt.config` 中的 `localWishTreeDays` / `localEphemeralReportDays` / `localProactiveDays` / `localWikiJournalDays` 覆盖。
  - 模块注册：`ds-bot/index.js` 的 `MODULES` 在 `proactive` 后加入 `localRetention`。

- **OpenWiki 只读适配**：
  - 新增 `ds-bot/src/host/openwiki.js`：以零新增依赖方式只读识别项目自带 OpenWiki 知识库。优先读取项目根目录 `.openwiki.json` 的 `wikiDirectory`（校验为仓库相对安全路径，拒绝绝对路径、`..`、`.git`、控制字符与首尾空白片段；无效时回退默认目录），未配置时使用默认 `openwiki/`；解析 OpenWiki 的 Markdown 页面与 OKF v0.3 frontmatter（`type` / `title` / `description` / `tags` / `status` / `stale_after` / `generated` / `sources`），识别过期页面（`stale_after < now`）、支持 `index.md` / `quickstart.md` / `INSTRUCTIONS.md` 与子目录概念页。**严格只读，绝不向任何项目仓库写入文件**。
  - 接入点：
    - `wiki.js`：`rt.wikiState({ projectId })` 返回 `openwiki` 摘要（目录、页数、过期页数、index/quickstart 节选、页面元数据）；`rt.wikiSearch` 同时返回 `kind: 'openwiki'` 命中（含 `path` / `docKey` / `title` / `line` / `snippet` / `content`）；`wiki-read` 路由新增 `scope: 'openwiki'`（`docKey` 为页面相对路径），经 `rt.wikiReadDoc` 读取单页内容；`wikiPromptBlock` 为项目会话注入最多 650 字符的 OpenWiki 只读摘要（项目文档预算同步让出 650 字符，整块仍受 3,500 字符上限约束，按会话冻结）；`wiki.js` 客户端搜索结果点击 OpenWiki 命中时只显示片段提示，不再把页面路径当作 Living Wiki 文档键打开编辑器。
    - `envisager-context.js`：`collectProjectContext` 对绑定目录/项目根目录自动注入最多 1,500 字符 OpenWiki 摘要（`MAX_TOTAL_CHARS` 由 12,000 调整为 13,500），覆盖 Envisager 生长/收敛与 Proactive 体检/闲置任务的项目上下文。
    - 隐私与临时工隔离保持不变：Private Bot、`ephemeral.outsider` 的 `wikiPromptBlock` 仍返回空字符串；`collectProjectContext` 仍严格排除 Private Bot 作用域。
  - 测试：新增 `ds-bot/test/openwiki-retention.test.js`，覆盖策略解析、OpenWiki 发现/自定义目录/非法路径拒绝/只读不改仓库、Wiki 状态/搜索/读页/提示词/上下文注入，以及四类清理与统一调度。相关原有测试（`wiki-projects`、`envisager`、`proactive`、`ephemeral-lifecycle`、`corvelle-e2e`、`host-cycles`）保持通过。

### 12. 异步 Deep-Dive Harness、内置 OpenWiki 集成与许愿树 ↔ 知识库深度联动

- **轻量异步 Deep-Dive Harness（`ds-bot/src/host/deep-harness.js`）**：
  - 在 `assembleLlmStream` 原生多轮 `tools` 调用之上封装统一的后台工具调用引擎，不污染普通聊天会话，也不引入宿主模块循环依赖；
  - 异步运行轨迹持久化于 `<home>/harness-runs/`（`index.json` + `<runId>.json`），并通过 `publishLocalFeed('harness-run', ...)` 推送实时进度；支持随时取消（`AbortController`）与 `local-retention.js` 过期清理；
  - 内置三套安全工具配置：`project-readonly`（`list_dir` / `glob_files` / `grep_search` / `read_file` / 只读 `git_inspect` / `wiki_search` / `wiki_read` / `openwiki_*` / `envisager_list_wishes`）、`project-verify`（额外提供环境变量脱敏的白名单 `run_readonly_check`）与严格零历史隔离的 `outsider`（仅允许公开入口与文档）；严格阻止 `..` 路径穿越、符号链接逃逸与 `.env`/私钥/凭证文件读取；
  - 新增路由：`harness-runs`、`harness-run`、`harness-cancel`。
- **内置 OpenWiki（OKF v0.3）集成与自动扫描**：
  - `openwiki.js` 扩展支持环境 CLI 探测（`detectOpenWikiCli`）、全局 `~/.openwiki/` 个人库探测（`discoverGlobalOpenWiki`）、仓库信号探测（`detectRepoOpenWikiSignals`）、双源读取（仓库 `openwiki/` 优先，其次托管库 `<home>/wiki/openwiki/<projectId>/`）与原子 OKF v0.3 写入（`writeOkfPages`）；
  - `wiki.js` 默认遵循“零仓库污染”，内置生成/更新写入 `<home>/wiki/openwiki/<projectId>/`，提供项目级显式开关 `syncToRepo`（开启后才调用 `openwiki code --init/--update` 或写回仓库 `openwiki/`）；同时扫描非隐私 Bot/群 `workDir` 中未注册但含 OpenWiki 的目录供一键导入；
  - 新增 Bot 原生工具（注册于 `rt.teamTools`，严格屏蔽隐私 Bot 与局外人临时工）：`wiki_search`、`wiki_read`、`openwiki_status`、`wiki_propose`；
  - 新增路由：`wiki-openwiki-scan`、`wiki-openwiki-config`、`wiki-openwiki-sync`、`wiki-openwiki-import-personal`。
- **许愿树 ↔ 知识库双向深度联动**：
  - `envisagerStart` 与 `envisagerSynthesize` 补齐项目 + Living Wiki + OpenWiki 上下文，并在绑定项目/目录时默认启用工具调用深度探索（支持 `async: true`）；`envisagerGrow`/`reroll` 默认快速响应并动态检索分支相关知识片段（`collectBranchKnowledge`），提供 `deep: true` 开关；
  - 支持 `envisagerPromoteToWiki`（路由 `envisager-promote-wiki`）将愿望规格或收藏节点送入 Living Wiki `decisions` 待审提案；`envisagerDispatch` 派发时自动附带知识锚点并尽力写入待审提案；
  - `wikiState` 返回关联许愿树 `relatedWishes`，前后端支持从知识库一键带项目发起许愿，也支持从许愿树/主动巡检一键跳转到对应项目知识库。
- **主动感知全面升级为异步工具调用**：
  - `proactiveRunInspection`、`proactiveRunOutsider`、`proactiveIdleRun` 全部接入 `runDeepHarness`（支持 `async: true`），结果卡片携带 `runId`、`toolCallCount` 与 `evidence` 证据链；`proactiveRunOutsider` 仍严格保持零历史隔离；
  - Web 端 `ProactivePane`、`EnvisagerPane`、`WikiPane` 均支持后台任务轮询、步骤轨迹折叠查看与中途取消。
- **路由与端点登记**：同步更新 `ds-bot/index.js`、`channel.js`、`local-retention.js`、`remote-endpoints.js`、`browser-endpoints.js` 与 `rt-types.d.ts`。
- **测试**：新增 `ds-bot/test/deep-harness.test.js`，并扩展 `openwiki-retention.test.js`、`envisager.test.js`、`proactive.test.js`。

### 13. 双层容器沙箱加固与 Bot ↔ DeepSeek Harness (L3) 打通

- **双层平行容器沙箱（`sandbox/` + `docker/compose.override.yml`）**：
  - 将 Compose 编排文件迁至 `sandbox/generated/projects.compose.yml`（不挂载进 `ds-bot`），彻底消除 `SANDBOX_TOKEN` 泄漏风险；
  - 拆分平行根目录：`/workspace/bot` → `sandbox-bot`（Bot 对话沙箱），`/workspace/projects` → `sandbox-harness`（Harness 编程通用沙箱），并保留 `sandbox/scripts/new-project.sh` / `remove-project.sh` 按需创建/移除专属 `sandbox-proj-<name>` 容器；
  - `docker/compose.override.yml` 覆写 `DSH_PERMISSION_MODE=workspace-write`、`DS_BOT_PROJECTS_ROOT=/workspace/projects`，`sandbox/router/docker.patch.yml` 将 `defaultPreset` 设为 `container-sandbox`，提供 `container-readonly`（以 `nobody` `65534:65534` 内核强制只读）并把 `workspace-controller.documentsDirectory` 指向 `/workspace/projects`；
  - `dsh-container-sandbox` 插件支持 `additionalWritableRoots`、`read-only`、包装 `terminalController.userLaunch` 让 Web 集成终端也入沙箱、在 `ctx.fs` 读方法拦截 `/data` 与 `/sandbox-router`，并通过 `ctx.provide('containerSandboxMeta', ...)` 暴露不含 Token 的只读路由元数据；
  - `sandboxd.mjs` / `pty-helper.py` / `client.mjs` 新增 `ping`/`pong` 健康检查、`pids_limit: 512`、并发上限（32）、鉴权失败退避与 `--framed` NDJSON 动态 PTY `resize`。
- **审批修复与 L3 Harness 桥接（`ds-bot/src/host/harness-bridge.js`）**：
  - `approvals.js` 支持 `options.directLocal === true` 直接走 `requestLocalApproval`，不调用 DSH 私有 `effectivePolicy`，解决 `container-sandbox`（`approval: never`）下人工确认卡被短路拒绝的问题；
  - `deep-harness.js` 的 `runReadonlyCheck` 在 `ctx.sandbox` 可用时自动通过沙箱执行 `npm` 检查；
  - `harness-bridge.js`（零静态有状态模块依赖，任务记录持久化于 `<home>/harness-tasks.json`）提供：
    - **L1（项目管理与分配）**：`list_harness_projects`、`create_harness_project`、`assign_harness_project`（后两者纳入 `team-admin` 仅 Main Bot 可见），在 `bot`/`room` 上持久化 `assignedProjects` 并同步 `workDir`/`extraDirs`；锁定普通 Bot 禁止通过 `update_bot` 或 `working_directory` 自行切换项目；项目删除时自动清理悬空引用；
    - **L2（Harness 观测）**：`inspect_harness_project`、`read_harness_session`（严格校验项目授权并隔离隐私 Bot 与其他 Bot 会话）；
    - **L3（Harness 任务派发与监督）**：`run_harness_task` 创建或复用项目下 DSH 会话（采用进 `DSH Agent` 便于界面旁观，并强制锁定 `container-sandbox`），支持同步等待或异步回传（`rt.sendUser`），并提供 `harness_task_status` 查询/取消；
    - **审批开关**：`state.prefs.requireProjectAssignApproval` 默认开启（`!== false`），在 **Settings → General** 提供一键开关关闭；
    - **前端**：`WikiPane` 项目页展示沙箱标签、Bot 一键分配/取消分配按钮，以及留空路径自动创建于 `/workspace/projects/<slug>` 下的快捷新建入口；
    - **路由**：`registerChannelRoutes('harness-bridge', ...)` 注册 `harness-projects-status`、`harness-project-create`、`harness-assign`、`harness-tasks`、`harness-task-cancel`，已同步登记至 `remote-endpoints.js`、`browser-endpoints.js` 与 `storage-manifest.js`。
- **测试**：新增 `ds-bot/test/harness-bridge.test.js`，覆盖审批开关与 `directLocal`、多项目分配同步、越权拦截、L2/L3 观测与派发、项目删除清理等。

### 14. 温和拆屎山（结构清理第一批）

- **纯函数抽离**：`ds-bot/src/host/parts.js` 的卡片回答、聊天历史、笔记标题规范化、孤立工具调用错误识别与启动延迟解析迁至 `ds-bot/src/host/chat-history.js`；`ds-bot/src/host/groups.js` 的目标/通知文案、群聊行渲染、@ 提及与群会话行回填迁至 `ds-bot/src/host/group-lines.js`。原文件保留 re-export，调用方和测试不变，宿主 `host-cycles` 保持 0 环。
- **路由基线收紧**：`channel-registry.test.js` 的内联路由上限从 204 收紧到 198；`bot-stop-task`、`bot-task-send`、`bot-task-read` 迁入 `bot-tasks.js` 的 `botTaskRoutes`，经 `registerChannelRoutes('bot-tasks', ...)` 注册。只读语义、退役错误码与远端分类保持不变。
- **持久化清单补齐**：`storage-manifest.js` 登记本地 PA 模块数据目录：`envisager`、`proactive`、`projects`、`wiki`、`ephemeral`、`harness-runs`、`worktrees`。本轮保持 `privacyTier: 'none'`、`privacyClass: 'none'`、`hideFromBots: false`，不自动升级为 host 保护；`worktrees` 标记 `moveWithData: false`。
- **文档校准**：`docs/plans/2026-12-04-architecture-hardening.md` 增加当前完成度与 2026-12-24 变更记录，不再把未完成的步骤写成完成。
- **测试**：`channel-registry.test.js` 增加 `bot-tasks` 域只读与退役路由断言；`storage-manifest.test.js` 增加本地数据目录存在性、字段值与隐私中性断言。

## 登录实现方式与上游风险

该功能通过包装 DSH 的 `ctx.connection` 服务方法实现，没有修改 `/usr/local/lib/node_modules` 下的 DSH 文件：

- 拦截 `admit`：保留 Host/Origin 403 信任检查，把通过自建会话 Cookie 的请求交给 `connection.browserPeer`；拒绝 DSH 自带 Cookie/API Cookie。
- 拦截 `authorizeIndex`：没有自建会话时返回 302 跳转到 `./login`，不再执行 `?token=` 兑换。
- 拦截 `authorizeConnect`：返回 401，禁用自带 token 连接流程。
- 拦截 `authenticatedUrl`：去掉自带的 `?token=` 参数。
- 用 `webServer.register` 注册 `/login`、`/logout` 两个精确路由。

依赖的上游接口位于 `@deepseek-ai/dsh-client-connection`（当前 DSH `0.2.2-rc.5`）：

- `HostConnectionService.admit`
- `HostConnectionService.authorizeIndex`
- `HostConnectionService.authorizeConnect`
- `HostConnectionService.authenticatedUrl`
- `connection.browserPeer`
- `dsh-host-frontend-static` 对 `ctx.connection.authorizeIndex` 的调用
- `dsh-api-gateway` 对 `ctx.connection.admitConnection` 的调用（其内部调用 `admit`）

## 保留策略实现方式与上游风险

保留策略完全位于 DS Bot 插件内，没有修改 DSH：

- `ds-bot/src/host/bot-retention.js` 导出 `createBotRetention(rt, { state, deleting, followMemberNames, deleteBot })`，负责活动记录、回收/恢复/永久删除的事务、失败回滚和定时清理。
- `ds-bot/src/host/recycle-policy.js` 统一读取两个保留期配置；`store.js` 负责存档迁移，并在归档会话时防止共享存储把刚回收的会话误解归档。
- `roster.js` 接线 `ensurePersistent`、`noteBotActivity` / `noteRoomActivity` / `noteSessionActivity`、`recycleBot`、`restoreBot`、`purgeRecycledBot`、`retentionView` 和 `sweepRecycleBin`。`deleteBot` 新增可选参数 `{ allowMain, allowPersistent }`，普通用户删除仍默认拒绝持久 Bot。
- `updateBot` 接受用户专属的 `persistent` / `autoRecycle` 校验；`turns.js`、`delivery.js`、`groups.js` 和 `channel.js` 上报活动。
- `channel.js` 新增 `bot-retention` 路由域：`recycle-bot`、`restore-recycled-bot`、`purge-recycled-bot`。永久删除路由必须附带 `confirm: true`。三个端点还必须在 `shared/remote-endpoints.js` 分类，并在 `shared/browser-endpoints.js` 与现有 Bot 删除操作保持一致的浏览器白名单策略。
- 客户端在既有的 `src/client/kept-private.js` 中导出 `RecycleBinSection`，与 `KeptPrivateSection` 复用已经审查的桌面 lazy 导入；回收站为空时也保持可见并展示当前保留策略说明。此外通过 `sources.js`、`team-core/actions.js`、`settings.js`、`settings-palette.js`、`settings-overview.js`、`bot-settings.js`、`context-menu.js`（支持侧边栏右键二次确认回收）和 `details-drawer.js` 接线。桌面端必须同时更新 `app/ui/src/settings-pages-lazy.js` 的 lazy export，不能为新增 Settings 组件随意扩充跨包 import 白名单。
- 手机端与浏览器远程访问（`mobile/`）：`src/connection.ts`、`src/team/optimistic.ts`、`src/team/demo.ts`、`src/screens/manage.tsx`（Bot 详情持久标签、Bot 编辑页「保留策略」卡片：持久 Bot / 自动回收 / 回收 Bot）、`src/screens/Settings.tsx`、`src/screens/settings-pages.tsx`（`Retention` 页面：切换持久 Bot、查看回收站并恢复或永久删除）和 `src/nav/ShellB.tsx` 已完整接入。
- `src/host/rt-types.d.ts` 由 `node scripts/rt-contract.mjs --write-types` 生成，不要手工单独修改。`client.js`、`link.js` 等构建产物也必须随源码一起提交。

上游同步后重点确认上述函数签名、rt 方法、路由域名及 `deleteBot` / `updateBot` 参数仍一致；尤其不要丢失回收提交后的会话重新归档、重复回收保护和永久删除失败回滚。

## 以后更新上游时必须做的事

1. 拉取/合并上游（`git fetch origin`，按仓库流程 rebase 或 merge），不要用上游文件整份覆盖本地改动。
2. 合并不冲突时，重点检查以下文件是否还保留本地改动：
   - `ds-bot/index.js`：`accountAuth` 的导入和 `MODULES` 中的注册
   - `ds-bot/src/host/entry.js`：`inject` 中是否仍有 `connection`
   - `ds-bot/src/host/account-auth.js`、`ds-bot/test/account-auth.test.js`
   - `ds-bot/src/host/bot-retention.js`、`recycle-policy.js`，以及 `store.js`、`roster.js`、`channel.js` 中的保留策略接线
   - `ds-bot/src/host/envisager.js`、`envisager-context.js`、`envisager-prompt.js`、`ds-bot/test/envisager.test.js`，以及 `ds-bot/index.js`、`channel.js`、`remote-endpoints.js`、`browser-endpoints.js` 中的 Envisager 接线
   - `ds-bot/src/host/local-retention.js`、`openwiki.js`、`ds-bot/test/openwiki-retention.test.js`，以及 `envisager.js` / `ephemeral-lifecycle.js` / `proactive.js` / `wiki.js` 中的 `*Sweep` 方法、`wiki-read` 的 `openwiki` 作用域、`envisager-context.js` 的 OpenWiki 注入和 `src/client/wiki.js` 的 OpenWiki 搜索命中处理
   - `ds-bot/src/client/envisager.js`、`envisager-entry.js`，以及 `team-core/store.js`、`team-core/actions.js`、`sidebar.js`、`overlays.js`、`client/index.js`、`app/ui/src/overlays-lazy.js` 和六种语言文案中的 Envisager 接线
   - `ds-bot/src/host/ephemeral-worktree.js`、`ephemeral-lifecycle.js`、`ds-bot/test/ephemeral-lifecycle.test.js`，以及 `roster.js`、`tools.js`、`goals.js`、`sidebar.js`、`context-menu.js` 中的临时工闭环接线
   - `ds-bot/src/host/local-store.js`：上述本地模块共享的原子写入、串行队列、JSON 解析与有界读取工具
   - `ds-bot/src/host/projects.js`（依赖 `ctx.workspaceRegistry.list/get/create/delete/resolveByPath` 与 workspace `setTitle/sessionIds/path/title` 语义）、`wiki.js`、`ds-bot/test/wiki-projects.test.js`、`ds-bot/test/fake-workspace-registry.js`、`ds-bot/src/client/wiki.js`、`wiki-entry.js`，以及 `prompt.js`、`envisager*.js`、`ephemeral-lifecycle.js`、`overlays*.js` 中的项目与 Living Wiki 接线
   - `ds-bot/src/host/proactive-policy.js`、`proactive.js`、`ds-bot/test/proactive.test.js`、`ds-bot/src/client/proactive.js`、`proactive-entry.js`，以及 `inbox.js`、`sidebar.js`、`overlays*.js`、`tools.js` 中的主动感知与节制策略接线
   - `ds-bot/src/client/kept-private.js` 中的 `RecycleBinSection`、Settings/Bot Settings 接线和六种语言文案
   - `ds-bot/src/host/provider-hub.js`、`provider-hub-relay.js`、`provider-hub-catalog.js`、`ds-bot/test/provider-hub.test.js`、`ds-bot/test/model-hub-page.test.js`、`ds-bot/src/client/model-hub-page.js`，以及 `ds-bot/index.js`、`channel.js`、`storage-manifest.js`、`team-core/actions.js`、`settings.js`、`settings-pages.js`、`settings-palette.js`、`client/index.js`、六种语言文案中的 Provider Hub 接线
   - `app/ui/src/settings-pages-lazy.js`：`RecycleBinSection` 与 `ModelHubPage` 的 lazy export；`app/ui/src/settings-entry-lazy.js`、`app/ui/src/app.js`，以及 `app/test/cross-package-boundary.test.mjs` 中登记的 `ds-bot/src/client/model-hub-page.js`
   - `docker/.env.example`：账号、保留期与新功能自动清理环境变量注释
   - `docker/compose.override.yml`：`init: true`（回收孤儿进程僵尸，避免进程组存活检查超时）、2 核 CPU 上限和 loopback 端口绑定；不要被上游同名文件覆盖
   - `ds-bot/src/host/chat-history.js`、`group-lines.js` 及 `parts.js` / `groups.js` 的 re-export：保留纯函数抽离，不要退回单文件实现
   - `ds-bot/src/host/bot-tasks.js` 的 `botTaskRoutes` 与 `channel-registry.test.js` 收紧后的内联路由基线：新增路由优先走 `registerChannelRoutes`
   - `ds-bot/src/host/storage-manifest.js` 中本地 PA 模块数据目录（`envisager`、`proactive`、`projects`、`wiki`、`ephemeral`、`harness-runs`、`worktrees`）的条目与 `storage-manifest.test.js` 断言
   - `docker/data/cordis.patch.yml`：运行时文件（不在 Git 中），确认模型中转、默认模型和 `input: [text, image]` 仍然存在
3. 如果上游改动了 DSH 或 DS Bot 的认证/连接服务，必须对照新代码检查上面列出的 `admit` / `authorizeIndex` / `authorizeConnect` / `authenticatedUrl` / `browserPeer` 签名与调用方；如果方法名、返回结构或路由注册方式发生变化，适配 `account-auth.js` 并更新测试。
4. 如果上游改动了 Bot 生命期、会话归档或 Settings，必须重新检查“保留策略实现方式与上游风险”列出的接口，并运行 `ds-bot/test/roster.test.js`、`recycle-bin.test.js`、`bot-settings.test.js`、`settings-redesign.test.js` 和 `test/browser/recycle-bin.test.js`。桌面端还需运行 `app/test/lazy-boundaries-and-styles.test.mjs`。如果上游改动了 DSH workspace 注册表或工作区 UI，必须对照检查 `ctx.workspaceRegistry` 的 `list` / `get` / `create` / `delete` / `resolveByPath` 以及 workspace 的 `setTitle` / `sessionIds` / `path` / `title` 语义，并运行 `ds-bot/test/wiki-projects.test.js` 与 `ds-bot/test/rt-contract.test.js`。如果上游改动了 DSH 的 `llm-pi-ai` profile / schema、`ctx.llm.discoverModels` 或 `credentials` 服务，必须对照检查 `ds-bot/src/host/provider-hub.js` 的路由同步与发现调用，并运行 `ds-bot/test/provider-hub.test.js`、`ds-bot/test/model-hub-page.test.js` 和 `app/test/cross-package-boundary.test.mjs`。
5. 运行检查并重新生成提交产物：
   ```sh
   cd ds-bot
   npm run harness
   npx playwright-core install --only-shell chromium
   npm test
   npm run lint
   npm run build
   node scripts/build-client.mjs --check
   node scripts/build-link.mjs --check
   cd ../app
   npm test
   npm run build
   ```
6. 重新构建镜像，并按上面的办法刷新已存在 `/data` profile 里的 `ds-bot`，然后验证：
   - 启动日志里的 `dsh web:` 地址没有 `?token=...`
   - 未登录访问 `/` 跳到 `/login`，`/login` 返回 200
   - 错误密码返回 401，正确账号密码登录后能进入页面且 API/WebSocket 可用
   - `/logout` 后会话失效
   - 不配置账号环境变量时不会把自己锁死（回退到自带登录）
   - 在**隔离测试数据目录**中用较短保留期验证：活动会推迟自动回收，持久/Private/豁免 Bot 不会被自动回收，回收后可恢复，过期后才永久删除
   - 确认 `/data/cordis.patch.yml` 的中转模型仍为 `input: [text, image]`，并给 Bot 上传一张图片确认模型原生读取而不是提示不支持图片
   - 打开 Settings → Models → API & subscriptions，确认初始为空白（未预填 DeepSeek）；添加一个 provider 后确认 DSH 路由指向本地 `127.0.0.1` relay，而真实 API Key 只出现在 DS Bot 的 secrets 中
7. 最后更新本文件：写清本次适配的上游版本/提交、检查过的接口和验证结果。**这份文件和上述本地模块一样属于本地维护项，每次上游更新都要跟着维护。**
