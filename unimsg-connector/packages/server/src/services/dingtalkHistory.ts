/**
 * 钉钉聊天记录历史回填（只读）：用本人已登录的 dws 拉取最近 N 小时的会话消息并入库。
 *
 *  - 只读：只调用 `dws chat +recent-conversations` / `dws chat +chat-messages`，绝不发送消息；
 *  - 只导「本人可见」的会话；只导别人发来的消息（自己发的跳过，与飞书本人轮询口径一致，
 *    也避免与 LinkHub 已经记录的发送重复）；
 *  - externalId 统一为 `dingtalk:<messageId>`，与实时事件流共用幂等键，重复拉取不会重复入库；
 *  - 消息带 `importedHistory`（由 ingestUnified 跳过自动回复/AI 云分析），createdAt 用原始发送时间；
 *  - 时间参数按北京时间（+08:00）传给 dws；dws 返回的 createTime 无时区，按北京时间解析
 *    （本机与 docker-compose 都设了 TZ=Asia/Shanghai）。
 */
import { Platform, MsgStatus, type UnifiedMessage } from '@unimsg/shared';
import { genTraceId } from '../connectors/base';
import { dingtalkPersonalClient, type DwsRunResult } from '../connectors/dingtalkPersonal';
import { accountIsolationEnabled, platformAccountOwner, platformAccountScope } from './platformAccountIsolation';
import type { MessageService } from './message';

export class DingtalkHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DingtalkHistoryError';
  }
}

export interface DingtalkHistoryConversation {
  conversationId: string;
  name?: string;
  type?: string;
  latestMessageTime?: string;
}

export interface DingtalkHistoryRawMessage {
  conversationId?: string;
  createTime?: string;
  messageId?: string;
  messageType?: string;
  sender?: string;
  senderId?: string;
  text?: string;
}

export type DingtalkHistoryRunner = (args: string[], opts?: { timeoutMs?: number }) => Promise<DwsRunResult>;

export interface ImportDingtalkHistoryOptions {
  /** 隔离档必填；非隔离档忽略（以机器主人身份入库） */
  ownerId?: string;
  /** 回填最近多少小时（默认读 DINGTALK_HISTORY_BACKFILL_HOURS，1–720） */
  hours?: number;
  startMs?: number;
  endMs?: number;
  maxItemsPerChat?: number;
  now?: number;
  /** 单测注入；注入后不再调用真实 dws / 不做登录探测 */
  run?: DingtalkHistoryRunner;
  selfOpenDingtalkId?: string;
  selfName?: string;
  log?: (line: string) => void;
}

export interface DingtalkHistorySummary {
  ownerId?: string;
  hours: number;
  conversations: number;
  fetchedMessages: number;
  added: number;
  duplicates: number;
  skipped: number;
  failedConversations: number;
  durationMs: number;
  errors: string[];
}

const MAX_HISTORY_HOURS = 720;
const DEFAULT_MAX_ITEMS_PER_CHAT = 2000;

/** 自动回填的小时数：0 = 关闭；非法值按 0；最大 720 小时（30 天）。 */
export function dingtalkHistoryBackfillHours(): number {
  const raw = Number(process.env.DINGTALK_HISTORY_BACKFILL_HOURS ?? '0');
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(MAX_HISTORY_HOURS, Math.round(raw));
}

function maxItemsPerChatOf(opts: ImportDingtalkHistoryOptions): number {
  const envRaw = Number(process.env.DINGTALK_HISTORY_MAX_ITEMS ?? '');
  const candidate = opts.maxItemsPerChat ?? (Number.isFinite(envRaw) && envRaw > 0 ? envRaw : DEFAULT_MAX_ITEMS_PER_CHAT);
  return Math.min(5000, Math.max(1, Math.floor(candidate)));
}

/** 毫秒 → `YYYY-MM-DDTHH:mm:ss+08:00`（北京时间，避免服务器时区不同导致偏移） */
export function formatDwsTime(ms: number): string {
  const d = new Date(ms + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
    + `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+08:00`;
}

/**
 * 解析 dws 历史消息的 createTime。
 * 真实 dws 返回 `YYYY-MM-DD HH:mm:ss`（无时区，按北京时间处理）；若已带时区则按 Date.parse。
 */
export function parseDwsCreateTime(raw: unknown, fallbackMs = Date.now()): number {
  if (typeof raw !== 'string' || !raw.trim()) return fallbackMs;
  const s = raw.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : fallbackMs;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : fallbackMs;
  }
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5], +(m[6] ?? '0'));
}

function tryParseJson(text: string): any {
  try {
    return JSON.parse(text.trim());
  } catch {
    return undefined;
  }
}

function safeErr(r: DwsRunResult, json?: any): string {
  if (r.timedOut) return '读取超时';
  if (r.spawnError) return 'dws 不可用';
  const fromJson = json?.error?.message ?? json?.message ?? json?.error;
  const raw = typeof fromJson === 'string' && fromJson.trim()
    ? fromJson.trim() : (r.stderr || r.stdout || '').trim();
  return raw ? raw.split(/\r?\n/).slice(0, 2).join(' ').slice(0, 240) : `dws 退出码 ${r.code}`;
}

/** 历史消息 → 统一消息（纯函数，单测直接覆盖）。自己发的/无正文的返回 null。 */
export function mapDingtalkHistoryMessage(
  raw: DingtalkHistoryRawMessage,
  conv: DingtalkHistoryConversation,
  opts: { selfOpenDingtalkId?: string; selfName?: string; now?: number } = {},
): UnifiedMessage | null {
  const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim() : '';
  if (!messageId) return null;
  const senderId = typeof raw.senderId === 'string' ? raw.senderId.trim() : '';
  const senderName = typeof raw.sender === 'string' && raw.sender.trim() ? raw.sender.trim() : (senderId || '未知');
  // 自己发的消息跳过（与飞书本人轮询一致，也避免和 LinkHub 自己的发送记录重复）
  if (opts.selfOpenDingtalkId && senderId && senderId === opts.selfOpenDingtalkId) return null;
  if (!opts.selfOpenDingtalkId && opts.selfName && senderName === opts.selfName) return null;

  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  const mt = (raw.messageType ?? '').toLowerCase();
  let type: UnifiedMessage['type'] = 'text';
  let body = text;
  if (mt === 'picture' || mt === 'image') { type = 'image'; body = text || '[图片]'; }
  else if (mt === 'file') { type = 'file'; body = text || '[文件]'; }
  else if (mt === 'audio' || mt === 'voice') { type = 'file'; body = text || '[语音]'; }
  else if (mt === 'video') { type = 'file'; body = text || '[视频]'; }
  else if (mt === 'interactivecard' || mt === 'interactive_card') { type = 'text'; body = text || '[卡片消息]'; }
  else if (mt === 'text' || mt === 'richtext' || mt === 'rich_text' || mt === 'markdown' || !mt) { type = 'text'; body = text; }
  else { type = 'text'; body = text; }
  if (!body) return null;

  const createdAtMs = parseDwsCreateTime(raw.createTime, opts.now ?? Date.now());
  const createdAt = new Date(createdAtMs).toISOString();
  const conversationId = conv.conversationId || (typeof raw.conversationId === 'string' ? raw.conversationId : '');
  if (!conversationId) return null;
  return {
    traceId: genTraceId(),
    platform: Platform.DINGTALK,
    // 与实时事件流同一约定：见 mapPersonalEventToMessage（externalId = dingtalk:<openMessageId>）
    externalId: `dingtalk:${messageId}`,
    sender: { id: senderId || 'unknown', name: senderName },
    conversation: {
      id: conversationId,
      type: conv.type === 'direct' ? 'p2p' : 'group',
      ...(conv.name ? { title: conv.name } : {}),
    },
    type,
    body,
    receivedAs: 'user',
    direction: 'in',
    status: MsgStatus.RECEIVED,
    importedHistory: true,
    createdAt,
    updatedAt: createdAt,
  };
}

async function fetchRecentConversations(
  run: DingtalkHistoryRunner,
  startMs: number,
  endMs: number,
  log: (line: string) => void,
): Promise<DingtalkHistoryConversation[]> {
  const byId = new Map<string, DingtalkHistoryConversation>();
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < 20; page += 1) {
    const args = [
      'chat', '+recent-conversations',
      '--start', formatDwsTime(startMs), '--end', formatDwsTime(endMs),
      '--limit', '100', '-f', 'json',
    ];
    if (cursor) args.push('--cursor', cursor);
    const r = await run(args, { timeoutMs: 60_000 });
    const json = tryParseJson(r.stdout);
    if (r.spawnError || r.timedOut || r.code !== 0 || !json) {
      throw new DingtalkHistoryError(`读取钉钉会话列表失败：${safeErr(r, json)}`);
    }
    const data = json.data ?? json;
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    for (const c of list) {
      const id = typeof c?.conversationId === 'string' ? c.conversationId.trim() : '';
      if (!id || byId.has(id)) continue;
      byId.set(id, {
        conversationId: id,
        ...(typeof c.name === 'string' && c.name ? { name: c.name } : {}),
        ...(typeof c.type === 'string' && c.type ? { type: c.type } : {}),
        ...(typeof c.latestMessageTime === 'string' ? { latestMessageTime: c.latestMessageTime } : {}),
      });
    }
    complete = data?.complete === true;
    const next = json.meta?.pagination?.next_token ?? json.meta?.pagination?.nextToken
      ?? data?.next_token ?? data?.nextToken;
    if (complete || !next || next === cursor) break;
    cursor = String(next);
  }
  if (!complete && byId.size >= 100) log('[dingtalk-history] 会话列表未完全翻完，可能只导入了部分会话。');
  return [...byId.values()];
}

async function fetchConversationMessages(
  run: DingtalkHistoryRunner,
  conv: DingtalkHistoryConversation,
  startMs: number,
  endMs: number,
  maxItems: number,
): Promise<{ messages: DingtalkHistoryRawMessage[]; complete: boolean }> {
  const args = [
    'chat', '+chat-messages',
    '--conversation-id', conv.conversationId,
    '--start', formatDwsTime(startMs), '--end', formatDwsTime(endMs),
    '--order', 'asc', '--page-all', '--page-limit', '50', '--max-items', String(maxItems),
    '-f', 'json',
  ];
  const r = await run(args, { timeoutMs: 90_000 });
  const json = tryParseJson(r.stdout);
  if (r.spawnError || r.timedOut || r.code !== 0 || !json) {
    throw new DingtalkHistoryError(`读取会话消息失败（${conv.name || conv.conversationId}）：${safeErr(r, json)}`);
  }
  const messages = Array.isArray(json.messages) ? json.messages
    : Array.isArray(json.data?.messages) ? json.data.messages : [];
  return { messages, complete: json.complete !== false };
}

/**
 * 执行一次钉钉历史回填。
 * 非隔离档以机器主人身份入库；隔离档必须在当前登录账号作用域内（或显式传 ownerId）。
 */
export async function importDingtalkHistory(
  svc: MessageService,
  opts: ImportDingtalkHistoryOptions = {},
): Promise<DingtalkHistorySummary> {
  const isolated = accountIsolationEnabled();
  const ownerId = isolated ? (opts.ownerId ?? platformAccountOwner() ?? undefined) : undefined;
  if (isolated && !ownerId) throw new DingtalkHistoryError('请先登录自己的 LinkHub 账号。');
  const scope = <T>(fn: () => T): T => (ownerId ? platformAccountScope(ownerId, fn) : fn());
  const log = opts.log ?? ((line: string) => console.log(line));

  const now = opts.now ?? Date.now();
  const hours = Math.min(
    MAX_HISTORY_HOURS,
    Math.max(1, Math.round(opts.hours ?? (dingtalkHistoryBackfillHours() || 168))),
  );
  const endMs = opts.endMs ?? now;
  const startMs = opts.startMs ?? (endMs - hours * 3600_000);
  if (!(endMs > startMs)) throw new DingtalkHistoryError('时间范围不合法：结束时间必须晚于开始时间。');
  if (endMs - startMs > MAX_HISTORY_HOURS * 3600_000) {
    throw new DingtalkHistoryError(`时间范围最长 ${MAX_HISTORY_HOURS} 小时（30 天）。`);
  }
  const maxItems = maxItemsPerChatOf(opts);

  const run: DingtalkHistoryRunner = opts.run
    ?? ((args, o) => scope(() => dingtalkPersonalClient().run(args, o)));

  let selfOpenDingtalkId = opts.selfOpenDingtalkId;
  let selfName = opts.selfName;
  if (!opts.run) {
    const auth = await scope(() => dingtalkPersonalClient().authStatus());
    if (!auth.available) throw new DingtalkHistoryError('钉钉工具不可用，请联系部署者检查安装。');
    if (!auth.authenticated) throw new DingtalkHistoryError('钉钉本人身份还没登录，无法回填历史。');
    if (!selfName && auth.userName) selfName = auth.userName;
    if (!selfOpenDingtalkId) {
      selfOpenDingtalkId = await scope(() => dingtalkPersonalClient().getSelfOpenDingtalkId()).catch(() => undefined);
    }
  }

  const startedAt = Date.now();
  const summary: DingtalkHistorySummary = {
    ...(ownerId ? { ownerId } : {}),
    hours,
    conversations: 0,
    fetchedMessages: 0,
    added: 0,
    duplicates: 0,
    skipped: 0,
    failedConversations: 0,
    durationMs: 0,
    errors: [],
  };
  log(`[dingtalk-history] 开始回填最近 ${hours} 小时（${formatDwsTime(startMs)} ~ ${formatDwsTime(endMs)}）…`);
  const conversations = await fetchRecentConversations(run, startMs, endMs, log);
  summary.conversations = conversations.length;
  for (const conv of conversations) {
    try {
      const { messages, complete } = await fetchConversationMessages(run, conv, startMs, endMs, maxItems);
      summary.fetchedMessages += messages.length;
      if (!complete) log(`[dingtalk-history] 会话「${conv.name || conv.conversationId}」消息未完全翻完（已到上限）。`);
      for (const raw of messages) {
        const msg = mapDingtalkHistoryMessage(raw, conv, {
          ...(selfOpenDingtalkId ? { selfOpenDingtalkId } : {}),
          ...(selfName ? { selfName } : {}),
          now,
        });
        if (!msg) { summary.skipped += 1; continue; }
        try {
          const res = await svc.ingestUnified(Platform.DINGTALK, msg, ownerId);
          if (res.duplicate) summary.duplicates += 1;
          else summary.added += 1;
        } catch (e) {
          summary.skipped += 1;
          summary.errors.push(`入库失败：${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
        }
      }
    } catch (e) {
      summary.failedConversations += 1;
      const message = e instanceof Error ? e.message : String(e);
      summary.errors.push(message.slice(0, 240));
      if (summary.errors.length > 8) summary.errors.length = 8;
    }
  }
  summary.durationMs = Date.now() - startedAt;
  log(`[dingtalk-history] 完成：会话 ${summary.conversations}，拉取 ${summary.fetchedMessages} 条，`
    + `新入库 ${summary.added} 条，重复 ${summary.duplicates} 条，跳过 ${summary.skipped} 条`
    + `${summary.failedConversations ? `，失败会话 ${summary.failedConversations}` : ''}（${summary.durationMs}ms）`);
  return summary;
}

const inFlight = new Set<string>();

/**
 * 自动回填入口（启动/登录成功时调用）：读 DINGTALK_HISTORY_BACKFILL_HOURS，<=0 时什么都不做。
 * 同一账号同时只跑一个回填；失败只记日志，不影响服务启动。
 */
export async function autoImportDingtalkHistory(svc: MessageService, ownerId?: string): Promise<void> {
  // 单测里不自动跑（测试环境会继承开发机 .env；本函数只做真实启动/登录时的自动触发）。
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test') return;
  const hours = dingtalkHistoryBackfillHours();
  if (hours <= 0) return;
  const key = accountIsolationEnabled() ? (ownerId ?? '__missing_owner__') : '__machine__';
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    await importDingtalkHistory(svc, { ...(ownerId ? { ownerId } : {}), hours, log: (line) => console.log(line) });
  } catch (e) {
    console.warn('[dingtalk-history] 自动回填未完成：', e instanceof Error ? e.message : String(e));
  } finally {
    inFlight.delete(key);
  }
}
