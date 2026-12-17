import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { OnboardingStep } from '../../services/api';
import { services } from '../../store';
import { PlatformSetupGuide } from './PlatformSetupGuide';

function step(id: OnboardingStep['id'], patch: Partial<OnboardingStep> = {}): OnboardingStep {
  return {
    id, label: { dingtalk: '钉钉', mail: '邮箱', feishu: '飞书', wechat: '微信' }[id],
    state: 'needs_user_auth', summary: '', hints: [], actions: [], ...patch,
  };
}

describe('平台开通指引：本人连接、恢复和权限边界', () => {
  it('远程用户按简化步骤用手机钉钉授权，组织未开通时告知管理员开通，重试由使用方提供', async () => {
    const onRefresh = vi.fn().mockRejectedValueOnce(new Error('private diagnostic')).mockResolvedValue(undefined);
    render(<PlatformSetupGuide step={step('dingtalk')} isolated dwsAvailable onRefresh={onRefresh} />);
    expect(screen.getByText('用授权码连接钉钉')).toBeVisible();
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
    expect(screen.getByText(/点「打开授权页」，核对授权码/)).toBeVisible();
    expect(screen.getByText(/回到这里查看连接状态/)).toHaveTextContent('授权码过期就重新获取');
    expect(screen.getByText('提示没有权限？')).toBeVisible();
    expect(screen.getByText(/请钉钉管理员/)).toHaveTextContent('CLI 访问管理');
    expect(screen.queryByText(/机器人|用浏览器登录|dws.exe|本机工具/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /再查一次连接/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时没读到状态');
    expect(screen.queryByText('private diagnostic')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /再查一次连接/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('远程缺工具请维护人处理，不提供本机安装步骤；本机可以看官方安装说明', () => {
    const entry = step('dingtalk', { state: 'needs_admin' });
    const { rerender } = render(<PlatformSetupGuide step={entry} isolated dwsAvailable={false} />);
    expect(screen.getByText('请管理员开通钉钉登录')).toBeVisible();
    expect(screen.getByText(/你的电脑不用安装/)).toBeVisible();
    expect(screen.getByText(/请管理员在服务器上安装/)).toHaveTextContent('钉钉的官方登录工具');
    expect(screen.queryByText(/生成钉钉授权码|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable={false} />);
    expect(screen.getByText(/进阶设置与排查/)).toBeVisible();
    expect(screen.getByRole('link', { name: /钉钉官方安装/ })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('隔离模式不展示未开放的 wechat', () => {
    const { container } = render(<PlatformSetupGuide step={step('wechat')} isolated dwsAvailable />);
    expect(container).toBeEmptyDOMElement();
  });

  it('隔离模式飞书：未配置先填公司应用凭据，未授权三步连接，就绪后显示已连接', () => {
    const redirectUri = 'http://127.0.0.1:3001/api/feishu/oauth/callback';
    const { rerender } = render(
      <PlatformSetupGuide step={step('feishu', { detail: { configured: false, redirectUri } })} isolated dwsAvailable />,
    );
    expect(screen.getByText('请飞书管理员填写以下两项')).toBeVisible();
    expect(screen.getByText(/在飞书自建应用的/)).toHaveTextContent('App ID 和 App Secret');
    expect(screen.getByPlaceholderText('App ID')).toBeVisible();
    expect(screen.getByPlaceholderText('App Secret')).toBeVisible();
    expect(screen.getByText(/请管理员在飞书「安全设置 → 重定向 URL」中添加此地址/)).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeInTheDocument();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: '修改应用信息' })).toBeNull();

    rerender(<PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />);
    expect(screen.getByText('登录飞书并确认')).toBeVisible();
    expect(screen.getByText(/点「连接飞书」/)).toBeVisible();
    expect(screen.getByText(/登录飞书，核对组织和账号后点「同意」/)).toBeVisible();
    expect(screen.getByText(/回到这里，确认飞书显示「已连接」/)).toBeVisible();
    expect(screen.getByText('飞书报「重定向 URL 有误」怎么办？')).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '修改应用信息' })).toBeVisible();

    rerender(<PlatformSetupGuide step={step('feishu', { state: 'ready', detail: { configured: true } })} isolated dwsAvailable />);
    expect(screen.getByText('飞书已连接')).toBeVisible();
    expect(screen.getByText(/去收件箱查看飞书消息/)).toHaveTextContent('重新授权飞书');
    expect(screen.getByRole('button', { name: '修改应用信息' })).toBeVisible();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
  });

  it('隔离模式飞书应用凭据：未配置可填表保存，已配置可改并预填 App ID、App Secret 必填重填', async () => {
    const redirectUri = 'http://127.0.0.1:3001/api/feishu/oauth/callback';
    const status = vi.fn(async () => ({ configured: true, appId: 'cli_existing', hasSecret: true, redirectUri }));
    const save = vi.fn(async () => ({ configured: true, appId: 'cli_new', hasSecret: true, redirectUri }));
    const api = services.api;
    const before = { status: api.feishuAppStatus, save: api.feishuAppSave };
    api.feishuAppStatus = status;
    api.feishuAppSave = save;
    try {
      const first = render(
        <PlatformSetupGuide step={step('feishu', { detail: { configured: false, redirectUri } })} isolated dwsAvailable />,
      );
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App ID。');
      fireEvent.change(screen.getByPlaceholderText('App ID'), { target: { value: 'cli_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App Secret。');
      fireEvent.change(screen.getByPlaceholderText('App Secret'), { target: { value: 'sec_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ appId: 'cli_new', appSecret: 'sec_new' }));
      first.unmount();

      render(
        <PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />,
      );
      fireEvent.click(screen.getByRole('button', { name: '修改应用信息' }));
      await waitFor(() => expect(screen.getByPlaceholderText('App ID')).toHaveValue('cli_existing'));
      expect(status).toHaveBeenCalledTimes(1);
      // App Secret 不回显，留空保存被拦下，必须重新填写。
      expect(screen.getByPlaceholderText('App Secret')).toHaveValue('');
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写 App Secret。');
      expect(save).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByPlaceholderText('App Secret'), { target: { value: 'sec_rotated' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ appId: 'cli_existing', appSecret: 'sec_rotated' }));
    } finally {
      api.feishuAppStatus = before.status;
      api.feishuAppSave = before.save;
    }
  });

  it.each(['dingtalk', 'feishu'] as const)('已授权但本人收发不可用的 %s 只给修复提示，不要求重新登录', (id) => {
    const entry = step(id, { state: 'needs_admin', summary: '本人已授权，接收未启用',
      hints: ['请管理员开启接收'], detail: { personalBlocked: true } });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByText('联系管理员开通收发')).toBeVisible();
    expect(screen.getByText(/请管理员检查你的/)).toBeVisible();
    expect(screen.queryByText(/登录钉钉|本人授权|填写飞书/)).toBeNull();
  });

  it('检测中不把未知状态当成缺工具；接收已禁用时在授权前告知', () => {
    const checking = step('dingtalk', { state: 'error', hints: ['稍后重查服务器状态'] });
    const { rerender } = render(<PlatformSetupGuide step={checking} isolated dwsAvailable={false} />);
    expect(screen.getByText(/点「刷新状态」。如果仍然失败/)).toBeVisible();
    expect(screen.queryByText(/登录工具|生成钉钉授权码/)).toBeNull();
    const limited = step('dingtalk', { detail: { receiveEnabled: false } });
    rerender(<PlatformSetupGuide step={limited} isolated dwsAvailable />);
    // 隔离档保持简化三步；接收关闭的告知由卡片摘要/后端提示承担，不在这里重复。
    expect(screen.getByText('用授权码连接钉钉')).toBeVisible();
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
    expect(screen.queryByText(/授权后只能发送/)).toBeNull();
    rerender(<PlatformSetupGuide step={limited} isolated={false} dwsAvailable />);
    expect(screen.getByText(/授权后只能发送/)).toBeVisible();
  });

  it('只读成员不展示应用凭据或发起授权的步骤', () => {
    const entry = step('feishu', { state: 'needs_admin', detail: { readOnly: true }, hints: ['请机主完成设置'] });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByText('请机主设置')).toBeVisible();
    expect(screen.queryByText(/App Secret|填写飞书应用凭据|连接飞书本人账号/)).toBeNull();
  });

  it('邮箱已被平台禁用时仅解释原因，不虚构添加入口', () => {
    const entry = step('mail', { state: 'needs_admin', summary: '服务器尚未启用真实邮箱收发',
      hints: ['请管理员检查邮箱开关'] });
    render(<PlatformSetupGuide step={entry} isolated dwsAvailable />);
    expect(screen.getByText('请管理员开启邮箱连接')).toBeVisible();
    expect(screen.queryByText(/添加邮箱账号|测试连接/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('邮箱首次说明服务与授权码，已有未验证账号先测试验证，就绪后用新邮件核对', () => {
    const { rerender } = render(<PlatformSetupGuide step={step('mail')} isolated dwsAvailable />);
    expect(screen.getByText('三步连上你的邮箱')).toBeVisible();
    expect(screen.getByText(/点「添加邮箱账号」/)).toBeVisible();
    expect(screen.getByText(/打开邮箱网页版/)).toHaveTextContent('生成授权码');
    expect(screen.getByText(/回来填邮箱地址和授权码/)).toHaveTextContent('测试连接');
    expect(screen.getByRole('link', { name: /QQ 邮箱授权码怎么找/ })).toHaveAttribute('href', 'https://help.mail.qq.com/detail/106/985');
    expect(screen.getByRole('link', { name: /网易邮箱授权码怎么找/ }).getAttribute('href')).toContain('help.mail.126.com');
    // 首屏只给操作顺序，服务商路径由选中邮箱后的表单展示。
    rerender(<PlatformSetupGuide step={step('mail')} isolated={false} dwsAvailable />);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText(/POP3|SMTP|IMAP/)).toBeNull();
    expect(screen.getByText(/点「测试连接」/)).toHaveTextContent('保存账号');
    expect(screen.getByRole('link', { name: /QQ 邮箱授权码怎么找/ })).toHaveAttribute('href', 'https://help.mail.qq.com/detail/106/985');
    rerender(<PlatformSetupGuide step={step('mail', { detail: { unverifiedCount: 1 } })} isolated dwsAvailable />);
    expect(screen.getByText('验证已添加的邮箱')).toBeVisible();
    expect(screen.getByText(/找出下方标有「未验证」/)).toHaveTextContent('验证邮箱');
    expect(screen.getByText(/验证只检查连接/)).toHaveTextContent('不会发邮件');
    rerender(<PlatformSetupGuide step={step('mail', { state: 'ready' })} isolated dwsAvailable />);
    expect(screen.getByText(/之前的邮件不会导入/)).toBeVisible();
    expect(screen.queryByText(/验证邮箱|测试连接/)).toBeNull();
  });

  it('飞书的外链在管理员步骤内，个人不用找开发者后台', () => {
    const entry = step('feishu', { state: 'needs_admin' });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByRole('link', { name: /打开飞书开发者后台/ })).not.toBeVisible();
    fireEvent.click(screen.getByText(/管理员：权限/));
    expect(screen.getByRole('link', { name: /打开飞书开发者后台/ })).toHaveAttribute('href', 'https://open.feishu.cn/app');
    expect(screen.queryByText(/机器人事件/)).toBeNull();
  });

  it('邮箱授权已通过但首轮未完成，不继续要求登录或误称已经收信', () => {
    const mail = step('mail', { state: 'needs_user_auth', detail: {
      accounts: [{ key: 'test', canSend: true, canReceive: false, receiveState: 'pending' }],
    } });
    render(<PlatformSetupGuide step={mail} isolated dwsAvailable={false} />);
    expect(screen.getByText(/正在检查收信/)).toBeVisible();
    expect(screen.getByText(/不用重新登录/)).toBeVisible();
    expect(screen.queryByText(/邮箱已就绪/)).toBeNull();
  });

  it('微信走 Windows 当前可见聊天与手动粘贴，不索取开发者授权', () => {
    const { rerender } = render(<PlatformSetupGuide step={step('wechat')} isolated={false} dwsAvailable={false} />);
    expect(screen.getByText(/Windows 电脑/)).toBeVisible();
    expect(screen.getByText(/回来点「连接微信」/)).toBeVisible();
    expect(screen.getByRole('link', { name: /Windows 微信官方下载页/ })).toHaveAttribute('href', 'https://pc.weixin.qq.com/');
    expect(screen.queryByText(/读取当前窗口/)).toBeNull();
    rerender(<PlatformSetupGuide step={step('wechat', { state: 'ready', detail: { bridge: { receiveMode: 'pull' } } })} isolated={false} dwsAvailable={false} />);
    expect(screen.getByText(/读取当前窗口/)).toHaveTextContent('导入微信聊天');
    expect(screen.getByText(/只能读取屏幕上可见的消息/)).toBeVisible();
    expect(screen.getByText(/手动粘贴/)).toBeVisible();
  });
});
