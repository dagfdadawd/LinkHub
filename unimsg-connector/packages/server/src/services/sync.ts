/**
 * 回流事件分流：Webhook 同一条入口既要收“新消息”，也要收“状态事件”。
 * 这里把原始回调判定为 status（回流）或 message（新消息）。
 */
export type PlatformEventDecision =
  | { kind: 'status'; traceId?: string; externalId?: string; platformStatus: string }
  | { kind: 'message' };

export const FEISHU_MESSAGE_READ_EVENT = 'im.message.message_read_v1';

/** HTTP 回调与 SDK 长连接统一使用飞书的事件信封。undefined 表示其他事件。 */
export function feishuReadMessageIds(raw: unknown): string[] | undefined {
  const envelope = raw as { header?: { event_type?: unknown }; event?: { message_id_list?: unknown } } | null;
  if (envelope?.header?.event_type !== FEISHU_MESSAGE_READ_EVENT) return undefined;
  const ids = envelope.event?.message_id_list;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && /^om_[\w-]{1,200}$/.test(id)) : [];
}

export function decidePlatformEvent(raw: unknown): PlatformEventDecision {
  const r = raw as Record<string, unknown> | null;
  const ev = (r?.event ?? r?.Event ?? r?.type) as unknown;
  if (ev === 'status' || ev === 'sync' || ev === 'message.status') {
    const traceId = (r?.traceId ?? r?.TraceId) as string | undefined;
    const externalId = (r?.externalId ?? r?.ExternalId) as string | undefined;
    const value = r?.status ?? r?.Status;
    const platformStatus = typeof value === 'string' ? value : '';
    return { kind: 'status', traceId, externalId, platformStatus };
  }
  return { kind: 'message' };
}
