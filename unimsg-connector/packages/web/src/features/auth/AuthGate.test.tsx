import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { clearSession, resetSessionForTest, setSession } from '../../services/session';
import { AuthGate } from './AuthGate';

const mock = vi.hoisted(() => ({
  authStatus: vi.fn(), init: vi.fn(), reconnectNow: vi.fn(),
}));
vi.mock('../../store', () => ({
  store: { init: mock.init },
  services: { api: { authStatus: mock.authStatus }, realtime: { reconnectNow: mock.reconnectNow } },
}));

const a = { token: 'one', user: { id: 'one', username: 'A', displayName: '甲', createdAt: '2026-01-01' } };
function renderGate() {
  return render(
    <MemoryRouter initialEntries={['/connect']}>
      <Routes>
        <Route path="/login" element={<p>登录页</p>} />
        <Route element={<AuthGate />}>
          <Route path="/connect" element={<p>连接账号</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => { resetSessionForTest(); vi.resetAllMocks(); });
afterEach(() => { cleanup(); resetSessionForTest(); });

describe('会话与匿名放行策略', () => {
  it('最后一个账号退出时不短暂恢复旧授权，也不以部署令牌重连', async () => {
    setSession(a);
    let finish!: (value: { requireLogin: boolean }) => void;
    mock.authStatus.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderGate();
    expect(screen.getByText('连接账号')).toBeInTheDocument();
    act(() => clearSession());
    expect(screen.queryByText('连接账号')).toBeNull();
    expect(screen.getByText('正在检查登录状态…')).toBeInTheDocument();
    await act(async () => finish({ requireLogin: true }));
    expect(await screen.findByText('登录页')).toBeInTheDocument();
    expect(mock.init).toHaveBeenCalledTimes(1);
    expect(mock.reconnectNow).toHaveBeenCalledTimes(1);
  });

  it('无登录旧部署正常打开；匿名检查晚返回不影响刚登录的账号', async () => {
    mock.authStatus.mockResolvedValueOnce({ requireLogin: false });
    renderGate();
    expect(await screen.findByText('连接账号')).toBeInTheDocument();
    act(() => setSession(a));
    let finish!: (value: { requireLogin: boolean }) => void;
    mock.authStatus.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    act(() => clearSession());
    expect(screen.queryByText('连接账号')).toBeNull();
    act(() => setSession(a));
    await act(async () => finish({ requireLogin: true }));
    expect(screen.getByText('连接账号')).toBeInTheDocument();
    expect(screen.queryByText('登录页')).toBeNull();
  });
});
