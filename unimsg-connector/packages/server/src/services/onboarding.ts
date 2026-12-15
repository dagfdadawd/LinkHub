/**
 * 「连接账号 / 授权中心」聚合视图（个人版首次使用向导的后端数据源）。
 *
 * 白号审计（docs/qa/white-account/white-auditor-report.md）修正后的状态机：
 *  - 缺平台应用凭据 → `needs_admin`（给「填写凭据」入口 + 管理员后台深链 + 可复制清单），**不再落进 mock 死胡同**；
 *  - 平台整体显式 Mock（用户自己选的演示模式）→ `mock`，如实写「不会真实收发」；
 *  - 钉钉支持「仅本人身份」（personal-only，无需机器人应用）：dws 可用但未登录 → `needs_user_auth`
 *    + `dingtalk-login`（只发起 dws 登录；登录成功后后端自动热应用 identity.dingtalk=user，未授权不改配置）；
 *  - **已登录（linked）但通道仍 mock → 不得 ready**（P0-2 假成功红线），给「仅用本人身份」热应用动作；
 *  - 飞书已授权但通道 mock 同样不得 ready；
 *  - 邮箱：本地账号未验证不算 ready（需要真实 IMAP+SMTP 登录自检通过）；
 *  - `overall.needsAction = 非 ready 的数量`（ready<total 时不得为 0）。
 *
 * 本模块只做只读聚合，**绝不包含任何 token / 授权码 / 密钥**。
 */
import { Platform, type PlatformIdentityView } from '@unimsg/shared';
import type { PlatformRuntime } from '../config/runtime';
import type { DwsBinSource } from '../connectors/dwsBin';
import type { DingtalkReceiveStatus } from './dingtalkAccounts';
import type { MailInboxState } from '../stream/mailPoller';
import type { MaskedMailAccount } from './mailAccounts';
import type { WechatBridgeStatus } from './wechatBridge';
import { platformAccountOwner } from './platformAccountIsolation';
import { loadFeishuAppCredentials } from './feishuAppCredentials';

export type OnboardingStepId = 'mail' | 'dingtalk' | 'feishu' | 'wechat';
export type OnboardingState = 'ready' | 'needs_user_auth' | 'needs_install' | 'needs_admin' | 'mock' | 'error';
export type OnboardingActionKind = 'api' | 'form' | 'link' | 'copy' | 'command';

/** 前端按顺序调用的后续接口（例如：先热应用身份，再发起登录） */
export interface OnboardingActionStep {
  path: string;
  method: 'GET' | 'POST' | 'PUT';
  payload?: Record<string, unknown>;
}

export interface OnboardingAction {
  id: string;
  kind: OnboardingActionKind;
  label: string;
  /** kind=api：接口路径（前端用现有 api client 调用） */
  path?: string;
  method?: 'GET' | 'POST' | 'PUT';
  /** kind=api：请求体（如 {identity:{dingtalk:'user'}} 热应用「仅本人身份」） */
  payload?: Record<string, unknown>;
  /** kind=api：主调用完成后需继续执行的步骤（如热应用后再 POST 登录） */
  then?: OnboardingActionStep[];
  /** kind=link：官方后台/文档深链 */
  url?: string;
  /** kind=copy：可复制清单原文（管理员按此开通） */
  text?: string;
  /** kind=command：可复制的终端命令（已带 cd unimsg-connector） */
  command?: string;
}

export interface OnboardingStep {
  id: OnboardingStepId;
  label: string;
  state: OnboardingState;
  summary: string;
  hints: string[];
  actions: OnboardingAction[];
  detail: Record<string, unknown>;
}

export interface OnboardingView {
  ok: true;
  data: {
    generatedAt: string;
    /** 首次使用（全部平台都非 ready；前端另有 localStorage 标记） */
    firstRun: boolean;
    startedAt: string;
    envFile: { path: string; mtime: string } | null;
    dws: {
      available: boolean;
      version?: string;
      source: DwsBinSource;
      pathHint?: string;
    };
    overall: { ready: number; total: number; needsAction: number };
    steps: OnboardingStep[];
  };
}

export interface OnboardingDeps {
  /** 仅由服务端部署和当前会话判定，不能由浏览器指定。 */
  isolated?: boolean;
  readOnly?: boolean;
  now?: () => number;
  startedAt?: string;
  envFile?: { path: string; mtime: string } | null;
  mail: {
    accounts: MaskedMailAccount[];
    sendableKeys?: ReadonlySet<string>;
    inboxByKey?: ReadonlyMap<string, MailInboxState>;
    disabled?: boolean;
    filePath: string;
    issues: string[];
    mode: 'real' | 'mock';
    /** 运行模式策略 auto/real/mock（用于区分「显式 mock」与「auto 无账号回退」） */
    policy?: 'auto' | 'real' | 'mock';
    /** 邮箱轮询秒数（展示用） */
    pollSeconds?: number;
  };
  dingtalk: {
    view: PlatformIdentityView;
    runtime: PlatformRuntime;
    checking?: boolean;
    receiveEnabled?: boolean;
    receiveStarted?: boolean;
    receiveStatus?: DingtalkReceiveStatus;
    dws: { available: boolean; version?: string; source: DwsBinSource; pathHint?: string };
    /** identityChannelsReal：服务端「本人身份通道是否真实工作」（personal-only 时为 true） */
    identityChannelsReal: boolean;
  };
  feishu: {
    view: PlatformIdentityView;
    runtime: PlatformRuntime;
    receiveStarted?: boolean;
    receiveFailed?: boolean;
    scopes: string[];
    redirectUri: string;
    identityChannelsReal: boolean;
  };
  wechat: {
    runtime: PlatformRuntime;
    /**
     * RPA 桥实测状态（只读探测，来自 services/wechatBridge）。
     * 缺省 = 没探测（mock 模式不探测）：此时绝不能报 ready，因为"桥有没有起来"根本没验证。
     */
    bridge?: WechatBridgeStatus | null;
  };
  port?: number;
}

const DWS_RELEASES_URL = 'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases';
const DWS_REPO_URL = 'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli';

type StepPlatform = 'mail' | 'dingtalk' | 'feishu' | 'wechat';

/** 命令统一带工作目录提示（P2-7：pnpm 不在 PATH 时用 corepack pnpm） */
const CWD_HINT = '在项目目录运行，给管理员 / 开发者用的技术操作';

function doctorCommand(platform: StepPlatform): OnboardingAction {
  return {
    id: `${platform}-doctor`,
    kind: 'command',
    label: `自检 ${platform} 配置（${CWD_HINT}）`,
    command: `cd unimsg-connector && pnpm run doctor --platform=${platform}`,
  };
}

const FETCH_DWS_ACTION: OnboardingAction = {
  id: 'dws-install',
  kind: 'command',
  label: '下载钉钉官方登录工具（管理员操作，在项目目录运行）',
  command: 'cd unimsg-connector && pnpm run fetch:dws',
};
const DWS_RELEASE_ACTION: OnboardingAction = {
  id: 'dws-release',
  kind: 'link',
  label: '手动下载钉钉官方登录工具（官方发布页）',
  url: DWS_RELEASES_URL,
};

/** 管理员清单里的登录命令不要暴露本机绝对路径（P3）：尽量转成可移植写法 */
export function portableDwsLoginCommand(command?: string): string {
  const raw = (command ?? 'dws auth login').trim();
  const toolMatch = /(?:^|[\\/])tools[\\/](dws(?:\.exe)?)\s+auth\s+login/i.exec(raw);
  if (toolMatch) return `tools\\${toolMatch[1]} auth login`;
  const absMatch = /^[A-Za-z]:[\\/].*?([^\\/]+(?:\.exe)?)\s+auth\s+login/i.exec(raw);
  if (absMatch) return `${absMatch[1]} auth login`;
  return raw;
}

/** 飞书管理员可复制清单（纯文本、无 Markdown 星号；按钮名与前端一致） */
export function feishuAdminChecklist(redirectUri: string, scopes: string[]): string {
  return [
    '飞书本人账号开通清单（供企业管理员、LinkHub 机主使用）：',
    '1. 打开飞书开放平台 https://open.feishu.cn/app ，选择或创建「企业自建应用」。',
    '2. 在「权限管理」核对本次申请的用户身份权限：' + scopes.join('、') + '。',
    '3. 在「安全设置 → 重定向 URL」添加 ' + redirectUri + '（完整照抄，包含 /api/feishu/oauth/callback）。',
    '4. 发布应用版本，确认目标成员在可用范围内。请机主从「凭证与基础信息」取得 App ID 和 App Secret，勿在聊天中发送密钥。',
    '5. 在 LinkHub「连接账号 → 飞书」点「填写飞书应用凭据」，保存后按提示重启后端。若用 .env 部署，请核对 FEISHU_APP_ID、FEISHU_APP_SECRET，并确认 FEISHU_MODE 为 auto 或 real。',
    '6. 回到「连接账号」点「刷新状态」→「连接飞书本人账号」，用本人的飞书账号完成授权，核对本人收发状态。',
    '另配机器人时才需要事件订阅：默认长连接时 Verify Token / Encrypt Key 都可不填。机器人接通不代表本人收发验证成功。',
  ].join('\n');
}

/** 钉钉管理员可复制清单（纯文本；CLI 访问 + 可移植登录命令） */
export function dingtalkAdminChecklist(loginCommand?: string): string {
  const login = portableDwsLoginCommand(loginCommand);
  return [
    '钉钉本人账号开通清单（无需创建机器人应用）：',
    '1. 请企业管理员打开钉钉开发者后台 https://open-dev.dingtalk.com/ ，在「CLI 访问管理」确认所选组织允许本人使用钉钉 CLI 和本人消息订阅。',
    '2. 请部署管理员在运行 LinkHub 的电脑上确认官方工具 dws 可用。若更改工具路径，重启后端后点「刷新状态」。',
    '3. 在 LinkHub「连接账号 → 钉钉」点「用钉钉本人账号登录」，在官方页面选择正确组织并授权，返回 LinkHub 刷新状态。',
    '4. 核对本人发送和接收订阅，未获收信权限时请联系组织管理员；机器人接通不代表本人收发验证成功。',
    '管理员排查（仅本机个人版、按需使用）：' + login + ' --recommend；请先核对授权范围，勿将授权码转交他人。',
    '钉钉工作台命令行工具官方地址与文档：' + DWS_REPO_URL + '。',
  ].join('\n');
}

function mailStep(deps: OnboardingDeps): OnboardingStep {
  const { mode, inboxByKey, sendableKeys } = deps.mail;
  const accounts = deps.mail.accounts.map(account => {
    const canSend = account.verified && mode === 'real' && !deps.mail.disabled
      && (sendableKeys?.has(account.key) ?? true);
    const receiveState = deps.mail.disabled ? 'disabled' : !account.verified ? 'not_linked'
      : mode !== 'real' ? 'disabled' : inboxByKey?.get(account.key) ?? (inboxByKey ? 'disabled' : 'pending');
    const canReceive = receiveState === 'ready';
    const receiveHint = {
      not_linked: '点这个邮箱旁的「测试验证」，验证通过后再检查收信状态。',
      disabled: '这个邮箱未启用收信。请让部署者检查收信开关和收件箱目录，再点「刷新状态」。',
      pending: '正在检查收件箱。先别向它发测试信，等显示「可接收」再发，以免错过第一封。',
      failed: '本次收件箱检查未通过。稍后点「刷新状态」；仍失败时请检查 IMAP 服务及授权码。',
      ready: '可接收。现在可以从另一个邮箱向它发一封新测试信，再到「收件箱」查看。',
    }[receiveState];
    return { ...account, canSend, canReceive, receiveState, receiveHint };
  });
  const envCount = accounts.filter((a) => a.source === 'env').length;
  const verified = accounts.filter((a) => a.verified);
  const unverified = accounts.length - verified.length;
  const pollSeconds = deps.mail.pollSeconds ?? 45;
  const policy = deps.mail.policy ?? 'auto';
  const addAction: OnboardingAction = { id: 'mail-add-account', kind: 'form', label: '添加邮箱账号' };
  const providerHelp: OnboardingAction = {
    id: 'mail-provider-help',
    kind: 'link',
    label: '去邮箱网页版开启收信服务（QQ 邮箱示例）',
    url: 'https://mail.qq.com',
  };
  const receiving = verified.filter(a => a.canReceive).length;
  const sending = verified.filter(a => a.canSend).length;
  const detail = {
    accounts, mode, pollSeconds,
    canSend: sending > 0, canReceive: receiving > 0,
    verifiedCount: verified.length, unverifiedCount: unverified,
    ...(!deps.isolated ? { filePath: deps.mail.filePath, issues: deps.mail.issues } : {}),
  };
  const actions = deps.isolated ? [addAction] : [addAction, doctorCommand('mail')];

  if (deps.isolated && (deps.mail.disabled || (verified.length && mode !== 'real'))) {
    return {
      id: 'mail', label: '邮箱', state: 'needs_admin', detail, actions: [],
      summary: '服务器尚未启用真实邮箱收发，请先联系部署管理员。',
      hints: ['请管理员检查邮箱服务开关及 IMAP/SMTP 网络连接；恢复后回这里点「刷新状态」。'],
    };
  }

  if (verified.length && mode === 'real') {
    const disabled = verified.some(a => a.receiveState === 'disabled' || !a.canSend);
    const failed = verified.some(a => a.receiveState === 'failed');
    const pending = verified.some(a => a.receiveState === 'pending');
    const state: OnboardingState = disabled ? 'needs_admin' : failed ? 'error'
      : pending || unverified ? 'needs_user_auth' : 'ready';
    const counts = '已验证账号 ' + verified.length + ' 个，可发送 ' + sending + ' 个，可接收 ' + receiving + ' 个。';
    const next = disabled ? '部分邮箱未启用收发，请查看对应邮箱的提示。'
      : failed ? '部分邮箱检查失败，请刷新状态。'
      : pending ? '等待首次收件检查，请先别向未就绪的邮箱发测试信。'
      : unverified ? '还有邮箱待验证。' : '现在可以向已就绪的邮箱发测试信。';
    return {
      id: 'mail', label: '邮箱', state, summary: counts + next,
      hints: [
        pending ? '初次连接只记录已有邮件的位置。约 ' + pollSeconds + ' 秒后点「刷新状态」，等收件方显示「可接收」再发。'
          : receiving ? '已就绪的邮箱每 ' + pollSeconds + ' 秒自动检查一次新邮件，不会改动邮箱里的已读状态。' : '',
        failed ? '请先在邮箱网页端确认 IMAP 服务已开启，再回到对应账号点「测试验证」。' : '',
        disabled ? '请联系部署者检查对应邮箱的发送权限、收信开关和收件箱目录。' : '',
        unverified ? '还有 ' + unverified + ' 个邮箱未验证，请在对应账号旁点「测试验证」。' : '',
        envCount ? '其中 ' + envCount + ' 个账号来自部署配置。' : '',
      ].filter(Boolean),
      actions, detail,
    };
  }
  if (deps.isolated) {
    return {
      id: 'mail', label: '邮箱', state: 'needs_user_auth',
      summary: accounts.length ? '邮箱已保存，请在你的邮箱账号旁点「测试验证」完成验证。'
        : '使用你自己的邮箱授权码连接邮箱，不要输入网页登录密码。',
      hints: [
        accounts.length ? '「测试验证」会真实登录邮箱服务器，只测试连接，不发信。'
          : '先在邮箱服务商设置中开启 IMAP/SMTP 并生成授权码，再点「添加邮箱账号」→「测试连接」→「保存账号」。',
        '首次检查不会导入旧邮件。请等收件方显示「可接收」后再向它发测试信。',
      ],
      actions, detail,
    };
  }

  if (accounts.length === 0) {
    return {
      id: 'mail',
      label: '邮箱',
      state: 'needs_user_auth',
      summary: '还没有邮箱账号。个人版可以直接在本页添加（需要邮箱授权码）。',
      hints: [
        '先到邮箱网页版的「设置 → 账户 / 安全」里开启 IMAP/SMTP（只开启 POP3 不够），并生成授权码（不是网页登录密码）。',
        // P2-1：白号（auto 因无账号回退 mock）不能说成「显式 MAIL_MODE=mock / 改 .env + 重启」
        policy === 'mock'
          ? '邮箱被设成了演示模式：需要由部署的人把邮箱模式改成真实，重新打开 LinkHub 后才会真实收发。'
          : '添加账号并点「测试连接」，通过后点「保存账号」才会开始真实收信（不需要改配置，也不用重新打开 LinkHub）。',
        '第一次只从新邮件开始收，不会导入历史邮件；「测试连接」会真实登录一次邮箱（只登录，不发信）。',
      ],
      actions: [addAction, providerHelp, doctorCommand('mail')],
      detail,
    };
  }

  if (verified.length === 0) {
    return {
      id: 'mail',
      label: '邮箱',
      state: 'needs_user_auth',
      summary: `已保存 ${accounts.length} 个邮箱账号，但还没有验证通过：请在账号旁点「测试验证」。`,
      hints: [
        '未验证的账号不会真实收信，也不算「已就绪」。',
        '「测试验证」会真实登录一次邮箱服务器（只登录，不发信）；通过后会自动开始收新邮件。',
        unverified > 0 ? `还有 ${unverified} 个账号未验证。` : '',
      ].filter(Boolean),
      actions: [addAction, doctorCommand('mail')],
      detail,
    };
  }

  // 有已验证账号但邮箱通道仍为 mock：
  // P2-2：`modes.mail=real` 是静态键（保存后需重启），且显式 .env 优先；白号场景已验证账号会自动重算为 real，
  // 走到这里通常说明是「显式 MAIL_MODE=mock」或其它配置把通道锁成了演示，因此不下发误导性的「一键无需重启」动作。
  if (policy === 'mock') {
    return {
      id: 'mail',
      label: '邮箱',
      state: 'needs_admin',
      summary: '邮箱被显式设为演示模式：账号已验证，但要由部署的人改成真实模式并重新打开 LinkHub 后才会真实收发。',
      hints: [
        '请让部署的人把邮箱模式改为真实（或改回自动），然后重新打开 LinkHub。',
        '重新打开后再点「重新检测」，已验证账号会自动开始收信。',
      ],
      actions: [addAction, doctorCommand('mail')],
      detail,
    };
  }
  return {
    id: 'mail',
    label: '邮箱',
    state: 'needs_admin',
    summary: '账号已验证，但真实收信还没生效（设置没被读进来）：请让部署的人检查邮箱模式，然后重新打开 LinkHub。',
    hints: [
      '在「平台应用配置」里把邮箱模式改为真实（保存后需重新打开 LinkHub），或请部署的人改好配置后重启后台服务。',
      '如果是页面添加的账号：验证通过后应该会自动开始收信；仍显示模拟时请点「重新检测」或重新打开 LinkHub。',
    ],
    actions: [addAction, doctorCommand('mail')],
    detail,
  };
}

/** 独立账号的官方工具运行在服务器；评委不应收到本机安装或机器人配置动作。 */
function isolatedFeishuStep(deps: OnboardingDeps): OnboardingStep {
  const { view, runtime } = deps.feishu;
  const ownerId = platformAccountOwner();
  const mine = ownerId ? loadFeishuAppCredentials(ownerId) : undefined;
  const configured = Boolean(runtime.configured) || Boolean(mine);
  const linked = Boolean(view.user.linked);
  const connectAction: OnboardingAction = {
    id: 'feishu-oauth', kind: 'api',
    label: linked ? '重新授权飞书本人账号' : '连接飞书本人账号',
    path: '/api/feishu/oauth/start', method: 'POST',
  };
  const detail = {
    identity: {
      state: view.user.state, linked,
      ...(view.user.displayName ? { displayName: view.user.displayName } : {}),
      hint: view.user.hint,
    },
    configured,
    redirectUri: deps.feishu.redirectUri,
  };
  if (!configured) return {
    id: 'feishu', label: '飞书', state: 'needs_user_auth',
    summary: '先填你们公司飞书应用的 App ID 和 App Secret。',
    hints: ['问一下公司的飞书管理员，拿一个自建应用的 App ID 和 App Secret，填在下面。', '保存后再点「连接飞书本人账号」，用你的飞书登录点同意即可。'],
    actions: [], detail,
  };
  if (!linked) return {
    id: 'feishu', label: '飞书', state: 'needs_user_auth',
    summary: '连接自己的飞书账号，登录确认即可。',
    hints: ['点「连接飞书本人账号」，在飞书页面点同意。', '完成后回到这个页面等它自动变成已连接。'],
    actions: [connectAction], detail,
  };
  return {
    id: 'feishu', label: '飞书', state: 'ready',
    summary: '飞书已连接，消息以你本人身份收发。',
    hints: [], actions: [connectAction], detail,
  };
}

function isolatedDingtalkStep(deps: OnboardingDeps): OnboardingStep {
  const { dws, view, checking, identityChannelsReal, receiveEnabled, receiveStatus } = deps.dingtalk;
  const available = dws.available && identityChannelsReal && !checking;
  const linked = available && view.user.linked;
  const canSend = linked && view.effectiveSend === 'user';
  const disabled = receiveEnabled === false || receiveStatus?.state === 'disabled';
  // 本人授权、选择本人身份、订阅成功是三件事。启动了子进程不代表已收到订阅确认。
  const canReceive = linked && !disabled && view.effectiveReceive === 'user'
    && receiveStatus?.state === 'running' && receiveStatus.canReceive === true;
  const ready = canSend && canReceive;
  const receiveState = disabled ? 'disabled' : !linked ? 'not_linked' : receiveStatus?.state ?? 'pending';
  function step(state: OnboardingState, summary: string, hints: string[], actions: OnboardingAction[] = []): OnboardingStep {
    return {
      id: 'dingtalk', label: '钉钉', state, summary, hints, actions,
      detail: {
        deviceOnly: true, dws: { available, source: dws.source, version: dws.version },
        identityChannelsReal, receiveEnabled: !disabled, canSend, canReceive, receiveState,
        personalBlocked: linked && !ready,
        effectiveSend: view.effectiveSend, effectiveReceive: view.effectiveReceive,
        identity: {
          state: available ? view.user.state : 'unavailable', linked, hint: summary,
          ...(linked && view.user.displayName ? { displayName: view.user.displayName } : {}),
        },
      },
    };
  }
  if (checking) {
    return step('error', '正在检测服务器上的钉钉登录工具，请稍后点「刷新状态」。', [
      '如果多次检测都未完成，请联系部署管理员检查官方工具 dws。',
    ]);
  }
  if (!available) {
    const summary = !identityChannelsReal
      ? '服务器尚未启用钉钉本人授权，请联系部署管理员。'
      : '服务器上的钉钉登录工具尚未就绪，请联系部署管理员。';
    return step('needs_admin', summary, [
      '请部署管理员确认服务器已启用钉钉本人授权，官方工具 dws 可以运行并支持设备码登录；你不用在自己的电脑安装。',
      '若组织限制授权，请联系组织管理员开通钉钉 CLI 访问。完成后回到这里点「刷新状态」再试。',
      ...(deps.mail.disabled ? [] : ['等待期间可以先连接邮箱。']),
    ]);
  }
  if (!linked) {
    return step('needs_user_auth', '请用自己的钉钉账号确认设备码，无需创建应用。', [
      ...(disabled ? ['服务器已关闭接收，授权后只能发送。如需收信，请联系部署管理员。'] : []),
      '点「登录钉钉本人账号」，打开钉钉官方授权页，输入或核对本次设备码并确认授权。',
      '授权后返回 LinkHub 点「刷新状态」。如果取消或设备码过期，重新获取设备码即可。',
      '若提示组织未开通，联系组织管理员允许钉钉 CLI 访问后再试。',
    ], [{
      id: 'dingtalk-login', kind: 'api', label: '登录钉钉本人账号（设备码）',
      path: '/api/dingtalk/personal/login', method: 'POST', payload: { mode: 'device' },
    }]);
  }

  const refresh: OnboardingAction = {
    id: 'dingtalk-status', kind: 'api', label: '刷新连接状态', path: '/api/dingtalk/personal/status', method: 'GET',
  };
  if (ready) {
    return step('ready', '你的钉钉本人账号已授权，接收订阅已连接。', [view.sendHint, view.receiveHint], [refresh]);
  }
  const summary = !canSend ? '钉钉本人账号已授权，但当前未启用本人发送。'
    : disabled ? '钉钉本人发送可用，但管理员关闭了本人接收。'
      : receiveState === 'failed' ? '钉钉本人发送可用，但接收订阅失败。'
        : '钉钉本人发送可用，尚未确认接收订阅成功。';
  const needsAdmin = disabled || !canSend || view.effectiveReceive !== 'user';
  return step(needsAdmin ? 'needs_admin' : 'error', summary, [
    ...(receiveStatus?.hint && !canReceive && receiveState !== 'running' ? [receiveStatus.hint] : []),
    needsAdmin ? '请部署管理员启用钉钉本人收发，完成后点「刷新状态」。'
      : '请稍后点「刷新状态」。若始终无法接收，请部署管理员检查订阅服务和组织的钉钉 CLI 权限。',
  ], [refresh]);
}

/** 授权成功并不自动改变机主已固定的收发策略，也不能代表接收器已工作。 */
function localPersonalBlock(
  id: 'dingtalk' | 'feishu',
  view: PlatformIdentityView,
  detail: OnboardingStep['detail'],
  receiveStarted?: boolean,
  receiveFailed = false,
  enablePersonal?: OnboardingAction,
): OnboardingStep | undefined {
  const canSend = view.effectiveSend === 'user';
  const canReceive = view.effectiveReceive === 'user' && receiveStarted !== false && !receiveFailed;
  if (canSend && canReceive) return;
  const label = id === 'dingtalk' ? '钉钉' : '飞书';
  const key = id === 'dingtalk' ? 'DINGTALK' : 'FEISHU';
  const policyBlocked = !canSend || view.effectiveReceive !== 'user';
  const summary = !canSend ? label + '已授权，但当前未使用本人身份发送。'
    : label + '已启用本人发送，' + (receiveFailed ? '但本人接收失败。'
      : policyBlocked ? '但未启用本人接收。' : '本人接收服务尚未启动。');
  const hints = policyBlocked
    ? [
      ...(!canSend && enablePersonal ? ['请点「启用本人身份模式」。如果设置由部署方锁定，请联系管理员。'] : []),
      '请部署管理员核对 ' + key + '_IDENTITY=user 和 ' + key + '_USER_RECEIVE=true，修改后重启服务，回到这里点「刷新状态」。',
    ]
    : [receiveFailed
      ? '请管理员检查飞书应用的本人消息读取权限及发布状态，修复后重新授权，再点「刷新状态」。'
      : '请稍后点「刷新状态」。如果接收仍未启动，请联系部署管理员检查本人接收服务。'];
  return {
    id, label, summary, hints, state: policyBlocked ? 'needs_admin' : 'error',
    detail: { ...detail, canSend, canReceive, personalBlocked: true },
    actions: !canSend && enablePersonal ? [enablePersonal] : receiveFailed
      ? [{ id: 'feishu-oauth', kind: 'api', label: '重新授权飞书本人账号', method: 'POST', path: '/api/feishu/oauth/start' }]
      : [],
  };
}

function dingtalkStep(deps: OnboardingDeps): OnboardingStep {
  const { view, runtime, dws } = deps.dingtalk;
  const real = deps.dingtalk.identityChannelsReal;
  const dwsMissing = !dws.available;
  const detail = {
    identity: {
      state: view.user.state,
      linked: view.user.linked,
      displayName: view.user.displayName,
      hint: view.user.hint,
    },
    dws,
    identityChannelsReal: real,
    botAvailable: view.botAvailable,
    runtimeMode: runtime.mode,
    runtimePolicy: runtime.policy,
    effectiveSend: view.effectiveSend,
    effectiveReceive: view.effectiveReceive,
    missing: runtime.missing,
  };

  // 「一登即用」时序：点击时**不预先改配置**，只发起 dws 登录；
  // 登录成功后后端（personalIdentity）才自动热应用 identity.dingtalk=user 并持久化；
  // 未完成授权 → 配置完全不改变（避免「已启用本人身份但未登录」导致发送失败/进 DLQ）。
  const personalLoginLabel = '用钉钉本人账号登录（推荐，无需机器人应用）';
  const personalLoginAction: OnboardingAction = {
    id: 'dingtalk-login',
    kind: 'api',
    label: personalLoginLabel,
    path: '/api/dingtalk/personal/login',
    method: 'POST',
    payload: { mode: 'browser' },
  };
  const enablePersonalOnlyAction: OnboardingAction = {
    id: 'dingtalk-enable-personal-only',
    kind: 'api',
    label: '仅用本人身份（立即生效，无需重启）',
    path: '/api/app-config',
    method: 'PUT',
    payload: { identity: { dingtalk: 'user' } },
  };
  const loginAction: OnboardingAction = {
    id: 'dingtalk-login',
    kind: 'api',
    label: '用浏览器登录（推荐）',
    path: '/api/dingtalk/personal/login',
    method: 'POST',
    payload: { mode: 'browser' },
  };
  const configureAction: OnboardingAction = {
    id: 'dingtalk-configure',
    kind: 'form',
    label: '填写钉钉应用凭据（可选，用机器人时；需管理员提供）',
    path: '/api/app-config',
    method: 'PUT',
  };
  const adminActions: OnboardingAction[] = [
    { id: 'dingtalk-admin', kind: 'link', label: '打开钉钉开发者后台（管理员操作）', url: 'https://open-dev.dingtalk.com/' },
    {
      id: 'dingtalk-admin-checklist',
      kind: 'copy',
      label: '复制给企业管理员的开通清单（技术细节）',
      text: dingtalkAdminChecklist(view.user.loginCommand),
    },
    doctorCommand('dingtalk'),
  ];
  const installActions: OnboardingAction[] = [FETCH_DWS_ACTION, DWS_RELEASE_ACTION, ...adminActions];

  // 已登录但通道仍 mock：P0-2 假成功红线 —— 绝不 ready
  if (view.user.linked && !real) {
    return {
      id: 'dingtalk',
      label: '钉钉',
      state: 'needs_admin',
      summary: '已登录钉钉本人账号，但钉钉整体还是演示模式：点「仅用本人身份」后立即生效（无需重启），才能真实收发。',
      hints: [
        '现在收发仍是模拟：外部不会真的收到你的消息。',
        '点下面的按钮切到「仅用本人身份」，然后点「重新检测」。',
        view.user.hint,
      ].filter(Boolean),
      actions: [enablePersonalOnlyAction, ...adminActions],
      detail,
    };
  }

  if (dwsMissing) {
    return {
      id: 'dingtalk',
      label: '钉钉',
      state: 'needs_install',
      summary: '这台电脑尚未检测到钉钉官方登录工具，请先安装或检查工具路径。',
      hints: [
        '展开「进阶设置与排查」，从官方发布页下载 dws，或请部署管理员复制安装命令，在项目目录运行。',
        '请在运行 LinkHub 的电脑上安装。安装或调整路径后，重新打开 LinkHub，回到这里点「刷新状态」。',
        ...(dws.pathHint ? [`技术详情（给管理员）：${dws.pathHint}`] : []),
      ],
      actions: installActions,
      detail,
    };
  }

  // personal-only 已生效（或机器人真实通道）：只差本人登录
  if (real && !view.user.linked) {
    return {
      id: 'dingtalk',
      label: '钉钉',
      state: 'needs_user_auth',
      summary: '用钉钉本人账号登录即可，无需机器人应用（需企业已开「命令行访问」）。',
      hints: [
        '点「用浏览器登录（推荐）」：浏览器打开钉钉授权页，扫码/登录并确认；授权成功会自动刷新。',
        '授权页只能在运行 LinkHub 的这台电脑上打开；如果 LinkHub 跑在服务器 / 容器里，请改用设备码登录。',
        view.user.hint,
      ].filter(Boolean),
      // 只要 dws 可用就给登录入口（探测尚未完成时 canLink 可能为 false；白号审计 P1-1：入口必须可达）
      actions: [loginAction, ...adminActions],
      detail,
    };
  }

  if (real && view.user.linked) {
    const blocked = localPersonalBlock('dingtalk', view, detail,
      deps.dingtalk.receiveEnabled === false ? false : deps.dingtalk.receiveStarted, false, enablePersonalOnlyAction);
    if (blocked) return blocked;
    return {
      id: 'dingtalk',
      label: '钉钉',
      state: 'ready',
      summary: `已连接钉钉本人账号${view.user.displayName ? `：${view.user.displayName}` : ''}，已选择本人收发。实际收发请核对消息记录。`,
      hints: [view.receiveHint, view.sendHint],
      actions: [
        {
          id: 'dingtalk-status',
          kind: 'api',
          label: '刷新连接状态',
          path: '/api/dingtalk/personal/status',
          method: 'GET',
        },
        doctorCommand('dingtalk'),
      ],
      detail,
    };
  }

  // 显式演示模式（用户自己设了 DINGTALK_MODE=mock）：如实标注，给恢复真实的方式
  if (runtime.policy === 'mock') {
    return {
      id: 'dingtalk',
      label: '钉钉',
      state: 'mock',
      summary: '钉钉当前是演示模式（部署时特意设置的）：不会连接真实钉钉，也不会真的收发。',
      hints: [
        '想真实收发：点「用钉钉本人账号登录（推荐）」完成授权（登录成功后自动启用本人身份，无需重启）；或让部署的人关掉演示模式后重新打开 LinkHub。',
        '演示模式不会去检测本机是否装了钉钉工具，也不会启动收发；登录本身不受影响。',
      ],
      actions: [personalLoginAction, ...adminActions],
      detail,
    };
  }

  // 白号：没有机器人凭据、dws 可用、未登录 —— 最顺路径是「仅本人身份」
  return {
    id: 'dingtalk',
    label: '钉钉',
    state: 'needs_user_auth',
    summary: '用钉钉本人账号登录即可，无需机器人应用（需企业已开「命令行访问」）。',
    hints: [
      '点「用钉钉本人账号登录（推荐）」：登录成功后会自动启用本人身份（无需重启），接收会自动开始。',
      '未完成授权不会改变任何配置（不会出现「已启用但未登录」的状态）；若企业还没开通，请联系管理员（清单可复制）。',
      '登录用本机的钉钉官方工具完成：浏览器授权或设备码确认一次即可，登录凭据只留在这台电脑。',
    ],
    actions: [
      personalLoginAction,
      configureAction,
      { id: 'dingtalk-admin', kind: 'link', label: '打开钉钉开发者后台（管理员操作）', url: 'https://open-dev.dingtalk.com/' },
      {
        id: 'dingtalk-admin-checklist',
        kind: 'copy',
        label: '复制给企业管理员的开通清单（技术细节）',
        text: dingtalkAdminChecklist(view.user.loginCommand),
      },
      doctorCommand('dingtalk'),
    ],
    detail,
  };
}

function feishuStep(deps: OnboardingDeps): OnboardingStep {
  const { view, runtime } = deps.feishu;
  const real = deps.feishu.identityChannelsReal;
  const detail = {
    identity: {
      state: view.user.state,
      linked: view.user.linked,
      displayName: view.user.displayName,
      hint: view.user.hint,
      expiresAt: view.user.expiresAt,
    },
    redirectUri: deps.feishu.redirectUri,
    scopes: deps.feishu.scopes,
    missing: runtime.missing,
    warnings: runtime.warnings,
    identityChannelsReal: real,
    effectiveSend: view.effectiveSend,
    effectiveReceive: view.effectiveReceive,
  };
  const configureAction: OnboardingAction = {
    id: 'feishu-configure',
    kind: 'form',
    label: '填写飞书应用凭据（由企业管理员提供）',
    path: '/api/app-config',
    method: 'PUT',
  };
  const adminActions: OnboardingAction[] = [
    configureAction,
    { id: 'feishu-admin', kind: 'link', label: '打开飞书开放平台（管理员操作）', url: 'https://open.feishu.cn/app' },
    {
      id: 'feishu-admin-checklist',
      kind: 'copy',
      label: '复制给企业管理员的开通清单（权限 / 回调地址 / 部署细节）',
      text: feishuAdminChecklist(deps.feishu.redirectUri, deps.feishu.scopes),
    },
    doctorCommand('feishu'),
  ];

  // 已授权但通道仍 mock：不得 ready；且按 configured 区分「缺凭据」vs「演示模式」（P2-3）
  if (view.user.linked && !real) {
    if (runtime.configured) {
      return {
        id: 'feishu',
        label: '飞书',
        state: 'needs_admin',
        summary: '飞书应用凭据已填好，但当前是演示模式：改成真实模式并重新打开 LinkHub 后才会真实收发。',
        hints: [
          '不是缺凭据：凭据已经填好了（可在「平台应用配置」里看到）。',
          '在「平台应用配置」里把飞书改成真实模式，或让部署的人关掉演示模式，然后重新打开 LinkHub。',
          view.user.hint,
        ].filter(Boolean),
        actions: [
          {
            id: 'feishu-mode-real',
            kind: 'api',
            label: '改为真实模式（保存后需重新打开 LinkHub）',
            path: '/api/app-config',
            method: 'PUT',
            payload: { modes: { feishu: 'real' } },
          },
          ...adminActions,
        ],
        detail,
      };
    }
    return {
      id: 'feishu',
      label: '飞书',
      state: 'needs_admin',
      summary: '已授权飞书本人身份，但缺少飞书应用凭据：请管理员提供 App ID / App Secret 后填入，重新打开 LinkHub 才会真实收发。',
      hints: [
        '现在收发仍是模拟：外部不会真的收到消息。',
        '点「填写飞书应用凭据」填入管理员给的 App ID / App Secret，重新打开 LinkHub 后再点「重新检测」。',
        view.user.hint,
      ].filter(Boolean),
      actions: adminActions,
      detail,
    };
  }

  if (!runtime.configured) {
    return {
      id: 'feishu',
      label: '飞书',
      state: 'needs_admin',
      summary: '缺少飞书应用凭据：个人用户需要企业管理员创建一个飞书应用；拿到 App ID / App Secret 后在这里填写，然后重新打开 LinkHub。',
      hints: [
        '应用凭据需要企业管理员提供（App ID / App Secret），普通用户拿不到。',
        '本人收发通过用户授权，不需要机器人事件订阅。另配机器人并使用默认长连接时，校验用的几项都可以不填。',
        `回调地址必须填成：${deps.feishu.redirectUri}（要和飞书后台里填的完全一致）。`,
        '配好后回到本页刷新；管理员可复制上面的「给企业管理员的开通清单」。',
      ],
      actions: adminActions,
      detail,
    };
  }

  if (!real) {
    if (runtime.policy === 'mock') {
      return {
        id: 'feishu',
        label: '飞书',
        state: 'mock',
        summary: '飞书当前是演示模式（部署时特意设置的）：不会连接真实飞书，也不会真的收发。',
        hints: ['想真实收发：请部署的人关掉演示模式（改回自动或真实），然后重新打开 LinkHub。'],
        actions: adminActions,
        detail,
      };
    }
    return {
      id: 'feishu',
      label: '飞书',
      state: 'needs_admin',
      summary: '飞书凭据已填好，但还没启用真实收发：请管理员核对应用发布范围、本人权限和重定向 URL，以及 LinkHub 的飞书运行模式。',
      hints: [`技术原因（给管理员）：${runtime.reason}`, ...runtime.warnings.slice(0, 2)],
      actions: adminActions,
      detail,
    };
  }

  if (!view.user.linked) {
    return {
      id: 'feishu',
      label: '飞书',
      state: 'needs_user_auth',
      summary: '飞书应用已就绪，还差你用本人账号授权登录。',
      hints: [
        '点「连接飞书本人账号」，在浏览器里用飞书账号登录并同意授权；完成后回到 LinkHub 会自动刷新。',
        view.user.hint,
      ].filter(Boolean),
      actions: [
        {
          id: 'feishu-oauth',
          kind: 'api',
          label: '连接飞书本人账号',
          path: '/api/feishu/oauth/start',
          method: 'POST',
        },
        doctorCommand('feishu'),
      ],
      detail,
    };
  }

  const blocked = localPersonalBlock('feishu', view, detail, deps.feishu.receiveStarted, deps.feishu.receiveFailed);
  if (blocked) return blocked;
  return {
    id: 'feishu',
    label: '飞书',
    state: 'ready',
    summary: `已连接飞书本人账号${view.user.displayName ? `：${view.user.displayName}` : ''}，已选择本人收发。实际收发请核对消息记录。`,
    hints: [view.receiveHint, view.sendHint],
    actions: [
      {
        id: 'feishu-status',
        kind: 'api',
        label: '刷新连接状态',
        // 原 /api/feishu/oauth/status 不存在（P1-6 404）；统一用 /api/accounts 读身份视图
        path: '/api/accounts',
        method: 'GET',
      },
      doctorCommand('feishu'),
    ],
    detail,
  };
}

function wechatStep(deps: OnboardingDeps): OnboardingStep {
  const { runtime, bridge } = deps.wechat;
  const detail = {
    missing: runtime.missing,
    warnings: runtime.warnings,
    configured: runtime.configured,
    mode: runtime.mode,
    policy: runtime.policy,
    bridge: bridge ?? null,
  };
  const setupHints = [
    '在运行 LinkHub 的 Windows 电脑上登录微信桌面端，再点「连接微信」。',
    '不用开平台权限：也可以点顶部「桌面会话」选「微信」，选中文字后读取。「高级设置」里的安装命令是管理员操作，普通用户不用管。',
  ];
  const sendHint = '发送时 LinkHub 会切到微信搜索收件人。请核对微信窗口的聊天名称，再点「确认并发送」。';
  const bridgeModeLabel = bridge?.mode === 'mock' ? '演示' : (bridge?.mode ?? '未知');

  // 1) 配置上就是 mock：如实说不会碰真实微信（这里不是"就绪"）
  if (runtime.mode !== 'real') {
    return {
      id: 'wechat',
      label: '微信',
      state: 'mock',
      summary: '微信当前是模拟模式：可以在收件箱演示，但不会操作真实微信，也不会采集真实消息。',
      hints: [
        ...setupHints,
        '由管理员固定了演示模式时，请联系管理员开启真实连接。',
      ],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  // 2) 配了 real 但没探测到桥 / 桥连不上：绝不能报 ready（P0：以前只看环境变量）
  if (!bridge) {
    return {
      id: 'wechat',
      label: '微信',
      state: 'needs_install',
      summary: '微信已设为真实模式，但还没检测到本机辅助程序在运行，无法确认真实收发。',
      hints: [...setupHints, '点「重新检测」或刷新本页：LinkHub 会真的去检查辅助程序是否在运行。'],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  if (!bridge.reachable) {
    return {
      id: 'wechat',
      label: '微信',
      state: 'needs_install',
      summary: '微信已设为真实模式，但连不上本机辅助程序。',
      hints: [
        ...setupHints,
        '请确认辅助程序已经启动；如果 LinkHub 跑在另一台机器上，辅助程序要装在那台机器上。',
      ],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  // 3) 桥活着但跑在 mock：发送会被后端拒绝（我们不再把它的"成功"当真实送达）
  if (bridge.mode !== 'rpa') {
    return {
      id: 'wechat',
      label: '微信',
      state: 'needs_install',
      summary: `本机辅助程序正运行在「${bridgeModeLabel}」模式：不会操作真实微信，发送会被如实拒绝。`,
      hints: [
        '给管理员：用 --mode rpa 重新启动辅助程序（命令见上方说明）。',
        '如果依赖没装齐，辅助程序会直接报错并列出缺什么，不会假装能用。',
      ],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  // 4) 微信 4.x：不是配置问题，是版本根本不暴露控件树 —— 必须单独讲，
  //    否则用户会去反复查依赖/重登微信，怎么弄都不会好。
  if (bridge.receiveMode === 'pull') {
    return {
      id: 'wechat',
      label: '微信',
      // 4.x 不是「不可用」：发送真实可用，接收走按需拉取。
      // 标 needs_install 会把人推去装 3.9，而他其实可以立刻用起来。
      state: 'ready',
      summary: '微信已连接。当前需在收件箱点「导入微信聊天」，不会自动同步。',
      hints: [
        '在微信打开目标聊天，再点收件箱顶部的「导入微信聊天」。',
        '导入范围是当前聊天屏幕上可见的消息。导入时微信会短暂切到前台。',
        sendHint,
        '窗口读取失败时，在微信里复制带昵称和时间的聊天记录，再选择「手动粘贴」。',
      ],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  // 5) 桥在 rpa 模式：还要确认它真的能收到消息（P0：以前接收钩子为空也报 ready）
  if (!bridge.canReceive) {
    return {
      id: 'wechat',
      label: '微信',
      state: 'needs_install',
      summary: `辅助程序已启动，但真实接收还没就绪：${bridge.receiveReason}`,
      hints: [
        '发送已经可用（真的操作微信桌面端）；收消息需要能读到微信窗口里的消息。',
        '检查：微信桌面端已登录并打开；辅助程序没有被最小化到找不到窗口；运行环境已装齐所需组件。',
        '只看当前会话可用 --no-switch；想自动发现新消息就保持默认（会切换会话）。',
      ],
      actions: [doctorCommand('wechat')],
      detail,
    };
  }

  return {
    id: 'wechat',
    label: '微信',
    state: 'ready',
    summary: '微信已连接，新消息会自动进入收件箱。',
    hints: [
      bridge.receiveReason,
      sendHint,
      '这种方式受窗口布局与分辨率影响，也会切换会话；发送失败会如实报错，不会假装成功。',
    ],
    actions: [doctorCommand('wechat')],
    detail,
  };
}

/**
 * 组装 onboarding 聚合视图（纯函数；所有数据由 deps 注入，便于单测与「不碰真实平台」）。
 */
export function buildOnboarding(deps: OnboardingDeps): OnboardingView {
  const generatedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
  const platformSteps = deps.isolated
    ? [mailStep(deps), isolatedDingtalkStep(deps), isolatedFeishuStep(deps)]
    : [mailStep(deps), dingtalkStep(deps), feishuStep(deps), wechatStep(deps)];
  // 本机普通成员只能看机器连接是否就绪；不要把机主的身份、邮箱和写入入口带给成员。
  const steps: OnboardingStep[] = deps.readOnly && !deps.isolated
    ? platformSteps.map(({ id, label, state }) => ({
        id, label, state, detail: { readOnly: true }, actions: [],
        summary: `本机${label}${state === 'ready' ? '已连接' : '尚未就绪'}，当前成员只能查看连接状态。`,
        hints: ['如需设置，请让本机主人账号在「连接账号」完成，或退出后切换到主人账号。完成后点「刷新状态」。'],
      }))
    : platformSteps;
  const ready = steps.filter((s) => s.state === 'ready').length;
  // 白号审计 P1-2：非 ready 就是待处理（ready<total 时不得为 0）；mock 也是「未真实可用」，同样计入
  const needsAction = steps.filter((s) => s.state !== 'ready').length;
  const startedAt = deps.startedAt ?? new Date(Date.now() - process.uptime() * 1000).toISOString();
  return {
    ok: true,
    data: {
      generatedAt,
      // 白号：全部平台都非 ready 才算首次使用
      firstRun: steps.every((s) => s.state !== 'ready'),
      startedAt,
      envFile: deps.isolated || deps.readOnly ? null : deps.envFile ?? null,
      dws: {
        available: deps.dingtalk.dws.available,
        ...(deps.dingtalk.dws.version ? { version: deps.dingtalk.dws.version } : {}),
        source: deps.dingtalk.dws.source,
        ...(!deps.readOnly && !deps.isolated && deps.dingtalk.dws.pathHint ? { pathHint: deps.dingtalk.dws.pathHint } : {}),
      },
      overall: { ready, total: steps.length, needsAction },
      steps,
    },
  };
}

/** 供路由推导 Platform 常量（避免路由到处 import Platform） */
export const ONBOARDING_PLATFORMS = {
  mail: Platform.MAIL,
  dingtalk: Platform.DINGTALK,
  feishu: Platform.FEISHU,
  wechat: Platform.WECHAT,
} as const;
