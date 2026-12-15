import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { OnboardingStep } from '../../services/api';
import { PlatformSetupGuide } from './PlatformSetupGuide';

function step(id: OnboardingStep['id'], patch: Partial<OnboardingStep> = {}): OnboardingStep {
  return {
    id, label: { dingtalk: '钉钉', mail: '邮箱', feishu: '飞书', wechat: '微信' }[id],
    state: 'needs_user_auth', summary: '', hints: [], actions: [], ...patch,
  };
}

describe('平台开通指引：本人连接、恢复和权限边界', () => {
  it('远程用户按官方设备码步骤操作，组织未开通时有申请路径，重试由使用方提供', async () => {
    const onRefresh = vi.fn().mockRejectedValueOnce(new Error('private diagnostic')).mockResolvedValue(undefined);
    render(<PlatformSetupGuide step={step('dingtalk')} isolated dwsAvailable onRefresh={onRefresh} />);
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
    expect(screen.getByText(/选对组织后确认授权/)).toHaveTextContent('立即申请');
    expect(screen.getByText(/回到 LinkHub 等待自动检测/)).toHaveTextContent('重新获取授权码');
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
    expect(screen.getByText(/不需要给自己的电脑装程序/)).toBeVisible();
    expect(screen.queryByText(/生成钉钉授权码|进阶设置与排查/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<PlatformSetupGuide step={entry} isolated={false} dwsAvailable={false} />);
    expect(screen.getByText(/进阶设置与排查/)).toBeVisible();
    expect(screen.getByRole('link', { name: /钉钉官方安装/ })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each(['feishu', 'wechat'] as const)('隔离模式不展示未开放的 %s', (id) => {
    const { container } = render(<PlatformSetupGuide step={step(id)} isolated dwsAvailable />);
    expect(container).toBeEmptyDOMElement();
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
    expect(screen.getByText(/授权后只能发送/)).toBeVisible();
    expect(screen.getByText(/生成钉钉授权码/)).toBeVisible();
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
    expect(screen.getByText(/左侧「账号与安全」→「安全设置」/)).toHaveTextContent('IMAP/SMTP');
    expect(screen.getByText(/已开不用关/)).toHaveTextContent('生成授权码');
    expect(screen.getByText(/收信和发信都通过后/)).toHaveTextContent('保存账号');
    expect(screen.getByRole('link', { name: /开通图解/ })).toHaveAttribute('href', 'https://help.mail.qq.com/detail/106/985');
    rerender(<PlatformSetupGuide step={step('mail', { detail: { unverifiedCount: 1 } })} isolated dwsAvailable />);
    expect(screen.getByText(/已保存 · 在邮箱旁点「测试验证」/)).toBeVisible();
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
