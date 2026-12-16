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
    expect(screen.getByText('三步连上你的钉钉')).toBeVisible();
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
    expect(screen.getByText(/用手机钉钉打开弹窗里的授权页/)).toBeVisible();
    expect(screen.getByText(/回到这个页面等它自动变成「已连接」/)).toHaveTextContent('不用再点别的');
    expect(screen.getByText('提示没有权限？')).toBeVisible();
    expect(screen.getByText(/把这句话发给管理员/)).toHaveTextContent('CLI 访问管理');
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
    expect(screen.getByText('这台服务器还没准备好钉钉登录')).toBeVisible();
    expect(screen.getByText(/你自己的电脑不用装任何东西/)).toBeVisible();
    expect(screen.getByText(/告诉维护这个网站的人/)).toHaveTextContent('钉钉的官方登录工具');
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
    expect(screen.getByText('先填你们公司飞书应用的凭据')).toBeVisible();
    expect(screen.getByText(/找公司的飞书管理员/)).toHaveTextContent('App ID 和 App Secret');
    expect(screen.getByPlaceholderText('App ID')).toBeVisible();
    expect(screen.getByPlaceholderText('App Secret')).toBeVisible();
    expect(screen.getByText(/管理员还要在飞书应用后台把「重定向 URL」填成这个地址/)).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeInTheDocument();
    expect(screen.queryByText(/机器人|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: '修改应用凭据' })).toBeNull();

    rerender(<PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />);
    expect(screen.getByText('三步连上你的飞书')).toBeVisible();
    expect(screen.getByText(/点「连接飞书本人账号」，会打开飞书授权页/)).toBeVisible();
    expect(screen.getByText(/用你的飞书账号登录，点「同意」/)).toBeVisible();
    expect(screen.getByText(/回到这个页面等它自动变成「已连接」/)).toBeVisible();
    expect(screen.getByText('飞书报「重定向 URL 有误」怎么办？')).toBeVisible();
    expect(screen.getByText(redirectUri)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '修改应用凭据' })).toBeVisible();

    rerender(<PlatformSetupGuide step={step('feishu', { state: 'ready', detail: { configured: true } })} isolated dwsAvailable />);
    expect(screen.getByText('飞书已连接')).toBeVisible();
    expect(screen.getByText(/去收件箱查看飞书消息/)).toHaveTextContent('重新授权飞书本人账号');
    expect(screen.getByRole('button', { name: '修改应用凭据' })).toBeVisible();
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
      expect(screen.getByRole('alert')).toHaveTextContent('App ID 要填。');
      fireEvent.change(screen.getByPlaceholderText('App ID'), { target: { value: 'cli_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('App Secret 要填。');
      fireEvent.change(screen.getByPlaceholderText('App Secret'), { target: { value: 'sec_new' } });
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ appId: 'cli_new', appSecret: 'sec_new' }));
      first.unmount();

      render(
        <PlatformSetupGuide step={step('feishu', { detail: { configured: true, redirectUri } })} isolated dwsAvailable />,
      );
      fireEvent.click(screen.getByRole('button', { name: '修改应用凭据' }));
      await waitFor(() => expect(screen.getByPlaceholderText('App ID')).toHaveValue('cli_existing'));
      expect(status).toHaveBeenCalledTimes(1);
      // App Secret 不回显，留空保存被拦下，必须重新填写。
      expect(screen.getByPlaceholderText('App Secret')).toHaveValue('');
      fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
      expect(screen.getByRole('alert')).toHaveTextContent('App Secret 要填。');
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
    expect(screen.getByText('接下来怎么办')).toBeVisible();
    expect(screen.getByText('请管理员开启接收')).toBeVisible();
    expect(screen.queryByText(/登录钉钉|本人授权|填写飞书/)).toBeNull();
  });

  it('检测中不把未知状态当成缺工具；接收已禁用时在授权前告知', () => {
    const checking = step('dingtalk', { state: 'error', hints: ['稍后重查服务器状态'] });
    const { rerender } = render(<PlatformSetupGuide step={checking} isolated dwsAvailable={false} />);
    expect(screen.getByText('稍后重查服务器状态')).toBeVisible();
    expect(screen.queryByText(/登录工具|生成钉钉授权码/)).toBeNull();
    const limited = step('dingtalk', { detail: { receiveEnabled: false } });
    rerender(<PlatformSetupGuide step={limited} isolated dwsAvailable />);
    // 隔离档保持简化三步；接收关闭的告知由卡片摘要/后端提示承担，不在这里重复。
    expect(screen.getByText('三步连上你的钉钉')).toBeVisible();
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
    expect(screen.queryByText(/授权后只能发送/)).toBeNull();
    rerender(<PlatformSetupGuide step={limited} isolated={false} dwsAvailable />);
    expect(screen.getByText(/授权后只能发送/)).toBeVisible();
  });

  it('只读成员不展示应用凭据或发起授权的步骤', () => {
    const entry = step('feishu', { state: 'needs_admin', detail: { readOnly: true }, hints: ['请机主完成设置'] });
    render(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable />);
    expect(screen.getByText('请机主完成设置')).toBeVisible();
    expect(screen.queryByText(/App Secret|填写飞书应用凭据|连接飞书本人账号/)).toBeNull();
  });

  it('邮箱已被平台禁用时仅解释原因，不虚构添加入口', () => {
    const entry = step('mail', { state: 'needs_admin', summary: '服务器尚未启用真实邮箱收发',
      hints: ['请管理员检查邮箱开关'] });
    render(<PlatformSetupGuide step={entry} isolated dwsAvailable />);
    expect(screen.getByText('请管理员检查邮箱开关')).toBeVisible();
    expect(screen.queryByText(/添加邮箱账号|测试连接/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('邮箱首次说明服务与授权码，已有未验证账号先测试验证，就绪后用新邮件核对', () => {
    const { rerender } = render(<PlatformSetupGuide step={step('mail')} isolated dwsAvailable />);
    expect(screen.getByText('三步连上你的邮箱')).toBeVisible();
    expect(screen.getByText(/点「添加邮箱账号」/)).toBeVisible();
    expect(screen.getByText(/打开「收发信服务」/)).toHaveTextContent('生成授权码');
    expect(screen.getByText(/把那串码粘贴回来/)).toHaveTextContent('测试连接');
    expect(screen.getByRole('link', { name: /QQ 邮箱开通图解/ })).toHaveAttribute('href', 'https://help.mail.qq.com/detail/106/985');
    expect(screen.getByRole('link', { name: /网易邮箱开通图解/ }).getAttribute('href')).toContain('help.mail.126.com');
    // 本机档仍保留 QQ/网易的详细设置路径说明。
    rerender(<PlatformSetupGuide step={step('mail')} isolated={false} dwsAvailable />);
    expect(screen.getByText(/「账号与安全」→「安全设置」/)).toHaveTextContent('POP3/IMAP/SMTP');
    expect(screen.getByText(/已开不用关/)).toHaveTextContent('生成授权码');
    expect(screen.getByText(/收信和发信都通过后/)).toHaveTextContent('保存账号');
    expect(screen.getByRole('link', { name: /开通图解/ })).toHaveAttribute('href', 'https://help.mail.qq.com/detail/106/985');
    rerender(<PlatformSetupGuide step={step('mail', { detail: { unverifiedCount: 1 } })} isolated dwsAvailable />);
    expect(screen.getByText('还差一步：验证邮箱')).toBeVisible();
    expect(screen.getByText(/在邮箱旁边点「测试验证」/)).toHaveTextContent('通过后才会开始收信');
    expect(screen.getByText(/验证只是登录检查/)).toHaveTextContent('不会发邮件');
    rerender(<PlatformSetupGuide step={step('mail', { state: 'ready' })} isolated dwsAvailable />);
    expect(screen.getByText(/之前的邮件不会补入/)).toBeVisible();
    expect(screen.queryByText(/测试验证|测试连接/)).toBeNull();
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
    expect(screen.getByText(/等待首次收件检查/)).toBeVisible();
    expect(screen.getByText(/不用重新登录/)).toBeVisible();
    expect(screen.queryByText(/邮箱已就绪/)).toBeNull();
  });

  it('微信走 Windows 当前可见聊天与手动粘贴，不索取开发者授权', () => {
    render(<PlatformSetupGuide step={step('wechat')} isolated={false} dwsAvailable={false} />);
    expect(screen.getByText(/Windows 电脑/)).toBeVisible();
    expect(screen.getByText(/读取当前窗口/)).toHaveTextContent('只提取当前可见内容');
    expect(screen.getByText(/手动粘贴/)).toBeVisible();
    expect(screen.getByRole('link', { name: /Windows 微信官方下载页/ })).toHaveAttribute('href', 'https://pc.weixin.qq.com/');
  });
});
