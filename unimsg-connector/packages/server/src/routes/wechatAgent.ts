/**
 * 微信助手（账号隔离档）的 HTTP 接口：
 *  - 带登录态的 /wechat-agent/me：给网页发本账号的助手令牌与在线状态；
 *  - 令牌鉴权（?token= / x-agent-token）的 /wechat-agent/pending|result|inbound|heartbeat：给电脑上的脚本用。
 */
import { Router, type Request, type Response } from 'express';
import { Platform, type UnifiedMessage } from '@unimsg/shared';
import type { MessageService } from '../services/message';
import { connectors } from '../connectors/registry';
import {
  agentOnline, agentTokenFor, finishJob, ownerForToken, pendingCount, takePending, touchAgent,
} from '../services/wechatAgent';

/** 助手单次 inbound 最多上报多少条：防止一次请求把消息库/内存打爆（超限回 400） */
export const WECHAT_AGENT_MAX_INBOUND = 200;

function tokenOf(req: Request): string {
  const q = typeof req.query.token === 'string' ? req.query.token : '';
  const h = typeof req.headers['x-agent-token'] === 'string' ? req.headers['x-agent-token'] : '';
  const b = (req.body as { token?: unknown } | undefined)?.token;
  return String(q || h || (typeof b === 'string' ? b : '') || '').trim();
}

/** 需要登录态：网页读取本账号的微信助手令牌与在线状态 */
export function wechatAgentMeRouter(): Router {
  const r = Router();
  r.get('/wechat-agent/me', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const ownerId = (req as unknown as { user?: { id?: string } }).user?.id;
    if (!ownerId) { res.status(401).json({ ok: false, error: '请先登录' }); return; }
    const token = agentTokenFor(ownerId);
    res.json({
      ok: true,
      data: {
        token,
        online: agentOnline(token),
        pending: pendingCount(ownerId),
      },
    });
  });
  return r;
}

/** 助手令牌鉴权（挂在 apiAuth 之前）：电脑上的微信脚本调用 */
export function wechatAgentAgentRouter(svc: MessageService): Router {
  const r = Router();

  const ownerOf = (req: Request): string | undefined => {
    const t = tokenOf(req);
    return t ? ownerForToken(t) : undefined;
  };
  const deny = (res: Response): void => {
    res.status(401).json({ ok: false, error: '助手令牌无效，请在网页「连接账号 → 微信」里重新复制。' });
  };

  r.post('/wechat-agent/heartbeat', (req: Request, res: Response) => {
    const owner = ownerOf(req);
    if (!owner) { deny(res); return; }
    touchAgent(tokenOf(req));
    res.json({ ok: true });
  });

  r.get('/wechat-agent/pending', (req: Request, res: Response) => {
    const owner = ownerOf(req);
    if (!owner) { deny(res); return; }
    touchAgent(tokenOf(req));
    res.json({ ok: true, data: { jobs: takePending(owner) } });
  });

  r.post('/wechat-agent/result', (req: Request, res: Response) => {
    const owner = ownerOf(req);
    if (!owner) { deny(res); return; }
    touchAgent(tokenOf(req));
    const b = req.body as { id?: string; ok?: boolean; error?: string } | undefined;
    if (!b?.id) { res.status(400).json({ ok: false, error: '缺少 id' }); return; }
    finishJob(owner, b.id, b.ok !== false, b.error);
    res.json({ ok: true });
  });

  r.post('/wechat-agent/inbound', async (req: Request, res: Response) => {
    const owner = ownerOf(req);
    if (!owner) { deny(res); return; }
    touchAgent(tokenOf(req));
    const b = req.body as { messages?: Array<{ id?: string; conversation?: string; sender?: string; text?: string; ts?: number }> } | undefined;
    // 非数组按「没有消息」宽容处理（老脚本可能只带字段不全的 body）；数组则限制单次条数
    const items = Array.isArray(b?.messages) ? b!.messages : [];
    if (items.length > WECHAT_AGENT_MAX_INBOUND) {
      res.status(400).json({
        ok: false,
        error: `单次最多上报 ${WECHAT_AGENT_MAX_INBOUND} 条微信消息，请分批上报`,
      });
      return;
    }
    let ingested = 0;
    for (const it of items) {
      if (!it || typeof it.text !== 'string' || !it.text.trim()) continue;
      try {
        const raw = {
          externalId: it.id ?? 'wechat-agent:' + (it.conversation ?? '') + '|' + (it.sender ?? '') + '|' + it.text + '|' + (it.ts ?? ''),
          from: it.sender || '微信好友',
          conversation: it.conversation || '微信',
          text: it.text,
          at: it.ts ?? undefined,
        };
        const msg = connectors[Platform.WECHAT].receive(raw);
        await svc.ingestUnified(Platform.WECHAT, msg, owner);
        ingested += 1;
      } catch (e) {
        console.warn('[wechat-agent] 上报入库失败：', e instanceof Error ? e.message : String(e));
      }
    }
    res.json({ ok: true, data: { ingested } });
  });

  return r;
}
