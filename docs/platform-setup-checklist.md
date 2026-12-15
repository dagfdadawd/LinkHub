# 四平台接入 Checklist（从零到日常使用）

> 每接完一个平台跑 `pnpm run doctor`（**必须带 run**——`pnpm doctor` 会被 pnpm 内置命令抢占，无输出退出码 0，看起来像成功实则什么都没跑）。
> 全部凭据只写进 `unimsg-connector/.env`（已 gitignore，交付打包自动排除）。

---

## 0. 启动（不用等任何平台）

Windows 双击 `start.bat`（或 `pnpm --filter @unimsg/server start` + `pnpm --filter @unimsg/web dev`）。
不填凭据 = 全平台 Mock，界面如实标「模拟」，功能全可点。

**存储**：默认 SQLite（`.linkhub-data/linkhub.db`），消息/回放/死信重启不丢；
`STORAGE=file` 回文件快照；`DATA_FILE=none` 纯内存；`STORAGE` 非法值会中文告警。
要求 **Node ≥ 22.13**（node:sqlite 内置，零原生编译依赖）。

---

## 1. 飞书（最快见效：长连接免公网）

- [ ] 开放平台建自建应用 → 拿 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`
- [ ] `FEISHU_STREAM=true`（默认开，免公网回调）；HTTP 回调才需要 Verify Token / Encrypt Key
- [ ] 开通权限：接收消息 + 发送消息；本人身份收发需管理员开通
- 坑：`pnpm run doctor --platform=feishu` PASS 只代表 token 可换；真实收发要应用发布版本生效

## 2. 钉钉（Stream 免公网）

- [ ] 开放平台建企业内部应用 → `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET`
- [ ] `DINGTALK_STREAM=true`（HTTP 回调才需要 AES Token/Key）
- [ ] 群聊只推 @机器人 的消息（平台规则，材料里如实说明）
- 坑：本人身份走 `dws` CLI，需要企业管理员开「CLI 访问管理」+ 首次真人授权

## 3. 微信个人版（RPA 补充通道）

- [ ] 本机装 Python + `scripts/wechat-rpa` 依赖（pyautogui/pyperclip/pywin32/uiautomation）
- [ ] 登录微信桌面端：3.9.x 可自动轮询接收；4.x 用「按需拉取」（收件箱 → 从微信拉取当前会话）
- [ ] `WECHAT_MODE=real` + 启动 RPA 桥（`--mode rpa`）
- [ ] 搜索后核对微信聊天标题，再点「确认并发送」。微信 3.9.x 和 4.x 都需要手动确认。
- 有账号风控风险，只当补充通道。

## 4. 邮箱（IMAP，任意数量/服务商）

- [ ] `MAIL_<KEY>_ADDRESS` / `MAIL_<KEY>_AUTH_CODE`（授权码，不是登录密码）
- [ ] 企业邮箱若关了 IMAP 先去服务商后台开启
- 附件可直接在 LinkHub 内下载（按 UID 重取原信解析）

---

## 日常使用

| 页面 | 用法 |
|---|---|
| 收件箱 | 四平台混排，渠道/状态筛选，WebSocket 实时 |
| 详情 | AI 意图/摘要/草稿（未配 LLM 自动回退规则并标注）、回复/引用/转发/待办/优先级 |
| 待办 | 「周五前交」自动识别截止时间，按期排序 |
| 回放 | 按 traceId 查全链路，出问题贴 ID 即查 |
| 账号 | 每平台模式/身份/凭据状态 + 一键自检 |

**AI 是部署方自备的**：连接页「AI 模型（可选）」填任意 OpenAI 兼容 API Key（火山/DeepSeek/通义/智谱皆可），不配不影响收发。
