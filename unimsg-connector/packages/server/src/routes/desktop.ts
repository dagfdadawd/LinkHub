import { Router, type Request } from 'express';
import { ownerOnly, type AuthedRequest } from '../middlewares/auth';
import { DesktopAssistant, type DesktopRunner } from '../services/desktop';
import type { MessageService } from '../services/message';
import { isLoopbackAddress } from './webhook';

export function localDesktopRequest(req: Request): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackAddress(req.socket.localAddress)) return false;
  if (Object.keys(req.headers).some(k => k === 'forwarded' || k.startsWith('x-forwarded-') || k === 'x-real-ip')) return false;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;
  if (!local.test(req.headers.host ?? '')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return /^https?:$/.test(url.protocol) && local.test(url.host) && url.origin === origin;
  } catch { return false; }
}
export function desktopRouter(svc: MessageService, native?: DesktopRunner) {
  const r = Router();
  const bridge = new DesktopAssistant(svc, native);
  r.post('/desktop', ownerOnly(svc), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!localDesktopRequest(req)) {
      res.status(403).json({ ok: false, error: '桌面会话只能在 Windows 本机使用，请从本机地址打开 LinkHub。' });
      return;
    }
    try {
      const self = (req as AuthedRequest).user;
      const data = await bridge.act(req.body, self ? { userId: self.id } : undefined);
      res.json({ ok: true, data });
    } catch (e) {
      res.status(400).json({ ok: false, error: e instanceof Error ? e.message : '桌面操作未完成。' });
    }
  });
  return r;
}
