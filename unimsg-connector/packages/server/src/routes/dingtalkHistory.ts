/**
 * 钉钉聊天记录历史回填接口（只读拉取 dws 历史消息入库，不发送任何消息）：
 *   POST /api/dingtalk/personal/history-import
 *     body: { hours?: number(1–720) | start?: ISO 时间, end?: ISO 时间 }
 *   鉴权：Bearer；非隔离档额外由 /api/dingtalk/personal 前缀的 ownerOnly 守卫限制为机器主人。
 *   隔离档只导入当前登录账号自己的钉钉会话。
 */
import { Router, type Request, type Response } from 'express';
import type { MessageService } from '../services/message';
import {
  DingtalkHistoryError, dingtalkHistoryBackfillHours, importDingtalkHistory,
} from '../services/dingtalkHistory';

function parseTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const t = Date.parse(value.trim());
  return Number.isFinite(t) ? t : NaN;
}

export function dingtalkHistoryRouter(svc: MessageService): Router {
  const r = Router();
  r.post('/dingtalk/personal/history-import', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as { hours?: unknown; start?: unknown; end?: unknown };
    let hours: number | undefined;
    if (body.hours !== undefined && body.hours !== null) {
      const n = Number(body.hours);
      if (!Number.isFinite(n) || n < 1 || n > 720) {
        res.status(400).json({ ok: false, error: 'hours 需要是 1–720 之间的数字（最多 30 天）。' });
        return;
      }
      hours = Math.floor(n);
    }
    const startMs = parseTime(body.start);
    const endMs = parseTime(body.end);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      res.status(400).json({ ok: false, error: 'start / end 需要是 ISO 时间，例如 2026-12-09T00:00:00+08:00。' });
      return;
    }
    if ((startMs === undefined) !== (endMs === undefined)) {
      res.status(400).json({ ok: false, error: 'start 和 end 要么都传，要么都别传（只传 hours 即可）。' });
      return;
    }
    if (startMs !== undefined && endMs !== undefined && endMs <= startMs) {
      res.status(400).json({ ok: false, error: '结束时间必须晚于开始时间。' });
      return;
    }
    try {
      const summary = await importDingtalkHistory(svc, {
        ...(hours !== undefined ? { hours }
          : { hours: dingtalkHistoryBackfillHours() || 168 }),
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
      });
      res.json({ ok: true, data: summary });
    } catch (e) {
      if (e instanceof DingtalkHistoryError) {
        res.status(400).json({ ok: false, error: e.message });
        return;
      }
      res.status(500).json({ ok: false, error: `历史回填失败：${e instanceof Error ? e.message : '未知错误'}` });
    }
  });
  return r;
}
