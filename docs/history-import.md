# 历史聊天记录回填（飞书 / 钉钉 / 邮箱）

> 目标：把「开始用 LinkHub 之前」或「电脑关机期间」的聊天记录补进收件箱。
> 原则：只读拉取、只导本人可见的会话、幂等去重（`(platform, externalId)`）、历史消息不触发自动回复/AI 云分析。
> 微信除外：微信必须本机在线，历史只能手动导入（`importedExcerpt` / 微信助手手动导入流程）。

## 1. 飞书：回填最近 N 小时（`FEISHU_USER_BACKFILL_HOURS`）

- 配置：`FEISHU_USER_BACKFILL_HOURS=168`（单位小时，0–720，默认 0；0 = 只建基线不收历史）。
- 行为：没有水位的会话（首次授权/首次轮询，或清空水位后）从 `now - N 小时` 开始拉；已有水位的会话继续按水位增量拉，不受影响。
- 想让**已有会话**也回填：删掉该账号的水位文件再重启（先备份）：
  - 非隔离档：`FEISHU_USER_STATE_FILE`；未设时是 `<DATA_DIR>/feishu-user-receive.json`（无 DATA_DIR 时仓库根 `.feishu-user-receive.json`）
  - 隔离档：`<DATA_DIR>/feishu-accounts/<ownerId 的 sha256>.receive.json`（线上一般是 `/root/linkhub-iso-data/feishu-accounts/`）
  - 也可只清 `chats` / `checkedAt` 字段，保留 `selfOpenId`。
- 回填消息带 `importedHistory` 标记：入库后只写 `received` + `history_import` 记录，**不触发自动回复、不做 AI/OCR 云端分析**；`createdAt` 用平台原始发送时间。
- 边界：只拉本人可见会话；群聊默认只收 @ 本人（`FEISHU_WATCH_GROUPS` 除外）；自己发的（只收别人发来的）、撤回、系统消息不导入；图片/文件/语音只映射为文字占位；每会话每轮最多 3 页 150 条、每轮最多 `FEISHU_USER_CHAT_LIMIT`（默认 20）个会话，多轮续拉；最长 30 天；需飞书应用具备读消息权限（未认证企业可能被限制）。
- 说明：每轮 150 条是单会话单轮上限。如果某个会话 7 天内超过 150 条，第一轮回填 150 条后，下一轮会按水位继续增量拉剩下的（这些后续批次按普通消息处理，不享受「回填免自动回复」标记——有自动回复规则时请先关闭规则再回填）。

## 2. 钉钉：启动/登录后自动回填最近 N 小时（`DINGTALK_HISTORY_BACKFILL_HOURS`）

- 配置：
  - `DINGTALK_HISTORY_BACKFILL_HOURS=168`（单位小时，0–720，默认 0；0 = 关闭自动回填）
  - `DINGTALK_HISTORY_MAX_ITEMS=2000`（单会话最多拉多少条，最大 5000）
- 自动触发：服务启动后、或钉钉本人身份登录成功后（隔离档按账号各自触发）。读取 `dws chat +recent-conversations` 找到窗口内有消息的全部会话，再逐个 `dws chat +chat-messages` 拉取（升序、全部分页、有上限）。
- 入库：映射成统一消息，`externalId = dingtalk:<messageId>`（与实时事件流共用幂等键，不会重复）；`createdAt` 用钉钉原始时间；带 `importedHistory` 标记——**不触发自动回复、不做 AI/OCR 云端分析**。
- 只导别人发来的消息；自己发的跳过（与飞书一致，避免与 LinkHub 自己的发送记录重复）。图片/文件等只保留文字占位。
- 手动触发：`POST /api/dingtalk/personal/history-import`（Bearer）
  - body：`{ "hours": 168 }` 或 `{ "start": "2026-12-09T00:00:00+08:00", "end": "2026-12-16T23:00:00+08:00" }`
  - 非隔离档仅机器主人可调（`/api/dingtalk/personal` 前缀的 ownerOnly）；隔离档只导当前登录账号自己的会话。
- 依赖：服务器/本机的 `dws` 已登录（`dws auth status` authenticated），且企业允许 CLI 访问；否则自动回填只会在日志里提示失败，不影响正常收信。dws 无历史接口/旧版本时也会失败提示。
- 已知边界：只导窗口内有新消息的会话（`+recent-conversations` 语义）；`+chat-messages` 单会话最多 `DINGTALK_HISTORY_MAX_ITEMS` 条；dws 返回的 `createTime` 无时区，按北京时间解析；附件只保留文字占位、不下载资源。
- 自动补全的时机：本地版每次启动后端/登录成功时跑一次（重复窗口靠幂等去重；关机期间的新消息不依赖事件流，开机后由回填补上）；在线版需重新部署并设置同样的环境变量。

## 3. 邮箱 / 离线 / 微信

- 邮箱：离线期间的新邮件在邮箱服务器上，重启后按 UID 水位自动补收；首次使用前的旧邮件默认只建基线（不灌历史）。
- 飞书/钉钉：离线期间的消息在下次启动/登录后按上面方式补；飞书增量水位会在重启后续传。
- 微信：必须本机微信与微信助手在线，不能离线收；历史只能手动导入（只读存档，不触发自动回复）。
- 在线部署版：服务器 24 小时在线时，飞书/钉钉/邮箱在云端轮询/订阅，不依赖你的电脑开机；微信仍依赖你电脑上的助手。重新部署后若要 7 天回填，记得设置上面的环境变量（隔离档还要清对应账号的飞书水位文件）。
