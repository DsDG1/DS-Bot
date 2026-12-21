# 本地魔改说明

本仓库包含针对自有部署的本地改动，不完全等同于上游 DS Bot。**每次从上游同步代码后，必须检查并可能重新适配这里的改动**，否则升级会覆盖或破坏登录功能。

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

### 环境变量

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

### 已存在数据卷时刷新 profile 里的插件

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

## 实现方式与上游风险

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

## 以后更新上游时必须做的事

1. 拉取/合并上游（`git fetch origin`，按仓库流程 rebase 或 merge），不要用上游文件整份覆盖本地改动。
2. 合并不冲突时，重点检查以下文件是否还保留本地改动：
   - `ds-bot/index.js`：`accountAuth` 的导入和 `MODULES` 中的注册
   - `ds-bot/src/host/entry.js`：`inject` 中是否仍有 `connection`
   - `ds-bot/src/host/account-auth.js`、`ds-bot/test/account-auth.test.js`
   - `docker/.env.example`：账号相关环境变量注释
3. 如果上游改动了 DSH 或 DS Bot 的认证/连接服务，必须对照新代码检查上面列出的 `admit` / `authorizeIndex` / `authorizeConnect` / `authenticatedUrl` / `browserPeer` 签名与调用方；如果方法名、返回结构或路由注册方式发生变化，适配 `account-auth.js` 并更新测试。
4. 运行检查（至少执行与改动相关的部分）：
   ```sh
   cd ds-bot
   node --import ./test/harness-resolve.mjs --test test/account-auth.test.js
   npm test
   npm run lint
   ```
5. 重新构建镜像，并按上面的办法刷新已存在 `/data` profile 里的 `ds-bot`，然后验证：
   - 启动日志里的 `dsh web:` 地址没有 `?token=...`
   - 未登录访问 `/` 跳到 `/login`，`/login` 返回 200
   - 错误密码返回 401，正确账号密码登录后能进入页面且 API/WebSocket 可用
   - `/logout` 后会话失效
   - 不配置账号环境变量时不会把自己锁死（回退到自带登录）
6. 最后更新本文件：写清本次适配的上游版本/提交、检查过的接口和验证结果。**这份文件和 `account-auth.js` 一样属于本地维护项，每次上游更新都要跟着维护。**
