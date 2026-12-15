# 独立部署指南（赛题 A · 决赛交付）

本指南面向**比赛指定的纯净服务器**：只要装 Docker Engine 和 Docker Compose 插件，
宿主机上不需要 Node.js、pnpm、PostgreSQL、Redis 或 nginx。一个容器、一个端口（3001），
从收消息到回写、状态回流都能走完。

---

## 1. 目录与产物

| 文件 | 作用 |
|---|---|
| `unimsg-connector/Dockerfile` | 两阶段构建：Vite 产出前端静态资源 → Node 单进程同时托管 `/api`、`/ws`、前端页面 |
| `unimsg-connector/docker-compose.yml` | 一键编排：构建、端口映射、健康检查、数据卷、环境变量注入 |
| `unimsg-connector/.dockerignore` | 排除 `node_modules`、`.env`、日志等，凭据不进镜像 |
| `linkhub-data` 卷 | 消息 / 闭环日志 / 死信队列快照，重启后回放不丢 |

服务内部由 `WEB_DIST` 指向前端 `dist`，`express.static` + SPA 回退提供页面；
前端构建期注入 `VITE_API_BASE=/`，因此所有 `/api/*` 与 `/ws` 都走同源，无需反向代理。

---

## 2. 从零到一（精确步骤）

```bash
# 0) 前置：Docker Engine 24+ / Docker Compose v2.24+
docker --version
docker compose version

# 1) 解压决赛提交的源码包，在解压目录打开终端
cd unimsg-connector

# 2) 可选：复制环境变量模板（不复制也能启动，默认全平台 Mock）
cp .env.example .env

# 3) 构建并后台启动
docker compose up -d --build

# 4) 等健康检查变 healthy（首次构建约 2–5 分钟）
docker compose ps
docker compose logs -f app

# 5) 打开统一入口
#    http://127.0.0.1:3001（宿主机）
#    第一次访问时注册 LinkHub 账号，已有账号直接登录。
```

在宿主机检查服务健康状态：

```bash
# 健康检查（公共接口）
curl http://127.0.0.1:3001/api/health

```

在全 Mock 的新部署上，注册并进入收件箱，点击「注入示例」分别导入飞书和钉钉消息。
在详情页确认待办、回复一个小文件并标记完成。打开「全链路」核对接收、待办确认、模拟受理与回流、完成记录。
CI 使用同一 Compose 配置检查登录限制、网页资源和两条模拟闭环。容器重建后复核账号、待办标题、截止时间、完成态、回复文件元数据和回放。
本地可在全 Mock、全新数据卷上运行同一检查：

```bash
docker compose exec -T app node scripts/deployment-smoke.mjs http://127.0.0.1:3001 write
docker compose up --force-recreate --wait --wait-timeout 120
docker compose exec -T app node scripts/deployment-smoke.mjs http://127.0.0.1:3001 verify
```

**账号自检（只读，判断"填对了没有 / 平台连不连得通"）**——账号页的「已配置 / 真实接口」只代表变量填齐，**以 doctor 的 PASS/FAIL 为准**：

```bash
# 容器内执行（使用容器里注入的环境变量；只读，不发业务消息）
docker compose exec app pnpm --filter @unimsg/server run doctor
# 只查某平台：
docker compose exec app pnpm --filter @unimsg/server run doctor --platform=feishu,dingtalk
```

> ⚠️ 不要写 `pnpm doctor`（pnpm 9 内置同名命令会抢占，没有任何输出、退出码 0）。容器里改完 `.env` 后要 `docker compose up -d` 重建容器让它生效；宿主机 `.env` 的修改不影响已运行容器。

---

## 3. 登录与远程访问

Docker 部署要求登录。浏览器通过登录接口获取会话令牌，该令牌同时用于业务 API 和 WebSocket。
端口默认只发布到宿主机的 `127.0.0.1`。如果通过 SSH 管理远程服务器，可在自己的电脑上打开隧道：

```bash
ssh -N -L 3001:127.0.0.1:3001 用户名@服务器
```

然后打开 `http://127.0.0.1:3001`。需要让评委直接访问时，在宿主机配置支持 WebSocket 的 HTTPS 反向代理，
代理到 `127.0.0.1:3001`。开放代理前先完成管理员注册，并在 `.env` 配置
`AUTH_REGISTRATION=closed`。如需允许其他人注册，可保留注册入口并配置 `AUTH_SIGNUP_CODE`。

`FEISHU_*` / `DINGTALK_*` / `WECHAT_*` / `MAIL_*` / `LLM_*` 等变量通过 `env_file` 注入容器，
换账号只改 `.env` 后 `docker compose up -d`（无需重新构建）。
本人身份变量（`FEISHU_IDENTITY` / `FEISHU_USER_RECEIVE` / `DINGTALK_IDENTITY` / `DWS_*` 等）同样走 `env_file`；
改 `FEISHU_REDIRECT_URI` 后重启容器即可生效（无需重建镜像）。容器内本人身份的额外步骤与限制见第 5 节。

---

## 4. 数据与回放持久化

SQLite 将消息、闭环日志和死信写入 `/app/data/linkhub.db`。同一数据卷也保存注册账号和本地连接配置。
空库可以在启动时从旧版 `linkhub-state.json` 迁移。迁移以事务写入，并将旧快照保留为 `.migrated`。
库里已有数据时保留原快照供核对。

```bash
# 查看数据卷
docker volume inspect linkhub_linkhub-data

# 备份完整数据卷（停写后打包）
docker compose stop app
docker compose run --rm --no-deps app tar -C /app/data -czf - . > linkhub-backup.tar.gz
docker compose start app

# 彻底重置演示数据（会清空收件箱与回放）
docker compose down
docker volume rm linkhub_linkhub-data
docker compose up -d
```

这保证赛题 3.2「闭环每一步可追踪、可回放、状态可同步」在**重启之后**依然成立；
本地开发默认持久化到 `unimsg-connector/.linkhub-data/`（重启不丢消息，评审 P1-8）；要纯内存零副作用，设 `DATA_FILE=none`。

---

## 5. 本人身份（可选）：容器内的额外步骤与限制

> 容器部署默认保证「机器人通道 + Mock」开箱即用；**本人身份（飞书 / 钉钉）需要额外的平台配置与真人授权**，不配置时按 `auto` 回退机器人，不影响闭环演示。
> 完整的平台前提见 [personal-identity.md](personal-identity.md)。

### 5.1 飞书本人身份（容器内）

1. **回调地址要与浏览器实际访问的地址一致**：OAuth 授权在浏览器里完成，飞书会跳回 `FEISHU_REDIRECT_URI`。
   - 浏览器在宿主机、容器端口映射为 `HOST_PORT`（默认 3001）：设 `FEISHU_REDIRECT_URI=http://localhost:<HOST_PORT>/api/feishu/oauth/callback`；
   - 使用 HTTPS 反向代理时，设为公开域名上的 `https://<域名>/api/feishu/oauth/callback`；
   - **先把同一个值填进飞书后台「安全设置 → 重定向 URL」，再重启容器**（协议 / 域名 / 端口 / 路径 / 斜杠逐字符一致）。
2. **令牌持久化**：飞书令牌文件默认落在 `DATA_DIR`（容器为 `/app/data/feishu-user-token.json`），已挂 `linkhub-data` 卷——容器重建后授权不丢，除非删除数据卷。
3. **接收水位**：建议显式把水位文件放到数据卷，例如 `FEISHU_USER_STATE_FILE=/app/data/.feishu-user-receive.json`（默认路径以 `.env.example` 注释为准），避免容器重建后重新立基线。
4. **网络**：授权完成后浏览器需要能访问回调地址；反向代理场景把 `/api` 整体转发到容器 3001 即可。

### 5.2 钉钉本人身份（dws，容器内限制更多）

- dws 必须安装在**LinkHub 进程所在的容器内部**（后端以子进程调用本机 `dws`），宿主机装的不行；**默认镜像不包含 dws**——它是外部 CLI 且首次登录需要真人 OAuth 授权，容器默认没有浏览器与系统凭据，本项目不把"容器开箱即用本人身份"写进承诺。
- **推荐**：个人 / 小团队的钉钉本人身份用**本机部署**（`pnpm --filter @unimsg/server start`，见 [personal-identity.md §5](personal-identity.md#5-钉钉本人身份配置dws-cli)）；容器部署主打机器人通道 + Mock，二者不冲突。
- 确需容器内本人身份时，**自建镜像**（或进入容器安装）：
  1. 基础镜像换成 glibc 发行版（如 `node:22-bookworm-slim`）——官方 dws 的 Linux 产物依赖 glibc，**当前基于 Alpine（musl）的默认镜像不能直接运行**；
  2. 在镜像里安装 dws（官方 `install.sh`，或从官方 Releases 页面下载对应平台的 dws 二进制放到 `PATH`）；
  3. 把 dws 的配置与凭据目录挂到数据卷做持久化（Linux 下通常为 `~/.dws` 与 `~/.local/share/dws-cli`；以 dws 官方文档为准），否则容器重建需要重新登录；
  4. 容器内没有可用的本机浏览器，登录用**设备码（device flow）**：

     ```bash
     docker compose exec app sh
     dws auth login --device     # 在另一台有浏览器的设备上打开提示的 URL / 输入设备码完成授权
     ```

     设备码有**有效期**（终端/账号页弹窗会显示倒计时），必须在有效期内输入；过期后重新执行命令，或在账号页弹窗点「重新获取授权码」。容器里不要用浏览器 loopback 方式——`127.0.0.1` 回调指向容器内部，宿主机浏览器访问不到。

- **离线演示**：`scripts/` 会复制进镜像，容器内可用本地桩做本人身份闭环演示（不连接真实钉钉）：

  ```dotenv
  DWS_BIN=node /app/scripts/fake-dws.mjs
  ```

  演示时必须说明这是本地桩、不是真实钉钉登录（见 [demo-script.md](demo-script.md)）。
- 不装 dws 时：`auto` 回退机器人、`user` 显式报错；离线演示与真实收发都不会假成功。
- **如实标注**：容器内的钉钉本人身份同样依赖 `dws` 登录与授权（见 [personal-identity.md](personal-identity.md)），容器里需把 dws 凭据目录挂进去。

---

## 6. 离线 / 无外网服务器

若指定服务器不能联网，可在有网机器上先构建镜像再搬运：

```bash
# 有网机器
cd unimsg-connector
docker compose build
docker save linkhub:latest -o linkhub-image.tar

# 拷贝 linkhub-image.tar 到目标服务器后
docker load -i linkhub-image.tar
docker compose up -d          # 不要加 --build
```

运行期不访问 npm registry；未配置平台凭据时全部走本地 Mock，**零外网也能完整演示闭环**。

---

## 7. 常用运维命令

| 目的 | 命令 |
|---|---|
| 换端口 | `.env` 里设 `HOST_PORT=8080`，`docker compose up -d` |
| 看日志 | `docker compose logs -f app` |
| 重启 | `docker compose restart app` |
| 停止并保留数据 | `docker compose down` |
| 重新构建 | `docker compose up -d --build` |
| 调整附件上限 | Compose 将 `MAX_UPLOAD_MB` 设为 64 MB，覆盖总计 40 MiB 附件的 Base64 编码开销。使用反向代理时同步检查代理的请求体上限 |

---

## 8. 与赛题提交项的对应

| 决赛提交项 | 本方案 |
|---|---|
| 独立部署包（Docker 镜像或部署脚本，纯净服务器零依赖启动） | `Dockerfile` + `docker-compose.yml` + 本指南；`docker save/load` 支持离线 |
| 完整源代码与提交历史 | GitHub 仓库 `lebin2025/LinkHub` |
| 演示视频中的完整闭环 | 新建发送 / 回复 → 收件箱 → 状态回流 → 全链路回放，单端口可复现 |
| 部署指南（从零到一的精确步骤） | 本文第 2 节 |

---

## 9. 如实说明的边界

- **单实例部署**使用挂载在 `/app/data` 的 SQLite。消息、账号和链路记录随命名卷保留，适合单副本运行。
- **高可用未实现**：没有负载均衡 / 容灾，附加分项不申领。
- **真实平台文件通道未端到端验证**：飞书 / 邮箱的媒体上传与 MIME 附件已按官方接口实现并有单测，但受租户策略限制，现场演示默认走 Mock 通道（界面会明确标注「模拟发送」）。
- **本人身份不是容器开箱能力**：飞书需管理员开用户身份权限 + 重定向 URL 与容器访问地址一致；钉钉 dws 需自建 glibc 镜像安装并在容器内 device-flow 登录，**默认镜像不包含 dws**——不配置时自动回退机器人，不会假成功（详见第 5 节）。
- Docker 部署的前端从用户登录接口取得会话令牌，业务接口只接受已登录会话。
