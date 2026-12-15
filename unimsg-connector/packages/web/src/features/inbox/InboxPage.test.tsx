import userEvent from '@testing-library/user-event';
/**
 * InboxPage 接线测试：证明首屏空态接的是「一键注入入口」而不是文档说明。
 *
 * 用 vi.mock 隔离全局 store 单例（真实 store 会创建 WebSocket），
 * 以「状态驱动」的方式覆盖：真实后端空收件箱 → 显示 QuickStart；Mock 模式 / 有消息 / 加载失败 → 不显示。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ACCOUNTS } from '../../services/mock/fixtures';
import type { OnboardingStep } from '../../services/api';
import { FIRST_RUN_DISMISS_KEY, ONBOARDED_KEY, ONBOARDING_RESET_EVENT, onboardingStorageFor, resetOnboardingTips } from '../../utils/onboarding';
import { clearSession, resetSessionForTest, setSession, switchSession } from '../../services/session';
import { MsgStatus, Platform } from '../../types';
import type { UnifiedMessage } from '../../types';

const hoisted = vi.hoisted(() => {
  const state = {
    messages: [] as unknown[],
    loading: false,
    error: null as string | null,
    filters: {
      keyword: '',
      onlyReview: false,
      onlyUnread: false,
      onlyUrgent: false,
      platform: undefined as Platform | undefined,
    },
    accounts: [] as unknown[],
    health: null as null | { received: number; accountIsolation?: boolean },
    connection: 'connected' as 'connected' | 'reconnecting' | 'offline',
    demoMode: false,
    initialized: true,
    onboarding: null as null | {
      firstRun?: boolean;
      overall?: { ready: number; total: number };
      steps?: Pick<OnboardingStep, 'id' | 'state'>[];
    },
    hasOlder: false,
    loadingOlder: false,
  };
  const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
  return { state, toast };
});

vi.mock('../../hooks/useAppState', () => ({
  useAppState: () => hoisted.state,
}));

// 只提供 InboxPage / DetailPanel 用到的 store 方法；避免 import 真实单例创建 WS 连接
vi.mock('../../store', () => ({
  // 会话名录接口：默认「不可用」，用例需要时再覆写
  services: {
    api: {
      contacts: vi.fn(async (platform: string) => ({ platform, available: false, items: [] })),
      wechatPull: vi.fn(async () => ({
        ok: true,
        conversation: '项目群',
        parsed: 1,
        forwarded: 1,
        duplicates: 0,
        failed: [],
        conversationVerified: false,
      })),
    },
  },
  store: {
    getSnapshot: () => hoisted.state,
    setFilters: vi.fn(),
    resetFilters: vi.fn(),
    dismissError: vi.fn(),
    reply: vi.fn(),
    markDone: vi.fn(),
    markRead: vi.fn(),
    markAllRead: vi.fn(async () => 0),
    getTrace: vi.fn(),
    refresh: vi.fn(async () => {}),
    refreshHealth: vi.fn(),
    simulateIncoming: vi.fn(),
    // 问题②：真实服务下点「先体验演示」走带登录态的示例接口（消息归属当前账号）
    injectDemo: vi.fn(async () => ({ traceId: 't-demo', duplicate: false })),
    // 问题⑤：首屏只拉第一页，更早的消息按时间游标翻
    loadOlder: vi.fn(async () => {}),
    armFailure: vi.fn(),
    refreshOnboarding: vi.fn(async () => null),
  },
}));

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  return {
    ...actual,
    // InboxPage 只用到 App.useApp().message；测试里没有 <App> provider，
    // 给一个最小实现，避免拉取成功/失败分支因 toast 方法缺失变成 unhandled rejection。
    App: {
      useApp: () => ({
        message: hoisted.toast,
      }),
    },
  };
});

import { InboxPage } from './InboxPage';

const MESSAGE: UnifiedMessage = {
  traceId: 't-inbox-1',
  platform: Platform.FEISHU,
  externalId: 'e-inbox-1',
  sender: { id: 'u1', name: '张三' },
  type: 'text',
  body: '周五前交周报。',
  status: MsgStatus.RECEIVED,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function mockState(patch: Partial<typeof hoisted.state> = {}) {
  hoisted.state = {
    messages: [],
    loading: false,
    error: null,
    filters: {
      keyword: '',
      onlyReview: false,
      onlyUnread: false,
      onlyUrgent: false,
      platform: undefined as Platform | undefined,
    },
    accounts: [],
    health: null,
    connection: 'connected',
    demoMode: false,
    initialized: true,
    onboarding: null,
    hasOlder: false,
    loadingOlder: false,
    ...patch,
  };
}

/**
 * 必须用 <Routes> 提供真实路由上下文，否则 useParams() 永远拿到 {}：
 * 「选中某条消息 / 自动跳转」这类用例测不到路由参数。
 */
function renderInboxPage(path = '/inbox') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/inbox/:traceId" element={<InboxPage />} />
        <Route path="/connect" element={<h1>连接账号设置</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  // 会话是模块级单例（localStorage 持久化）：每个用例都从「未登录」开始
  resetSessionForTest();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  resetSessionForTest();
  vi.unstubAllGlobals();
});

describe('InboxPage 首启空态接线', () => {
  it('真实服务 + 空收件箱：首屏只给客户引导（去连接账号 / 先体验演示），不再堆叠三重引导', () => {
    // 旧实现依赖 health.received===0 才显示引导：这里故意让进程计数非 0，
    // 验证成员账号的空收件箱仍能看到引导（问题④）
    mockState({ demoMode: false, accounts: ACCOUNTS, health: { received: 7 } });
    renderInboxPage();

    // P1-3 / P0-1：首启引导必须真的渲染到页面上，且不再把开发者命令铺在首屏
    expect(screen.getByTestId('first-run-guide')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-banner')).not.toBeInTheDocument();
    expect(screen.getByText('欢迎使用 LinkHub')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toContain('后端已连上');
    expect(screen.getAllByRole('button', { name: /去连接账号/ }).length).toBeGreaterThan(0);
    expect(
      screen.getAllByRole('button', { name: /体验钉钉和飞书演练/ }).length,
    ).toBeGreaterThan(0);

    // 首启引导还在时，空态不重复堆注入入口（P2-9）；只显示「还没有收到消息」+ 引导
    expect(screen.queryByTestId('quickstart')).not.toBeInTheDocument();
    expect(screen.getByText('还没有收到消息')).toBeInTheDocument();
    // 不再显示误导性的「没有匹配的会话 / 换一个渠道或状态」
    expect(screen.queryByText('没有匹配的会话')).not.toBeInTheDocument();
    expect(screen.queryByText('清空筛选')).not.toBeInTheDocument();

    // 点「知道了」后引导收起，空态恢复一键注入入口
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(screen.queryByTestId('first-run-guide')).not.toBeInTheDocument();
    expect(screen.getByTestId('quickstart')).toBeInTheDocument();
  });

  it('新账号（已登录、0 条消息、无筛选）：显示「这个账号还没有消息」和可点的注入入口', async () => {
    setSession({
      token: 'token-member',
      user: { id: 'u-member', username: 'member', displayName: '成员', createdAt: '2026-11-01T00:00:00.000Z' },
    });
    mockState({ demoMode: false, accounts: ACCOUNTS });
    renderInboxPage();

    expect(screen.getByText('这个账号还没有消息')).toBeInTheDocument();
    expect(
      screen.getByText(/点下面按钮注入一条示例消息试试。/),
    ).toBeInTheDocument();
    // 不再把「没归属给我」当成空收件箱的原因（问题②/④）
    expect(screen.queryByText('没有匹配的会话')).not.toBeInTheDocument();
    expect(screen.queryByText(/认领无主的历史消息/)).not.toBeInTheDocument();

    const { store } = await import('../../store');
    fireEvent.click(screen.getByRole('button', { name: /注入一条飞书示例消息/ }));
    await vi.waitFor(() => expect(store.injectDemo).toHaveBeenCalledWith(Platform.FEISHU));
    expect(hoisted.toast.success).toHaveBeenCalledWith('已注入一条飞书示例消息，就在当前账号的收件箱里');
  });

  it('点「先体验演示」：走登录态的示例接口（消息归属当前账号），提示里不出现 webhook / API', async () => {
    const { store } = await import('../../store');
    mockState({ demoMode: false, accounts: ACCOUNTS });
    renderInboxPage();

    fireEvent.click(screen.getByRole('button', { name: /体验钉钉和飞书演练/ }));

    await vi.waitFor(() => expect(store.injectDemo).toHaveBeenCalledWith(Platform.FEISHU));
    expect(hoisted.toast.success).toHaveBeenCalledWith('已注入一条飞书示例消息，就在当前账号的收件箱里');
    const shown = String(hoisted.toast.success.mock.calls[0][0]);
    expect(shown).not.toMatch(/webhook|API|后端/i);
  });

  it('旧版本服务没有示例接口（404）：回退公开 webhook 注入并提示已注入，不把 404 抛给用户', async () => {
    const { store } = await import('../../store');
    vi.mocked(store.injectDemo).mockRejectedValueOnce(
      Object.assign(new Error('资源不存在'), { status: 404 }),
    );
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    mockState({ demoMode: false, accounts: ACCOUNTS });
    renderInboxPage();

    fireEvent.click(screen.getByRole('button', { name: /体验钉钉和飞书演练/ }));

    await vi.waitFor(() => expect(store.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetchMock).mock.calls[0][0])).toContain('/api/webhook/feishu');
    expect(hoisted.toast.success).toHaveBeenCalledWith('已注入一条飞书示例消息');
    expect(hoisted.toast.error).not.toHaveBeenCalled();
  });

  it('注入失败（非 404）：给人话错误提示，不假装成功', async () => {
    const { store } = await import('../../store');
    vi.mocked(store.injectDemo).mockRejectedValueOnce(
      new Error('示例消息没能放进收件箱：服务繁忙'),
    );
    mockState({ demoMode: false, accounts: ACCOUNTS });
    renderInboxPage();

    fireEvent.click(screen.getByRole('button', { name: /体验钉钉和飞书演练/ }));

    await vi.waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        '没能注入示例消息：示例消息没能放进收件箱：服务繁忙',
      ),
    );
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });

  it('有更早的消息：会话列表下方显示「加载更早的消息」，点击调用 store.loadOlder', async () => {
    const { store } = await import('../../store');
    mockState({ messages: [MESSAGE], accounts: ACCOUNTS, hasOlder: true });
    renderInboxPage();

    const button = screen.getByRole('button', { name: /加载更早的消息/ });
    fireEvent.click(button);
    expect(store.loadOlder).toHaveBeenCalledTimes(1);
  });

  it('没有更早的消息（hasOlder=false）：不显示「加载更早的消息」', () => {
    mockState({ messages: [MESSAGE], accounts: ACCOUNTS, hasOlder: false });
    renderInboxPage();
    expect(screen.queryByRole('button', { name: /加载更早的消息/ })).not.toBeInTheDocument();
  });

  it('前端 Mock 演示模式：空收件箱不渲染注入入口（无平台可假装）', () => {
    mockState({ demoMode: true, accounts: ACCOUNTS });
    renderInboxPage();
    expect(screen.queryByTestId('quickstart')).not.toBeInTheDocument();
  });

  it('已有消息：不渲染注入入口（列表加载中也不误判为空）', () => {
    mockState({ loading: true, messages: [MESSAGE], accounts: ACCOUNTS });
    renderInboxPage();
    expect(screen.queryByTestId('quickstart')).not.toBeInTheDocument();
  });

  it('加载失败：不渲染注入入口，空态提示「消息加载失败」而不是「没收到消息」', () => {
    mockState({ error: '无法连接 LinkHub 服务，请确认它还在运行' });
    renderInboxPage();
    expect(screen.queryByTestId('quickstart')).not.toBeInTheDocument();
    expect(screen.getByText('消息加载失败')).toBeInTheDocument();
    expect(screen.queryByText('还没有收到消息')).not.toBeInTheDocument();
  });

  it('URL 里的 traceId 已不存在（重启后内存清空）：回退到卡片网格，不替用户选一条', async () => {
    mockState({ messages: [MESSAGE], accounts: ACCOUNTS });
    renderInboxPage('/inbox/stale-trace-id-from-before-restart');

    // 意图与队友那次修复一致：右侧不留空白、不让人误以为消息丢了。
    // 但默认态是卡片网格，替用户打开"最新一条"会让他以为自己点错了消息，
    // 所以这里回退到网格——消息本身就在眼前。
    expect(await screen.findByText('周五前交周报。')).toBeInTheDocument();
    // 没有打开任何详情：详情面板不存在（网格模式右侧的占位只是被 CSS 隐藏，不算"空白"）
    expect(screen.queryByTestId('detail-panel')).not.toBeInTheDocument();
  });

  it('URL 里的 traceId 有效：保持用户当前选中的消息，不跳转', async () => {
    const other: UnifiedMessage = { ...MESSAGE, traceId: 't-inbox-2', body: '另一条消息' };
    mockState({ messages: [MESSAGE, other], accounts: ACCOUNTS });
    renderInboxPage('/inbox/t-inbox-1');

    expect(await screen.findByTestId('detail-panel')).toBeInTheDocument();
    expect(within(screen.getByTestId('detail-panel')).getByText('周五前交周报。')).toBeInTheDocument();
  });
});


describe('首启提示按当前账号与实际部署显示', () => {
  const a = { token: 'one', user: { id: 'uA', username: 'one', displayName: '甲', createdAt: '2026-01-01' } };
  const b = { token: 'two', user: { ...a.user, id: 'uB', username: 'two', displayName: '乙' } };
  const isolated = { received: 0, accountIsolation: true };

  it('旧的全局关闭标记不归给新账号，A 关闭后 B 仍有首启，退出、切回与重开互不影响', () => {
    window.localStorage.setItem(FIRST_RUN_DISMISS_KEY, '1');
    setSession(a);
    mockState({ health: isolated });
    renderInboxPage();
    const guide = screen.getByTestId('first-run-guide');
    expect(within(guide).getByText(/连接自己的邮箱、钉钉或飞书/)).toBeInTheDocument();
    expect(within(guide).getByTestId('first-run-mode-feishu')).toBeInTheDocument();
    expect(within(guide).queryByTestId('first-run-mode-wechat')).toBeNull();
    expect(screen.queryByText(/先归到主人|导入微信聊天|三平台/)).toBeNull();
    expect(screen.getByRole('button', { name: '连接邮箱、钉钉或飞书' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(onboardingStorageFor('uA')!.getItem(FIRST_RUN_DISMISS_KEY)).toBe('1');
    act(() => setSession(b));
    expect(screen.getByTestId('first-run-guide')).toBeInTheDocument();
    act(() => { switchSession('one'); });
    expect(screen.queryByTestId('first-run-guide')).toBeNull();
    act(() => {
      resetOnboardingTips(onboardingStorageFor('uA'));
      window.dispatchEvent(new Event(ONBOARDING_RESET_EVENT));
    });
    expect(screen.getByTestId('first-run-guide')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    act(() => clearSession());
    expect(screen.getByTestId('first-run-guide')).toBeInTheDocument();
    expect(onboardingStorageFor('uB')!.getItem(FIRST_RUN_DISMISS_KEY)).toBeNull();
  });

  it('横幅也按账号记忆；隔离版列出邮箱、钉钉和飞书，不列微信', () => {
    window.localStorage.setItem(ONBOARDED_KEY, '1');
    setSession(a);
    mockState({ messages: [MESSAGE], health: isolated });
    renderInboxPage();
    const banner = screen.getByTestId('onboarding-banner');
    expect(banner).toHaveTextContent('邮箱、钉钉和飞书');
    expect(banner).not.toHaveTextContent(/微信|机器人/);
    fireEvent.click(within(banner).getByRole('button', { name: '稍后再说' }));
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
    act(() => setSession(b));
    expect(screen.getByTestId('onboarding-banner')).toBeInTheDocument();
    act(() => { switchSession('one'); });
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });

  it('已登录成员遇到旧服务 404 不向共用的公开入口注入示例', async () => {
    const { store } = await import('../../store');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(store.injectDemo).mockRejectedValueOnce(Object.assign(new Error('资源不存在'), { status: 404 }));
    setSession(a);
    mockState();
    renderInboxPage();
    fireEvent.click(screen.getByRole('button', { name: /注入一条飞书示例消息/ }));
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith(expect.stringContaining('不支持在本账号添加示例')));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('练习迟到的响应不能让新账号跳转、记为已上手或弹成功提示', async () => {
    const { services, store } = await import('../../store');
    const before = services.api.practice;
    try {
      let finish!: (value: { traceId: string; ids: string[] }) => void;
      services.api.practice = () => new Promise((resolve) => { finish = resolve; });
      setSession(a);
      mockState({ health: isolated });
      renderInboxPage();
      fireEvent.click(screen.getByRole('button', { name: /体验钉钉和飞书演练/ }));
      act(() => setSession(b));
      await act(async () => finish({ traceId: 'teacher', ids: ['ding', 'teacher'] }));
      expect(store.refresh).not.toHaveBeenCalled();
      expect(onboardingStorageFor('uB')!.getItem(ONBOARDED_KEY)).toBeNull();
      expect(hoisted.toast.success).not.toHaveBeenCalled();
      expect(screen.getByTestId('first-run-guide')).toBeInTheDocument();
    } finally { services.api.practice = before; }
  });

  it('隔离练习不出现重复的真实平台开户横幅', () => {
    setSession(a);
    mockState({ messages: [{ ...MESSAGE, practice: true, receivedMode: 'mock', externalId: 'scoped' }], health: isolated });
    renderInboxPage();
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });
});

describe('首启入口（连接账号横幅）', () => {
  it('首次打开：收件箱顶部提示去「连接账号」，点击后写入本地标记不再打扰', () => {
    mockState({ accounts: ACCOUNTS, messages: [MESSAGE] });
    renderInboxPage();

    const banner = screen.getByTestId('onboarding-banner');
    expect(banner).toBeInTheDocument();
    expect(screen.getByText(/首次使用：先连接你自己的账号/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '去连接账号' }));
    expect(window.localStorage.getItem('linkhub.onboarded')).toBe('1');
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });

  it('点过「稍后再说」后不再打扰', () => {
    window.localStorage.setItem('linkhub.onboarded', '1');
    mockState({ accounts: ACCOUNTS });
    renderInboxPage();
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });

  it('点过「稍后再说」或「去连接账号」后，即使后端 firstRun=true 也不再打扰（P1-6）', () => {
    window.localStorage.setItem('linkhub.onboarded', '1');
    mockState({
      accounts: ACCOUNTS,
      onboarding: { firstRun: true, overall: { ready: 1, total: 4 } },
    });
    renderInboxPage();
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });

  it('全部平台已就绪 / 纯前端演示模式：不出现横幅', () => {
    mockState({
      accounts: ACCOUNTS,
      onboarding: { firstRun: false, overall: { ready: 4, total: 4 } },
    });
    renderInboxPage();
    expect(screen.queryByTestId('onboarding-banner')).toBeNull();
  });
});

describe('微信按需拉取（4.x）', () => {
  it('从其他频道也能导入微信消息，并按所选聊天类型入库', async () => {
    const { services, store } = await import('../../store');
    const user = userEvent.setup();
    mockState({
      messages: [],
      accounts: ACCOUNTS,
      filters: {
        keyword: '',
        onlyReview: false,
        onlyUnread: false,
        onlyUrgent: false,
        platform: Platform.FEISHU,
      },
    });
    renderInboxPage();

    await user.click(screen.getByRole('button', { name: '导入微信聊天' }));
    expect(screen.getByRole('button', { name: '导入消息' })).toBeDisabled();
    await user.type(screen.getByLabelText('聊天名称'), '项目群');
    expect(screen.getByLabelText(/你的微信昵称/)).not.toBeVisible();
    await user.click(screen.getByText('我的微信昵称（选填）'));
    await user.type(screen.getByLabelText(/你的微信昵称/), '阿彬');
    await user.click(screen.getByRole('radio', { name: '群聊' }));
    await user.click(screen.getByRole('button', { name: '导入消息' }));

    await vi.waitFor(() => {
      expect(services.api.wechatPull).toHaveBeenCalledWith({
        conversation: '项目群',
        conversationType: 'group',
        selfName: '阿彬',
      });
      expect(store.setFilters).toHaveBeenCalledWith({ platform: Platform.WECHAT });
    });
  });

  it('手动粘贴：必须显式填写多行聊天记录，正确转发，清理筛选且不在浏览器中保存原文', async () => {
    const { services, store } = await import('../../store');
    const raw = '测试甲\n14:35\n仅本次导入的测试正文';
    const msg = { ...MESSAGE, traceId: 'fixture-chat', platform: Platform.WECHAT,
      conversation: { id: '项目群', title: '项目群', type: 'group' }, body: '仅本次导入的测试正文' };
    mockState({ messages: [msg], accounts: ACCOUNTS });
    renderInboxPage();
    fireEvent.click(screen.getByRole('button', { name: '导入微信聊天' }));
    fireEvent.change(screen.getByLabelText('聊天名称'), { target: { value: '项目群' } });
    fireEvent.click(screen.getByRole('radio', { name: '群聊' }));
    fireEvent.click(screen.getByRole('radio', { name: '手动粘贴' }));
    expect(screen.getByRole('button', { name: '导入消息' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('微信聊天记录'), { target: { value: '🟢'.repeat(32_001) } });
    expect(screen.getByRole('button', { name: '导入消息' })).toBeDisabled();
    await waitFor(() => expect(screen.getByText(/超过 32,000 字/)).toBeVisible());
    fireEvent.change(screen.getByLabelText('微信聊天记录'), { target: { value: raw } });
    expect(services.api.wechatPull).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '导入消息' }));
    await waitFor(() => expect(hoisted.toast.success).toHaveBeenCalledWith('已从「项目群」导入 1 条消息'));
    expect(services.api.wechatPull).toHaveBeenCalledWith({ conversation: '项目群', conversationType: 'group', clipboardText: raw });
    expect(store.resetFilters).toHaveBeenCalled();
    expect(store.setFilters).toHaveBeenCalledWith({ platform: Platform.WECHAT });
    expect(JSON.stringify(localStorage)).not.toContain('仅本次导入的测试正文');
  });

  it('窗口返回 0 条时不误报，粘贴原文在取消后清空', async () => {
    const { services } = await import('../../store');
    vi.mocked(services.api.wechatPull).mockResolvedValueOnce({
      ok: true, conversation: '测试', parsed: 0, forwarded: 0, duplicates: 0, failed: [],
    });
    mockState({ accounts: ACCOUNTS });
    renderInboxPage();
    fireEvent.click(screen.getByRole('button', { name: '导入微信聊天' }));
    fireEvent.change(screen.getByLabelText('聊天名称'), { target: { value: '测试' } });
    fireEvent.click(screen.getByRole('button', { name: '导入消息' }));
    await waitFor(() => expect(screen.getByText(/没有读到消息/)).toBeVisible());
    expect(hoisted.toast.success).not.toHaveBeenCalled();
    expect(hoisted.toast.info).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: '手动粘贴' }));
    fireEvent.change(screen.getByLabelText('微信聊天记录'), { target: { value: '不要持久化' } });
    fireEvent.click(screen.getByRole('button', { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '导入微信聊天' }));
    fireEvent.click(screen.getByRole('radio', { name: '手动粘贴' }));
    expect(screen.getByLabelText('微信聊天记录')).toHaveValue('');
  });

  it('全部重复时只报无新增；部分失败则保留弹窗，可安全重试', async () => {
    const { services } = await import('../../store');
    const api = vi.mocked(services.api.wechatPull);
    api.mockResolvedValueOnce({ ok: false, conversation: '测试', parsed: 2, forwarded: 1, duplicates: 0,
      failed: [{ sender: '测试甲', error: 'HTTP 500' }] });
    api.mockResolvedValueOnce({ ok: true, conversation: '测试', parsed: 1, forwarded: 0, duplicates: 1, failed: [] });
    mockState({ messages: [{ ...MESSAGE, platform: Platform.WECHAT, conversation: { id: '测试', title: '测试', type: 'p2p' } }], accounts: ACCOUNTS });
    renderInboxPage();
    fireEvent.click(screen.getByRole('button', { name: '导入微信聊天' }));
    fireEvent.change(screen.getByLabelText('聊天名称'), { target: { value: '测试' } });
    fireEvent.click(screen.getByRole('button', { name: '导入消息' }));
    await waitFor(() => expect(screen.getByText(/1 条未能入库/)).toBeVisible());
    fireEvent.click(screen.getByRole('button', { name: '导入消息' }));
    await waitFor(() => expect(hoisted.toast.info).toHaveBeenCalledWith(expect.stringContaining('没有新增')));
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });

  it('窗口只提供原文时精确打开只读摘录，不进入同名会话，不显示回复、转发、AI 或虚假发信时间', async () => {
    const { services, store } = await import('../../store');
    const source = { ...MESSAGE, platform: Platform.WECHAT,
      conversation: { id: '同名会话', title: '同名会话', type: 'p2p' } };
    const excerpt = { ...source, traceId: 'excerpt-1', externalId: 'raw-1', importedExcerpt: true,
      importedHistory: true, body: '第一行合成记录\n第二行合成记录', sender: { id: 'wechat-imported-excerpt', name: '发送人未知' } };
    mockState({ accounts: ACCOUNTS, messages: [source, { ...excerpt, traceId: 'other', externalId: 'raw-2', body: '另一份' }, excerpt] });
    vi.mocked(services.api.wechatPull).mockResolvedValueOnce({ ok: true, conversation: '同名会话',
      parsed: 1, forwarded: 1, duplicates: 0, failed: [], importedExcerpt: true, excerptExternalId: 'raw-1' });
    renderInboxPage();
    fireEvent.click(screen.getByRole('button', { name: '导入微信聊天' }));
    fireEvent.change(screen.getByLabelText('聊天名称'), { target: { value: '同名会话' } });
    fireEvent.click(screen.getByRole('button', { name: '导入消息' }));
    const panel = await screen.findByTestId('detail-panel');
    // 导入完成后要等导航与选中态落地（慢速 CI 上详情面板会先沿用旧选中消息渲染一帧）
    await within(panel).findByText('微信原文摘录 · 发送人未知');
    expect(within(panel).getByText('微信原文摘录 · 发送人未知')).toBeVisible();
    expect(within(panel).getByText(/导入时间/)).toBeVisible();
    expect(within(panel).getByText('只读')).toBeVisible();
    expect(panel.querySelector('.message-body')?.textContent).toBe(excerpt.body);
    expect(panel.querySelector('textarea')).toBeNull();
    expect(within(panel).queryByText(/AI 助手|转待办|转发|条收到的消息/)).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /回复|更多操作|发送/ })).not.toBeInTheDocument();
    expect(hoisted.toast.info).toHaveBeenCalledWith(expect.stringContaining('只读摘录'));
    expect(hoisted.toast.success).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'e' });
    expect(store.markDone).not.toHaveBeenCalled();
    expect(store.reply).not.toHaveBeenCalled();
  });

  it('共享隔离版不展示不支持的桌面微信导入', () => {
    mockState({ health: { received: 0, accountIsolation: true } });
    renderInboxPage();
    expect(screen.queryByRole('button', { name: '导入微信聊天' })).not.toBeInTheDocument();
  });

  it('默认收件箱的导入入口会引导未连接的用户打开微信设置', async () => {
    const { services } = await import('../../store');
    const user = userEvent.setup();
    mockState({
      onboarding: { overall: { ready: 0, total: 1 }, steps: [{ id: 'wechat', state: 'mock' }] },
    });
    renderInboxPage();

    await user.click(screen.getByRole('button', { name: '导入微信聊天' }));
    const dialog = screen.getByRole('dialog', { name: '导入微信聊天' });
    await waitFor(() => expect(within(dialog).getByText(/登录微信/)).toBeVisible());
    await user.click(within(dialog).getByRole('button', { name: '连接微信' }));

    expect(screen.getByRole('heading', { name: '连接账号设置' })).toBeVisible();
    expect(services.api.wechatPull).not.toHaveBeenCalled();
  });
});

describe('收件箱筛选与搜索接线（三栏工作台）', () => {
  it('搜索框输入即写入 filters.keyword（走既有筛选能力，不是本地假过滤）', async () => {
    const { store } = await import('../../store');
    mockState({ messages: [MESSAGE], accounts: ACCOUNTS });
    renderInboxPage();

    fireEvent.change(screen.getByLabelText('搜索消息'), { target: { value: '周报' } });
    expect(store.setFilters).toHaveBeenCalledWith({ keyword: '周报' });
  });

  it('「未读 / 待处理 / 紧急 / 稍后处理」互斥：点一个会清掉其它几个，不叠加条件', async () => {
    const { store } = await import('../../store');
    mockState({ messages: [MESSAGE], accounts: ACCOUNTS });
    renderInboxPage();

    fireEvent.click(screen.getByRole('button', { name: '未读' }));
    // 互斥：开「未读」必须同时关掉其它几个，否则多个胶囊会一起高亮、条件也会叠成空结果
    expect(store.setFilters).toHaveBeenCalledWith({
      onlyUnread: true,
      onlyReview: false,
      onlyUrgent: false,
      onlySnoozed: false,
    });

    fireEvent.click(screen.getByRole('button', { name: '待处理' }));
    expect(store.setFilters).toHaveBeenCalledWith({
      onlyReview: true,
      onlyUnread: false,
      onlyUrgent: false,
      onlySnoozed: false,
    });

    fireEvent.click(screen.getByRole('button', { name: /^紧急/ }));
    expect(store.setFilters).toHaveBeenCalledWith({
      onlyUrgent: true,
      onlyUnread: false,
      onlyReview: false,
      onlySnoozed: false,
    });

    fireEvent.click(screen.getByRole('button', { name: /^稍后处理/ }));
    expect(store.setFilters).toHaveBeenCalledWith({
      onlySnoozed: true,
      onlyUnread: false,
      onlyReview: false,
      onlyUrgent: false,
    });
  });

  it('「紧急」筛选：只显示有紧急待处理消息的会话，并在列表行显示紧急徽标', async () => {
    const urgentPeer: UnifiedMessage = {
      ...MESSAGE,
      traceId: 't-urgent',
      externalId: 'e-urgent',
      direction: 'in',
      body: '这份合同今天必须确认',
      priority: 'urgent',
      prioritySource: 'manual',
      conversation: { id: 'c-urgent', type: 'p2p' },
      sender: { id: 'u-urgent', name: '贺子晴' },
    };
    const normalPeer: UnifiedMessage = {
      ...MESSAGE,
      traceId: 't-normal',
      externalId: 'e-normal',
      direction: 'in',
      body: '周报不急',
      conversation: { id: 'c-normal', type: 'p2p' },
      sender: { id: 'u-normal', name: '钉钉小王' },
    };
    mockState({
      messages: [urgentPeer, normalPeer],
      accounts: ACCOUNTS,
      filters: {
        keyword: '',
        onlyReview: false,
        onlyUnread: false,
        onlyUrgent: true,
        platform: undefined,
      },
    });
    renderInboxPage();

    // 紧急会话带「紧急置顶」语义的行；普通会话被筛掉
    expect(screen.getByRole('button', { name: /紧急置顶/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /钉钉小王/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('紧急').length).toBeGreaterThan(0);
  });

  it('紧急会话排在同组最前面（会话内置顶），其余仍按最近消息排序', async () => {
    const base = { ...MESSAGE, direction: 'in' as const };
    const urgentOld: UnifiedMessage = {
      ...base,
      traceId: 't-a',
      externalId: 'e-a',
      priority: 'urgent',
      conversation: { id: 'c-a', type: 'p2p' },
      sender: { id: 'u1', name: '紧急的人' },
      createdAt: '2026-11-20T00:00:00Z',
      updatedAt: '2026-11-20T00:00:00Z',
    };
    const freshNormal: UnifiedMessage = {
      ...base,
      traceId: 't-b',
      externalId: 'e-b',
      conversation: { id: 'c-b', type: 'p2p' },
      sender: { id: 'u2', name: '刚发消息的人' },
      createdAt: '2026-11-21T00:00:00Z',
      updatedAt: '2026-11-21T00:00:00Z',
    };
    mockState({ messages: [urgentOld, freshNormal], accounts: ACCOUNTS });
    renderInboxPage();

    const rows = [...document.querySelectorAll('.conv-row')];
    expect(rows[0]?.textContent).toContain('紧急的人');
    expect(rows[1]?.textContent).toContain('刚发消息的人');
  });
});
