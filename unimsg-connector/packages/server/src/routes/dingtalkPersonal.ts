/**
 * 钉钉「本人身份」HTTP 接口（Bearer 鉴权，中文错误）：
 *
 *  - POST /api/dingtalk/personal/login  启动 dws 登录（后台 spawn，立即返回操作指引）
 *       body: { mode?: 'auto'|'browser'|'device', force?: boolean }
 *      默认 auto = 优先浏览器 loopback（本机推荐），失败回退设备码；
 *  - GET  /api/dingtalk/personal/status 登录状态（30s 缓存 + 超时，前端 2s 轮询安全）
 *       含 loginInProgress/loginMode/loginUrl/loginCode/loginExpiresAt/loginInstructions（供弹窗恢复，无 token）；
 *  - POST /api/dingtalk/personal/logout 注销本人身份（清缓存，账号页立刻变未连接）。
 *
 * 安全：接口只下发状态与指引，绝不返回 token；dws 不存在时回 400 中文安装指引。
 */
import { Router, type Request, type Response } from 'express';
import {
  dingtalkPersonalClient,
  DingtalkPersonalError,
} from '../connectors/dingtalkPersonal';
import type { LoginMode } from '../connectors/dingtalkPersonal';
import type { AuthedRequest } from '../middlewares/auth';
import {
  currentDingtalkOwner, dingtalkAccountsEnabled, loginDingtalkAccount,
  logoutDingtalkAccount, syncCurrentDingtalkAccount,
} from '../services/dingtalkAccounts';
import { dingtalkAccountAvailable } from '../services/dingtalkAccountContext';
import { dingtalkUserIdentity, peekDingtalkProfile } from '../services/identity';
import { reconcileIdentityChannels } from '../services/identityChannels';
import { resetDirectoryCache } from '../services/contactDirectory';
import {
  maybeAutoEnableDingtalkPersonalIdentity,
  maybeRevertDingtalkPersonalIdentity,
} from '../services/personalIdentity';

interface DingtalkPersonalStatusData {
  available: boolean;
  deviceOnly?: boolean;
  version?: string;
  authenticated: boolean;
  state: 'unavailable' | 'not_linked' | 'linked' | 'expired' | 'error';
  displayName?: string;
  detail?: string;
  hint: string;
  loginCommand?: string;
  installHint?: string;
  /** 是否有进行中的登录流程（前端打开弹窗时据此恢复状态，而不是重新生成设备码） */
  loginInProgress: boolean;
  /** 进行中登录的实际通道 */
  loginMode?: 'browser' | 'device';
  /** 授权链接（browser=OAuth 127.0.0.1 回调页；device=设备码验证页） */
  loginUrl?: string;
  /** 设备码（仅 device 模式有） */
  loginCode?: string;
  /** 登录有效期（ISO；device=900s 默认，browser=600s 默认，以 dws 解析值为准） */
  loginExpiresAt?: string;
  /** 登录剩余有效秒数（便于前端倒计时，避免时钟偏差） */
  loginExpiresInSec?: number;
  /** 登录流程的操作指引原文（弹窗直接展示/恢复） */
  loginInstructions?: string;
  /** 进行中登录的唯一 ID：前端据此判断是否同一次流程 */
  loginId?: string;
}

/** 把 dws 调用错误映射成 HTTP 状态：可操作类（没装/参数/未登录）→ 400，其余 → 500 */
function statusForError(e: DingtalkPersonalError): number {
  return e.kind === 'not-installed' || e.kind === 'validation' || e.kind === 'not-logged-in' ? 400 : 500;
}

function sendError(res: Response, e: unknown): void {
  if (dingtalkAccountsEnabled()) {
    const kind = e instanceof DingtalkPersonalError ? e.kind : 'unknown';
    const hint = kind === 'not-installed' ? '此服务还没有安装钉钉官方工具，请联系部署者。'
      : kind === 'permission' ? '请检查钉钉组织是否允许使用官方 CLI。'
        : '当前账号的钉钉操作未成功，请刷新状态后重试。';
    res.status(e instanceof DingtalkPersonalError ? statusForError(e) : 500).json({ ok: false, error: hint });
    return;
  }
  if (e instanceof DingtalkPersonalError) {
    res.status(statusForError(e)).json({ ok: false, error: e.message });
    return;
  }
  const message = e instanceof Error ? e.message : String(e);
  res.status(500).json({ ok: false, error: `钉钉本人身份操作失败：${message}` });
}

/** 组装状态响应（登录倒计时轮询用；不触发缓存外的网络调用） */
async function buildStatus(): Promise<DingtalkPersonalStatusData> {
  const client = dingtalkPersonalClient();
  const auth = await client.authStatus();
  const view = dingtalkUserIdentity();
  const profile = peekDingtalkProfile();
  const installHint = auth.available
    ? undefined
    : '未找到 dws 可执行文件：安装钉钉官方 CLI（下载 release 的 dws 可执行文件放到 PATH），'
      + '或把 .env 的 DWS_BIN 指向 dws.exe 完整路径（离线演示可设 DWS_BIN=node scripts/fake-dws.mjs）';
  const login = client.currentLogin();
  const loginExpiresInSec = login?.expiresAt
    ? Math.max(0, Math.round((new Date(login.expiresAt).getTime() - Date.now()) / 1000))
    : undefined;
  const tokenExpiresInSec = auth.expiresAt
    ? Math.max(0, Math.round((new Date(auth.expiresAt).getTime() - Date.now()) / 1000))
    : undefined;
  return {
    available: auth.available,
    ...(dingtalkAccountsEnabled() ? { deviceOnly: true } : {}),
    ...(auth.version ? { version: auth.version } : {}),
    authenticated: auth.authenticated,
    // 登录有效期：前端据此显示「剩余 1 小时 58 分」，到期前提醒重新授权
    ...(auth.expiresAt ? { tokenExpiresAt: auth.expiresAt } : {}),
    ...(auth.refreshExpiresAt ? { refreshExpiresAt: auth.refreshExpiresAt } : {}),
    ...(tokenExpiresInSec !== undefined ? { tokenExpiresInSec } : {}),
    ...(auth.userName ? { userName: auth.userName } : {}),
    ...(auth.corpName ? { corpName: auth.corpName } : {}),
    ...(auth.tokenValid !== undefined ? { tokenValid: auth.tokenValid } : {}),
    ...(auth.refreshTokenValid !== undefined ? { refreshTokenValid: auth.refreshTokenValid } : {}),
    state: view.state,
    ...(profile?.displayName ? { displayName: profile.displayName } : {}),
    ...(view.detail ? { detail: view.detail } : {}),
    hint: view.hint,
    ...(view.loginCommand ? { loginCommand: view.loginCommand } : {}),
    ...(installHint ? { installHint: dingtalkAccountsEnabled() ? '请联系部署者在此服务上安装钉钉官方工具。' : installHint } : {}),
    loginInProgress: Boolean(login?.inProgress),
    ...(login?.mode ? { loginMode: login.mode } : {}),
    ...(login?.url ? { loginUrl: login.url } : {}),
    ...(login?.code ? { loginCode: login.code } : {}),
    ...(login?.expiresAt ? { loginExpiresAt: login.expiresAt } : {}),
    ...(loginExpiresInSec !== undefined ? { loginExpiresInSec } : {}),
    ...(login?.instructions ? { loginInstructions: login.instructions } : {}),
    ...(login?.loginId ? { loginId: login.loginId } : {}),
  };
}

export function dingtalkPersonalRouter(): Router {
  const r = Router();

  r.use('/dingtalk/personal', (req, res, next) => {
    if (dingtalkAccountsEnabled()) {
      res.setHeader('Cache-Control', 'no-store');
      const id = (req as AuthedRequest).user?.id;
      if (!id || id !== currentDingtalkOwner()) {
        res.status(401).json({ ok: false, error: '请先登录自己的 LinkHub 账号。' });
        return;
      }
      if (!dingtalkAccountAvailable() && req.method !== 'GET') {
        res.status(403).json({ ok: false, error: '当前部署未开放独立钉钉授权，请联系部署者。' });
        return;
      }
    }
    next();
  });

  r.post('/dingtalk/personal/login', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as { mode?: unknown; force?: unknown };
    const mode = body.mode === undefined || body.mode === null ? 'auto' : body.mode;
    if (mode !== 'auto' && mode !== 'browser' && mode !== 'device') {
      res.status(400).json({
        ok: false,
        error: "mode 只能是 auto（默认，优先浏览器）、browser（本机浏览器登录）或 device（设备码，远程/无浏览器）",
      });
      return;
    }
    if (body.force !== undefined && body.force !== null && typeof body.force !== 'boolean') {
      res.status(400).json({ ok: false, error: 'force 必须是布尔值（true = 强制重新发起登录，作废旧设备码）' });
      return;
    }
    try {
      if (dingtalkAccountsEnabled()) {
        const started = await loginDingtalkAccount(body.force === true);
        res.json({ ok: true, data: {
          ...started, deviceOnly: true, command: '',
          instructions: started.started
            ? '请在钉钉官方授权页确认本次设备码，完成后回到 LinkHub。'
            : '未能发起设备码授权。请检查企业 CLI 权限，或联系部署者确认工具已就绪。',
        } });
        return;
      }
      const client = dingtalkPersonalClient();
      const started = await client.startLogin(mode as LoginMode, { force: body.force === true });
      resetDirectoryCache();
      // ② 登录流程一启动就对一次接收通道（登录完成后还会由回调/轮询再对齐）
      reconcileIdentityChannels('发起钉钉登录');
      res.json({ ok: true, data: started });
    } catch (e) {
      sendError(res, e);
    }
  });

  r.get('/dingtalk/personal/status', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const client = dingtalkPersonalClient();
      const before = client.lastKnownStatus()?.authenticated;
      const data = await buildStatus();
      if (dingtalkAccountsEnabled()) {
        syncCurrentDingtalkAccount();
        res.json({ ok: true, data });
        return;
      }
      // ③ 运行中登录/注销后，前端轮询这里就会把接收通道对齐（无需重启后端）
      if (before !== undefined && before !== data.authenticated) {
        if (data.authenticated) {
          // 一登即用：登录成功才自动热应用「仅本人身份」并持久化（未授权时不动配置）
          await maybeAutoEnableDingtalkPersonalIdentity('status 检测到钉钉登录成功', { authenticated: true }).catch(() => undefined);
        }
        reconcileIdentityChannels(data.authenticated ? '检测到钉钉已登录' : '检测到钉钉已注销');
      }
      res.json({ ok: true, data });
    } catch (e) {
      sendError(res, e);
    }
  });

  r.post('/dingtalk/personal/logout', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (dingtalkAccountsEnabled()) {
        await logoutDingtalkAccount();
        res.json({ ok: true, data: { ok: true, authenticated: false } });
        return;
      }
      const client = dingtalkPersonalClient();
      await client.logout();
      resetDirectoryCache();
      // ④ 注销回退：仅当 identity.dingtalk=user 是「登录成功后自动启用」而来时，自动回退 auto；
      //    显式手写 user（.env/本地配置）不自动动。
      maybeRevertDingtalkPersonalIdentity('用户注销 dws');
      // ⑤ 注销后停止本人身份接收通道
      reconcileIdentityChannels('钉钉已注销');
      res.json({ ok: true, data: { ok: true, authenticated: false } });
    } catch (e) {
      sendError(res, e);
    }
  });

  return r;
}
