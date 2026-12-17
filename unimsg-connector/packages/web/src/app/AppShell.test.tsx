/**
 * 顶栏版式回归（本次产品要求固化，避免以后再改回去）：
 *  1. 「我」的头像放在侧栏顶部（原 LinkHub monogram 的位置），顶栏不再有头像；
 *  2. 搜索框在顶栏正中（标题 / 搜索 / 操作三段式）；
 *  3. 顶栏不再重复展示「实时连接」——左下角已有服务状态；
 *  4. 明暗切换紧挨在「新建发送」左侧，且「新建发送」是顶栏最右的操作。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './AppShell';
import { ThemeProvider } from './ThemeProvider';
import { resetSessionForTest, setSession } from '../services/session';
import { MsgStatus, Platform, type UnifiedMessage } from '../types';

const hoisted = vi.hoisted(() => ({
  state: {
    messages: [] as UnifiedMessage[],
    loading: false,
    error: null,
    filters: { keyword: '', onlyReview: false, onlyUnread: false },
    accounts: [],
    health: null,
    connection: 'connected',
    demoMode: false,
    initialized: true,
    sendFailure: null,
    onboarding: null,
    appConfig: null,
  },
}));

// 隔离全局 store 单例（真实 store 会创建 WebSocket）；AppShell 关闭态只渲染外壳，不需要真实数据。
vi.mock('../hooks/useAppState', () => ({
  useAppState: () => hoisted.state,
}));

vi.mock('../store', () => ({
  services: { api: {} },
  store: {
    getSnapshot: () => ({ messages: [], accounts: [] }),
    dismissSendFailure: vi.fn(),
    dismissError: vi.fn(),
    resetFilters: vi.fn(),
    simulateIncoming: vi.fn(),
    armFailure: vi.fn(),
    getTrace: vi.fn(async (id: string) => ({ log: [{
      event: 'received',
      status: MsgStatus.RECEIVED,
      at: '2026-01-01T00:00:00.000Z',
      detail: `发送记录 ${id}`,
    }] })),
  },
}));

function InboxStub() {
  const { pathname, search } = useLocation();
  return <div>inbox-content {pathname}{search}</div>;
}

function renderShell(entry = '/inbox') {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/inbox/:traceId?" element={<InboxStub />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </ThemeProvider>,
  );
}

describe('AppShell 顶栏布局', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSessionForTest();
  });

  it('「我」头像占据侧栏顶部，顶栏不再有个人入口', () => {
    const { container } = renderShell();
    const sideBrand = container.querySelector('.side__brand');
    expect(sideBrand).not.toBeNull();

    const avatar = within(sideBrand as HTMLElement).getByRole('button', { name: '打开个人设置' });
    expect(avatar).toBeInTheDocument();
    expect(within(sideBrand as HTMLElement).getByText('LinkHub')).toBeInTheDocument();

    const cmdbar = container.querySelector('.cmdbar') as HTMLElement;
    expect(within(cmdbar).queryByRole('button', { name: '打开个人设置' })).toBeNull();
  });

  it('三段式结构：标题 → 居中搜索 → 右侧操作', () => {
    const { container } = renderShell();
    const cmdbar = container.querySelector('.cmdbar') as HTMLElement;
    const sections = Array.from(cmdbar.children).map((el) => el.className);
    expect(sections).toEqual(['cmdbar__lead', 'cmdbar__search', 'cmdbar__actions']);

    const search = within(cmdbar).getByRole('button', { name: '打开命令面板' });
    expect(search.parentElement).toHaveClass('cmdbar__search');
  });

  it('顶栏不再重复展示「实时连接」：状态只在左下角服务状态里', () => {
    const { container } = renderShell();
    const cmdbar = container.querySelector('.cmdbar') as HTMLElement;
    expect(within(cmdbar).queryByText(/实时连接/)).toBeNull();
    expect(cmdbar.querySelector('.connection-dot')).toBeNull();

    expect(container.querySelector('.side-status')).not.toBeNull();
  });

  it('主导航只保留 收件箱/待办/自动回复/连接账号，不再有「看板」入口', () => {
    renderShell();
    const navigation = screen.getByRole('navigation', { name: '主导航' });
    for (const label of ['收件箱', '待办', '自动回复', '连接账号']) {
      expect(within(navigation).getByRole('link', { name: label })).toBeInTheDocument();
    }
    expect(within(navigation).queryByRole('link', { name: '看板' })).toBeNull();
  });

  it('明暗切换在「新建发送」左侧，新建发送是顶栏最右操作', () => {
    const { container } = renderShell();
    const actions = container.querySelector('.cmdbar__actions') as HTMLElement;
    const buttons = within(actions).getAllByRole('button');
    expect(buttons.map((el) => el.getAttribute('aria-label'))).toEqual([
      '切换明暗主题',
      '新建发送',
    ]);
  });
});

describe('设置中的发送记录', () => {
  it('主导航和命令面板都通过设置访问发送记录', () => {
    renderShell();
    const navigation = screen.getByRole('navigation', { name: '主导航' });
    expect(within(navigation).queryByRole('link', { name: /发送记录/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '打开命令面板' }));
    expect(screen.queryByRole('option', { name: /发送记录/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: '个人设置' }));
    fireEvent.click(screen.getByRole('tab', { name: '发送记录' }));

    const settings = screen.getByRole('dialog', { name: '设置' });
    expect(within(settings).getByRole('heading', { name: '发送记录' })).toBeInTheDocument();
  });

  it('打开指定消息的发送记录后，关闭设置会回到同一个会话', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    const message: UnifiedMessage = {
      traceId: 't-2', platform: Platform.FEISHU, externalId: 'm-2',
      sender: { id: 'u-1', name: '张三' }, type: 'text', body: '原始消息',
      status: MsgStatus.RECEIVED, createdAt: at, updatedAt: at,
    };
    hoisted.state.messages = [{ ...message, traceId: 't-1' }, message];
    try {
      renderShell('/inbox/t-2?preview=groups&settings=trace&traceId=t-2');
      const settings = within(screen.getByRole('dialog', { name: '设置' }));
      expect(await settings.findByText('发送记录 t-2')).toBeInTheDocument();
      fireEvent.click(settings.getByRole('button', { name: '完成' }));
      expect(screen.getByText('inbox-content /inbox/t-2?preview=groups')).toBeInTheDocument();
    } finally {
      hoisted.state.messages = [];
    }
  });
});

describe('侧栏账号菜单（多开）', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSessionForTest();
  });

  const person = (id: string, username: string, displayName: string) => ({
    id,
    username,
    displayName,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('本机两个账号都列在菜单里，当前账号打勾、另一个可点', () => {
    setSession({ token: 'token-a', user: person('u1', 'alice', '爱丽丝') });
    setSession({ token: 'token-b', user: person('u2', 'bob', '鲍勃') });
    renderShell();

    fireEvent.click(screen.getByTestId('account-menu-trigger'));

    expect(screen.getByText('@alice')).toBeInTheDocument();
    expect(screen.getByText('@bob')).toBeInTheDocument();
    // 当前是最后登录的 bob
    expect(screen.getByTestId('acct-row-bob')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('acct-row-alice')).not.toHaveAttribute('aria-current');
    // 菜单里直接给出「再加一个」的入口
    expect(screen.getByText('添加账号')).toBeInTheDocument();
    expect(screen.getByText('退出当前账号')).toBeInTheDocument();
  });

  it('只有一个账号时不显示「+N」角标，多于一个才显示', () => {
    setSession({ token: 'token-a', user: person('u1', 'alice', '爱丽丝') });
    const first = renderShell();
    expect(first.container.querySelector('.side-account__more')).toBeNull();
    first.unmount();

    setSession({ token: 'token-b', user: person('u2', 'bob', '鲍勃') });
    const second = renderShell();
    expect(second.container.querySelector('.side-account__more')?.textContent).toBe('+1');
  });
});
