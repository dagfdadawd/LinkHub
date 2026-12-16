/**
 * 连接账号页的「导入历史记录」自助入口：只给 7 天 / 30 天两档。
 *  - 飞书 / 钉钉都走各自后端的只读历史回填接口；
 *  - 只导本人可见、别人发来的消息；历史消息不会触发自动回复/AI 分析（后端打 importedHistory）；
 *  - 平台未连接、或旧后端没有该接口时不显示（不误报可用）。
 */
import { useState } from 'react';
import { App as AntApp, Button, Typography } from 'antd';
import { services } from '../../store';

export interface HistoryImportPanelProps {
  platform: 'feishu' | 'dingtalk';
  /** 导入完成后通知父组件刷新连接状态（如已入库条数变化） */
  onDone?: () => void;
}

const DAY_OPTIONS = [7, 30] as const;

export function HistoryImportPanel({ platform, onDone }: HistoryImportPanelProps) {
  const { message: toast } = AntApp.useApp();
  const [busyDays, setBusyDays] = useState<number | null>(null);
  const [result, setResult] = useState('');

  const available = platform === 'feishu'
    ? Boolean(services.api.feishuHistoryImport)
    : Boolean(services.api.dingtalkHistoryImport);
  if (!available) return null;

  async function run(days: number) {
    if (busyDays !== null) return;
    setBusyDays(days);
    setResult('');
    try {
      const data = platform === 'feishu'
        ? await services.api.feishuHistoryImport!({ days })
        : await services.api.dingtalkHistoryImport!({ hours: days * 24 });
      const parts = [`最近 ${days} 天新入库 ${data.added} 条`];
      if (data.duplicates > 0) parts.push(`重复 ${data.duplicates} 条`);
      if (data.skipped > 0) parts.push(`跳过 ${data.skipped} 条`);
      if (data.failedConversations > 0) parts.push(`${data.failedConversations} 个会话没拉成功`);
      const text = parts.join('，');
      setResult(`导入完成：${text}。`);
      toast.success(`历史记录导入完成：${text}`);
      onDone?.();
    } catch (e) {
      const text = e instanceof Error && e.message ? e.message : '导入失败，请稍后再试';
      setResult(text);
      toast.error(text);
    } finally {
      setBusyDays(null);
    }
  }

  return (
    <div
      data-testid={`history-import-${platform}`}
      style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border, #eee)' }}
    >
      <div style={{ fontWeight: 500 }}>导入历史记录</div>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        把开始用 LinkHub 之前的聊天补进收件箱；只导别人发来的，历史消息不会自动回复，也不做 AI 分析。
      </Typography.Text>
      <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {DAY_OPTIONS.map((days) => (
          <Button
            key={days}
            size="small"
            loading={busyDays === days}
            disabled={busyDays !== null && busyDays !== days}
            onClick={() => void run(days)}
          >
            导入最近 {days} 天
          </Button>
        ))}
        <span style={{ fontSize: 12, opacity: 0.65 }}>30 天可能要多等一会儿</span>
      </div>
      {result && (
        <div role="status" aria-live="polite" style={{ fontSize: 12, marginTop: 6 }}>{result}</div>
      )}
    </div>
  );
}
