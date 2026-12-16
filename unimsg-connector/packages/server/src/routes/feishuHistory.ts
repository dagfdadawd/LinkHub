/**
 * 飞书聊天记录历史导入接口（只读拉取本人可见会话消息入库，不发送任何消息）：
 *   POST /api/feishu/history-import
 *     body: { days: number }  // 1–30 的整数；前端只传 7 或 30
 *   鉴权：Bearer；非隔离档额外由 /api/feishu 前缀的 ownerOnly 守卫限制为机器主人。
 *   隔离档只导入当前登录账号自己的飞书会话。
 */
import { Router, type Request, type Response } from 'express';
import type { MessageService } from '../services/message';
import { FeishuHistoryError, importFeishuHistory } from '../services/feishuHistory';

export function feishuHistoryRouter(svc: MessageService): Router {
  const r = Router();
  r.post('/feishu/history-import', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as { days?: unknown };
    const raw = body.days;
    const days = typeof raw === 'number' ? raw
      : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      res.status(400).json({ ok: false, error: '请提供导入天数 days：1–30 之间的整数（例如 7 或 30）。' });
      return;
    }
    try {
      const summary = await importFeishuHistory(svc, { days });
      res.json({ ok: true, data: summary });
    } catch (e) {
      if (e instanceof FeishuHistoryError) {
        res.status(e.status).json({ ok: false, error: e.message });
        return;
      }
      res.status(500).json({ ok: false, error: `飞书历史导入失败：${e instanceof Error ? e.message : '未知错误'}` });
    }
  });
  return r;
}
