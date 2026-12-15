import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isSimulatedMessage } from '@unimsg/shared';
import { App as AntApp, Button, Select, Tag } from 'antd';
import { ArrowLeftOutlined, CopyOutlined } from '@ant-design/icons';
import { useAppState } from '../../hooks/useAppState';
import { store } from '../../store';
import type { TraceEntry } from '../../types';
import { formatClock, formatDateTime, formatRelative, shortTrace, STATUS_META } from '../../utils/format';
import { AvatarBadge } from '../../components/AvatarBadge';
import { IdentityTag } from '../../components/IdentityTag';
import { PlatformTag } from '../../components/PlatformTag';
import { StatusBadge } from '../../components/StatusBadge';
import { EmptyState } from '../../components/EmptyState';
import { DrawerSection } from '../../components/DrawerSection';

/**
 * 把后端技术细节翻成客户能看懂的中文（P2-7）。
 * 例：`待办(0.92) via rules` → `规则识别（置信度 0.92）`。
 * 不认识的内容原样返回，绝不臆造。
 */
export function customerTraceDetail(detail?: string): string | undefined {
  if (!detail) return detail;
  const matched = detail.trim().match(/^(.+?)[(（]([\d.]+)[)）]\s*via\s*(rules|llm)\s*$/i);
  if (matched) {
    const source = matched[3].toLowerCase() === 'llm' ? 'AI 识别' : '规则识别';
    return `${source}（置信度 ${matched[2]}）`;
  }
  return detail
    .replace(/\s*via\s*rules\b/gi, '（规则识别）')
    .replace(/\s*via\s*llm\b/gi, '（AI 识别）')
    .replace(/\bconversationId\b/gi, '会话 ID');
}

/** 事件文案与色相：统一走语义变量，明暗主题自动跟随 */
const EVENT_META: Record<string, { label: string; color: string }> = {
  received: { label: '接收', color: 'var(--text-3)' },
  redelivered: { label: '重复推送（幂等）', color: 'var(--text-3)' },
  intent: { label: '意图识别', color: 'var(--brand)' },
  ocr: { label: 'OCR 识别', color: 'var(--brand)' },
  ocr_low_confidence: { label: 'OCR 低置信', color: 'var(--warning)' },
  ocr_failed: { label: 'OCR 失败', color: 'var(--danger)' },
  processing: { label: '处理中', color: 'var(--brand)' },
  replied: { label: '已回复', color: 'var(--text-2)' },
  sent: { label: '已发送', color: 'var(--brand)' },
  sent_unverified: { label: '等待核对', color: 'var(--warning)' },
  sync: { label: '回执同步', color: 'var(--success)' },
  sync_ignored: { label: '忽略回执', color: 'var(--text-3)' },
  synced: { label: '已同步', color: 'var(--success)' },
  failed: { label: '发送失败', color: 'var(--danger)' },
  todo_added: { label: '加入待办', color: 'var(--brand)' },
  todo_updated: { label: '确认待办', color: 'var(--brand)' },
  done: { label: '标记完成', color: 'var(--text-2)' },
};

function eventMeta(event: string) {
  return EVENT_META[event] ?? { label: event, color: 'var(--text-3)' };
}

export function TraceReplay({
  traceId: requestedTraceId,
  onTraceChange,
}: {
  traceId?: string;
  onTraceChange: (traceId: string) => void;
}) {
  const state = useAppState();
  const navigate = useNavigate();
  const { message: toast } = AntApp.useApp();
  const firstTraceId = state.messages[0]?.traceId;
  const [initialTraceId, setInitialTraceId] = useState(firstTraceId);
  const [request, setRequest] = useState<{ traceId: string; log: TraceEntry[] | null }>();
  const traceId = requestedTraceId ?? initialTraceId ?? firstTraceId;
  const selected = traceId ? state.messages.find((m) => m.traceId === traceId) : undefined;
  const receiveRole = selected && (isSimulatedMessage(selected) ? 'mock' : selected.receivedAs);
  const current = request?.traceId === traceId ? request : undefined;
  const log = current?.log ?? [];
  const loading = Boolean(traceId && !current);
  const failed = current?.log === null;

  useEffect(() => {
    if (!initialTraceId && firstTraceId) setInitialTraceId(firstTraceId);
  }, [initialTraceId, firstTraceId]);

  useEffect(() => {
    if (!traceId) return;
    let alive = true;
    store
      .getTrace(traceId)
      .then((result) => {
        if (alive) setRequest({ traceId, log: result.log });
      })
      .catch(() => {
        if (alive) setRequest({ traceId, log: null });
      });
    return () => {
      alive = false;
    };
  }, [traceId, state.messages]);

  const options = useMemo(
    () =>
      state.messages.map((m) => ({
        value: m.traceId,
        label: `${m.sender.name} · ${shortTrace(m.traceId)} · ${formatRelative(m.createdAt)}`,
      })),
    [state.messages],
  );

  // 抽屉头摘要：条数 + 最后一条事件（收起时也能看出"跑到哪一步了"）
  const lastEvent = log.length > 0 ? log[log.length - 1] : undefined;
  const logSummary = lastEvent
    ? `${log.length} 条事件 · ${eventMeta(lastEvent.event).label} ${formatClock(lastEvent.at)}`
    : loading
      ? '加载中…'
      : failed ? '加载失败' : '暂无事件';

  async function copyLog() {
    const text = log
      .map((e) => `${formatDateTime(e.at)}  ${e.event}  ${e.status}${e.detail ? `  ${e.detail}` : ''}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast.success('闭环日志已复制');
    } catch {
      toast.info('当前环境不支持剪贴板，日志已显示在页面上');
    }
  }

  return (
    <div className="trace-replay">
      <header className="trace-replay__head">
        <h2 className="trace-replay__title">发送记录</h2>
        <Select
          aria-label="选择一条消息"
          showSearch
          value={traceId}
          options={options}
          onChange={onTraceChange}
          placeholder="选择一条消息"
          optionFilterProp="label"
        />
      </header>

      {!selected ? (
        <EmptyState
          title="选择一条消息"
          description="先从收件箱选一条消息，或在上方下拉框选择；也可以先去连接账号让真实消息进来。"
          action={
            (
              <div className="empty-state__actions">
                <Button size="small" type="primary" onClick={() => navigate('/inbox')}>
                  去收件箱选一条
                </Button>
                <Button size="small" type="link" onClick={() => navigate('/connect')}>
                  连接账号
                </Button>
              </div>
            )
          }
        />
      ) : (
        <div className="trace-layout">
          <section className="surface-card trace-summary">
            <div className="trace-summary__head">
              <AvatarBadge name={selected.sender.name} platform={selected.platform} size={38} />
              <div className="trace-summary__title">
                <div className="trace-summary__name">{selected.sender.name}</div>
                <div className="trace-summary__meta">
                  <PlatformTag platform={selected.platform} small />
                  <span>{formatDateTime(selected.createdAt)}</span>
                </div>
              </div>
              <StatusBadge status={selected.status} />
            </div>

            <p className="trace-summary__body">{selected.body}</p>

            {/* 身份如实标注：接收身份 + 回写身份（Mock 明确写模拟） */}
            {(receiveRole || selected.delivery) && (
              <div className="trace-summary__identity" aria-label="本条消息的身份">
                {receiveRole && (
                  <IdentityTag role={receiveRole} action="receive" />
                )}
                {selected.delivery?.mode === 'mock' && (
                  <IdentityTag role="mock" action="send" />
                )}
                {selected.delivery?.mode === 'real' && selected.delivery.identity && (
                  <IdentityTag role={selected.delivery.identity} action="send" />
                )}
              </div>
            )}

            <div className="trace-summary__foot">
              <Tag className="mono-tag">{selected.traceId}</Tag>
              <div className="trace-summary__actions">
                <Button
                  size="small"
                  icon={<ArrowLeftOutlined />}
                  onClick={() => navigate(`/inbox/${encodeURIComponent(selected.traceId)}`)}
                >
                  回到消息
                </Button>
                <Button
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={copyLog}
                  disabled={log.length === 0}
                >
                  复制日志
                </Button>
              </div>
            </div>
          </section>

          <DrawerSection
            className="drawer--flush"
            title="闭环日志"
            summary={logSummary}
            defaultOpen
          >
            {failed ? (
              <EmptyState title="日志加载失败" description="请重新打开「发送记录」后再试。" />
            ) : log.length === 0 && !loading ? (
              <EmptyState title="暂无日志" description="这条消息还没有产生闭环事件。" />
            ) : (
              <ol className="trace-events">
                {log.map((entry, index) => {
                  const meta = eventMeta(entry.event);
                  return (
                    <li
                      key={`${entry.event}-${entry.at}-${index}`}
                      className="surface-card trace-event"
                    >
                      <span
                        className="trace-event__dot"
                        style={{ background: meta.color }}
                        aria-hidden="true"
                      />
                      <div className="trace-event__body">
                        <div className="trace-event__head">
                          <span className="trace-event__name" style={{ color: meta.color }}>
                            {meta.label}
                          </span>
                          <span className="trace-event__event mono">{entry.event}</span>
                          <span className="trace-event__status">
                            {STATUS_META[entry.status]?.label ?? entry.status}
                          </span>
                          <span className="trace-event__time">{formatClock(entry.at)}</span>
                        </div>
                        {entry.detail && (
                          <div className="trace-event__detail">{customerTraceDetail(entry.detail)}</div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </DrawerSection>
        </div>
      )}
    </div>
  );
}
