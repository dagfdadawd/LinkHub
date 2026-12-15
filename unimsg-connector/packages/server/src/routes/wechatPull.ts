import { Router, type RequestHandler } from 'express';
import { bridgeUrl } from '../connectors/wechat';
import { isLoopbackHost } from '../services/wechatBridgeProcess';

const MAX_TRANSCRIPT_CHARS = 32_000;
const UPGRADE_BRIDGE = '当前微信辅助程序不支持安全粘贴。请到「连接账号 → 微信 → 高级设置」停止并重新启动辅助程序，再试一次。';

/**
 * `POST /api/wechat/pull`：从本机 RPA 桥「按需拉取」当前微信会话的消息。
 *
 * 为什么由后端代理而不是前端直连桥：
 *  - 桥只监听 127.0.0.1，前端（可能跑在别的端口/浏览器）直连会遇到 CORS；
 *  - 桥地址是后端配置（WECHAT_BRIDGE_URL），前端不该重复维护一份；
 *  - 拉取结果要如实透出（含能力边界），由后端统一转发更容易保持一致。
 *
 * 语义：**不做任何假装**。桥说拉不到，就把桥的原因原样给前端。
 */
export function wechatPullRouter(guard?: RequestHandler): Router {
  const r = Router();

  // 写操作才需要「机器主人」守卫：守卫挂在路由上（而不是 app.use('/api')），
  // 否则任何未匹配的 POST/PUT/DELETE 都会先撞上守卫、回一个误导性的 403。
  // 显式粘贴用独立的路径：前后端版本不一致时，旧服务只会回 404，不会误操作当前微信窗口。
  r.post(['/wechat/pull', '/wechat/pull/clipboard'], ...(guard ? [guard] : []), async (req, res) => {
    const body = (req.body ?? {}) as {
      conversation?: unknown;
      conversationType?: unknown;
      selfName?: unknown;
      clipboardText?: unknown;
    };
    const conversation = String(body.conversation ?? '').trim();
    if (!conversation) {
      res.status(400).json({
        ok: false,
        error: '请填写要拉取的会话名（要和微信里显示的完全一致，RPA 按名字标注会话）',
      });
      return;
    }

    const paste = req.path.toLowerCase().replace(/\/+$/, '').endsWith('/clipboard') || Object.hasOwn(body, 'clipboardText');
    if (paste) {
      const text = body.clipboardText;
      if (typeof text !== 'string' || !text.trim()) {
        res.status(422).json({ ok: false, error: '请先粘贴包含发送者、时间和正文的微信聊天记录。' });
        return;
      }
      if (text.length > MAX_TRANSCRIPT_CHARS * 2 || [...text].length > MAX_TRANSCRIPT_CHARS) {
        res.status(413).json({ ok: false, error: '聊天记录超过 32,000 字，请分段粘贴。' });
        return;
      }
    }
    const base = bridgeUrl();
    const url = paste ? base + '/pull/clipboard' : base + '/pull';
    const payload = {
      conversation,
      conversationType: body.conversationType === 'group' ? 'group' : 'p2p',
      ...(body.selfName ? { selfName: String(body.selfName).trim() } : {}),
      // 仅新版服务表明自己能安全保存只读摘录；粘贴分支不能放宽格式或触碰窗口。
      ...(paste ? { clipboardText: body.clipboardText } : { allowImportedExcerpt: true }),
    };

    try {
      if (paste) {
        // 聊天原文仅发给同机新版辅助程序；禁止跟随重定向或退回旧版的自动拖选。
        const target = new URL(base);
        if (!isLoopbackHost(target.hostname) || !['http:', 'https:'].includes(target.protocol)) {
          res.status(403).json({ ok: false, error: '手动粘贴仅支持本机微信辅助程序，不会把聊天记录发给远程地址。' });
          return;
        }
        const health = await fetch(base + '/health', { redirect: 'error', signal: AbortSignal.timeout(2500) });
        const capabilities = await health.json().catch(() => null) as {
          mode?: string; pull?: { clipboardText?: boolean; importedHistory?: boolean };
        } | null;
        if (!health.ok || capabilities?.mode !== 'rpa' || capabilities.pull?.clipboardText !== true
          || capabilities.pull.importedHistory !== true) {
          res.status(409).json({ ok: false, error: UPGRADE_BRIDGE });
          return;
        }
      }
      const resp = await fetch(url, {
        redirect: 'error',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90_000),
      });
      const text = await resp.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      // 桥的 409/422/429 是「真实的失败原因」：原样带回，不要一律包装成 502。
      // 以前把「没有解析到消息」/「正在拉取」都报成 Bad Gateway，界面看不到真实原因。
      if (paste && resp.status === 404) {
        res.status(409).json({ ok: false, error: UPGRADE_BRIDGE });
        return;
      }
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        res.status(502).json({ ok: false, error: '微信辅助程序返回了无法识别的结果，请重启辅助程序后重试。' });
        return;
      }
      const result = json as Record<string, unknown>;
      if (resp.ok && result.ok === true && (result.parsed === 0 || (result.forwarded === 0 && result.duplicates === 0))) {
        res.status(422).json({ ok: false, error: paste
          ? '没有解析出消息。请粘贴包含发送者、时间和正文的微信聊天记录。'
          : '没有读到消息。请把目标聊天窗口放大，或改用「手动粘贴」。' });
        return;
      }
      const passthrough = new Set([200, 207, 400, 409, 413, 422, 429, 502]);
      const status = passthrough.has(resp.status) ? resp.status : 502;
      res.status(status).json(json);
    } catch (e) {
      if (e instanceof Error && e.name === 'TimeoutError') {
        res.status(504).json({ ok: false, error: '微信辅助程序响应超时，请先检查收件箱，确认未导入后再重试。' });
        return;
      }
      const detail = e instanceof Error ? e.message : String(e);
      res.status(502).json({
        ok: false,
        error: `连不上本机 RPA 桥（${url}）：${detail}。请确认桥已用 --mode rpa 启动。`,
      });
    }
  });

  return r;
}
