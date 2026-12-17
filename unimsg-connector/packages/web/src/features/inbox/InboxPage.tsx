import { isPracticeMessage } from '@unimsg/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Alert, App as AntApp, Button, Input, Modal, Popover, Radio, Select, Skeleton } from 'antd';
import { CloseOutlined, DownloadOutlined, FilterOutlined, PlayCircleOutlined, SearchOutlined } from '@ant-design/icons';
import { useConnectionAccess } from '../../hooks/useConnectionAccess';
import { useAppState } from '../../hooks/useAppState';
import { useHotkeys } from '../../hooks/useHotkeys';
import { store, services } from '../../store';
import { filterMessages } from '../../store/appStore';
import { getSession, useSession } from '../../services/session';
import type { MessageApi, WechatBridgeInfo } from '../../services/api';
import { MsgStatus, Platform } from '../../types';
import { PLATFORM_META, STATUS_META, TYPE_LABEL } from '../../utils/format';
import { isSnoozed } from '../../utils/snooze';
import { useNowTick } from '../../hooks/useNowTick';
import { navigateWithMorph } from '../../utils/morph';
import {
  buildConversations,
  findConversation,
  type Conversation,
} from '../../utils/conversations';
import { injectSample, type InjectPlatform } from '../../services/demoSamples';
import { EmptyState } from '../../components/EmptyState';
import {
  FirstRunGuide,
  isEmptyFirstRun,
  readFirstRunDismissed,
  shouldShowFirstRun,
} from '../../components/FirstRunGuide';
import { OnboardingBanner } from '../../components/OnboardingBanner';
import { QuickStart } from '../../components/QuickStart';
import {
  isOnboarded,
  onboardingStorageFor,
  ONBOARDING_RESET_EVENT,
  markOnboarded,
  shouldShowOnboardingBanner,
} from '../../utils/onboarding';
import { DetailPanel } from './DetailPanel';
import { ChannelTabs, CHANNEL_DEFS, type ChannelOption } from './ChannelTabs';
import { ConversationRow } from './ConversationRow';
import { DEMO_GROUP_MESSAGES, mentionsMe } from '../preview/demoGroupMessages';

const STATUS_OPTIONS = Object.values(MsgStatus).map((s) => ({
  value: s,
  label: STATUS_META[s].label,
}));

const TYPE_OPTIONS = (['text', 'image', 'file', 'todo'] as const).map((t) => ({
  value: t,
  label: TYPE_LABEL[t],
}));

/**
 * 旧版本服务没有「带登录态的示例消息」接口（404）：只有这种情况才回退公开 webhook。
 * 用 status 字段判断而不是 `instanceof ApiError`，避免页面层硬依赖 httpApi 实现。
 */
function isNotFoundError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 404;
}

/**
 * 名录补名：老消息入库时平台没给会话名（飞书单聊常见），
 * 用 /api/contacts 拿到的「会话 ID → 名字」把标题补成人话；拿不到就保持原样。
 */
interface DirectoryInfo {
  name: string;
  type?: 'p2p' | 'group';
}

/**
 * 用品名录修正会话的**名字和类型**。
 *
 * 钉钉个人事件既没有会话名、类型也只能靠 event_type 猜（实测把群判成了单聊），
 * 而 `dws chat +chat-list` 两样都有。这里以名录为准，猜错的地方就地纠正。
 */
function withContactNames(
  list: import('../../utils/conversations').Conversation[],
  directory: Map<string, DirectoryInfo>,
) {
  if (directory.size === 0) return list;
  return list.map((c) => {
    if (!c.conversationId) return c;
    const hit = directory.get(`${c.platform}:${c.conversationId}`);
    if (!hit) return c;
    /**
     * 会话名以**平台会话名录为准**。
     *
     * 之前只替换"空 / 群聊 / 裸 ID"的标题，结果单聊一直是发送者名（例如会话里有几个人
     * 说话时，标题会跟着最后一条消息的发送者变），和手机上的会话名对不上。
     */
    const nextTitle = hit.name || c.title;
    // 类型以名录为准（事件里的推断经常错）
    const nextType = hit.type ?? c.conversationType;
    if (nextTitle === c.title && nextType === c.conversationType) return c;
    return { ...c, title: nextTitle, conversationType: nextType };
  });
}

export function InboxPage() {
  const session = useSession();
  const [reset, setReset] = useState(0);
  useEffect(() => {
    const reopen = () => setReset((n) => n + 1);
    window.addEventListener(ONBOARDING_RESET_EVENT, reopen);
    return () => window.removeEventListener(ONBOARDING_RESET_EVENT, reopen);
  }, []);
  // 账号切换 / “重新显示引导” 同步重置引导、导入表单、联系人缓存及未完成的本地交互。
  return <InboxContent key={JSON.stringify([session?.user.id, reset])} />;
}

function InboxContent() {
  const state = useAppState();
  /** 当前登录账号：空态文案据此区分「没消息」和「消息还没归属给你」 */
  const session = useSession();
  const { role, canConfigure } = useConnectionAccess();
  const isolated = role === 'isolated';
  const storage = useMemo(() => onboardingStorageFor(session?.user.id), [session?.user.id]);
  const navigate = useNavigate();
  const { traceId } = useParams();
  const { state: routeState, search: currentSearch } = useLocation();
  /** 群消息视图预览：/inbox?preview=groups 时用假数据展示「频道标签 + @我置顶」 */
  const [searchParams] = useSearchParams();
  const previewMode = import.meta.env.VITE_REVIEW !== 'true' && searchParams.get('preview') === 'groups';
  /** 频道条的视觉样式：soft(胶囊) / underline(下划线) / quiet(纯文本) */
  const previewTabStyle = (searchParams.get('tabstyle') ?? 'quiet') as 'soft' | 'underline' | 'quiet';
  /** 预览里的频道：全部 / 单聊 / @我 / 群消息 */
  const [previewChannel, setPreviewChannel] = useState<'all' | 'direct' | 'at' | 'group'>('all');
  const [listCollapsed, setListCollapsed] = useState(false);
  const toast = AntApp.useApp().message;
  const injectSeq = useRef(0);
  /** 首启横幅：本地标记 + 后端 firstRun 任一触发；点过「去连接 / 稍后」后不再打扰 */
  const [onboarded, setOnboarded] = useState(() => isOnboarded(storage));
  /** 首启 3 步引导是否已「知道了」（据此决定空态是否显示注入示例，避免双重引导） */
  const [firstRunDismissed, setFirstRunDismissed] = useState(() => readFirstRunDismissed(storage ?? undefined));

  /**
   * 微信「按需拉取」对话框（微信 4.x 没有可访问性控件树，只能拖选复制）。
   * 会话名由人确认：4.x 从外部读不到当前会话标题，猜一个名字会导致消息挂错会话。
   */
  const [pullOpen, setPullOpen] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [pullError, setPullError] = useState('');
  /** 防连点：state 更新是异步的，双击时第二次可能仍看到 pulling=false */
  const pullInFlight = useRef(false);
  const [pullConv, setPullConv] = useState('');
  const [pullSelf, setPullSelf] = useState('');
  const [pullType, setPullType] = useState<'p2p' | 'group'>('p2p');
  const [pullMethod, setPullMethod] = useState<'window' | 'paste'>('window');
  const [pullText, setPullText] = useState('');
  const pasting = pullMethod === 'paste';
  const tooLong = pullText.length > 64_000 || (pullText.length > 32_000 && [...pullText].length > 32_000);
  const pasteInvalid = pasting && (!pullText.trim() || tooLong);

  useEffect(() => {
    // 纯前端演示模式不需要拉授权中心（Mock 会如实返回演示状态，但横幅不显示）
    if (!state.demoMode && !state.loading && canConfigure) void store.refreshOnboarding();
  }, [state.demoMode, state.loading, canConfigure]);

  const onboarding = state.onboarding;
  const wechatStep = onboarding?.steps?.find((step) => step.id === 'wechat');
  const wechatBridge = wechatStep?.detail?.bridge as WechatBridgeInfo['bridge'] | null | undefined;
  const wechatNeedsConnection = wechatStep?.state === 'mock'
    || (wechatStep?.state === 'needs_install' && wechatBridge?.mode !== 'rpa');
  const showWechatImportForm = !state.demoMode && (!wechatNeedsConnection || pulling);
  const enabledSteps = onboarding?.steps?.filter((step) => !isolated || step.id === 'mail' || step.id === 'dingtalk' || step.id === 'feishu');
  const showOnboarding = canConfigure && state.messages.length > 0 && !state.messages.some(m => m.desktop || isPracticeMessage(m)) && shouldShowOnboardingBanner({
    demoMode: state.demoMode,
    onboarded,
    firstRun: onboarding?.firstRun,
    ready: isolated && enabledSteps ? enabledSteps.filter((s) => s.state === 'ready').length : onboarding?.overall?.ready,
    total: isolated && enabledSteps ? enabledSteps.length : onboarding?.overall?.total,
  });
  /** 从 onboarding steps 统一计算口径：管理员项 / 可自助项分开，不再硬编码平台数 */
  const needsAdminCount = enabledSteps?.filter(
    (step) => step.state === 'needs_admin',
  ).length ?? 0;
  const needsAuthCount = enabledSteps?.filter(
    (step) => step.state === 'needs_user_auth',
  ).length ?? 0;

  const dismissOnboarding = (): void => {
    if (session !== getSession()) return;
    markOnboarded(storage);
    setOnboarded(true);
  };

  const openConnect = (): void => {
    if (session !== getSession()) return;
    markOnboarded(storage);
    setOnboarded(true);
    navigate('/connect');
  };

  /** 横幅「先体验演示」：注入一条示例消息后收起横幅，不再重复打扰 */
  const demoFromOnboarding = (): void => {
    void handleInject().then((loaded) => {
      if (loaded) dismissOnboarding();
    });
  };

  const previewMessages = previewMode ? DEMO_GROUP_MESSAGES : state.messages;
  /**
   * 稍后处理（评审 P1-6）：到期前的消息不进收件箱（「稍后处理」胶囊里可查看 / 取消）。
   * 用 30s 心跳驱动——到期那一刻不需要新消息进来，列表自己会把消息还回来。
   */
  const nowTick = useNowTick(30_000);
  const visible = useMemo(() => {
    if (previewMode) return previewMessages;
    const pool = state.filters.onlySnoozed
      ? state.messages.filter((m) => isSnoozed(m, nowTick))
      : state.messages.filter((m) => !isSnoozed(m, nowTick));
    return filterMessages(pool, state.filters);
  }, [previewMode, previewMessages, state.messages, state.filters, nowTick]);
  const selected = traceId ? state.messages.find((m) => m.traceId === traceId) : undefined;

  /**
   * 会话视图：列表按「人 / 群 / 邮件主题」聚合，不再一条消息一行。
   * 选中态用「URL 里的 traceId 属于哪个会话」反查，因此任何一条消息的深链都能定位到会话。
   */
  const conversations = useMemo(() => buildConversations(visible), [visible]);
  const sourceMessages = previewMode ? DEMO_GROUP_MESSAGES : state.messages;
  const allConversations = useMemo(() => buildConversations(sourceMessages), [sourceMessages]);

  /** 会话 ID → 可读名字（飞书本人会话名录）；旧后端没有该接口时为空表，不影响使用 */
  const [contactNames, setContactNames] = useState<Map<string, DirectoryInfo>>(new Map());
  /** 名录读取失败的平台原因：用于提示「为什么会话名是群聊」，而不是静默降级 */
  const [directoryIssues, setDirectoryIssues] = useState<Array<{ platform: string; reason: string }>>([]);
  useEffect(() => {
    // 单测会 mock 掉 store 模块（没有 services/api），这里做能力探测而不是硬依赖
    const api = (services as { api?: MessageApi } | undefined)?.api;
    if (typeof api?.contacts !== 'function' || role === 'pending' || role === 'member' || role === 'unverified') return;
    let alive = true;
    void Promise.all(
      (isolated ? [Platform.DINGTALK, Platform.FEISHU] : [Platform.FEISHU, Platform.DINGTALK]).map((p) => api.contacts(p).catch(() => undefined)),
    ).then((list) => {
      if (!alive) return;
      const map = new Map<string, DirectoryInfo>();
      const issues: Array<{ platform: string; reason: string }> = [];
      for (const dir of list) {
        if (!dir?.available) {
          // 只有飞书「本来就有会话名录能力」，读不到才是真问题（多半是本人账号未授权）。
          // 钉钉 / 微信的「只能发给已有会话」是该平台的常态能力，不是故障，
          // 放进这个横幅会变成每次打开收件箱都弹的假告警，所以这里只收飞书。
          if (dir?.platform === Platform.FEISHU && dir?.reason) {
            issues.push({ platform: String(dir.platform), reason: dir.reason });
          }
          continue;
        }
        for (const item of dir.items) {
          map.set(`${dir.platform}:${item.id}`, { name: item.name, type: item.type });
        }
      }
      if (map.size > 0) setContactNames(map);
      setDirectoryIssues(issues);
    });
    return () => {
      alive = false;
    };
  }, [isolated, role]);

  /**
   * 预览模式：把会话按频道分组，并算出 @我 的数量。
   * 只在 /inbox?preview=groups 生效，正常使用完全不走这段逻辑。
   */
  const previewBuckets = useMemo(() => {
    if (!previewMode) return { all: [], direct: [], group: [], at: [] as typeof conversations };
    const isGroup = (c: typeof conversations[number]) => c.conversationType === 'group';
    const hasAt = (c: typeof conversations[number]) =>
      c.messages.some((m) => mentionsMe(String(m.body ?? '')));
    const direct = conversations.filter((c) => c.kind === 'im' && !isGroup(c));
    const group = conversations.filter((c) => isGroup(c));
    const at = conversations.filter((c) => hasAt(c));
    return { all: conversations, direct, group, at };
  }, [previewMode, conversations]);

  const previewList = useMemo(() => {
    if (!previewMode) return conversations;
    if (previewChannel === 'direct') return previewBuckets.direct;
    if (previewChannel === 'group') return previewBuckets.group;
    if (previewChannel === 'at') return previewBuckets.at;
    // 「全部」：@我 的会话排最前，其次单聊，最后群
    const atKeys = new Set(previewBuckets.at.map((c) => c.key));
    return [
      ...previewBuckets.at,
      ...conversations.filter((c) => !atKeys.has(c.key) && previewBuckets.direct.some((d) => d.key === c.key)),
      ...conversations.filter((c) => !atKeys.has(c.key) && previewBuckets.group.some((g) => g.key === c.key)),
      ...conversations.filter(
        (c) => !atKeys.has(c.key)
          && !previewBuckets.direct.some((d) => d.key === c.key)
          && !previewBuckets.group.some((g) => g.key === c.key),
      ),
    ];
  }, [previewMode, previewChannel, conversations, previewBuckets]);

  const namedConversations = useMemo(
    () => withContactNames(conversations, contactNames),
    [conversations, contactNames],
  );
  const namedAllConversations = useMemo(
    () => withContactNames(allConversations, contactNames),
    [allConversations, contactNames],
  );

  /**
   * 会话级筛选：「紧急」不是单条消息条件，而是会话当前待处理消息的优先级（见 priorityTargetOf），
   * 所以在会话聚合之后过滤，保留整个会话的上下文，而不是只留下一条紧急消息。
   */
  const filteredConversations = useMemo(() => {
    if (previewMode) return conversations;
    return state.filters.onlyUrgent
      ? namedConversations.filter((c) => c.priority === 'urgent')
      : namedConversations;
  }, [previewMode, conversations, namedConversations, state.filters.onlyUrgent]);

  /** 「紧急」胶囊上的数字：不受其它筛选影响，始终显示全部紧急会话数 */
  const urgentCount = useMemo(
    () => namedAllConversations.filter((c) => c.priority === 'urgent').length,
    [namedAllConversations],
  );
  /** 「稍后处理」胶囊上的数字：当前 Snooze 未到期的消息数（30s 心跳驱动，评审 P1-6） */
  const snoozedCount = useMemo(
    () => state.messages.filter((m) => isSnoozed(m, nowTick)).length,
    [state.messages, nowTick],
  );
  /** 当前列表对应的消息条数：紧急筛选会改变会话集合，不能再用全局 visible.length */
  const filteredMessageCount = useMemo(
    () => filteredConversations.reduce((n, c) => n + c.messages.length, 0),
    [filteredConversations],
  );

  /**
   * 会话列表增量渲染（评审 P0-3）：几千条消息积累后，一次渲染几百行会话是首屏卡顿的大头。
   * 一页只渲染 50 个会话，底部「显示更多」往下翻；筛选条件变化后回到第一页，
   * 新消息到达**不**重置页数（用户已展开的列表不能因为实时推送塌回去）。
   */
  const CONV_PAGE_SIZE = 50;
  const [convLimit, setConvLimit] = useState(CONV_PAGE_SIZE);
  useEffect(() => {
    setConvLimit(CONV_PAGE_SIZE);
  }, [state.filters]);
  const selectedConv = useMemo(
    () => findConversation(namedAllConversations, traceId),
    [namedAllConversations, traceId],
  );
  // 仅跟随正在阅读的最后一条来信。显式选中的待办、历史消息和回放保留锚点。
  const previousLast = useRef<{ key:string; id:string }>();
  useEffect(() => {
    const last = selectedConv?.lastMessage;
    const before = previousLast.current;
    previousLast.current = selectedConv && last ? { key:selectedConv.key, id:last.traceId } : undefined;
    if (!last || !before || before.key !== selectedConv?.key || before.id !== traceId ||
        last.traceId === traceId || last.direction === 'out' || routeState?.replyToSelectedTodo ||
        new URLSearchParams(currentSearch).has('settings')) return;
    navigate('/inbox/' + encodeURIComponent(last.traceId) + currentSearch, { replace:true });
  }, [selectedConv,traceId,routeState,navigate,currentSearch]);
  const imConversations = useMemo(
    () => (previewMode ? previewList.filter((c) => c.kind === 'im') : filteredConversations.filter((c) => c.kind === 'im')),
    [previewMode, previewList, filteredConversations],
  );
  const mailConversations = useMemo(
    () => filteredConversations.filter((c) => c.kind === 'mail'),
    [filteredConversations],
  );

  /**
   * 渠道数量：按「除平台外的其他筛选」计算。
   * 这样切到某个渠道时，其余渠道的数字不会因为自身筛选而坍缩；
   * 搜索/状态筛选变化时，数字又能跟着真实结果走。
   */
  const channelOptions = useMemo<ChannelOption[]>(() => {
    const base = filterMessages(state.messages, { ...state.filters, platform: undefined });
    const counts = new Map<Platform, number>();
    for (const m of base) counts.set(m.platform, (counts.get(m.platform) ?? 0) + 1);
    return CHANNEL_DEFS.filter(({ value }) => {
      if (!value) return true;
      if (import.meta.env.VITE_REVIEW === 'true') return value === Platform.FEISHU || value === Platform.DINGTALK;
      return !isolated || value === Platform.MAIL || value === Platform.DINGTALK || value === Platform.FEISHU ||
        value === Platform.WECHAT ||
        state.messages.some((m) => m.platform === value);
    }).map((def) => ({
      ...def,
      count: def.value ? (counts.get(def.value) ?? 0) : base.length,
    }));
  }, [state.messages, state.filters, isolated]);

  /**
   * 旧 traceId 失效时回退到列表（内存存储重启 / 消息被清空后很常见）。
   * 不替用户选中某一条，避免「我明明点的是 A，怎么打开了 B」。
   */
  useEffect(() => {
    if (state.loading || visible.length === 0) return;
    if (traceId && !selected) {
      navigate('/inbox', { replace: true });
    }
  }, [traceId, selected, visible, state.loading, navigate]);

  /** 打开会话：走共享元素转场；不支持的环境自动退化为普通跳转 */
  const openConversation = (id: string) => navigateWithMorph(navigate, `/inbox/${id}`);

  /**
   * 空态一键注入（问题②）：
   *  - Mock 模式：本地模拟一条（没有真实平台可注入）；
   *  - 真实服务：优先调带登录态的示例接口，消息归属**当前账号**，普通成员也能在自己的
   *    收件箱里看到；只有无登录的旧部署没有该接口（404）时才回退公开 webhook。
   *  - 提示一律说人话，不出现 webhook / API / 后端 等字样。
   */
  const handleInject = async (platform?: InjectPlatform) => {
    const target = platform ?? Platform.FEISHU;
    const label = PLATFORM_META[target].name;
    try {
      if (state.demoMode) {
        await store.simulateIncoming();
        return true;
      }
      try {
        const result = await store.injectDemo(target);
        if (session !== getSession()) return false;
        toast.success(
          result.duplicate
            ? `已有一条${label}示例消息在收件箱里，可以直接打开查看`
            : `已注入一条${label}示例消息，就在当前账号的收件箱里`,
        );
        return true;
      } catch (e) {
        if (session !== getSession()) return false;
        if (!isNotFoundError(e)) throw e;
        if (session || isolated) throw new Error('当前版本不支持在本账号添加示例，请联系维护人更新服务。');
        // 旧版本服务：退回公开 webhook，消息会归到这台电脑的主人账号
        const base = import.meta.env.VITE_API_BASE ?? '';
        await injectSample(target, injectSeq.current++, base);
        if (session !== getSession()) return false;
        await store.refresh();
        if (session !== getSession()) return false;
        toast.success(`已注入一条${label}示例消息`);
        return true;
      }
    } catch (e) {
      if (session !== getSession()) return false;
      toast.error(`没能注入示例消息：${e instanceof Error ? e.message : '请稍后重试'}`);
      return false;
    }
  };

  const runPractice = async () => {
    if (!services.api.practice) { await handleInject(); return; }
    try {
      const result = await services.api.practice();
      if (session !== getSession()) return;
      dismissOnboarding();
      store.resetFilters();
      await store.refresh();
      if (session !== getSession()) return;
      navigate('/inbox/' + encodeURIComponent(result.traceId));
      toast.success('已打开钉钉和飞书演练。示例回复只保留在当前服务中，不会外发。');
    } catch (error) { if (session === getSession()) toast.error(error instanceof Error ? error.message : '无法打开演练'); }
  };

  const openWechatImport = () => {
    const currentThread = selectedConv?.platform === Platform.WECHAT ? selectedConv : undefined;
    setPullConv(currentThread?.lastMessage.conversation?.title || '');
    setPullType(currentThread?.conversationType ?? 'p2p');
    setPullMethod('window');
    setPullText('');
    setPullError('');
    setPullOpen(true);
  };

  const handleWechatPull = async () => {
    if (pullInFlight.current) return;
    const conversation = pullConv.trim();
    if (!conversation || pasteInvalid) return;
    const requestSession = getSession()?.token;
    const selfName = pullSelf.trim();
    pullInFlight.current = true;
    setPulling(true);
    setPullError('');
    try {
      const r = await services.api.wechatPull({
        conversation,
        conversationType: pullType,
        ...(selfName ? { selfName } : {}),
        ...(pasting ? { clipboardText: pullText } : {}),
      });
      if (getSession()?.token !== requestSession) return;
      if (r.forwarded > 0 || r.duplicates > 0) await store.refresh();
      if (getSession()?.token !== requestSession) return;
      if (r.focusWarning) toast.warning(r.focusWarning);
      const failed = r.failed?.length ?? 0;
      if (r.forwarded > 0 || r.duplicates > 0) {
        store.resetFilters();
        store.setFilters({ platform: Platform.WECHAT });
        setListCollapsed(false);
      }
      if (!r.ok || failed) {
        const summary = failed
          ? `已导入 ${r.forwarded} 条，${failed} 条未能入库。`
          : '导入未完成。';
        setPullError(summary + '请检查本机 LinkHub 服务和微信连接后重试，重复消息会跳过。');
        return;
      }
      if (!r.parsed || (!r.forwarded && !r.duplicates)) {
        setPullError(pasting ? '没有解析出消息。请检查昵称、时间和正文是否完整。' : '没有读到消息，请放大微信窗口或改用「手动粘贴」。');
        return;
      }
      const hit = store.getSnapshot().messages.find((m) => m.platform === Platform.WECHAT
        && m.conversation?.title === conversation && m.conversation.type === pullType
        && (r.importedExcerpt ? m.importedExcerpt && m.externalId === r.excerptExternalId : !m.importedExcerpt));
      if (!hit) {
        toast.warning('辅助程序已处理记录，但当前列表中没找到这个聊天。请刷新收件箱或加载更早的消息。');
      } else {
        if (r.importedExcerpt) {
          toast.info(r.forwarded > 0
            ? '微信未提供发送人和原消息时间，已保存为一份只读摘录。'
            : '这份微信原文摘录已在收件箱，没有新增。');
        } else if (r.forwarded > 0) toast.success(`已从「${conversation}」导入 ${r.forwarded} 条消息`);
        else toast.info(`这 ${r.duplicates} 条消息已在收件箱，没有新增。`);
        navigate('/inbox/' + encodeURIComponent(hit.traceId));
      }
      setPullText('');
      setPullOpen(false);
    } catch (e) {
      if (getSession()?.token !== requestSession) return;
      const detail = e instanceof Error ? e.message : '';
      setPullError(detail.includes('连不上本机 RPA 桥')
        ? '微信连接已中断。请到「连接账号」重新连接微信，然后重试。'
        : detail || '导入失败。请打开微信聊天窗口后重试。');
    } finally {
      pullInFlight.current = false;
      setPulling(false);
    }
  };

  /** 全部标为已读：只标记「当前筛选结果里的入站未读」，不动自己发出的消息 */
  const handleMarkAllRead = async () => {
    const ids = visible.filter((m) => m.direction !== 'out' && !m.readAt).map((m) => m.traceId);
    if (ids.length === 0) return;
    try {
      const changed = await store.markAllRead(ids);
      if (changed > 0) toast.success(`已把 ${changed} 条标为已读`);
    } catch (e) {
      toast.error(`标记失败：${e instanceof Error ? e.message : '未知错误'}`);
    }
  };

  const hasFilter =
    Boolean(state.filters.status) ||
    Boolean(state.filters.type) ||
    state.filters.onlyReview ||
    state.filters.onlyUnread ||
    state.filters.onlyUrgent ||
    state.filters.onlySnoozed ||
    Boolean(state.filters.keyword);

  /**
   * 已读规则：打开会话后停留 ≥800ms 才标已读，且只标该会话里的入站消息。
   * 键盘 j/k 上下浏览会把整个列表刷成已读，800ms 既过滤误触又不会「看完了还是未读」。
   */
  const selectedConvKey = selectedConv?.key;
  useEffect(() => {
    if (!selectedConv) return;
    const ids = selectedConv.messages
      .filter((m) => m.direction !== 'out' && !m.readAt)
      .map((m) => m.traceId);
    if (ids.length === 0) return;
    const timer = window.setTimeout(() => {
      void store.markAllRead(ids);
    }, 800);
    return () => window.clearTimeout(timer);
    // 只依赖会话键：同一会话里再来新消息不该重置计时器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedConvKey]);

  // 键盘流：j/k 在会话间移动、Enter 打开、e 完成、Esc 收起详情
  const selectedIndex = selectedConv ? filteredConversations.findIndex((c) => c.key === selectedConv.key) : -1;
  const openAt = (index: number) => {
    const target = filteredConversations[Math.max(0, Math.min(filteredConversations.length - 1, index))];
    if (target) openConversation(target.lastMessage.traceId);
  };

  useHotkeys({
    j: () => openAt(selectedIndex + 1),
    k: () => openAt(selectedIndex < 0 ? 0 : selectedIndex - 1),
    enter: () => {
      if (!traceId && filteredConversations[0]) openConversation(filteredConversations[0].lastMessage.traceId);
    },
    e: () => {
      if (selected && !selected.done && !selected.importedExcerpt) void store.markDone(selected.traceId);
    },
    Escape: () => {
      if (traceId) navigate('/inbox');
    },
  });

  /**
   * 空收件箱（问题④）：只看「真实服务 + 当前账号 0 条消息」，不再看进程级的
   * `health.received`。那个计数统计的是整台机器收到的消息（可能是别人的账号），
   * 重启后还会归零，拿它判断会让成员账号既看不到引导、又显示「没有匹配的会话」。
   */
  const isEmptyInbox = isEmptyFirstRun({
    demoMode: state.demoMode,
    messageCount: state.messages.length,
  });
  // 首启 3 步引导是否正在展示（决定空态是否再叠加注入入口，避免三重引导）
  const firstRunVisible = shouldShowFirstRun({
    demoMode: state.demoMode,
    messageCount: state.messages.length,
    dismissed: firstRunDismissed,
  });

  const renderConversations = (list: Conversation[]) => {
    const shown = list.slice(0, convLimit);
    const hidden = list.length - shown.length;
    return (
      <div className="conv-list">
        {shown.map((conv) => (
          <ConversationRow
            key={conv.key}
            conversation={conv}
            active={conv.key === selectedConv?.key}
            onSelect={openConversation}
          />
        ))}
        {hidden > 0 && (
          <button
            type="button"
            className="conv-list__more"
            onClick={() => setConvLimit((n) => n + CONV_PAGE_SIZE)}
          >
            显示更多会话（还有 {hidden} 个）
          </button>
        )}
      </div>
    );
  };

  /**
   * 名录不可用提示：钉钉/飞书的名字来自平台接口，登录态过期时只能显示「群聊」。
   * 静默降级会让用户以为程序坏了，所以直接把原因和该做什么摆出来。
   */
  // 飞书只有在真实模式下才有「本人会话名录」这回事；mock 模式根本不读平台，
  // 此时提示「未授权」只会变成每次进收件箱都弹的假告警，所以按模式收口。
  const directoryBanner = directoryIssues.length > 0 && state.health?.modes?.feishu === 'real' ? (
    <div className="list-notice" role="status">
      <div className="list-notice__title">飞书会话名暂时读不到</div>
      <div className="list-notice__body">
        {directoryIssues.map((it) => (
          <div key={it.platform}>{it.reason}</div>
        ))}
      </div>
    </div>
  ) : null;

  const listBody = state.loading ? (
    <div className="list-loading">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="list-loading__card">
          <Skeleton avatar active paragraph={{ rows: 2 }} />
        </div>
      ))}
    </div>
  ) : filteredConversations.length === 0 ? (
    state.error ? (
      <EmptyState
        title="消息加载失败"
        description="按上方提示确认 LinkHub 服务在运行、网络正常后刷新页面重试。"
      />
    ) : isEmptyInbox && !hasFilter ? (
      isolated ? (
        <EmptyState
          title="这个账号还没有消息"
          description="在「连接账号」里添加自己的邮箱、用设备码授权钉钉，或填写飞书应用凭据后连接飞书。连接后，回到这里查看本账号收到的消息。"
          action={<Button type="primary" onClick={openConnect}>连接邮箱、钉钉或飞书</Button>}
        />
      ) : session ? (
        <EmptyState
          title="这个账号还没有消息"
          description={role === 'member'
            ? '本机的平台消息由主人账号接收。你可以在自己的收件箱试用示例消息。'
            : '点下面按钮注入一条示例消息试试。'}
          action={
            <Button
              type="primary"
              icon={<PlayCircleOutlined />}
              onClick={() => void handleInject()}
            >
              注入一条飞书示例消息
            </Button>
          }
        />
      ) : firstRunVisible ? (
        <EmptyState
          title="还没有收到消息"
          description="点上方「去连接账号」，或先点「体验钉钉和飞书演练」试用模拟消息。"
        />
      ) : (
        <QuickStart demoMode={state.demoMode} onInject={handleInject} />
      )
    ) : state.filters.onlySnoozed ? (
      <EmptyState
        title="没有稍后处理中的消息"
        description="在消息右键菜单里选「稍后处理」，消息会先藏起来，到点自动回到收件箱并提醒你。"
        action={
          <Button
            size="small"
            onClick={() => {
              store.setFilters({ onlySnoozed: false });
              navigate('/inbox');
            }}
          >
            查看全部会话
          </Button>
        }
      />
    ) : state.filters.onlyUrgent ? (
      <EmptyState
        title="没有紧急会话"
        description="标记「紧急」后，会话会出现在这里并显示红色徽标。打开任意会话，在右上角优先级里标记。"
        action={
          <Button
            size="small"
            onClick={() => {
              // 只退出紧急筛选，保留渠道 / 搜索等其它条件
              store.setFilters({ onlyUrgent: false });
              navigate('/inbox');
            }}
          >
            查看全部会话
          </Button>
        }
      />
    ) : (
      <EmptyState
        title="没有匹配的会话"
        description="换一个渠道或状态，或者清空搜索条件。"
        action={
          <Button
            size="small"
            onClick={() => {
              store.resetFilters();
              navigate('/inbox');
            }}
          >
            清空筛选
          </Button>
        }
      />
    )
  ) : (
    <>
      {imConversations.length > 0 && (
        <section className="conv-group" aria-label="消息会话">
          <header className="conv-group__head">
            <span className="conv-group__title">消息</span>
            <span className="conv-group__count">{imConversations.length}</span>
            <span className="conv-group__spacer" />
            <button
              type="button"
              className="conv-group__action"
              disabled={visible.every((m) => m.direction === 'out' || m.readAt)}
              onClick={() => void handleMarkAllRead()}
            >
              全部标为已读
            </button>
          </header>
          {renderConversations(imConversations)}
        </section>
      )}

      {mailConversations.length > 0 && (
        <section className="conv-group" aria-label="邮件会话">
          <header className="conv-group__head">
            <span className="conv-group__title">邮件</span>
            <span className="conv-group__count">{mailConversations.length}</span>
          </header>
          {renderConversations(mailConversations)}
        </section>
      )}

      {/* 分页（问题⑤）：首屏只拉第一页，更早的消息用时间游标往下翻。
          过滤/搜索时也保留入口——分页是数据层，和本地筛选互不影响。 */}
      {!previewMode && state.hasOlder && state.messages.length > 0 && (
        <div className="conv-list__older">
          <Button
            size="small"
            loading={state.loadingOlder}
            onClick={() => void store.loadOlder()}
          >
            加载更早的消息
          </Button>
        </div>
      )}

      <div className="list-summary">
        <span>
          共 {filteredConversations.length} 个会话 · {filteredMessageCount} 条消息
        </span>
        {hasFilter && (
          <button type="button" className="link-btn" onClick={() => store.resetFilters()}>
            清空筛选
          </button>
        )}
      </div>
    </>
  );

  return (
    <div className="inbox-page">
      {/* 个人版首启：先去「连接账号」把邮箱/钉钉/飞书/微信连上（点过即不再打扰） */}
      {showOnboarding && (
        <OnboardingBanner
          isolated={isolated}
          onOpen={openConnect}
          onDemo={isolated ? runPractice : demoFromOnboarding}
          onDismiss={dismissOnboarding}
          adminCount={needsAdminCount}
          selfServiceCount={needsAuthCount}
        />
      )}
      {/* 首启 3 步引导：真实服务 + 当前账号无消息时显示（组件内部含「知道了」记忆与严格显示条件） */}
      <FirstRunGuide
        role={role}
        steps={enabledSteps}
        storage={storage}
        demoMode={state.demoMode}
        messageCount={state.messages.length}
        accounts={state.accounts}
        connection={state.connection}
        apiBase={import.meta.env.VITE_API_BASE}
        loading={state.loading}
        error={state.error}
        needsAdminCount={needsAdminCount}
        needsAuthCount={needsAuthCount}
        onOpenConnect={role === 'review' ? undefined : () => navigate('/connect')}
        onDemo={runPractice}
        onDesktop={canConfigure && !isolated && services.api.desktopAction && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname)
          ? () => window.dispatchEvent(new Event('linkhub:desktop')) : undefined}
        onDismiss={() => setFirstRunDismissed(true)}
      />
      <div
        className={`inbox${selectedConv ? ' inbox--detail' : ' inbox--list'}${
          selectedConv && listCollapsed ? ' is-collapsed' : ''
        }`}
      >
        <section className="list-pane" aria-label="会话列表">
          <div className="list-header">
            <div className="list-header__title-row">
              <h2 className="list-header__title">会话</h2>
              <span className="list-header__count">
                共 {filteredConversations.length} 个会话 · {filteredMessageCount} 条消息
              </span>
              {!previewMode && canConfigure && !isolated && import.meta.env.VITE_REVIEW !== 'true' && (
                <Button
                  type="primary"
                  className="list-header__import-btn"
                  icon={<DownloadOutlined aria-hidden="true" />}
                  onClick={openWechatImport}
                >
                  导入微信聊天
                </Button>
              )}
            </div>

            {/* 关键词搜索：直接走既有 filters.keyword（与 ⌘K 命令面板同一套筛选） */}
            <Input
              className="list-search"
              size="middle"
              allowClear={{ clearIcon: <CloseOutlined /> }}
              prefix={<SearchOutlined className="list-search__icon" />}
              placeholder="搜索联系人、消息内容…"
              value={state.filters.keyword}
              onChange={(e) => store.setFilters({ keyword: e.target.value })}
              aria-label="搜索消息"
            />

            {/* 预览模式用假数据，平台渠道计数会失真 → 直接隐藏，避免误导 */}
            {!previewMode && (
              <ChannelTabs
                options={channelOptions}
                value={state.filters.platform}
                onChange={(platform) => store.setFilters({ platform })}
              />
            )}

            {previewMode && (
              <div className="pv-tabs pv-tabs--inline" data-style={previewTabStyle} data-testid="preview-channels">
                {([
                  ['all', '全部', previewBuckets.all.length],
                  ['direct', '单聊', previewBuckets.direct.length],
                  ['at', '@我', previewBuckets.at.length],
                  ['group', '群消息', previewBuckets.group.length],
                ] as const).map(([id, label, count]) => (
                  <button
                    type="button"
                    key={id}
                    className={`pv-tab${previewChannel === id ? ' pv-tab--active' : ''}`}
                    onClick={() => setPreviewChannel(id)}
                  >
                    {label}
                    <span className="pv-tab__count">{count}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="list-filters">
              <div className="list-quick" role="group" aria-label="会话筛选">
                <button
                  type="button"
                  className={`quick-pill${!state.filters.onlyUnread && !state.filters.onlyReview && !state.filters.onlyUrgent && !state.filters.onlySnoozed ? ' is-active' : ''}`}
                  aria-pressed={!state.filters.onlyUnread && !state.filters.onlyReview && !state.filters.onlyUrgent && !state.filters.onlySnoozed}
                  onClick={() => store.setFilters({ onlyUnread: false, onlyReview: false, onlyUrgent: false, onlySnoozed: false })}
                >
                  全部
                </button>
                <button
                  type="button"
                  className={`quick-pill${state.filters.onlyUnread ? ' is-active' : ''}`}
                  aria-pressed={Boolean(state.filters.onlyUnread)}
                  onClick={() =>
                    store.setFilters({
                      onlyUnread: !state.filters.onlyUnread,
                      // 「未读 / 待处理 / 紧急 / 稍后处理」是同一组单选：点一个必须清掉其它几个，
                      // 否则多个胶囊会同时高亮，筛选条件也会互相叠加成空结果。
                      onlyReview: false,
                      onlyUrgent: false,
                      onlySnoozed: false,
                    })
                  }
                >
                  未读
                </button>
                <button
                  type="button"
                  className={`quick-pill${state.filters.onlyReview ? ' is-active' : ''}`}
                  aria-pressed={Boolean(state.filters.onlyReview)}
                  onClick={() =>
                    store.setFilters({
                      onlyReview: !state.filters.onlyReview,
                      onlyUnread: false,
                      onlyUrgent: false,
                      onlySnoozed: false,
                    })
                  }
                >
                  待处理
                </button>
                {/* 紧急是会话级筛选：标了「紧急」的会话会进来，改优先级后计数实时变化 */}
                <button
                  type="button"
                  className={`quick-pill quick-pill--urgent${state.filters.onlyUrgent ? ' is-active' : ''}`}
                  aria-pressed={Boolean(state.filters.onlyUrgent)}
                  onClick={() =>
                    store.setFilters({
                      onlyUrgent: !state.filters.onlyUrgent,
                      onlyUnread: false,
                      onlyReview: false,
                      onlySnoozed: false,
                    })
                  }
                >
                  紧急
                  {urgentCount > 0 && (
                    <span className="quick-pill__count" aria-hidden="true">
                      {urgentCount}
                    </span>
                  )}
                </button>
                {/* 稍后处理（评审 P1-6）：Snooze 未到期的消息藏在这里，可查看 / 取消；30s 心跳驱动计数 */}
                <button
                  type="button"
                  className={`quick-pill${state.filters.onlySnoozed ? ' is-active' : ''}`}
                  aria-pressed={Boolean(state.filters.onlySnoozed)}
                  onClick={() =>
                    store.setFilters({
                      onlySnoozed: !state.filters.onlySnoozed,
                      onlyUnread: false,
                      onlyReview: false,
                      onlyUrgent: false,
                    })
                  }
                >
                  稍后处理
                  {snoozedCount > 0 && (
                    <span className="quick-pill__count" aria-hidden="true">
                      {snoozedCount}
                    </span>
                  )}
                </button>
              </div>

              {/* 状态 / 类型筛选收进一个弹层：默认只占一个按钮的宽度，把垂直空间留给列表 */}
              <Popover
                trigger="click"
                placement="bottomRight"
                arrow={false}
                title="筛选条件"
                content={
                  <div className="list-filter-pop">
                    <label className="list-filter-pop__row">
                      <span>闭环状态</span>
                      <Select
                        size="small"
                        allowClear
                        placeholder="全部"
                        value={state.filters.status}
                        options={STATUS_OPTIONS}
                        onChange={(value) => store.setFilters({ status: value })}
                        style={{ width: 132 }}
                      />
                    </label>
                    <label className="list-filter-pop__row">
                      <span>消息类型</span>
                      <Select
                        size="small"
                        allowClear
                        placeholder="全部"
                        value={state.filters.type}
                        options={TYPE_OPTIONS}
                        onChange={(value) => store.setFilters({ type: value })}
                        style={{ width: 132 }}
                      />
                    </label>
                    <label className="list-filter-pop__row">
                      <span>只看待确认</span>
                      <Button
                        size="small"
                        type={state.filters.onlyReview ? 'primary' : 'default'}
                        onClick={() => store.setFilters({ onlyReview: !state.filters.onlyReview })}
                      >
                        {state.filters.onlyReview ? '已开启' : '未开启'}
                      </Button>
                    </label>
                    <div className="list-filter-pop__foot">
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => store.resetFilters()}
                      >
                        清空全部筛选
                      </button>
                    </div>
                  </div>
                }
              >
                <Button
                  size="small"
                  className={`list-filter-btn${hasFilter ? ' is-on' : ''}`}
                  icon={<FilterOutlined />}
                  aria-label="筛选条件"
                />
              </Popover>
            </div>
          </div>

          {directoryBanner}

          <div className={`list-scroll${selectedConv ? '' : ' list-scroll--grouped'}`}>{listBody}</div>
        </section>

        <section className="detail-pane" aria-label="会话详情">
          {state.loading ? (
            <div className="detail-loading">
              <Skeleton active paragraph={{ rows: 6 }} />
            </div>
          ) : selectedConv ? (
            <DetailPanel
              key={selectedConv.key}
              message={selected ?? selectedConv.lastMessage}
              thread={selectedConv.messages}
              replyToSelectedTodo={Boolean(selected && routeState?.replyToSelectedTodo === true)}
              conversationTitle={selectedConv.title}
              listCollapsed={listCollapsed}
              onToggleList={() => setListCollapsed((v) => !v)}
            />
          ) : (
            <EmptyState title="选择一个会话" description="从左侧列表中点击任意会话，查看完整对话并直接回复。" />
          )}
        </section>
      </div>

      <Modal
        open={pullOpen}
        title="导入微信聊天"
        okText={showWechatImportForm ? '导入消息' : '连接微信'}
        cancelText="取消"
        footer={state.demoMode ? null : undefined}
        confirmLoading={pulling}
        okButtonProps={{ disabled: showWechatImportForm && (!pullConv.trim() || pasteInvalid) }}
        styles={{ body: { maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 } }}
        cancelButtonProps={{ disabled: pulling }}
        onOk={() => {
          if (state.demoMode) return;
          if (showWechatImportForm) void handleWechatPull();
          else navigate('/connect?platform=wechat');
        }}
        onCancel={() => { if (!pulling) { setPullText(''); setPullOpen(false); } }}
        destroyOnHidden
      >
        {showWechatImportForm ? (
          <div className="wechat-pull-modal">
            <Radio.Group
              aria-label="导入方式"
              value={pullMethod}
              disabled={pulling}
              optionType="button"
              buttonStyle="solid"
              onChange={(e) => {
                setPullMethod(e.target.value);
                setPullError('');
                setPullText('');
              }}
              options={[
                { value: 'window', label: '读取当前窗口' },
                { value: 'paste', label: '手动粘贴' },
              ]}
            />
            <p className="wechat-pull-modal__note">
              {pasting
                ? '在微信里选中要导入的对话，按 Ctrl+C，再粘贴到下方。只处理你粘贴的记录，不操作微信窗口。'
                : '在微信打开目标聊天并放大窗口。导入时会短暂切到微信，请勿操作鼠标或键盘。只读取当前可见内容。微信若只提供正文，将保存为一份只读摘录。'}
            </p>
            {pullError && <Alert className="app-config-alert" type="warning" showIcon message={pullError} />}
            <label className="wechat-pull-modal__label" htmlFor="wechat-pull-conv">聊天名称</label>
            <Input
              id="wechat-pull-conv"
              value={pullConv}
              disabled={pulling}
              aria-describedby="wechat-pull-title-hint"
              onChange={(e) => setPullConv(e.target.value)}
              placeholder="例如：项目群 / 张三"
              maxLength={60}
            />
            <p id="wechat-pull-title-hint" className="wechat-pull-modal__note">按微信顶部的聊天名称填写。这里仅指定归档位置，不会帮你切换聊天。</p>
            <div id="wechat-pull-type-label" className="wechat-pull-modal__label">聊天类型</div>
            <Radio.Group
              aria-labelledby="wechat-pull-type-label"
              value={pullType}
              disabled={pulling}
              onChange={(e) => setPullType(e.target.value)}
              options={[
                { value: 'p2p', label: '单聊' },
                { value: 'group', label: '群聊' },
              ]}
            />
            {pasting && (
              <>
                <label className="wechat-pull-modal__label" htmlFor="wechat-pull-text">微信聊天记录</label>
                <Input.TextArea
                  id="wechat-pull-text"
                  autoSize={{ minRows: 4, maxRows: 7 }}
                  autoComplete="off"
                  spellCheck={false}
                  value={pullText}
                  status={tooLong ? 'error' : undefined}
                  disabled={pulling}
                  aria-describedby="wechat-pull-text-hint"
                  onChange={(e) => { setPullText(e.target.value); setPullError(''); }}
                  placeholder={'例如：\n小林\n14:30\n明天见'}
                />
                <p id="wechat-pull-text-hint" className="wechat-pull-modal__note">
                  {tooLong ? '超过 32,000 字，请分段粘贴。' : '每条需要昵称、时间和正文，不能只粘贴一句话。图片、文件仅保留文字标记。'}
                </p>
              </>
            )}
            <details className="wechat-pull-modal__options">
              <summary>我的微信昵称（选填）</summary>
              <label className="wechat-pull-modal__label" htmlFor="wechat-pull-self">你的微信昵称</label>
              <Input
                id="wechat-pull-self"
                value={pullSelf}
                disabled={pulling}
                onChange={(e) => setPullSelf(e.target.value)}
                placeholder="填写后可识别你自己发的消息"
                maxLength={60}
              />
            </details>
          </div>
        ) : (
          <p className="wechat-pull-modal__lead">
            {state.demoMode
              ? '当前是演示模式。请在运行 LinkHub 的 Windows 电脑上连接个人微信后再导入。'
              : '请在运行 LinkHub 的 Windows 电脑上登录微信，再点「连接微信」完成设置。'}
          </p>
        )}
      </Modal>
    </div>
  );
}
