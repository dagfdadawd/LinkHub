/**
 * `GET /api/onboarding`：授权中心 / 首次使用向导的聚合视图（Bearer 鉴权）。
 *
 * 只读聚合，**不触发慢网络调用**：
 *  - 本机身份取进程内缓存；隔离档首屏先限时确认本账号的 dws 可用性，不预设已安装；
 *  - 邮箱账号取本地/环境配置并脱敏；
 *  - 微信仅在 WECHAT_MODE=real 时探测本机 RPA 桥（`GET /health`，1.2s 上限、5s 缓存）：
 *    "配了 real" 不等于 "桥活着且在 rpa 模式"，不给 ready 就是不给假成功；
 *  - 响应绝不包含 token / 授权码 / 密钥。
 */
import { basename } from 'node:path';
import { Router, type Response } from 'express';
import { machineOwnerId, type AuthedRequest } from '../middlewares/auth';
import type { MessageService } from '../services/message';
import { Platform } from '@unimsg/shared';
import { config, envFileSnapshot, modeOf } from '../config';
import { dingtalkPersonalClient, type DwsAuthStatus } from '../connectors/dingtalkPersonal';
import { getFeishuReceiveError, identityChannelsReal, resolveIdentity } from '../services/identity';
import { currentIdentityChannels } from '../services/identityChannels';
import { dingtalkReceiveStatus } from '../services/dingtalkAccounts';
import { buildOnboarding, type OnboardingDeps } from '../services/onboarding';
import { shouldProbeWechatBridge, wechatBridgeStatus } from '../services/wechatBridge';
import { mailInboxState } from '../stream/mailPoller';
import { currentMailAccounts } from '../services/mailAccounts';
import { accountIsolationEnabled, platformAccountOwner } from '../services/platformAccountIsolation';
import { isolatedMailStore, usableIsolatedMail } from '../services/isolatedMailAccounts';

/** 飞书未显式配置重定向 URL 时，给个人版一个本机默认值（与 OAuth 路由保持一致的默认） */
function defaultFeishuRedirectUri(): string {
  const explicit = (config.feishuAuth.redirectUri ?? '').trim();
  if (explicit) return explicit;
  return `http://127.0.0.1:${config.port}/api/feishu/oauth/callback`;
}

/**
 * 首次注册还没有绑定标记时，个人客户端只检查本地 dws version，不触发登录。
 * 显式 DWS_BIN 可能是坏路径。配置来源、上次失败缓存都不能代替重新检测。
 * 对已授权账号可能有慢探测，超时只提示刷新，不开放未经核实的登录入口。
 */
type PersonalClient = ReturnType<typeof dingtalkPersonalClient>;
const pendingChecks = new WeakMap<PersonalClient, Promise<DwsAuthStatus | undefined>>();

async function isolatedDwsProbe(client: PersonalClient): Promise<DwsAuthStatus | undefined> {
  // 浏览器刷新与向导可能并发请求；同一账号仅启动一次，且超时后继续复用在途检查。
  let check = pendingChecks.get(client);
  if (!check) {
    check = (async () => {
      if (client.lastKnownStatus()?.available === false) {
        if (!(await client.version(true)).version) return client.lastKnownStatus();
        return client.authStatus({ force: true });
      }
      return client.warmStatus();
    })().catch(() => undefined).finally(() => pendingChecks.delete(client));
    pendingChecks.set(client, check);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      check,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1800); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 构造 onboarding 依赖（路由与单测共用；单测可直接替换 buildOnboarding） */
export async function collectOnboardingDeps(readOnly = false): Promise<OnboardingDeps> {
  const isolated = accountIsolationEnabled();
  const client = dingtalkPersonalClient();
  const dingtalkIdentityEnabled = identityChannelsReal(Platform.DINGTALK);
  const cached = isolated && dingtalkIdentityEnabled
    ? await isolatedDwsProbe(client)
    : client.lastKnownStatus();
  if (!isolated && !readOnly && dingtalkIdentityEnabled && !cached) void client.warmStatus().catch(() => undefined);
  const source = config.identity.dingtalk.binSource ?? 'env';
  const dws = {
    available: isolated ? dingtalkIdentityEnabled && cached?.available === true : source !== 'missing' && cached?.available !== false,
    ...(cached?.version ? { version: cached.version } : {}),
    source,
    ...(!isolated && !readOnly && config.identity.dingtalk.binPathHint ? { pathHint: config.identity.dingtalk.binPathHint } : {}),
  };
  const owner = platformAccountOwner();
  const mail = isolated ? isolatedMailStore(owner ?? '').snapshot() : currentMailAccounts().snapshot();
  const activeMail = isolated ? usableIsolatedMail(owner) : mail.accounts;
  const mailMode = isolated ? (activeMail.length ? 'real' : 'mock') : modeOf(Platform.MAIL);
  const mailCanSend = mailMode === 'real' && (isolated || config.runtime[Platform.MAIL].canSend);
  const dingtalkView = resolveIdentity(Platform.DINGTALK);
  const localReceivers = isolated ? undefined : currentIdentityChannels()?.snapshot();
  return {
    isolated,
    readOnly,
    envFile: isolated || readOnly ? null : (() => {
      const snapshot = envFileSnapshot();
      return snapshot ? { path: '.env', mtime: snapshot.mtime } : null;
    })(),
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    mail: {
      accounts: mail.masked,
      disabled: isolated && config.mail.enabledExplicit && !config.mail.enabled,
      // P3：认证接口只给 basename，不暴露本机绝对路径
      filePath: basename(mail.filePath),
      issues: mail.issues,
      mode: mailMode,
      // 只把脱敏 key 与状态带给向导，绝不传原始账号或使用别人的轮询记录。
      sendableKeys: new Set(mailCanSend ? activeMail.map(account => account.key) : []),
      inboxByKey: new Map(activeMail.map(account => [account.key,
        config.mail.enabledExplicit && !config.mail.enabled ? 'disabled' : mailInboxState(account, isolated ? owner : undefined)])),
      policy: isolated ? 'auto' as const : config.runtime[Platform.MAIL].policy,
      pollSeconds: Math.max(5, Math.round(config.mail.pollMs / 1000)),
    },
    dingtalk: {
      view: dingtalkView,
      runtime: config.runtime[Platform.DINGTALK],
      dws,
      // personal-only 时 identityChannelsReal=true（白号最顺路径：仅本人身份）
      identityChannelsReal: dingtalkIdentityEnabled,
      checking: isolated && dingtalkIdentityEnabled && !cached,
      receiveEnabled: config.identity.dingtalk.receive !== false && config.identity.dingtalk.eventKinds.length > 0,
      receiveStatus: isolated ? dingtalkReceiveStatus() : undefined,
      receiveStarted: localReceivers?.dingtalkPersonalStream,
    },
    feishu: {
      // 隔离部署没有飞书入口，避免读取机主的飞书授权状态。
      get view() { return resolveIdentity(Platform.FEISHU); },
      receiveStarted: localReceivers?.feishuUserPoller,
      receiveFailed: !isolated && Boolean(getFeishuReceiveError()),
      runtime: config.runtime[Platform.FEISHU],
      scopes: config.feishuAuth.scopes,
      redirectUri: defaultFeishuRedirectUri(),
      identityChannelsReal: identityChannelsReal(Platform.FEISHU),
    },
    wechat: {
      runtime: config.runtime[Platform.WECHAT],
      // 只有真的配了 real 才值得戳桥；mock 下探测没意义（也不会因此变 ready）
      bridge: !isolated && shouldProbeWechatBridge() ? await wechatBridgeStatus({ timeoutMs: 1200, maxAgeMs: 5000 }) : null,
    },
    port: config.port,
  };
}

export function onboardingRouter(svc: MessageService) {
  const r = Router();

  r.get('/onboarding', async (req: AuthedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const owner = !accountIsolationEnabled() && req.user ? machineOwnerId(svc) : undefined;
      const readOnly = Boolean(owner && req.user?.id !== owner);
      res.json(buildOnboarding(await collectOnboardingDeps(readOnly)));
    } catch (e) {
      const message = accountIsolationEnabled() ? '请刷新状态，若仍失败请联系服务管理员。' : (e instanceof Error ? e.message : String(e));
      res.status(500).json({ ok: false, error: `生成连接账号视图失败：${message}` });
    }
  });

  return r;
}
