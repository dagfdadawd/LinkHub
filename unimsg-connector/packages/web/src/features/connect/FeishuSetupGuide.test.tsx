import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { OnboardingStep } from '../../services/api';
import { FeishuSetupGuide } from './FeishuSetupGuide';

const redirectUri = 'https://demo.example.test/api/feishu/oauth/callback';
const scopes = ['im:message.send_as_user', 'im:message.p2p_msg:get_as_user', 'im:chat:read', 'offline_access'];
const oauth = { id: 'feishu-oauth', kind: 'api', label: '连接飞书本人账号' } as const;
const admin = { id: 'feishu-admin-checklist', kind: 'copy', label: '复制给企业管理员的开通清单' } as const;

function fixture(patch: Partial<OnboardingStep> = {}): OnboardingStep {
  return { id: 'feishu', label: '飞书', summary: '', state: 'needs_user_auth', hints: [],
    actions: [oauth], detail: { redirectUri, scopes }, ...patch };
}

describe('飞书开通：区分员工本人、应用管理员和机主', () => {
  it('应用已经就绪，告诉本人去哪里登录、怎么回来，故障说明按需展开', () => {
    render(<FeishuSetupGuide step={fixture()} />);
    expect(screen.getByText(/点「连接飞书本人账号」/)).toHaveTextContent('个人登录不在后台');
    expect(screen.getByText(/在飞书官方页扫码或登录/)).toBeVisible();
    expect(screen.getByText(/飞书本人账号已授权/)).toHaveTextContent('刷新状态');
    expect(screen.getByTestId('connect-admin-steps-feishu')).not.toBeVisible();
    for (const link of screen.getAllByRole('link', { hidden: true })) expect(link).not.toBeVisible();
    expect(screen.queryByRole('button', { name: /连接飞书本人账号/ })).toBeNull();
    fireEvent.click(screen.getByText(/授权页没打开/));
    expect(screen.getByText(/弹窗被拦/)).toHaveTextContent('打开飞书授权页');
    expect(screen.getByText(/20027 或/)).toHaveTextContent('发布新版本');
    expect(screen.getByText(/20029：/)).toHaveTextContent('本次授权提示里的地址');
    expect(screen.queryByText(/机器人|接收消息事件/)).toBeNull();
  });

  it('未开通时可转交清单；只有管理员步骤里有后台入口、当前实例的动态清单及返回路径', () => {
    render(<FeishuSetupGuide step={fixture({ state: 'needs_admin', actions: [admin] })} />);
    expect(screen.getByText(/复制给企业管理员的开通清单/)).toHaveTextContent('普通成员不用进开发者后台');
    fireEvent.click(screen.getByText(/管理员：权限/));
    const steps = screen.getByTestId('connect-admin-steps-feishu');
    expect(steps).toBeVisible();
    for (const text of ['创建企业自建应用', '权限管理 → 开通权限', '用户身份权限', '安全设置 → 重定向 URL',
      '版本管理与发布 → 创建版本', '可用范围', '申请线上发布', '凭证与基础信息', '保存配置', '刷新状态']) {
      expect(steps).toHaveTextContent(text);
    }
    expect(screen.getByText(scopes.join(' '))).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeVisible();
    expect(screen.getByRole('link', { name: /打开飞书开发者后台/ })).toHaveAttribute('href', 'https://open.feishu.cn/app');
    fireEvent.click(screen.getByText(/授权页没打开/));
    for (const link of screen.getAllByRole('link')) {
      const url = new URL((link as HTMLAnchorElement).href);
      expect(url.origin).toBe('https://open.feishu.cn');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(url.href).not.toContain('demo.example.test');
      expect(url.href).not.toContain('offline_access');
    }
  });

  it.each([
    'https://user:do-not-show@site.example.test/api/feishu/oauth/callback',
    redirectUri + '?code=do-not-show',
    redirectUri + '#do-not-show',
    'javascript:do-not-show',
    'https://example.test/oauth/authorize?state=do-not-show',
  ])('非法地址或权限不外显，不复制残缺清单：%s', (address) => {
    const { container } = render(<FeishuSetupGuide step={fixture({ state: 'needs_admin', actions: [],
      detail: { redirectUri: address, scopes: [...scopes, 'invalid?do-not-show'], appSecret: 'do-not-show' } })} />);
    expect(container.innerHTML).not.toContain('do-not-show');
    expect(screen.queryByText(scopes.join(' '))).toBeNull();
    expect(screen.getByText(/未读到权限清单/)).toBeInTheDocument();
    expect(screen.getByText(/未拿到有效地址/)).toBeInTheDocument();
  });

  it('本机随机端口按实际值显示，不让外部成员照抄本机地址', () => {
    const local = 'http://127.0.0.1:3918/api/feishu/oauth/callback';
    render(<FeishuSetupGuide step={fixture({ detail: { redirectUri: local, scopes } })} />);
    fireEvent.click(screen.getByText(/管理员：权限/));
    expect(screen.getByText(local)).toBeVisible();
    expect(screen.getByText(/本机调试地址/)).toHaveTextContent('HTTPS');
  });

  it('已授权不等于收发成功；检查会话后仍须双端验证，未选择普通发言的群需要 @本人', () => {
    render(<FeishuSetupGuide step={fixture({ state: 'ready', actions: [] })} />);
    expect(screen.getByText('本人已授权，再核对实际收发')).toBeVisible();
    fireEvent.click(screen.getByText(/怎样确认飞书本人真的能收发/));
    expect(screen.getByText(/在此卡片展开/)).toHaveTextContent('不读正文，也不会发消息');
    expect(screen.getByText(/查找可接收的群/)).toHaveTextContent('接收普通发言的群');
    expect(screen.getByText(/两个不同编号/)).toHaveTextContent('@你');
    expect(screen.getByText(/两个不同编号/)).toHaveTextContent('原会话');
    expect(screen.getByText(/两个不同编号/)).toHaveTextContent('不能证明双向送达');
  });

  it('没有检查接口时不引导点不存在的操作；仍提供手动验证方法', () => {
    const { container } = render(<FeishuSetupGuide canCheck={false} step={fixture({ state: 'ready', actions: [], detail: {} })} />);
    expect(container).toHaveTextContent('当前版本不能自动检查应用');
    expect(container).not.toHaveTextContent(/飞书接入检查|检查当前应用|查找可接收的群/);
    expect(container).toHaveTextContent('两个不同编号');
  });

  it('只读账号不显示授权、管理、刷新及凭据步骤，即使服务端混入动作', () => {
    const { container } = render(<FeishuSetupGuide step={fixture({ detail: { readOnly: true }, hints: ['请机主设置'] })} onRefresh={vi.fn()} />);
    expect(screen.getByText('请机主设置')).toBeVisible();
    expect(container).not.toHaveTextContent(/App Secret|飞书接入检查|连接飞书本人账号|管理员：权限/);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('阻断时按服务端修复提示走，只有显式提供重新授权动作才提示重登', () => {
    const blocked = fixture({ state: 'needs_admin', detail: { personalBlocked: true },
      actions: [], hints: ['请管理员开启接收'] });
    const { container, rerender } = render(<FeishuSetupGuide step={blocked} />);
    expect(screen.getByText('请管理员开启接收')).toBeVisible();
    expect(container).not.toHaveTextContent(/重新授权|填写飞书|创建企业自建应用/);
    rerender(<FeishuSetupGuide step={{ ...blocked, actions: [oauth] }} />);
    expect(screen.getByText(/修复后/)).toHaveTextContent('重新授权飞书本人账号');
  });

  it('已授权但缺凭据、需切换真实模式或部署方禁用分别说明，不要求重复授权', () => {
    const step = fixture({ state: 'needs_admin', actions: [admin], detail: { identity: { linked: true } } });
    const { rerender } = render(<FeishuSetupGuide step={step} />);
    expect(screen.getByText(/本人已授权，请机主补齐/)).toBeVisible();
    expect(screen.getByText(/无需重复登录/)).toBeVisible();
    rerender(<FeishuSetupGuide step={{ ...step, actions: [{ id: 'feishu-mode-real', kind: 'api', label: '改为真实模式' }] }} />);
    expect(screen.getByText(/现在不会真实收发/)).toHaveTextContent('请机主点下方「改为真实模式」');
    rerender(<FeishuSetupGuide step={{ ...step, state: 'mock', actions: [] }} />);
    expect(screen.getByText(/现在不会真实收发/)).toHaveTextContent('请部署维护人');
    expect(screen.queryByText(/怎样确认飞书本人真的能收发/)).toBeNull();
  });

  it('只在点刷新时调用父级检测；错误不泄露诊断信息，可重试', async () => {
    const refresh = vi.fn().mockRejectedValueOnce(new Error('do-not-show')).mockResolvedValue(undefined);
    const { container } = render(<FeishuSetupGuide step={fixture()} onRefresh={refresh} />);
    expect(refresh).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: /再查一次连接/ });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时没读到状态');
    expect(container).not.toHaveTextContent('do-not-show');
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('不为其它平台生成飞书权限入口', () => {
    const { container } = render(<FeishuSetupGuide step={fixture({ id: 'mail' })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
