# 同一 WorkBuddy 地址：评委自备账号的真实收发

本模式是**同一 HTTPS 地址、同一个 LinkHub 后端、不同的 LinkHub 登录账号**。每位评委自行注册并授权自己的钉钉、邮箱和飞书（飞书使用自己组织自建应用的 App ID / App Secret），微信可通过桌面版「微信助手」连接。不使用旧的共用 reviewer 账号，也不让评委把密码、设备码或邮箱授权码发给项目组。旧部署保持原行为，只有明确启用开关才进入本模式。

## 部署前提

- 使用能持续运行 Node 服务、挂载持久化数据卷、转发 WebSocket 的 WorkBuddy 发布环境。单个静态 HTML 的 `workbuddy:build`、模拟评审的 `compose.review.yml` 均不适用。
- 在 WorkBuddy 的部署设置里配置环境变量。为隔离版单独建空数据卷，不复用或打包之前的 `.env`、`.data`、dws 配置、用户库和个人消息。部署只运行**一个**服务进程，不做多副本共享写。
- 钉钉需要兼容运行环境的官方 dws CLI；先在服务所在环境确认该二进制可运行、支持设备码授权和账号级凭证目录，评委所在组织也需允许使用钉钉 CLI。不要用现有 Alpine 镜像直接跑依赖 glibc 的二进制。评委只需用自己的手机或浏览器完成官方授权，不在评委端安装命令行工具。用两套真实账号确认这个 dws 版本不会绕过各自的凭证目录、改用同一个系统钥匙串；没有确认前，不要开放钉钉连接。
- 邮箱需要服务商支持 IMAP/SMTP 和邮箱授权码。服务器必须能建立相应的出站 TLS 连接。公开部署不接受用户提交自定义服务器地址，避免用探测功能访问内网。若服务商关闭了密码式 SMTP/IMAP 认证，即使有邮箱账号也不能用该授权方式。
- HTTPS、邀请码和数据卷访问权限必须确认。部署管理员能接触持久卷：原始邮件授权码在服务器受限的文件里，并非端到端加密。比赛结束按事先约定撤销授权、停用测试入口并清理数据。不要用日常工作邮箱或生产数据验收。

## 构建与运行（使用 WorkBuddy 提供的实际端口）

用项目已锁定的 pnpm 版本安装依赖。以前端同源发布模式构建：

```sh
VITE_API_BASE=/ VITE_SESSION_ONLY=true pnpm --filter @unimsg/web build
```

对应 WorkBuddy 服务端变量（占位符需替换，邀请码只在 WorkBuddy 密钥设置里保存）：

```dotenv
LINKHUB_ACCOUNT_ISOLATION=true
LINKHUB_SKIP_ENV_FILE=true
LINKHUB_REVIEW_SERVER=0
NODE_ENV=production
AUTH_REQUIRE_LOGIN=true
AUTH_REGISTRATION=open
AUTH_SIGNUP_CODE=<本次评审专用的至少16字符随机邀请码>
SERVER_HOST=0.0.0.0
SERVER_PORT=<WorkBuddy分配的端口>
STORAGE=sqlite
DATA_DIR=<本次评审独立的绝对持久卷路径>
WEB_DIST=<packages/web/dist的绝对路径>
DWS_BIN=<已验证的官方dws绝对路径>
DINGTALK_MODE=auto
DINGTALK_USER_RECEIVE=auto
MAIL_ENABLED=true
FEISHU_MODE=mock
WECHAT_MODE=mock
LINKHUB_DESKTOP_ASSIST=off
```

启动：`pnpm --filter @unimsg/server start`。确认公开 HTTPS 入口的健康接口返回 `accountIsolation: true`。此模式开放按账号隔离的钉钉、邮箱和飞书连接（飞书由账号自行填写本组织自建应用的 App ID / App Secret 后授权），微信通过账号级「微信助手」（用户电脑上的脚本主动拉取，无需公网地址）连接。不开放整机级平台桥、整机设置和机器人配置入口。

## 评委怎么用

1. 在同一地址用邀请码各自注册或登录，不共用密码。
2. 「连接账号 → 钉钉 → 本人账号登录」生成设备码，打开**钉钉官方授权页**，确认后回到 LinkHub。不要打开开发者后台创建应用。
3. 「连接账号 → 邮箱 → 添加邮箱账号」选择支持的服务商，填本人测试邮箱和授权码，先测试再保存。首次轮询只建立基线，不导入历史邮件；显示已验证后等一个轮询周期，再发一封新测试邮件。
4. 「连接账号 → 飞书」先填本组织自建应用的 App ID 和 App Secret，再点「连接飞书本人账号」完成授权；若提示重定向 URL 有误，按页面给出的地址请飞书管理员在应用后台登记一次。
5. 用两个 LinkHub 账号、两套各不相同的钉钉、邮箱和飞书并行验证：A、B 分别收到自己的测试消息并回复，对端核对真实发送身份；A 断开或重新授权不能影响 B；两边看板、消息、附件、实时推送不串。重启后再验证一次。
6. 只有在 WorkBuddy 上真实账号通过这组检查后，才把链接写入决赛交付材料。仅有自动化测试或测试夹具成功，不等于线上真实收发或达到持续在线要求。
