# LinkHub 赛题 A 设计说明

LinkHub 将飞书、钉钉等平台的消息和待办汇总到一个收件箱。处理人可核对模型摘录的待办原文、确认标题和截止时间，再编辑回复并向原会话发送文本或文件。以同一个 `traceId` 核对来信、投递反馈与待办完成记录。参赛主链路使用飞书和钉钉的官方接口。

## 业务闭环

```mermaid
flowchart TB
    A[平台来信] --> B[验签或已认证长连接]
    B --> C[标准化和幂等入库]
    C --> D[统一收件箱和待办]
    D --> T[核对并保存待办]
    D --> E[人员编辑并回复]
    E --> F[按平台发送文本和文件]
    F --> G[接口受理 已发送]
    G --> H[飞书机器人单聊已读回执 已同步]
    F --> I[全部或部分失败]
    C --> J[按 traceId 回放]
    T --> J
    E --> J
    G --> J
    H --> J
    I --> J
```

平台回推由 `(platform, externalId)` 去重。回复通过异步发送任务推进 `received → processing → replied → sent`。飞书机器人单聊可订阅已读事件，按出站 `message_id` 把单条发送推进为 `synced`。多段发送与其他真实通道保留受理状态，以对方客户端内容作为现场交付证据。Mock 单独记录模拟发送与模拟回流。人工标记进度也在回放中注明来源。平台已受理部分内容时，回放记录已受理项数与失败原因，整笔自动重试停止。

从待办页打开一条旧消息时，即使会话里已有新消息，人工回复和待办完成仍记录在这条待办的 `traceId` 下。失败回复需要重发文件时，用户可以重新选取文件再发送。

## 系统架构

```mermaid
flowchart TB
    P[飞书 钉钉 邮箱 个人微信桥] <-->|API 回调或轮询| C[平台连接器]
    W[React 收件箱 账号连接 回放] <-->|REST 和 WebSocket| E[Express 会话与业务路由]
    E <--> S[消息服务 状态机 限流]
    C <--> S
    S <--> D[(SQLite 消息 回放 死信)]
    S --> L[OpenAI 兼容模型或规则]
```

前后端复用 `packages/shared` 的 `UnifiedMessage`。适配器负责把平台原始报文统一成来源、会话、正文、附件、状态和归属，并把回复转回平台请求格式。生产镜像由同一个 Node 服务托管前端、REST 和 WebSocket。账号会话校验覆盖消息、附件与引用，平台配置由机器主人维护。

| 接入 | 实现与现场条件 |
| --- | --- |
| 飞书 | 官方 SDK 长连接或 HTTP 回调，机器人发送走消息和资源 API。本人授权收发另走 OAuth 和轮询 |
| 钉钉 | 官方 Stream 接收与机器人 API 发送。机器人群接收按 @ 事件验收，本人通道需企业开放 CLI 权限 |
| 邮箱、个人微信 | IMAP/SMTP 与桌面桥分别提供补充通道，个人微信桥需要本地 Windows 桌面会话 |

## 核心接口和表结构

| 接口 | 请求与结果 |
| --- | --- |
| `POST /api/webhook/:platform` | 对平台事件验签并入库。重复消息返回 `duplicate: true` |
| `GET /api/messages` | 当前账号的统一收件箱，支持平台、状态、正文查询和游标分页 |
| `POST /api/messages/:id/reply` | 提交 `text` 或 `attachments`，可指定 `identity`，返回 `202` 与 `taskId`。WebSocket 推送结果 |
| `POST /api/messages/compose` | 提交平台、会话与内容，向指定平台主动发送文本或文件 |
| `POST /api/messages/:id/todo` | 将消息列为待办。传 `{ todo: { title?, dueAt? } }` 可保存标题和 ISO 8601 截止时间，并在同一回放记录人工确认 |
| `GET /api/messages/trace/:traceId` | 返回当前账号可见的消息和有序事件 |

| SQLite 表 | 主键与关键字段 |
| --- | --- |
| `messages` | `trace_id` 主键，`(platform, external_id)` 唯一。列存状态及时间，`data` 保存完整消息、归属和投递信息 |
| `traces` | `(trace_id, seq)` 主键，`at` 与 `data` 保存事件时间和细节 |
| `dlq` | 自增 `seq` 主键，`at` 与 `data` 保存未完成投递和原因 |

Docker 把 SQLite、账号文件和应用运行数据放入 `/app/data` 命名卷。持久化部署采用单实例模式。[接口与配置参考](reference.md)

## 独立部署与验收

在安装 Docker Engine 24+ 和 Docker Compose v2.24+ 的环境中，把源码解压或检出到服务器。进入 `unimsg-connector`，在没有平台配置的新环境中执行以下命令。应用默认发布到宿主机回环地址，远程浏览器通过 SSH 隧道或 HTTPS 反向代理访问。

```bash
docker compose up --build --wait --wait-timeout 120
docker compose exec -T app node scripts/deployment-smoke.mjs http://127.0.0.1:3001 write
docker compose up --force-recreate --wait --wait-timeout 120
docker compose exec -T app node scripts/deployment-smoke.mjs http://127.0.0.1:3001 verify
```

冒烟使用全新的测试数据卷和模拟通道。它检查生产登录、静态资源和两条闭环。每条闭环包含确认待办、带文件回复、模拟状态回流与标记完成。重建后复核账号、待办字段、文件元数据和有序回放。[部署指南](deploy.md)

| 平台 | 指定服务器现场验收 |
| --- | --- |
| 飞书 | 用测试账号私聊机器人，核对原消息、待办及回复，按消息编号对照飞书客户端与回放中的已读事件 |
| 钉钉 | 从企业机器人会话发来测试消息，在 LinkHub 回复并附小文件。用对方客户端打开文件，核对同一条回放 |

[平台配置](platform-setup-checklist.md) · [演示分镜](demo-script.md)

## AI 服务集成

`services/llm.ts` 在消息入库后异步调用 `POST {LLM_ENDPOINT}/chat/completions`，通过 `LLM_PROVIDER`、`LLM_ENDPOINT`、`LLM_MODEL` 和服务端 `LLM_API_KEY` 配置。一次调用生成意图、回复草稿和可选待办建议。待办建议中的证据与截止措辞必须能在原文核对。用户在详情页核对后保存正式的待办标题与截止时间，并自行决定回复内容与发送时机。低置信结果只展示标有低精度的分析和回复草稿。调用超时、服务错误或核心字段无效时使用本地规则。OCR 保留为扩展接口。[AI 集成说明](ai-integration.md)
