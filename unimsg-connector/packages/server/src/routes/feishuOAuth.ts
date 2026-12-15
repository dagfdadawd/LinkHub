/**
 * 飞书用户身份授权路由：
 *  - POST /api/feishu/oauth/start（Bearer）：生成一次性 state，返回飞书授权页 URL；
 *  - GET  /api/feishu/oauth/callback（公共）：校验 state，用 code 换 user_access_token，
 *    令牌落盘后返回一个可自动关闭的中文结果页。
 *
 * 安全：state 一次性、10 分钟过期；回调页绝不回显 code / access_token / refresh_token。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Router, type Request, type Response } from 'express';
import { feishuUserAuth, type FeishuUserTokenStatus } from '../connectors/feishuUserAuth';
import { config } from '../config';
import { checkFeishuReadiness } from '../services/feishuReadiness';
import { resetDirectoryCache } from '../services/contactDirectory';
import { reconcileIdentityChannels } from '../services/identityChannels';
import { ensureFeishuAccountPoller, rememberFeishuOwner } from '../services/feishuAccounts';
import type { MessageService } from '../services/message';
import { accountIsolationEnabled, platformAccountScope } from '../services/platformAccountIsolation';
import { loadFeishuAppCredentials, saveFeishuAppCredentials } from '../services/feishuAppCredentials';

const STATE_TTL_MS = 10 * 60_000;
interface PendingState { expiresAt: number; ownerId?: string }
/**
 * 已消费过的 state（以签名 payload 为键）→ 过期时间。
 * state 本身是自签名的（不依赖服务端待处理表，进程重启不会打断进行中的授权），
 * 但同一个 state 只能成功消费一次，防止回调链接被重放。
 */
const consumedStates = new Map<string, number>();

/** state 签名密钥：落盘在数据目录，进程重启后仍能校验 */
let memoryKey: Buffer | undefined;
function stateKey(): Buffer {
  const file = join(dirname(config.feishuAuth.tokenFile), '.oauth-state.key');
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8').trim();
      if (raw.length >= 32) return Buffer.from(raw, 'hex');
    }
    mkdirSync(dirname(file), { recursive: true });
    const key = randomBytes(32);
    writeFileSync(file, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    return key;
  } catch {
    if (!memoryKey) memoryKey = randomBytes(32);
    return memoryKey;
  }
}

function issueState(ownerId?: string): string {
  const payload = Buffer.from(JSON.stringify({
    u: ownerId ?? '',
    e: Date.now() + STATE_TTL_MS,
    n: randomBytes(6).toString('hex'),
  })).toString('base64url');
  const sig = createHmac('sha256', stateKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function consumeState(state: string): PendingState | undefined {
  const parts = state.split('.');
  if (parts.length !== 2) return undefined;
  const [payload, sig] = parts;
  const expected = createHmac('sha256', stateKey()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { u?: string; e?: number };
    if (!data || typeof data.e !== 'number' || data.e <= Date.now()) return undefined;
    const now = Date.now();
    for (const [key, expiresAt] of consumedStates) {
      if (expiresAt <= now) consumedStates.delete(key);
    }
    if (consumedStates.has(payload)) return undefined;
    consumedStates.set(payload, data.e);
    return { expiresAt: data.e, ...(data.u ? { ownerId: data.u } : {}) };
  } catch {
    return undefined;
  }
}

/** 单测用：清空已消费的授权 state 记录 */
export function resetFeishuOAuthStates(): void {
  consumedStates.clear();
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(iso?: string): string {
  if (!iso) return '未知';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function pageShell(title: string, tone: 'ok' | 'error', inner: string, autoClose: boolean): string {
  const accent = tone === 'ok' ? '#22c55e' : '#ef4444';
  const icon = tone === 'ok' ? '✓' : '!';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  .card{width:min(560px,calc(100vw - 48px));background:#111c33;border:1px solid #24324d;border-radius:16px;padding:32px;box-shadow:0 20px 60px rgba(0,0,0,.35)}
  .icon{width:48px;height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:${accent}22;color:${accent};font-size:26px;font-weight:700;margin-bottom:16px}
  h1{font-size:22px;margin:0 0 12px}
  p{line-height:1.75;margin:8px 0;color:#cbd5e1}
  .muted{color:#94a3b8;font-size:13px}
  .hint{margin-top:16px;padding:12px 14px;background:#1e293b;border-left:3px solid ${accent};border-radius:8px;color:#e2e8f0;font-size:14px;line-height:1.7}
  code{background:#0b1220;padding:2px 6px;border-radius:4px;font-size:12px}
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${icon}</div>
    <h1>${escapeHtml(title)}</h1>
    ${inner}
  </div>
  ${autoClose ? '<script>setTimeout(function(){window.close();},1500);</script>' : ''}
</body>
</html>`;
}

function successPage(status: FeishuUserTokenStatus): string {
  return pageShell('飞书用户身份连接成功', 'ok', `
    <p>飞书本人账号已授权。请回到 LinkHub「连接账号」刷新状态，核对本人收发是否已启用。</p>
    <p class="muted">access_token 有效至：${escapeHtml(formatTime(status.accessExpiresAt))}</p>
    <p class="muted">refresh_token 有效至：${escapeHtml(formatTime(status.refreshExpiresAt))}</p>
    <p class="muted">本页会自动关闭；若未关闭，请返回 LinkHub 账号页并刷新。</p>
  `, true);
}

function hintForError(message: string): string {
  if (/20027|permission|权限/i.test(message)) {
    return '请在飞书开放平台「权限管理 → 用户身份权限」开通 im:message、im:message.send_as_user、im:resource，并发布应用版本后再试。';
  }
  if (/20010/.test(message)) {
    return '当前飞书账号不在应用可用范围内：请让企业管理员把你的账号加入应用可用范围。';
  }
  if (/redirect_uri|20029/i.test(message)) {
    return `回调地址与飞书后台登记不一致：请把 ${config.feishuAuth.redirectUri} 原样填入「安全设置 → 重定向 URL」。`;
  }
  if (/invalid_grant|code expired|authorization code|授权码/i.test(message)) {
    return '授权码已过期或已被使用：请回到 LinkHub「连接账号」页，重新点击「连接本人账号」。';
  }
  return '请检查飞书后台的权限、重定向 URL 与「刷新 user_access_token」开关，然后重新授权。';
}

function failurePage(title: string, message: string, hint: string): string {
  return pageShell(title, 'error', `
    <p>${escapeHtml(message)}</p>
    <div class="hint">${escapeHtml(hint)}</div>
    <p class="muted">关闭本页，回到 LinkHub 账号页重试即可。</p>
  `, false);
}

function sendHtml(res: Response, statusCode: number, html: string): void {
  res.status(statusCode).type('html').send(html);
}

/** 公共回调路由：必须挂在 apiAuth 之前（浏览器跳转带不了 Bearer） */
export function feishuOAuthCallbackRouter(svc?: MessageService): Router {
  const r = Router();

  r.get('/feishu/oauth/callback', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    const oauthError = queryString(req.query.error);
    if (oauthError) {
      const description = queryString(req.query.error_description);
      const message = oauthError === 'access_denied'
        ? '你取消了飞书授权。'
        : `飞书返回授权错误：${oauthError}${description ? `（${description}）` : ''}`;
      sendHtml(res, 400, failurePage('授权未完成', message, '需要发送身份时再点一次「连接本人账号」即可。'));
      return;
    }

    const state = queryString(req.query.state);
    const pending = state ? consumeState(state) : undefined;
    if (!state || !pending) {
      sendHtml(res, 400, failurePage(
        '授权状态无效或已过期',
        '本次授权链接已失效（有效期 10 分钟，且只能使用一次）。',
        '请回到 LinkHub「连接账号」页，重新点击「连接本人账号」。',
      ));
      return;
    }

    const code = queryString(req.query.code);
    if (!code) {
      sendHtml(res, 400, failurePage(
        '缺少授权码',
        '飞书回调没有携带 code，无法换取用户令牌。',
        '请回到 LinkHub 账号页重新发起授权。',
      ));
      return;
    }

    try {
      const exchange = () => feishuUserAuth().exchange(code);
      const status = pending.ownerId ? await platformAccountScope(pending.ownerId, exchange) : await exchange();
      resetDirectoryCache();
      sendHtml(res, 200, successPage(status));
      // ④ 运行中完成授权后自动启动本人身份接收通道（无需重启后端）
      if (pending.ownerId) {
        rememberFeishuOwner(pending.ownerId);
        // 隔离档没有全局 IdentityChannelsCoordinator，需直接为该账号拉起轮询
        if (svc) ensureFeishuAccountPoller(pending.ownerId, svc);
      }
      reconcileIdentityChannels('飞书授权完成');
      console.log('[feishu-oauth] 用户身份授权成功（令牌已落盘）');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // 只记录错误摘要，绝不记录 code / token
      console.warn('[feishu-oauth] 用户身份授权失败:', message);
      sendHtml(res, 400, failurePage('授权失败', message, hintForError(message)));
    }
  });

  return r;
}

/** 受 Bearer 保护的授权启动路由 */
export function feishuOAuthRouter(svc?: MessageService): Router {
  const r = Router();

  r.post('/feishu/readiness', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // 隔离档每个账号的应用/令牌各不相同，全局 readniess 探测结果不适用，也不应暴露给普通账号
    if (accountIsolationEnabled()) {
      res.status(404).json({ ok: false, error: '这个版本不提供这项功能。' });
      return;
    }
    try {
      res.json({ ok: true, data: await checkFeishuReadiness() });
    } catch {
      res.status(503).json({ ok: false, error: '未能完成飞书接入检查，请检查配置与网络后重试。' });
    }
  });

  r.post('/feishu/oauth/start', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const auth = feishuUserAuth();
    if (!auth.canAuthorize()) {
      res.status(400).json({
        ok: false,
        error: '还不能授权飞书：请企业管理员打开飞书开放平台（https://open.feishu.cn/app），'
          + '创建或选择「企业自建应用」，在「凭证与基础信息」获取 App ID 和 App Secret。'
          + '请机主在 LinkHub「连接账号 → 飞书 → 填写飞书应用凭据」保存这两项，按提示重启后点「刷新状态」，再点「连接飞书本人账号」。'
          + '请勿在聊天中发送密钥。（配置项：FEISHU_APP_ID / FEISHU_APP_SECRET）',
      });
      return;
    }
    const ownerId = accountIsolationEnabled()
      ? (req as unknown as { user?: { id?: string } }).user?.id
      : undefined;
    const state = issueState(ownerId);
    res.json({
      ok: true,
      data: {
        url: auth.authorizeUrl(state),
        redirectUri: auth.redirectUri,
      },
    });
  });

  // 账号隔离档：每个账号保存自己组织的飞书应用凭据
  r.get('/feishu/oauth/app', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!accountIsolationEnabled()) {
      res.status(404).json({ ok: false, error: '这个版本不提供这项功能。' });
      return;
    }
    const ownerId = (req as unknown as { user?: { id?: string } }).user?.id;
    const saved = ownerId ? loadFeishuAppCredentials(ownerId) : undefined;
    res.json({
      ok: true,
      data: {
        configured: Boolean(saved),
        appId: saved?.appId ?? '',
        hasSecret: Boolean(saved?.appSecret),
        redirectUri: config.feishuAuth.redirectUri,
      },
    });
  });

  r.post('/feishu/oauth/app', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!accountIsolationEnabled()) {
      res.status(404).json({ ok: false, error: '这个版本不提供这项功能。' });
      return;
    }
    const ownerId = (req as unknown as { user?: { id?: string } }).user?.id;
    if (!ownerId) { res.status(401).json({ ok: false, error: '请先登录' }); return; }
    const appId = String((req.body as { appId?: unknown } | undefined)?.appId ?? '').trim();
    const appSecret = String((req.body as { appSecret?: unknown } | undefined)?.appSecret ?? '').trim();
    if (!appId || !appSecret) { res.status(400).json({ ok: false, error: 'App ID 和 App Secret 都要填。' }); return; }
    if (appId.length > 128 || appSecret.length > 512) { res.status(400).json({ ok: false, error: '内容太长了，请检查是否粘贴错。' }); return; }
    saveFeishuAppCredentials(ownerId, { appId, appSecret });
    // 启动时若因缺应用凭据跳过了轮询，补填后立即重试（已有可用令牌时即可开始收信）
    if (svc) ensureFeishuAccountPoller(ownerId, svc);
    res.json({ ok: true, data: { configured: true, appId, hasSecret: true, redirectUri: config.feishuAuth.redirectUri } });
  });

  return r;
}