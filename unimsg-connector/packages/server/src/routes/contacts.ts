/**
 * `GET /api/contacts?platform=feishu`：给「发送给」选择器提供可读目标名录。
 *
 * q 可选，用于按名称搜索联系人。
 */
import { Router, type Request, type Response } from 'express';
import { Platform } from '@unimsg/shared';
import { listDirectory } from '../services/contactDirectory';
import { currentDingtalkOwner, dingtalkAccountsEnabled } from '../services/dingtalkAccountContext';
import { machineOwnerId, type AuthedRequest } from '../middlewares/auth';
import type { MessageService } from '../services/message';

const PLATFORMS = new Set<string>(Object.values(Platform));

export function contactsRouter(svc: MessageService): Router {
  const router = Router();

  router.get('/contacts', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = (req as AuthedRequest).user;
    if (dingtalkAccountsEnabled()) {
      if (!user || user.id !== currentDingtalkOwner()
        || (req.query.platform !== Platform.DINGTALK && req.query.platform !== Platform.FEISHU)) {
        res.status(403).json({ ok: false, error: '此服务仅提供当前账号独立授权的钉钉或飞书通讯录。' });
        return;
      }
    } else if (user && user.id !== machineOwnerId(svc)) {
      res.status(403).json({ ok: false, error: '平台通讯录仅对连接平台账号的机器主人开放' });
      return;
    }
    const raw = String(req.query.platform ?? '').trim();
    if (!PLATFORMS.has(raw)) {
      res.status(400).json({ ok: false, error: `platform 不合法：${raw || '(空)'}` });
      return;
    }
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (Array.from(query).length > 50) {
      res.status(400).json({ ok: false, error: '搜索关键词最长 50 字符' });
      return;
    }
    try {
      const result = await listDirectory(raw as Platform, query);
      res.json({ ok: true, data: result });
    } catch (e) {
      res.status(500).json({ ok: false, error: e instanceof Error ? e.message : '读取名录失败' });
    }
  });

  return router;
}
