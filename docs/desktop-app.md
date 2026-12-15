# LinkHub 桌面版（打包成 App）

> 目标：让 LinkHub 从「命令行 + 浏览器」变成**双击即用的桌面应用**：
> 主界面是独立窗口，本地服务自动启动/退出，配置与数据都在用户目录，不需要装 Node / pnpm，不需要浏览器地址栏。

---

## 0. 选择版本

| 版本 | 下载文件 | 启动文件 |
|---|---|---|
| Electron 完整版 | `LinkHub-1.1.0-win-x64.zip` | `LinkHub.exe` |
| 轻量版 | `LinkHub-Lite-1.1.0-win-x64.zip` | `启动 LinkHub.vbs` |

在 Windows x64 上使用。如果系统策略拦截 Electron 完整版，可使用轻量版。轻量版需要本机有 Edge 或 Chrome，并使用内置 Node.js 启动本地服务。

## 1. 第一次打开

1. 完整解压压缩包，双击对应的启动文件。
2. 在收件箱点「先体验演示」，打开收到的示例，试用回复、待办和链路回放。投递会标为「模拟发送」。
3. 想收自己的消息时，打开「连接账号」，选择要连接的平台。飞书、钉钉可能需要管理员先完成配置。[逐平台配置说明](platform-setup-checklist.md)
4. 关闭应用窗口即可退出。配置和消息保存在用户目录，下次打开可继续使用。

两种版本都只监听本机回环地址，并从 3901–3910 选择可用端口。可用 `LINKHUB_DESKTOP_PORTS` 指定已经登记的回调端口。Electron 仍接受旧版的 `LINKHUB_DESKTOP_PORT`，使用该变量时只尝试指定的端口。构建桌面版需要 Node.js 22.13 或以上版本，默认 Electron 45.5.0。

## 2. 目录与文件

| 内容 | 位置 |
|---|---|
| 程序目录（可整体移动/删除） | 解压出来的 `LinkHub\` |
| 内置运行时 | Electron 45.5（内置 Node 24.22）位于 `LinkHub\`；轻量版为 `LinkHub-Lite\runtime\node.exe`（已签名，不依赖用户安装 Node） |
| 本地服务（单文件） | `LinkHub\resources\app\server\server.cjs`（esbuild 打包，含 express/ws/钉钉/飞书 SDK；轻量版在 `LinkHub-Lite\server\`） |
| 前端静态资源 | `LinkHub\resources\app\web\`（Vite 产物，同源部署；轻量版在 `LinkHub-Lite\web\`） |
| 启动器 | 双击 `LinkHub.exe`；轻量版为 `LinkHub-Lite\启动 LinkHub.vbs` + `launcher\launcher.ps1` |
| 用户配置 | `%APPDATA%\LinkHub\.env`（首次自动创建，含中文注释模板） |
| 数据 | `%APPDATA%\LinkHub\data`（消息 / SQLite 库 / 飞书用户令牌 / 邮箱水位，重装不丢） |
| 本地配置（页面保存的平台应用凭据 / 模式 / AI Key） | `%APPDATA%\LinkHub\data\linkhub-config.json`（桌面版的 `DATA_DIR` 固定指向 `%APPDATA%\LinkHub\data`；含 App Secret，权限收紧、不入库、不随包分发；API 只回末 4 位） |
| 本地邮箱账号 | `%APPDATA%\LinkHub\data\mail-accounts.json`（页面添加的邮箱账号，含授权码、仅本机） |
| 日志 | `%APPDATA%\LinkHub\logs\`（`server.log` 服务；轻量版另有 `launcher.log` 启动器） |
| 窗口状态 | Electron 版由系统记住窗口大小/位置（`%APPDATA%\LinkHub` userData）；轻量版浏览器 profile 在 `%APPDATA%\LinkHub\browser-profile`（删掉会自动重建） |
| 内置 dws（钉钉本人身份用） | Electron 版：`LinkHub\resources\app\tools\`；轻量版：`LinkHub-Lite\tools\`（构建时若已执行 `pnpm run fetch:dws` 才会带上；dws 运行时是**一整个目录**——`dws.exe` + 同名 DLL + `skt.bin` 等配置，必须一起保留。桌面版优先用内置，其次 `%USERPROFILE%\.local\bin\dws.exe`，最后 PATH） |

升级：替换整个程序目录即可，`%APPDATA%\LinkHub` 里的配置与数据保留。
卸载：删除程序目录 + `%APPDATA%\LinkHub`（以及桌面快捷方式）。

## 3. 配置真实平台账号

桌面版有**两种配置方式**，推荐第一种：

| 方式 | 怎么改 | 生效 |
|---|---|---|
| **页面配置（推荐给普通用户）** | 「连接账号」→ 邮箱「添加邮箱账号」；飞书 / 钉钉 / 微信点「填写…应用凭据」；「平台应用配置」弹窗也可填机器人凭据 / AI 模型 | **邮箱：热加载无需重启**；**静态配置（应用凭据 / 运行模式 / stream / AI Key）：保存后重启本地服务**（菜单「文件 → 重启本地服务」，或关闭 App 重开）；**`identity.*`（钉钉/飞书本人身份登录成功后自动启用、钉钉「仅用本人身份」）：热应用，不需要重启** |
| **手改 `.env`（运维 / 批量）** | `%APPDATA%\LinkHub\.env`（从包内 `config\.env.example` 复制而来，字段与仓库 `.env.example` 一致） | 保存后**重启本地服务**；`.env` 显式值**优先于**页面保存的配置，页面不能覆盖（会提示「部分配置来自 .env，未被本次保存覆盖」） |

- 页面配置保存在 `%APPDATA%\LinkHub\data\linkhub-config.json`（桌面版的 `DATA_DIR`）；含 App Secret，API 只回末 4 位、日志不打印、不随包分发。
- **飞书**：需企业管理员先创建自建应用（权限 + 重定向 URL + 事件订阅 + 发布）。拿到 App ID / App Secret 后 →「连接账号」→ 飞书卡片「填写飞书应用凭据（App ID / App Secret）」→「保存配置」→ **重启本地服务** → 卡片变「需本人授权」→ 点「连接飞书本人账号」走 OAuth。
  - **回调端口是固定端口池，管理员只需在飞书后台登记一次、全公司所有员工机器通用**：桌面版启动器只在 **3901–3910** 里挑一个空闲端口（可用 `LINKHUB_DESKTOP_PORTS=3901,3902` 覆盖），所以飞书回调地址是 `http://localhost:3901/api/feishu/oauth/callback` ~ `…:3910/…` 这一组固定值。`localhost` 是**每台机器各自的地址**，同一个登记值在所有员工机器上都成立——**不需要给每个员工、每台机器单独登记**，只要应用级登记这一组（12 条以内的清单，见下）。
  - 管理员在飞书开放平台「开发配置 → 安全设置 → 重定向 URL」一次录入（可点「批量修改」整段粘贴）：
    `http://localhost:3901/api/feishu/oauth/callback`、`…3902…`、`…3903…` … `…3910…`（若同时用命令行开发版，再加 `http://localhost:3001/api/feishu/oauth/callback`）。
  - 这组端口是**故意固定**的：飞书要求重定向地址**逐字符一致**（连 `127.0.0.1` 的无端口写法都不做端口通配），端口乱跳就必然报 `20029 重定向 URL 有误`。如果本机 3901–3910 全被占用，启动器会**明确报错并提示先释放端口**，绝不偷偷换到未登记端口。
  - 万一仍报 `20029`（例如后台漏登记）：LinkHub「平台账号 / 连接账号」页的失败面板会直接显示**本次真实回调地址** + 「复制地址」+「打开飞书开放平台」，把地址粘进后台即可，不需要懂原理。
  - 特殊情况可用 `.env` 的 `FEISHU_REDIRECT_URI` 指定固定回调（自定义端口时须先在飞书后台登记同一地址）。
- **钉钉本人身份（无需机器人应用）**：桌面包**已内置官方 `dws`**（构建前置见 §4），用户不用自己装；「连接账号」→ 钉钉卡片点 **「用钉钉本人账号登录（推荐，无需机器人应用）」** → **只打开登录弹窗，未授权 / 取消不改变任何配置** → 浏览器完成授权 → **登录成功后**后端才自动启用本人身份（热应用、无需重启）并启动接收；注销时若该身份是自动启用的会自动回退 `auto`（显式配置不动）。仅需企业管理员开启「CLI 访问管理」。若这个包构建时没跑 `pnpm run fetch:dws`（包内没有 dws），则回退为本机安装 `dws` 到 `%USERPROFILE%\.local\bin\dws.exe`（或 PATH），或源码里先 `pnpm run fetch:dws` 再重新构建；没有 dws 不影响邮箱/飞书/微信。
- **邮箱**：页面添加即可（测试连接 → 保存账号；只有测试通过的账号才「已验证」并真实收信），也仍支持 `.env` 的 `MAIL_<KEY>_*`。
- **个人微信**：在同一台 Windows 电脑上安装 Python 和微信连接组件，登录微信桌面端，然后在「连接账号」中点「连接微信」。微信 3.9.x 可自动收取消息。微信 4.x 在微信打开目标聊天后，点收件箱顶部的「导入微信聊天」，填写聊天名称，选择单聊或群聊，再点「导入消息」。
  发消息时点「新建发送」，选「微信」，填好友备注名或群名和正文，再点「搜索收件人」。微信打开目标聊天后，核对聊天标题，点入空白输入框，再点「确认并发送」。
- 桌面版会强制使用自己的入密码牌与数据目录（`API_TOKEN` / `DATA_DIR` 由启动器注入），`.env` 里这两项对本 App 不生效——这是为了避免令牌不一致导致 401、以及数据写进程序目录。

> 提示：如果同时开着命令行开发版（`pnpm start` / `start.bat`），不要同时开桌面版；两个实例会用同一套平台凭据
> 建立长连接（钉钉 Stream / 飞书长连接），可能互相顶掉。演示时二选一即可。
> 白号首次使用的完整步骤与「每步成功信号/卡住怎么办」见 [quickstart.md 路径 E](quickstart.md#path-e)。
## 4. 从源码重新构建

前置：Windows、Node ≥ 22.13、pnpm 9（本仓库已配置 `packageManager`）。

```bash
cd unimsg-connector
pnpm install                 # 会安装 desktop 工程依赖（esbuild/resedit，很小）
pnpm run fetch:dws           # 构建前置（重要）：下载官方 dws 运行时到 unimsg-connector/tools/，打包时整个目录进 App（约 24MB+；跳过则包内不含 dws）
pnpm app:build:lite          # 构建轻量版（推荐；不会下载 Electron）
# 或
pnpm app:build               # 构建 Electron 完整版（默认 Electron 45.5 / 内置 Node 24.22；首次会从 npmmirror 下载约 150MB 运行时）
```

产物：
```
unimsg-connector/desktop/dist/
  LinkHub-Lite/                          # 轻量版程序目录（可直接双击）
  LinkHub-Lite-1.1.0-win-x64.zip         # 轻量版便携包
  LinkHub/                               # Electron 版程序目录
  LinkHub-1.1.0-win-x64.zip              # Electron 版便携包
```

构建脚本做的事（`desktop/scripts/build.mjs`）：
1. `vite build` 构建前端，注入 `VITE_API_BASE=/` 与本次随机的本机 token；
2. `esbuild` 把 `packages/server` 打成单文件 `server.cjs`（Node 24 目标，兼容 Electron 内置 Node；服务端依赖 `node:sqlite`，要求运行时 Node ≥ 22.5）；
3. 若 `tools/dws.exe` 存在：**整个 `tools/` 目录**（dws.exe + 运行时 DLL/配置）复制进包——轻量版到 `LinkHub-Lite\tools\`（启动器优先设 `DWS_BIN` 为它），Electron 版到 `resources\app\tools\`（主进程优先用内置）；不存在则跳过并打印提示，应用照常可用（钉钉卡片显示「需安装」）；
   3. 轻量版：复制已签名 `node.exe` + 启动器 + 前端 + 服务 + 配置模板；
   Electron 版：从 npmmirror 下载运行时 → 组装 `resources/app` → `resedit` 写入图标与版本信息；
4. 打包 zip，打印 SHA256。

图标重建：`pnpm desktop:icon`（用 Pillow 生成 512px PNG + 多尺寸 ICO，已提交进仓库，一般不需要重跑）。

## 5. 常见问题

| 现象 | 原因 / 解决 |
|---|---|
| 双击 Electron 版报「应用程序控制策略已阻止此文件」 | 这台机器开启了智能应用控制（本机 2026-11-28 起已关闭）→ 用轻量版；或自行关闭智能应用控制（不可逆） |
| 双击后没反应/过几秒消失 | Electron 版看 `%APPDATA%\LinkHub\logs\server.log`；轻量版另看 `launcher.log`。常见是 3901–3910 这组端口全被占用、或杀毒软件拦截 |
| 提示「LinkHub 已经在运行了」 | 单实例保护：已有窗口在后台，去任务栏找 LinkHub 窗口 |
| 窗口打开是空白/连不上 | 本地服务没起来：看日志；重开 App 会自动重试起服务 |
| 改了 `.env` 不生效 | 需要**关闭 App 重新打开**（启动器只在启动时读配置） |
| 关闭窗口后后台还有进程？ | 正常设计是窗口关闭即停服；若任务管理器残留，看日志是否 launcher 被杀（强杀 wscript/powershell 会跳过清理） |
| 想换端口 | 默认只用 **3901–3910** 这组「飞书 OAuth 已登记端口」，可用环境变量 `LINKHUB_DESKTOP_PORTS=3901,3902` 覆盖；**注意**：换到没在飞书后台登记过的端口，飞书授权一定报 `20029`，除非管理员先登记同一地址 |
| 飞书授权页报 `20029 重定向 URL 有误` | 飞书要求回调地址与后台**逐字符一致**。桌面包的端口池是固定的（3901–3910），管理员只需在飞书开放平台「安全设置 → 重定向 URL」登记这一组即可，全公司所有机器通用（`localhost` 是每台机器自己的地址）。App 的「平台账号 / 连接账号」页失败面板会显示**本次真实回调地址**并提供「复制地址」「打开飞书开放平台」，粘进去再重试即可 |
| 窗口想全屏/记住大小 | Electron 版窗口大小/位置由系统自动记住；轻量版由 `%APPDATA%\LinkHub\browser-profile` 负责，删掉可重置 |
| 首次打开不知道从哪开始 | 收件箱顶部横幅「首次使用…」→「去连接账号」；或左侧「连接账号」。四个平台逐项连接，带「需管理员」的项把卡片里的清单发给企业管理员 |
| 钉钉显示「需安装 dws」/ 登录报未找到 dws | 这个包构建时没包含 dws：在源码里 `pnpm run fetch:dws` 后重新构建，或本机安装 `dws` 到 `%USERPROFILE%\.local\bin\dws.exe`；不影响其它平台 |
| 页面里填完应用凭据，状态没变 | 应用凭据**必须重启本地服务才生效**：菜单「文件 → 重启本地服务」（或关闭 App 重开），再点「我已重启，重新检测」；「重新加载界面」(F5) 只是刷新页面 |
| 钉钉/飞书本人登录后要重启吗 | **不用**。点「用钉钉本人账号登录」只打开登录弹窗，**未授权/取消不改配置**；**登录成功后**才自动启用本人身份（热应用）、接收自动启动。只有静态配置（应用凭据 / 运行模式 / stream / AI Key）保存后才需要重启；注销时自动启用的本人身份会自动回退 `auto` |
| 白号（零账号）为什么四个平台都是「演示模式」 | 正常——没有凭据时不会假装连上。按「连接账号」页操作：邮箱可自助添加；钉钉用本人账号登录（无需机器人应用，但仍需企业管理员开启「CLI 访问管理」）；飞书需管理员给凭据后在页面填写并重启；微信不需要管理员，但真实接收要求本机是微信 3.9.x |

## 6. 限制与安全说明

- **单机单实例**：一次只有一个用户/一个窗口；多人共享同一台机器请各自用不同 Windows 账户（userData 按用户隔离）。
- **只监听回环地址**：`127.0.0.1`，局域网/外网访问不到；入密码牌随构建随机生成。
- **不携带任何凭据**：交付 zip 里没有 `.env` / 页面保存的配置 / 令牌 / 邮箱授权码；首次运行生成的是全 Mock 模板（四平台「演示模式」）。页面填写的凭据只落本机 `%APPDATA%\LinkHub\data\linkhub-config.json`。
- **内置 dws 是官方二进制、不含登录凭据**：首次使用钉钉本人身份仍需你本人在浏览器完成一次授权；换机/重装后需重新登录。
- **轻量版的窗口是 Edge App 模式**：任务栏图标是 Edge 的；窗口标题与页面是 LinkHub。若企业策略禁用 Edge 可换 Chrome（脚本会自动找）。
- **Electron 版是完整原生 App 体验**（自定义图标/名称/单实例）；开启智能应用控制的机器会被拦截，请用轻量版。
- 真实平台（尤其钉钉 dws 个人身份、飞书 OAuth）需要真人授权步骤，App 内只负责引导与状态展示。
