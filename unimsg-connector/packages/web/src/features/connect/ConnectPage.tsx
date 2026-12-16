/**
 * 「连接账号」授权中心（个人版首启向导）。
 *
 * 列出各平台的官方开通入口，只展开用户正在设置的平台。
 *
 * 复用边界（不在本页重复实现）：
 *  - 钉钉本人身份 → 现有 PersonalIdentityModal（浏览器登录 / 设备码 + 倒计时）；
 *  - 飞书 OAuth → 现有 useFeishuOAuth（回跳反馈 / 弹窗被拦截兜底）；
 *  - .env 改动需重启 → 现有 checkEnvRestart 判定；
 *  - 管理员清单 / 命令 → 后端 onboarding.actions 下发，前端只负责复制或打开展示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { App as AntApp, Alert, Button, Popconfirm, Progress, Skeleton, Tag, Tooltip, Typography } from 'antd';
import {
  CheckCircleOutlined,
  CopyOutlined,
  DingdingOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
  GlobalOutlined,
  LinkOutlined,
  MailOutlined,
  ReloadOutlined,
  RocketOutlined,
  DownloadOutlined,
  SettingOutlined,
  WechatOutlined,
} from '@ant-design/icons';
import { useConnectionAccess } from '../../hooks/useConnectionAccess';
import { getSession, useSession } from '../../services/session';
import { mailReceiveViews, PlatformSetupGuide } from './PlatformSetupGuide';
import { useAppState } from '../../hooks/useAppState';
import { Platform } from '../../types';
import type {
  AppConfigSaveResult,
  MailAccountView,
  OnboardingAction,
  OnboardingStep,
  OnboardingView,
} from '../../services/api';
import { services, store } from '../../store';
import { checkEnvRestart } from '../../utils/envRestart';
import {
  displayMailAddress,
  dwsSourceLabel,
  ONBOARDING_STATE_META,
  overallProgress,
  CONNECT_STEP_ORDER,
  sortOnboardingSteps,
} from '../../utils/onboarding';
import { PersonalIdentityModal } from '../accounts/PersonalIdentityModal';
import { FeishuOAuthHelp } from '../accounts/FeishuOAuthHelp';
import { useFeishuOAuth } from '../accounts/useFeishuOAuth';
import { MailAccountForm } from './MailAccountForm';
import { HistoryImportPanel } from './HistoryImportPanel';
import { mailProviderLabel } from './mailProviders';
import { AppConfigModal } from './AppConfigModal';
import { RestartNotice } from './RestartNotice';
import { FeishuCheck } from './FeishuCheck';
import { ConnectionDiagnostics } from './ConnectionDiagnostics';
import { interpretAppConfigSave } from './appConfigResult';
import {
  humanizeMissingKeys,
  type AppConfigGroup,
} from './appConfigFields';

const STEP_ICON: Record<string, ReactNode> = {
  mail: <MailOutlined />,
  dingtalk: <DingdingOutlined />,
  feishu: <RocketOutlined />,
  wechat: <WechatOutlined />,
};

const PLATFORM_SETUP = {
  mail: {
    entry: { label: '打开 QQ 邮箱', url: 'https://mail.qq.com/' },
    summary: '选择 QQ、163 或其他邮箱，按步骤获取授权码并验证收发。',
    instructions: 'QQ 邮箱网页版 → 设置 → 账户 → 开启 IMAP/SMTP 并生成授权码。回到这里添加邮箱；其他服务商可在表单中切换。',
  },
  dingtalk: {
    entry: { label: '打开钉钉开发者后台', url: 'https://open-dev.dingtalk.com/' },
    summary: '先检查钉钉官方登录工具，再授权本人的钉钉账号。',
    instructions: '开发者后台 → 应用开发 → 创建企业内部应用 → 添加机器人并选择 Stream 接收。将应用的 Client ID、Client Secret 和机器人代码填回 LinkHub。',
  },
  feishu: {
    entry: { label: '打开飞书开发者后台', url: 'https://open.feishu.cn/app' },
    summary: '应用已开通就授权本人账号；尚未开通可把步骤交给企业管理员。',
    instructions: '开发者后台 → 创建企业自建应用 → 凭证与基础信息。将应用凭据填回 LinkHub。使用机器人时添加机器人能力，订阅「接收消息」，选择长连接并发布应用。',
  },
  wechat: {
    entry: { label: '下载 Windows 微信', url: 'https://pc.weixin.qq.com/' },
    summary: '打开并登录这台 Windows 电脑上的微信，即可开始连接。',
    instructions: '使用个人微信桌面版。部署在 Docker 里的 LinkHub 需要由管理员设置辅助程序地址。',
  },
} satisfies Record<OnboardingStep['id'], { entry: { label: string; url: string }; summary: string; instructions: string }>;

/** 后端 managers 清单里的「管理员项」：前端只展示/复制，不引导普通用户去改企业后台 */
function stepOwnerNote(step: OnboardingStep): string | undefined {
  if (step.state === 'needs_admin') return '需要企业管理员在平台后台开通，可把下面的清单发给管理员。';
  if (step.state === 'needs_install') return '需要先在这台机器安装/配置运行环境，完成后点「刷新状态」。';
  return undefined;
}

export function ConnectPage() {
  const session = useSession();
  const { role, canConfigure, retry } = useConnectionAccess();
  const navigate = useNavigate();
  // 权限复核时不要整页清空（否则页面会闪一下变空白）：保留上一次已知角色
  const lastRoleRef = useRef(role);
  if (role !== 'pending') lastRoleRef.current = role;
  const shownRole = role === 'pending' ? lastRoleRef.current : role;
  if (shownRole === 'review') return (
    <div className="page connect-page">
      <header className="page__head connect-page__head"><h1 className="page__title">评审实例的连接范围</h1></header>
      <Alert type="info" showIcon message="当前连接独立服务器，平台消息为模拟数据"
        description="登录、消息记录、待办、WebSocket 实时更新与回放均由服务器处理。本实例禁止填写真实密钥和账户。请仅使用虚构内容。" />
      <div className="connect-card">
        <h3>验证跨设备同步</h3><p>在两台设备上使用同一评审账号登录。第一台打开「模拟来信」并填写一个测试编号。第二台在收件箱中找到它，回复并加入待办。两端应看到同一条消息的处理记录。</p>
        <h3>验证平台收发</h3><p>请在团队的标准部署中授权专用测试账号，按《用户使用说明书》逐个平台核对原会话、发送身份和对方收信结果。</p>
      </div>
    </div>
  );
  if (shownRole === 'pending') return <div className="page connect-page" role="status">正在确认连接权限…</div>;
  if (!canConfigure) return (
    <div className="page connect-page">
      <header className="page__head connect-page__head"><h1 className="page__title">连接账号</h1></header>
      <Alert
        type="info" showIcon
        message={shownRole === 'member' ? '当前是本机成员，只有主人账号可以修改平台连接' : '暂时无法确认当前账号的连接权限'}
        description={shownRole === 'member'
          ? '这台电脑共用一套平台连接。请主人在自己的账号下设置，或点左下角设置齿轮上方的账号头像，切换到已登录的主人账号。你也可以回到收件箱体验演练。'
          : '请确认服务可用后重新检测。如果登录已失效，请重新登录。'}
      />
      <div className="connect-card__actions">
        <Button type="primary" onClick={() => navigate('/inbox')}>返回收件箱</Button>
        <Button onClick={() => navigate('/login?add=1')}>{shownRole === 'member' ? '登录主人账号' : '重新登录'}</Button>
        <Button onClick={retry}>重新检测权限</Button>
      </div>
    </div>
  );
  return <ConnectSetup key={JSON.stringify([session?.user.id, role])} owner={shownRole === 'owner'} />;
}

function ConnectSetup({ owner }: { owner: boolean }) {
  const session = useSession();
  const state = useAppState();
  const { message: toast } = AntApp.useApp();
  const feishu = useFeishuOAuth({ onLinked: () => { void load(true); } });

  const [onboarding, setOnboarding] = useState<OnboardingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [mailAccounts, setMailAccounts] = useState<MailAccountView[]>([]);
  const [mailError, setMailError] = useState('');
  const [mailOpen, setMailOpen] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string>();
  const [verifyingKey, setVerifyingKey] = useState<string>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dingtalkOpen, setDingtalkOpen] = useState(false);
  const [blockedLink, setBlockedLink] = useState<{ label: string; url: string } | null>(null);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const fromWechatInbox = searchParams.get('platform') === 'wechat';
  const [appConfigOpen, setAppConfigOpen] = useState(fromWechatInbox);
  const [appConfigGroup, setAppConfigGroup] = useState<AppConfigGroup>(fromWechatInbox ? 'wechat' : 'feishu');
  const [showRestart, setShowRestart] = useState(false);
  const [restartApplied, setRestartApplied] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  /** 保存结果未生效（如身份被 .env 锁定）：常驻在页面顶部，不能静默 */
  const [configWarning, setConfigWarning] = useState<string | null>(null);

  const isolated = state.health?.accountIsolation === true;
  const appConfig = isolated ? null : state.appConfig;
  const runDoctor = (state.demoMode || isolated) ? undefined : services.api.runDoctor?.bind(services.api);

  const load = useCallback(async (silent = false): Promise<boolean> => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    let ok = false;
    try {
      const view = await store.refreshOnboarding();
      if (getSession() !== session) return false;
      if (view) {
        setOnboarding(view);
        setError('');
        ok = true;
      } else {
        setError(
          '暂时读不到连接状态。请确认 LinkHub 后端已经启动，然后重试。',
        );
      }
      try {
        setMailAccounts(await store.mailAccounts());
        setMailError('');
      } catch (e) {
        setMailError(e instanceof Error ? e.message : '读取邮箱账号失败');
      }
      if (!isolated && getSession() === session) {
        const config = await store.refreshAppConfig();
        if (config?.restartRequired) setShowRestart(true);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
    return ok;
  }, [isolated, session]);

  useEffect(() => {
    void load();
  }, [load]);

  const steps = useMemo(
    () => sortOnboardingSteps((onboarding?.steps ?? []).filter((s) =>
      isolated ? s.id === 'mail' || s.id === 'dingtalk' || s.id === 'feishu' : (CONNECT_STEP_ORDER as string[]).includes(s.id))),
    [onboarding, isolated],
  );
  const readyCount = steps.filter((s) => s.state === 'ready').length;
  const progress = overallProgress(isolated && onboarding ? {
    ...onboarding, steps, overall: { ...onboarding.overall, ready: readyCount, total: steps.length, needsAction: steps.length - readyCount },
  } : onboarding);
  /** 待处理数：以后端 needsAction 为准；若后端仍给 0 但 ready<total，按未就绪数兜底，避免「0 项待处理」误导 */
  const displayNeedsAction = progress.ready < progress.total
    ? Math.max(progress.needsAction, progress.total - progress.ready)
    : progress.needsAction;
  const dingtalkStep = steps.find((s) => s.id === 'dingtalk');

  const dingtalkAccount = state.accounts.find((a) => a.platform === Platform.DINGTALK);
  // 钉钉登录弹窗需要完整 PlatformIdentityView：只从 /api/accounts 取，不用 onboarding detail 的摘要
  const dingtalkIdentity = dingtalkAccount?.identity;
  const dingtalkMocked = dingtalkStep?.state === 'mock'
    || (dingtalkIdentity
      ? dingtalkIdentity.effectiveSend === 'mock' && dingtalkIdentity.effectiveReceive === 'mock'
      : dingtalkAccount?.mode === 'mock');
  const dingtalkDetail = (dingtalkStep?.detail ?? {}) as Record<string, unknown>;
  const dingtalkEffectiveSend = typeof dingtalkDetail.effectiveSend === 'string'
    ? dingtalkDetail.effectiveSend
    : undefined;
  /** 后端是否已把钉钉身份策略切到「仅本人身份」（app-config / detail 都可作依据） */
  const dingtalkIdentityMode = typeof appConfig?.identity?.dingtalk === 'string'
    ? appConfig.identity.dingtalk
    : typeof dingtalkDetail.runtimePolicy === 'string'
      ? dingtalkDetail.runtimePolicy
      : undefined;
  /**
   * 「已启用本人身份但未登录」：例如用户登录后又注销/取消。
   * 此时必须显式提示重新登录；发送失败原因以后端 failureReason 为准，不能写成「模拟发送」。
   */
  const dingtalkUserUnlinked = Boolean(dingtalkStep)
    && dingtalkStep?.state !== 'ready'
    && !dingtalkIdentity?.user.linked
    && (dingtalkIdentityMode === 'user' || dingtalkEffectiveSend === 'user');

  useEffect(() => {
    if (appConfig?.restartRequired) setShowRestart(true);
  }, [appConfig?.restartRequired]);

  // .env 改了但后端没重启：复用账号页同一条判定与文案
  const envRestart = checkEnvRestart(state.health);

  async function refreshAll(): Promise<void> {
    const [ok] = await Promise.all([load(true).catch(() => false), store.refreshAccounts()]);
    if (session !== getSession()) return;
    if (ok) toast.success('已刷新各平台连接状态');
    else toast.error('没读到连接状态，请确认后端已启动后重试');
  }

  /** 打开「平台应用配置」弹窗：定位到对应平台分组 */
  function openAppConfig(group: AppConfigGroup): void {
    setAppConfigGroup(group);
    setAppConfigOpen(true);
  }

  /** 配置弹窗保存后的页面联动：需要重启时给出常驻提示 */
  function handleAppConfigSaved(result: AppConfigSaveResult): void {
    if (result.restartRequired) setShowRestart(true);
    void load(true);
    void store.refreshAccounts();
  }

  /** 「我已重启，重新检测」：health + app-config 都重新拉，restartRequired=false 才算生效 */
  async function recheckRestart(): Promise<void> {
    setRechecking(true);
    try {
      await store.refreshHealth();
      const config = await store.loadAppConfig();
      if (config.restartRequired) {
        toast.warning('还没生效：请确认 LinkHub 已重新打开（桌面版可用菜单「配置 → 重新加载」）');
      } else {
        setShowRestart(false);
        setRestartApplied(true);
        toast.success('重新检测完成：配置已生效');
        await load(true);
        await store.refreshAccounts();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重新检测失败，请稍后重试');
    } finally {
      setRechecking(false);
    }
  }

  /**
 * 统一处理 PUT /api/app-config 的保存结果（白号二轮审计 P1-2）：
 *  - applied：真的热应用了 → 成功 toast；
 *  - restart：静态凭据已保存 → 现有重启常驻提示；
 *  - ignored/failed：绝不 toast 成功；把 .env 锁定键显示为页面常驻警告。
 * 返回 true 表示「已经生效」，调用方可以继续后续动作（如拉起登录）。
 */
  function applySaveOutcome(result: AppConfigSaveResult, identityOnly?: boolean): boolean {
    const outcome = interpretAppConfigSave(result, { identityOnly });
    if (outcome.status === 'applied') {
      setConfigWarning(null);
      toast.success(outcome.message);
      return true;
    }
    if (outcome.status === 'restart') {
      setConfigWarning(null);
      setShowRestart(true);
      toast.warning('已保存，需要重新打开 LinkHub 后生效');
      return false;
    }
    if (outcome.status === 'ignored') {
      setConfigWarning(outcome.message);
      toast.warning(outcome.message);
      return false;
    }
    setConfigWarning(outcome.message);
    toast.error(outcome.message);
    return false;
  }

  /**
   * 只切身份模式（钉钉「仅用本人身份」）：后端热应用，不需要重启。
   * 返回 true 表示已生效、可以继续登录；被 .env 锁定/需要重启时明确提示并返回 false。
   */
  async function enablePersonalOnly(): Promise<boolean> {
    try {
      const result = await store.saveAppConfig({ identity: { dingtalk: 'user' } });
      const applied = applySaveOutcome(result, true);
      await Promise.all([load(true), store.refreshAccounts()]);
      return applied;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换「仅用本人身份」失败，请稍后重试');
      return false;
    }
  }

  /**
   * 先打开钉钉本人登录引导，由用户选择适合当前部署的授权方式。
   *
   * 关键时序（二轮 UI 复验 P1）：**登录前绝不预写 identity**。
   *  - 登录成功后由后端自动启用「仅本人身份」，前端只刷新状态；
   *  - 用户在弹窗里取消/关闭时，不做任何配置变更、不出现「需要重启」。
   */
  async function dingtalkPersonalLoginFlow(): Promise<void> {
    setDingtalkOpen(true);
  }

  /**
   * 邮箱「启用真实收信」（后端 modes.mail=real）。
   * modes.* 属于静态键：保存成功也需要重启；被 .env 锁定时不得提示成功。
   */
  async function enableMailReal(): Promise<void> {
    try {
      const result = await store.saveAppConfig({ modes: { mail: 'real' } });
      applySaveOutcome(result);
      await Promise.all([load(true), store.refreshAccounts()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换真实收信失败，请稍后重试');
    }
  }

  /** 验证已保存的邮箱账号：成功后标记「已验证」并刷新列表/授权中心 */
  async function verifyMailAccount(key: string): Promise<void> {
    setVerifyingKey(key);
    try {
      const result = await store.mailAccountVerify(key);
      if (result.ok) {
        toast.success('邮箱授权已通过，收信以账号旁的检查状态为准');
      } else {
        toast.error(result.message ?? '验证失败：请检查邮箱授权码与收信设置');
      }
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '验证失败，请稍后重试');
    } finally {
      setVerifyingKey(undefined);
    }
  }

  /** 切回「自动身份」：已启用仅本人但不想登录/登录失效时的退路（热应用） */
  async function switchDingtalkAuto(): Promise<void> {
    try {
      const result = await store.saveAppConfig({ identity: { dingtalk: 'auto' } });
      applySaveOutcome(result, true);
      await Promise.all([load(true), store.refreshAccounts()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切回自动身份失败，请稍后重试');
    }
  }

  /** 打开外部链接：优先 window.open；被浏览器拦截时展示可点击链接（绝不静默失败） */
  function openLink(label: string, url?: string): void {
    if (!url) {
      toast.warning('暂时没有这个入口的链接，请到对应平台官网手动打开');
      return;
    }
    let popup: Window | null = null;
    try {
      popup = window.open(url, '_blank', 'noopener');
    } catch {
      popup = null;
    }
    if (popup) {
      setBlockedLink(null);
    } else {
      setBlockedLink({ label, url });
      toast.warning('浏览器拦截了新窗口，请点页面上的链接继续');
    }
  }

  /** 复制文本：clipboard 不可用（http / 非安全上下文）时退化为 textarea + execCommand */
  async function copyText(text: string | undefined, what = '内容'): Promise<void> {
    const content = text?.trim();
    if (!content) {
      toast.warning(`暂时没有可复制的${what}`);
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      toast.success(`已复制${what}`);
      return;
    } catch {
      // 继续走兜底
    }
    try {
      const area = document.createElement('textarea');
      area.value = content;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      if (ok) toast.success(`已复制${what}`);
      else toast.info('自动复制被浏览器拒绝，请手动选择文本复制');
    } catch {
      toast.info('自动复制被浏览器拒绝，请手动选择文本复制');
    }
  }

  async function deleteMailAccount(key: string): Promise<void> {
    setDeletingKey(key);
    try {
      await store.mailAccountDelete(key);
      toast.success('已删除本地邮箱账号');
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除邮箱账号失败，请稍后重试');
    } finally {
      setDeletingKey(undefined);
    }
  }

  /** 执行已知的配置或授权操作。 */
  async function runApiAction(step: OnboardingStep, action: OnboardingAction): Promise<void> {
    // `*-configure`：打开「平台应用配置」弹窗对应分组（飞书/钉钉/微信）
    if (action.id.endsWith('-configure')) {
      openAppConfig(step.id as AppConfigGroup);
      return;
    }
    // 已连接平台的「刷新连接状态」是 GET 自检：刷新本页即可，别重新拉起登录
    if (action.id.endsWith('-status')) {
      await refreshAll();
      return;
    }
    // 钉钉：只打开现有登录弹窗（成功后由后端自动启用本人身份；取消/关闭无副作用）
    if (
      action.id === 'dingtalk-personal-login'
      || action.id === 'dingtalk-login'
      || action.id === 'dingtalk-login-recommended'
    ) {
      await dingtalkPersonalLoginFlow();
      return;
    }
    // 已登录但运行态仍是 mock：显式切「仅本人身份」（热应用，处理 saved/hotApplied/ignoredByEnv）
    if (action.id === 'dingtalk-enable-personal-only') {
      await enablePersonalOnly();
      return;
    }
    // 取消登录后的退路：切回自动身份（热应用）
    if (action.id === 'dingtalk-identity-auto') {
      await switchDingtalkAuto();
      return;
    }
    if (action.id === 'dingtalk-manage-personal') {
      setDingtalkOpen(true);
      return;
    }
    // 邮箱：后端下发「启用真实收信」时切 modes.mail=real
    if (action.id === 'mail-enable-real') {
      await enableMailReal();
      return;
    }
    // 通用 app-config 动作（后端 payload 里带 identity/modes 等）：只白名单执行 app-config
    if (action.path === '/api/app-config' && action.payload) {
      try {
        const payload = action.payload as Parameters<typeof store.saveAppConfig>[0];
        const identityOnly = Boolean(payload.identity)
          && !payload.platforms && !payload.llm && !payload.modes;
        const result = await store.saveAppConfig(payload);
        applySaveOutcome(result, identityOnly);
        await Promise.all([load(true), store.refreshAccounts()]);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '保存配置失败，请稍后重试');
      }
      return;
    }
    if (step.id === 'dingtalk') {
      await dingtalkPersonalLoginFlow();
      return;
    }
    if (step.id === 'feishu') {
      await feishu.connect();
      return;
    }
    toast.info(`暂时无法执行「${action.label}」，请刷新连接状态后再试。`);
  }

  function runAction(step: OnboardingStep, action: OnboardingAction): void {
    // 后端可能把 configure 动作标成 form/api：统一拦截，不要让邮箱表单误开
    if (action.id.endsWith('-configure')) {
      openAppConfig(step.id as AppConfigGroup);
      return;
    }
    switch (action.kind) {
      case 'link':
        openLink(action.label, action.url);
        break;
      case 'copy':
        void copyText(action.text, '管理员清单');
        break;
      case 'command':
        void copyText(action.command, '命令');
        break;
      case 'form':
        setMailOpen(true);
        setExpanded((prev) => ({ ...prev, [step.id]: true }));
        break;
      case 'api':
        void runApiAction(step, action);
        break;
      default:
        toast.info('暂时无法执行这个操作，请刷新连接状态后再试。');
    }
  }

  function renderMailList(): ReactNode {
    if (mailError) {
      return <Alert type="warning" showIcon message="读取邮箱账号失败" description={mailError} />;
    }
    if (mailAccounts.length === 0) {
      return (
        <div className="mail-accounts__empty">
          还没有通过 LinkHub 添加的邮箱账号。添加后即可在收件箱查看邮件，并以你自己的邮箱回复。
        </div>
      );
    }
    const statusByKey = new Map(mailReceiveViews(onboarding?.steps.find((step) => step.id === 'mail'))
      .map((row) => [row.key, row]));
    const receiveLabel = { pending: '等待首次收件检查', ready: '收信已就绪', failed: '收件检查失败', disabled: '收信未启用' } as const;
    return (
      <ul className="mail-accounts" data-testid="mail-accounts">
        {mailAccounts.map((account) => {
          const view = statusByKey.get(account.key);
          const receive = view?.receiveState;
          return (
          <li className="mail-accounts__item" key={account.key}>
            <span className="mail-accounts__addr">{displayMailAddress(account)}</span>
            <span className="mail-accounts__meta">
              {(account.provider || account.label) && (
                <span>{account.provider ? mailProviderLabel(account.provider) : account.label}</span>
              )}
              <Tag color={account.source === 'file' ? 'blue' : 'default'}>
                {isolated ? '我的账号' : account.source === 'file' ? '本地' : '来自部署配置'}
              </Tag>
              {account.verified === true && <Tag color="success">已验证</Tag>}
              {account.verified === false && <Tag color="warning">未验证</Tag>}
              {receive && receive !== 'not_linked' &&
                <Tag color={receive === 'ready' ? 'success' : 'warning'}>{receiveLabel[receive]}</Tag>}
              {view?.canSend && <Tag color="blue">可发送</Tag>}
            </span>
            {account.source === 'file' ? (
              <Popconfirm
                title="删除这个邮箱账号？"
                description={isolated ? '只解除当前账号与该邮箱的连接，不删除邮箱里的邮件。' : '只删除 LinkHub 里保存的账号；部署配置里的不受影响。'}
                okText="删除"
                cancelText="取消"
                onConfirm={() => void deleteMailAccount(account.key)}
              >
                <Button
                  size="small"
                  danger
                  type="text"
                  loading={deletingKey === account.key}
                  disabled={deletingKey !== undefined}
                >
                  删除
                </Button>
              </Popconfirm>
            ) : (
              <span className="mail-accounts__env-hint">不能在页面删除；请让管理员修改部署配置后重新打开 LinkHub</span>
            )}
            {view?.receiveHint && (receive === 'failed' || receive === 'disabled') && (
              <span className="mail-accounts__verify-hint">{view.receiveHint}</span>
            )}
            {account.verified === false && (
              <span className="mail-accounts__verify-hint">
                未验证：点这个账号旁的「测试验证」检查收发连接
              </span>
            )}
            {account.verified === false && account.source === 'file' && (
              <Button
                size="small"
                icon={<CheckCircleOutlined />}
                loading={verifyingKey === account.key}
                disabled={verifyingKey !== undefined || deletingKey !== undefined}
                onClick={() => void verifyMailAccount(account.key)}
              >
                测试验证
              </Button>
            )}
          </li>
          );
        })}
      </ul>
    );
  }

  function renderActions(step: OnboardingStep, actions: OnboardingAction[]): ReactNode {
    const commandActions = actions.filter((a) => a.kind === 'command');
    const buttonActions = actions.filter((a) => a.kind !== 'command');
    /** 客户视图按钮文案：不直接出现 .env 等内部词 */
    const actionLabel = (action: OnboardingAction): string =>
      action.label.replace(/\.env 键名/g, '技术细节').replace(/\.env/g, '部署配置');
    const renderCommand = (action: OnboardingAction) => (
      <div className="connect-card__command" key={action.id}>
        <span className="connect-card__command-label">命令</span>
        <Typography.Text
          code
          copyable={{ text: action.command ?? '', tooltips: ['复制命令', '已复制'] }}
        >
          {action.command ?? action.label}
        </Typography.Text>
      </div>
    );
    return (
      <>
        {buttonActions.length > 0 && (
          <div className="connect-card__actions">
            {buttonActions.map((action, index) => (
              <Button
                key={action.id}
                type={index === 0 && step.state !== 'ready' ? 'primary' : 'default'}
                size="small"
                icon={actionIcon(action)}
                onClick={() => runAction(step, action)}
              >
                {actionLabel(action)}
              </Button>
            ))}
          </div>
        )}
        {buttonActions
          .filter((a) => a.kind === 'copy' && a.text)
          .map((action) => (
            <details className="connect-card__copy-preview" key={`${action.id}-preview`}>
              <summary>查看要复制的内容</summary>
              <pre>{action.text}</pre>
            </details>
          ))}
        {commandActions.map(renderCommand)}
      </>
    );
  }

  /**
   * 卡片动作：以后端 onboarding.actions 为准，同时保证「白号没有凭据」也有主 CTA：
   *  - 钉钉：主按钮固定为「用钉钉本人账号登录（推荐，无需机器人应用）」（一登即用）；
   *  - 飞书：缺凭据时补「填写应用凭据」；
   *  - 邮箱：补「添加邮箱账号」。
   * 后端已下发的同名动作会去重，不重复出现两个登录/配置按钮。
   */
  function resolvedActions(step: OnboardingStep): OnboardingAction[] {
    if (step.detail?.readOnly === true) return [];
    const identity = step.detail?.identity as { linked?: boolean } | undefined;
    const bound = identity?.linked ?? dingtalkIdentity?.user.linked;
    // 能管理授权与能正常收发是两件事：接收关闭/订阅待确认时用户仍可退出或换号。
    if (step.id === 'dingtalk' && (isolated || step.detail?.personalBlocked === true)
      && (bound || step.state === 'ready')) {
      return [
        { id: 'dingtalk-manage-personal', kind: 'api', label: '管理钉钉本人账号' },
        ...step.actions.filter((a) => a.id !== 'dingtalk-manage-personal' &&
          (!isolated || a.id === 'dingtalk-status')),
      ];
    }
    if (isolated && (step.state === 'needs_admin' || step.state === 'error' || step.detail?.personalBlocked === true)) {
      return step.actions.filter((action) => action.id === 'dingtalk-status' || action.id.startsWith('feishu-'));
    }
    if (step.detail?.personalBlocked === true) return step.actions;
    if (step.id === 'wechat') return step.actions.filter((action) => !action.id.endsWith('-configure'));
    let actions = [...step.actions];
    const dingtalkLinked = Boolean(dingtalkIdentity?.user.linked);
    if (isolated && step.id === 'dingtalk') {
      if (!onboarding?.dws.available) return [];
      return actions.filter((a) => a.id === 'dingtalk-login').map((a) => ({ ...a, label: '登录钉钉本人账号' }));
    }
    if (step.id === 'dingtalk' && !onboarding?.dws.available) {
      return actions.filter((a) => a.id !== 'dingtalk-login' && a.id !== 'dingtalk-personal-login');
    }
    if (step.state === 'ready' && step.id === 'feishu') {
      actions.unshift({ id: 'feishu-reauthorize', kind: 'api', label: '重新授权飞书本人账号' });
    }
    if (step.state === 'ready' && step.id === 'dingtalk' && dingtalkLinked) {
      actions.unshift({ id: 'dingtalk-manage-personal', kind: 'api', label: '管理钉钉本人账号' });
    }
    if (step.id === 'dingtalk' && step.state !== 'ready') {
      actions = actions.filter(
        (action) => action.id !== 'dingtalk-login'
          && action.id !== 'dingtalk-enable-personal-only'
          && action.id !== 'dingtalk-login-recommended'
          && action.id !== 'dingtalk-personal-login',
      );
      if (dingtalkLinked) {
        // 已登录但运行态还是 mock：只切身份模式，不再重复登录
        actions.unshift({ id: 'dingtalk-enable-personal-only', kind: 'api', label: '启用本人身份模式（无需重启）' });
      } else {
        // 未登录 / 已切本人身份但登录失效：只打开登录弹窗，不预写配置
        actions.unshift({
          id: 'dingtalk-login',
          kind: 'api',
          label: dingtalkUserUnlinked
            ? '重新登录钉钉本人账号'
            : '用钉钉本人账号登录（推荐，无需机器人应用）',
        });
      }
      // 取消登录后的退路：仍保留「填写钉钉应用凭据（改用机器人）」入口
      if (!actions.some((action) => action.id.endsWith('-configure') || action.kind === 'form')) {
        actions.push({
          id: 'dingtalk-configure',
          kind: 'api',
          label: '填写钉钉应用凭据（改用机器人）',
        });
      }
      // 已启用仅本人身份时，给「切回自动身份」小入口（热应用，无需重启）
      if (dingtalkIdentityMode === 'user') {
        actions.push({ id: 'dingtalk-identity-auto', kind: 'api', label: '切回自动身份' });
      }
    }
    if (step.id === 'mail' && !actions.some((action) => action.kind === 'form')) {
      actions.push({
        id: 'mail-add-fallback',
        kind: 'form',
        label: mailAccounts.length > 0 ? '再添加一个邮箱' : '添加邮箱账号',
      });
    }
    const hasConfigure = actions.some((action) => action.id.endsWith('-configure'));
    if (
      step.id !== 'mail'
      && step.id !== 'dingtalk'
      && !isolated
      && step.state !== 'ready'
      && !hasConfigure
      && !actions.some((action) => action.kind === 'form')
    ) {
      actions.unshift({
        id: `${step.id}-configure`,
        kind: 'api',
        label: step.id === 'feishu'
          ? '填写飞书应用凭据'
          : '填写应用凭据',
      });
    }
    /**
     * 飞书的主 CTA 必须是「发给管理员」，不是「填写凭据」。
     *
     * 凭据只有企业管理员能拿到：让普通用户第一眼看到「填写 App ID / App Secret」，
     * 他点进去只会对着一堆空框卡住。把复制清单提到最前面，
     * 他唯一能立刻做完的事就是「把清单发给管理员」。
     */
    if (step.id === 'feishu') {
      const checklist = actions.findIndex((action) => action.id.endsWith('-admin-checklist'));
      if (checklist > 0) actions.unshift(...actions.splice(checklist, 1));
    }
    return actions;
  }

  /** 客户化提示：后端给运维看的「改 .env / MAIL_MODE」文案，换成客户可执行的下一步 */
  function customerHint(step: OnboardingStep, hint: string): string {
    // 后端 hint 里的内部键名/命令收进「高级 / 开发者」，客户视图只留人话
    const sanitized = hint
      .replace(/DINGTALK_IDENTITY=user/g, '身份策略：仅本人')
      .replace(/DINGTALK_IDENTITY=bot/g, '身份策略：仅机器人')
      .replace(/FEISHU_IDENTITY=user/g, '飞书身份策略：仅本人')
      .replace(/FEISHU_IDENTITY=bot/g, '飞书身份策略：仅机器人')
      .replace(/DINGTALK_IDENTITY/g, '钉钉身份策略')
      .replace(/FEISHU_IDENTITY/g, '飞书身份策略')
      .replace(/dws auth login[^\s；;。]*/g, '钉钉登录命令（见「高级 / 开发者」）')
      .replace(/\.env/g, '部署配置')
      .replace(/\bidentity=user\b/g, '本人身份');
    // 后端 hint 里的「用浏览器登录（推荐）」是弹窗里的按钮名；卡片 CTA 叫法不同，改成真实可见的按钮名
    if (step.id === 'dingtalk') {
      return sanitized.replace(
        /点「用浏览器登录（推荐）」/g,
        '点下方「用钉钉本人账号登录（推荐，无需机器人应用）」',
      );
    }
    if (step.id === 'mail' && /MAIL_MODE/.test(sanitized)) {
      return '邮箱通道会随账号自动切换：添加账号并点「测试连接」验证通过后即可真实收信（无需修改部署配置或重启）。';
    }
    return sanitized;
  }

  function renderCard(step: OnboardingStep): ReactNode {
    const meta = ONBOARDING_STATE_META[step.state];
    const ready = step.state === 'ready';
    const wechat = step.id === 'wechat';
    const open = expanded[step.id] ?? (step.id === 'feishu' && feishu.unfinished);
    const setup = PLATFORM_SETUP[step.id];
    const blocked = step.detail?.personalBlocked === true || step.detail?.readOnly === true ||
      (isolated && (step.state === 'needs_admin' || step.state === 'error'));
    let summary = setup.summary;
    if (isolated && step.id === 'feishu') summary = step.summary;
    if (blocked || ready) summary = step.summary;
    else if (step.id === 'dingtalk' && onboarding?.dws.available) {
      summary = isolated
        ? step.detail?.receiveEnabled === false ? '当前只可发送，接收需管理员开启。可使用设备码授权钉钉。' : '使用设备码授权自己的钉钉账号。'
        : '登录钉钉本人账号，按提示完成授权。';
    }
    const ownerNote = stepOwnerNote(step);
    const missingLabels = humanizeMissingKeys(step.detail?.missing);
    const actions = resolvedActions(step).filter((action) =>
      action.url?.replace(/\/$/, '') !== setup.entry.url.replace(/\/$/, ''),
    );
    const mainActions = actions.filter((action) => {
      if (isolated) {
        if (step.id === 'mail') return action.kind === 'form' && !action.id.endsWith('-configure');
        if (step.id === 'feishu') return action.kind === 'api' && action.id.startsWith('feishu-');
        return step.id === 'dingtalk' && action.kind === 'api'
          && ['dingtalk-login', 'dingtalk-manage-personal', 'dingtalk-status'].includes(action.id);
      }
      return (action.kind === 'form' || action.kind === 'api') && action.id !== 'dingtalk-identity-auto'
        && !(step.id === 'dingtalk' && (action.kind === 'form' || action.id.endsWith('-configure')));
    });
    /**
     * 飞书：「复制给企业管理者的开通清单」必须进主按钮区。
     *
     * 凭据只有管理员能拿到，普通用户唯一能立刻做完的事就是把清单发出去；
     * 把它埋在「进阶设置与排查」里等于让用户对着空输入框卡住。
     */
    if (step.id === 'feishu' && !isolated) {
      const checklist = actions.find((action) => action.id.endsWith('-admin-checklist'));
      if (checklist && !mainActions.includes(checklist)) mainActions.unshift(checklist);
    }
    const moreActions = actions.filter((action) => !mainActions.includes(action));
    const panelId = `connect-panel-${step.id}`;
    return (
      <section
        className={`connect-card connect-card--${meta.tone}${ready ? ' connect-card--ready' : ''}`}
        data-testid={`connect-step-${step.id}`}
        key={step.id}
      >
        <header className="connect-card__head">
          <span className="connect-card__icon" aria-hidden="true">
            {STEP_ICON[step.id] ?? <LinkOutlined />}
          </span>
          <div className="connect-card__titles">
            <div className="connect-card__title-row">
              <span className="connect-card__label">{step.label}</span>
              <Tag color={meta.tagColor} className="connect-card__state">
                {step.id === 'mail' && !ready &&
                  mailReceiveViews(step).some(({ receiveState }) => receiveState === 'pending')
                  ? '等待收件检查' : meta.label}
              </Tag>
            </div>
            <p className="connect-card__summary">{summary}</p>
          </div>
          <div className="connect-card__tools">
            <Button
              size="small"
              type={open || ready || blocked ? 'default' : 'primary'}
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => setExpanded({ [step.id]: !open })}
            >
              {open ? '收起' : ready || blocked ? '查看详情' : '开始设置'}
            </Button>
          </div>
        </header>

        {open && (
          <div id={panelId} className="connect-card__body">
            <PlatformSetupGuide
              step={step}
              isolated={isolated}
              dwsAvailable={Boolean(onboarding?.dws.available)}
              canCheckFeishu={!state.demoMode && Boolean(services.api.feishuReadiness)}
              onRefresh={mainActions.some((a) => a.id.endsWith('-status')) ? undefined : refreshAll}
            />
            {(step.id === 'feishu' || step.id === 'dingtalk') && ready && (
              <HistoryImportPanel
                platform={step.id === 'feishu' ? 'feishu' : 'dingtalk'}
                onDone={() => void load(true)}
              />
            )}
            {wechat && !blocked && (
              <Button size="small" type="primary" onClick={() => openAppConfig('wechat')}>
                {ready ? '管理微信' : '连接微信'}
              </Button>
            )}
            {!isolated && !blocked && step.id === 'dingtalk' && dingtalkUserUnlinked && (
              <div className="connect-card__identity-warning" data-testid="dingtalk-identity-warning">
                已启用「仅本人身份」但当前未登录：请点下方「重新登录钉钉本人账号」完成授权后再收发；
                未登录期间的发送会失败并显示原因。
              </div>
            )}
            {step.id === 'mail' && !blocked && (
              <div className="mail-section">
                {renderMailList()}
                {mailOpen && (
                  <MailAccountForm
                    isolated={isolated}
                    onCancel={() => setMailOpen(false)}
                    onSaved={() => {
                      setMailOpen(false);
                      setExpanded((prev) => ({ ...prev, mail: true }));
                      void load(true);
                    }}
                  />
                )}
              </div>
            )}

            {renderActions(step, mainActions)}
            {step.id === 'feishu' && !isolated && !state.demoMode && services.api.feishuReadiness && (
              <FeishuCheck check={() => services.api.feishuReadiness!()} loadGroups={() => services.api.contacts(Platform.FEISHU)} />
            )}

            {/* 飞书授权未完成（常见 20029 重定向 URL 有误）：在卡片动作旁就地给修复步骤与真实回调地址 */}
            {step.id === 'feishu' && isolated && feishu.unfinished && step.state !== 'ready' && (
              <Alert
                className="connect-alert"
                type="warning"
                showIcon
                message="还没连上？如果飞书页面提示「重定向 URL 有误」，按这 3 步处理"
                description={
                  <div>
                    <div>1. 复制下面这串地址。</div>
                    <div>2. 发给公司的飞书管理员：请他在飞书后台打开这个应用 →「安全设置」→「重定向 URL」→ 粘贴保存（只做一次）。</div>
                    <div>3. 回来再点一次「连接飞书本人账号」。</div>
                    {feishu.redirectUri && (
                      <div style={{ marginTop: 6, wordBreak: 'break-all' }}>
                        <Typography.Text code copyable={{ text: feishu.redirectUri }}>{feishu.redirectUri}</Typography.Text>
                      </div>
                    )}
                  </div>
                }
              />
            )}
            {step.id === 'feishu' && !isolated && (
              <FeishuOAuthHelp
                className="connect-alert"
                unfinished={feishu.unfinished}
                fallbackUrl={feishu.fallbackUrl}
                redirectUri={feishu.redirectUri}
                connecting={feishu.connecting}
                onReconnect={() => void feishu.connect()}
                onDismiss={feishu.dismiss}
              />
            )}

            {!isolated && <details className="connect-card__advanced">
              <summary>进阶设置与排查</summary>
              <div className="connect-card__advanced-content">
                {!ready && <p className="connect-card__summary">{step.summary}</p>}
                {ownerNote && <div className="connect-card__owner">{ownerNote}</div>}
                {missingLabels.length > 0 && step.id !== 'mail' && (
                  <div className="connect-card__missing" data-testid={`connect-missing-${step.id}`}>
                    <span>还缺：{missingLabels.join('、')}</span>
                  </div>
                )}
                {step.id === 'dingtalk' && (
                  <>
                    <p className="connect-card__summary">钉钉运行环境：{dwsSourceLabel(onboarding?.dws.source)}</p>
                    <p className="connect-card__summary">仅配置企业机器人时才需要开发者后台；它不是本人授权页。</p>
                    <Button size="small" icon={<ExportOutlined />} href={setup.entry.url} target="_blank" rel="noreferrer">
                      {setup.entry.label}（仅配置机器人）
                    </Button>
                    <p className="connect-card__summary">{PLATFORM_SETUP.dingtalk.instructions}</p>
                  </>
                )}
                {step.hints.length > 0 && (
                  <ul className="connect-card__hints">
                    {step.hints.map((hint) => <li key={hint}>{customerHint(step, hint)}</li>)}
                  </ul>
                )}
                {renderActions(step, moreActions)}
              </div>
            </details>}
          </div>
        )}
      </section>
    );
  }


  return (
    <div className="page connect-page">
      <header className="page__head connect-page__head">
        <div>
          <h1 className="page__title">
            <LinkOutlined /> 连接账号
          </h1>
          <p className="connect-page__sub">
            {isolated ? '连接自己的邮箱、钉钉、飞书；不影响其他 LinkHub 账号。微信请下载桌面版。' : owner ? '你是本机主人。这里的设置会影响这台电脑的所有平台连接。' : '选择要连接的平台，按卡片提示完成授权或设置。'}
          </p>
        </div>
        <div className="connect-page__head-actions">
          <Button
            type="primary"
            icon={<DownloadOutlined />}
            href={`/downloads/LinkHub-Lite-1.2.0-win-x64.zip${typeof window !== 'undefined' ? window.location.search : ''}`}
            target="_blank"
            rel="noreferrer"
          >
            获取桌面版（Windows）
          </Button>
          {!isolated && <Button type="text" icon={<SettingOutlined />} onClick={() => openAppConfig('feishu')}>
            高级配置
          </Button>}
          <Button
            icon={<ReloadOutlined />}
            loading={refreshing}
            onClick={() => void refreshAll()}
          >
            刷新状态
          </Button>
        </div>
      </header>

      {isolated && <WeChatAssistantCard />}

      {state.demoMode && (
        <Alert
          className="connect-alert"
          type="info"
          showIcon
          message="当前是前端演示模式：不会连接真实账号"
          description="当前没有连上真实后台，这里不会伪造「已连接」；连上真实后台后，会显示各平台真实连接状态、可执行的动作与管理清单。"
        />
      )}

      {error && (
        <Alert
          className="connect-alert"
          type="warning"
          showIcon
          message="授权中心暂不可用"
          description={error}
          action={<Button size="small" onClick={() => void load()}>重试</Button>}
        />
      )}

      {/* 重启提示统一成一个常驻 Alert：避免「已保存」与「检测到配置已修改」两块黄条重复 */}
      {!isolated && !appConfigOpen && (envRestart.needed || showRestart || restartApplied) && (
        <RestartNotice
          applied={restartApplied}
          detected={envRestart.needed && !showRestart}
          rechecking={rechecking}
          onRecheck={() => void recheckRestart()}
          appliedText="配置已生效：平台状态已重新检测，无需重启。"
        />
      )}

      {!appConfigOpen && configWarning && (
        <Alert
          className="connect-alert"
          data-testid="connect-config-warning"
          type="warning"
          showIcon
          closable
          message="以下配置没有生效（由部署配置固定，页面改不了）"
          description={configWarning}
          onClose={() => setConfigWarning(null)}
        />
      )}

      {blockedLink && (
        <Alert
          className="connect-alert"
          type="warning"
          showIcon
          message="浏览器拦截了新窗口"
          description={
            <div className="connect-alert__detail">
              <span>请点下面这个链接打开「{blockedLink.label}」：</span>
              <a href={blockedLink.url} target="_blank" rel="noreferrer">
                {blockedLink.url}
              </a>
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => void copyText(blockedLink.url, '链接')}
              >
                复制链接
              </Button>
            </div>
          }
          action={
            <Button size="small" type="text" onClick={() => setBlockedLink(null)}>
              知道了
            </Button>
          }
        />
      )}

      {loading && !onboarding ? (
        <div className="connect-skeleton">
          <Skeleton active paragraph={{ rows: 10 }} />
        </div>
      ) : !onboarding && error ? (
        <section className="connect-card connect-card--warning" aria-label="连接前可以准备">
          <div className="connect-card__body">
            <strong>连接前可以准备</strong>
            <ol className="connect-card__steps">
              <li>邮箱：备好本人邮箱地址。恢复后点「开始设置」选服务商，就能看到开通和获取授权码的步骤。</li>
              <li>钉钉：确认要使用的组织。恢复后从 LinkHub 发起本人授权，不用先打开开发者后台。</li>
              {!isolated && <li>飞书：先确认企业管理员是否已开通 LinkHub 所需的应用；微信：确认运行 LinkHub 的 Windows 电脑已登录微信。</li>}
            </ol>
            <p>准备好后点上方「重试」。恢复前这里不能保存设置或确认连接状态。</p>
          </div>
        </section>
      ) : isolated && !onboarding ? null : (
        <>
          <section className="connect-progress" aria-label="授权进度">
            <div className="connect-progress__head">
              <div>
                <span className="connect-progress__value">{progress.label}</span>
                {displayNeedsAction > 0 && (
                  <span className="connect-progress__hint">待处理 {displayNeedsAction} 项</span>
                )}
              </div>
            </div>
            <Progress percent={progress.percent} showInfo={false} strokeColor="var(--brand)" />
          </section>

          <div className="connect-steps">
            {steps.map((step) => renderCard(step))}
          </div>

          {runDoctor && <ConnectionDiagnostics runDoctor={runDoctor} />}

          {progress.total > 0 && progress.ready >= progress.total && (
            <Alert
              className="connect-alert"
              type="success"
              showIcon
              message="所有平台均已就绪"
              description="收件箱会持续汇总各平台消息；需要换账号时回到这一页重新连接即可。"
            />
          )}

          <p className="connect-page__footnote">
            <CheckCircleOutlined /> {isolated
              ? '只连接你自己的钉钉和邮箱。完成授权后，回到这里查看本账号的连接状态。'
              : '保存后按页面提示重新启动，再点「刷新状态」检查连接。'}
          </p>
        </>
      )}

      <PersonalIdentityModal
        open={dingtalkOpen}
        identity={dingtalkIdentity}
        mockMode={!isolated && Boolean(dingtalkMocked)}
        deviceOnly={isolated}
        successToast="钉钉本人授权完成，请在「连接账号」核对收发状态"
        onRefresh={() => {
          void load(true);
          void store.refreshAccounts();
        }}
        onClose={() => {
          setDingtalkOpen(false);
        }}
      />

      <AppConfigModal
        open={!isolated && appConfigOpen}
        initialGroup={appConfigGroup}
        onClose={() => setAppConfigOpen(false)}
        onSaved={handleAppConfigSaved}
        onWechatChanged={() => {
          void load(true);
          void store.refreshAccounts();
        }}
        onWechatInbox={() => {
          setAppConfigOpen(false);
          store.setFilters({ platform: Platform.WECHAT });
          navigate('/inbox');
        }}
      />
    </div>
  );
}

/** 动作按钮图标：让「打开后台 / 复制 / 登录 / 填表」一眼可区分 */
function actionIcon(action: OnboardingAction): ReactNode {
  switch (action.kind) {
    case 'link':
      return <ExportOutlined />;
    case 'copy':
      return <CopyOutlined />;
    case 'form':
      return <MailOutlined />;
    case 'api':
      return <GlobalOutlined />;
    default:
      return <LinkOutlined />;
  }
}




/** 微信助手卡片：隔离档用。三步说人话，右边的感叹号悬停给同样的话，不让人猜。 */
function WeChatAssistantCard() {
  const [info, setInfo] = useState<{ token: string; online: boolean; pending: number }>();
  useEffect(() => {
    let alive = true;
    const load = () => {
      services.api.wechatAgentMe?.()
        .then((d) => { if (alive) setInfo(d); })
        .catch(() => { /* 读不到就先不显示口令，不打断页面 */ });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const how = (
    <div style={{ maxWidth: 280, lineHeight: 1.8 }}>
      1. 点右边「下载微信助手」，下载后解压。<br />
      2. 双击解压出来的「微信助手」，会弹出一个小窗口；把下面的连接码贴进去，点「开始」。<br />
      3. 小窗口放着别关：别人发你微信会出现在这里；你在这发，也从你的微信发出去。
    </div>
  );
  return (
    <div className="connect-alert" style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 10, padding: '12px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
        <WechatOutlined />
        微信
        <span style={{ fontWeight: 400, fontSize: 12, color: info?.online ? '#389e0d' : '#8c8c8c' }}>
          {info?.online ? '已在线' : '未连接'}
        </span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
          <Tooltip title={how} placement="topRight" trigger={['hover', 'click']} mouseEnterDelay={0.05}>
            <Button type="text" size="small" style={{ padding: '0 4px', height: 28 }} aria-label="微信怎么连接">
              <ExclamationCircleOutlined style={{ color: '#fa8c16', fontSize: 18, cursor: 'pointer' }} />
            </Button>
          </Tooltip>
        </span>
      </div>
      <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.9, color: '#444' }}>
        1. 复制下面的口令。<br />
        2. 双击解压出来的「微信助手」，会弹出一个小窗口；把下面的连接码贴进去，点「开始」。<br />
        3. 保持它开着：别人发你微信会出现在这里；你在这发，也从你的微信发出去。
      </div>
      <div style={{ marginTop: 10 }}>
        <Button size="small" type="primary" icon={<DownloadOutlined />} href={`/downloads/wechat-helper.zip${typeof window !== 'undefined' ? window.location.search : ''}`} target="_blank" rel="noreferrer">
          下载微信助手
        </Button>
      </div>
      {info?.token && (
        <div style={{ marginTop: 8, fontSize: 13 }}>
          连接码（别发给别人）：<Typography.Text code copyable={{ text: info.token }}>{info.token}</Typography.Text>
        </div>
      )}
    </div>
  );
}
