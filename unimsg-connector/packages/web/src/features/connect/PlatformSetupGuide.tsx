/** 与连接卡片共用真实状态和操作。链接绝不携带用户输入、授权码或凭据。 */
import { useState, type ReactNode } from 'react';
import { Button, Input, Typography } from 'antd';
import { ExportOutlined, ReloadOutlined } from '@ant-design/icons';
import type { OnboardingStep } from '../../services/api';
import { services } from '../../store';
import { FeishuSetupGuide } from './FeishuSetupGuide';
import { NETEASE_MAIL_AUTH_GUIDE, QQ_MAIL_AUTH_GUIDE } from './mailProviders';

interface GuideProps {
  step: OnboardingStep;
  isolated: boolean;
  dwsAvailable: boolean;
  canCheckFeishu?: boolean;
  onRefresh?: () => void | Promise<void>;
}

interface Guide {
  title: string;
  steps: string[];
  help?: ReactNode;
}

function HelpLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer">{children} <ExportOutlined /></a>;
}

export interface MailReceiveView {
  key: string;
  canSend?: boolean;
  canReceive?: boolean;
  receiveState?: 'not_linked' | 'disabled' | 'pending' | 'ready' | 'failed';
  receiveHint?: string;
}

export function mailReceiveViews(step?: OnboardingStep): MailReceiveView[] {
  const accounts = step?.detail?.accounts;
  return Array.isArray(accounts) ? accounts.filter((row): row is MailReceiveView =>
    Boolean(row && typeof row === 'object' && typeof row.key === 'string')) : [];
}

function mailGuide(step: OnboardingStep): Guide {
  const mailboxes = mailReceiveViews(step);
  const unverified = Number(step.detail?.unverifiedCount) > 0;
  if (mailboxes.some((a) => a.receiveState === 'failed')) return {
    title: '先检查收信失败的邮箱',
    steps: [
      '点下方「再查一次连接」。其他能收信的邮箱不用改。',
      '仍然失败？按下方邮箱旁的提示检查设置。',
    ],
    help: mailHelp,
  };
  if (step.state === 'needs_admin' || mailboxes.some((a) => a.receiveState === 'disabled')) return {
    title: '请管理员开启邮箱收发',
    steps: ['请管理员检查下方标记异常的邮箱。处理完成后，点「刷新状态」。'],
  };
  if (mailboxes.some((a) => a.receiveState === 'pending')) return {
    title: '正在检查收信，不用重新登录',
    steps: [
      '稍后点「刷新状态」。等邮箱显示「可收信」后，再发一封新邮件试试。',
      '只接收连接后的新邮件，之前的邮件不会导入。',
    ],
  };
  if (step.state === 'mock') return {
    title: '演示模式不会收发真实邮件',
    steps: ['请管理员开启邮箱收发，再点「刷新状态」。'],
  };
  if (unverified) return {
    title: '验证已添加的邮箱',
    steps: [
      '找出下方标有「未验证」的邮箱，点旁边的「验证邮箱」。没有按钮时，请联系管理员。',
      '验证只检查连接，不会发邮件。验证通过后再检查收信状态。',
    ],
  };
  if (step.state === 'ready') return {
    title: '用一封新邮件试试',
    steps: ['用另一个邮箱发一封邮件到下方地址，再到「收件箱」查看。之前的邮件不会导入。'],
  };
  return {
    title: '三步连上你的邮箱',
    steps: [
      '点「添加邮箱账号」，选择你用的邮箱。',
      '按提示打开邮箱网页版，生成授权码。不要填邮箱登录密码。',
      '回来填邮箱地址和授权码，点「测试连接」。通过后点「保存账号」。',
    ],
    help: mailHelp,
  };
}

const mailHelp = <>
  <HelpLink href={QQ_MAIL_AUTH_GUIDE}>QQ 邮箱授权码怎么找</HelpLink>
  {' · '}<HelpLink href={NETEASE_MAIL_AUTH_GUIDE}>网易邮箱授权码怎么找</HelpLink>
</>;

function dingGuide(step: OnboardingStep, isolated: boolean, available: boolean): Guide {
  if (step.state === 'ready') return {
    title: '试着给同事发一条消息',
    steps: ['点「新建发送」，选钉钉和联系人。请对方回复，再到「收件箱」查看。'],
  };
  if (!available || step.state === 'needs_install') return {
    title: isolated ? '请管理员开通钉钉登录' : '先安装钉钉登录工具',
    steps: isolated ? [
      '请管理员在服务器上安装钉钉的官方登录工具。你的电脑不用安装。',
      '管理员处理后，点「再查一次连接」。',
    ] : [
      '在运行 LinkHub 的电脑上，按下方官方说明安装登录工具。',
      '重新打开 LinkHub，点「刷新状态」。需要帮助时，展开「进阶设置与排查」。',
    ],
    help: !isolated && <HelpLink href="https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md">钉钉官方安装说明</HelpLink>,
  };
  if (!isolated && step.actions.some((a) => a.id === 'dingtalk-enable-personal-only')) return {
    title: '已登录，不用再扫码',
    steps: ['点「启用我的钉钉账号」，再点「刷新状态」。'],
  };
  if (isolated) return {
    title: '用授权码连接钉钉',
    steps: [
      '点「登录钉钉」，再点「生成钉钉授权码」。',
      '点「打开授权页」，核对授权码，选择组织并确认。',
      '回到这里查看连接状态。授权码过期就重新获取。',
    ],
    help: <details>
      <summary>提示没有权限？</summary>
      <p>请钉钉管理员在「CLI 访问管理」里允许你所在的组织使用，再重新登录。</p>
    </details>,
  };
  return {
    title: '用手机钉钉扫码登录',
    steps: [
      ...(step.detail?.receiveEnabled === false
        ? ['授权后只能发送消息。如需收消息，请联系管理员。'] : []),
      '点下方的登录按钮，选「用浏览器登录」。',
      '用手机钉钉扫码，选对组织并确认。回到这里查看连接状态。',
    ],
    help: <details>
      <summary>打不开登录页，或提示没有权限？</summary>
      <p>如果 LinkHub 在另一台电脑上运行，选「使用授权码登录」。</p>
      <p>组织未开通时点「立即申请」。请管理员在「CLI 访问管理」中开通，再重新登录。不要转发授权码。</p>
      <HelpLink href="https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md">钉钉官方授权说明</HelpLink>
    </details>,
  };
}

function IsolatedFeishuAppForm({ redirectUri, initialAppId = '', edit = false }: {
  redirectUri?: string;
  initialAppId?: string;
  edit?: boolean;
}) {
  const [appId, setAppId] = useState(initialAppId);
  const [appSecret, setAppSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    if (!appId.trim()) { setErr('请填写 App ID。'); return; }
    if (!appSecret.trim()) { setErr('请填写 App Secret。'); return; }
    setBusy(true); setErr('');
    try {
      await services.api.feishuAppSave?.({ appId: appId.trim(), appSecret: appSecret.trim() });
      window.location.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败，请稍后再试');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ marginTop: 8, maxWidth: 420 }}>
      {edit && <div style={{ fontSize: 12, color: '#8c8c8c', marginBottom: 6 }}>请重新填写 App Secret。已保存的密钥不会显示。</div>}
      <Input placeholder="App ID" value={appId} onChange={(e) => setAppId(e.target.value)} style={{ marginBottom: 6 }} />
      <Input.Password placeholder="App Secret" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} style={{ marginBottom: 6 }} />
      <Button type="primary" size="small" loading={busy} onClick={() => void save()}>保存</Button>
      {redirectUri && (
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.6 }}>
          请管理员在飞书「安全设置 → 重定向 URL」中添加此地址。
          <div style={{ wordBreak: 'break-all' }}>
            <Typography.Text code copyable={{ text: redirectUri }}>{redirectUri}</Typography.Text>
          </div>
        </div>
      )}
      {err && <div role="alert" style={{ marginTop: 6, color: '#d4380d' }}>{err}</div>}
    </div>
  );
}

/** 已配置后仍可改：点开时读取当前 App ID 预填，App Secret 必须重新填写。 */
function IsolatedFeishuAppEditor({ redirectUri }: { redirectUri?: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [appId, setAppId] = useState('');
  const [loadError, setLoadError] = useState('');
  const startEdit = async () => {
    setOpen(true);
    setLoadError('');
    if (!services.api.feishuAppStatus) return;
    setLoading(true);
    try {
      const current = await services.api.feishuAppStatus();
      setAppId(current.appId ?? '');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '读取当前 App ID 失败，请直接填写。');
    } finally {
      setLoading(false);
    }
  };
  if (!open) {
    return (
      <div style={{ marginTop: 8 }}>
        <Button size="small" onClick={() => void startEdit()}>修改应用信息</Button>
      </div>
    );
  }
  return (
    <div style={{ marginTop: 8 }}>
      {loading
        ? <span>正在读取当前 App ID…</span>
        : <IsolatedFeishuAppForm redirectUri={redirectUri} initialAppId={appId} edit />}
      {loadError && <div role="alert" style={{ marginTop: 6, color: '#d4380d' }}>{loadError}</div>}
    </div>
  );
}

function feishuIsolatedGuide(step: OnboardingStep): Guide {
  if (step.state === 'ready') return {
    title: '飞书已连接',
    steps: ['去收件箱查看飞书消息。要换账号，点「重新授权飞书」。'],
  };
  if (step.detail?.configured === false) return {
    title: '请飞书管理员填写以下两项',
    steps: [
      '在飞书自建应用的「凭证与基础信息」中找到 App ID 和 App Secret。',
      '分别填到下方，点「保存」。请勿在聊天中发送密钥。',
      '回到这里点「连接飞书」，登录后点「同意」。',
    ],
  };
  const redirectUri = typeof step.detail?.redirectUri === 'string' ? step.detail.redirectUri : '';
  return {
    title: '登录飞书并确认',
    steps: [
      '点「连接飞书」。',
      '登录飞书，核对组织和账号后点「同意」。',
      '回到这里，确认飞书显示「已连接」。',
    ],
    help: redirectUri ? (
      <details>
        <summary>飞书报「重定向 URL 有误」怎么办？</summary>
        <p>复制下方地址，请飞书管理员把它添加到「安全设置 → 重定向 URL」。保存后再连接飞书。</p>
        <Typography.Text code copyable={{ text: redirectUri }} style={{ wordBreak: 'break-all' }}>{redirectUri}</Typography.Text>
      </details>
    ) : undefined,
  };
}

function wechatGuide(step: OnboardingStep): Guide {
  if (step.state !== 'ready') return {
    title: '先登录电脑版微信',
    steps: [
      '在这台 Windows 电脑上打开微信，用手机扫码确认。没安装就点下方下载链接。',
      '看到聊天列表后，保持微信打开，回来点「连接微信」。',
    ],
    help: <HelpLink href="https://pc.weixin.qq.com/">打开 Windows 微信官方下载页</HelpLink>,
  };
  const bridge = step.detail?.bridge as { receiveMode?: string } | undefined;
  if (bridge?.receiveMode !== 'pull') return {
    title: '去「收件箱」查看新消息',
    steps: ['保持电脑版微信打开。发送前，请核对微信窗口里的聊天名称。'],
  };
  return {
    title: '把当前聊天导入收件箱',
    steps: [
      '在微信中打开要导入的聊天，放大窗口。只能读取屏幕上可见的消息。',
      '在「收件箱」点「导入微信聊天」→「读取当前窗口」。',
      '填聊天名称，选单聊或群聊，点「导入消息」。没读到就复制聊天记录，选「手动粘贴」。',
    ],
  };
}

function blockedGuide(step: OnboardingStep, isolated: boolean): Guide | undefined {
  if (step.detail?.readOnly === true) {
    return { title: '请机主设置', steps: ['连接完成后，点「刷新状态」。'] };
  }
  if (step.detail?.personalBlocked === true) {
    if (step.actions.some((a) => a.id === 'dingtalk-enable-personal-only')) return {
      title: '启用已登录的账号',
      steps: ['点「启用我的钉钉账号」。如果无法修改，请联系管理员。'],
    };
    if (step.actions.some((a) => a.id === 'feishu-oauth')) return {
      title: '请管理员检查飞书收信权限',
      steps: ['管理员开通权限并发布后，点「重新授权飞书」。'],
    };
    if (step.state === 'error') return {
      title: '先刷新，不用再登录',
      steps: ['点页面上方的「刷新状态」。仍收不到消息，请管理员检查' + step.label + '的收信设置。'],
    };
    return {
      title: '联系管理员开通收发',
      steps: ['请管理员检查你的' + step.label + '账号能否收发消息。处理后点「刷新状态」。'],
    };
  }
  if (!isolated) return;
  if (step.state === 'error') return {
    title: '稍后再试',
    steps: ['点「刷新状态」。如果仍然失败，请联系管理员。'],
  };
  if (step.state === 'needs_admin') {
    if (step.id === 'dingtalk') return dingGuide(step, true, false);
    return { title: '请管理员开启' + step.label + '连接', steps: ['管理员处理后，点「刷新状态」。'] };
  }
}

export function PlatformSetupGuide({ step, isolated, dwsAvailable, onRefresh, canCheckFeishu }: GuideProps) {
  const [busy, setBusy] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  if (isolated && step.id !== 'dingtalk' && step.id !== 'mail' && step.id !== 'feishu') return null;
  const blocked = blockedGuide(step, isolated);
  if (!blocked && step.id === 'feishu' && !isolated) {
    return <FeishuSetupGuide step={step} onRefresh={onRefresh} canCheck={canCheckFeishu} />;
  }
  const guide = blocked ?? (
    step.id === 'mail' ? mailGuide(step)
      : step.id === 'dingtalk' ? dingGuide(step, isolated, dwsAvailable)
      : step.id === 'feishu' ? feishuIsolatedGuide(step)
      : wechatGuide(step)
  );
  async function refresh() {
    if (!onRefresh || busy) return;
    setBusy(true);
    setRefreshFailed(false);
    try { await onRefresh(); }
    catch { setRefreshFailed(true); }
    finally { setBusy(false); }
  }
  const isolatedFeishuRedirectUri = isolated && step.id === 'feishu' && typeof step.detail?.redirectUri === 'string'
    ? step.detail.redirectUri : undefined;
  return <section className="connect-card__instruction" style={{ overflowWrap: 'anywhere' }} aria-label={step.label + '开通步骤'}>
    <strong>{guide.title}</strong>
    <ol className="connect-card__steps" style={{ marginBlock: 8 }}
      data-testid={step.id === 'feishu' ? 'connect-admin-steps-feishu' : undefined}>
      {guide.steps.map((line) => <li key={line}>{line}</li>)}
    </ol>
    {isolated && step.id === 'feishu' && step.state !== 'ready' && step.detail?.configured === false && (
      <IsolatedFeishuAppForm redirectUri={isolatedFeishuRedirectUri} />
    )}
    {isolated && step.id === 'feishu' && step.detail?.configured === true && (
      <IsolatedFeishuAppEditor redirectUri={isolatedFeishuRedirectUri} />
    )}
    {guide.help && <div>{guide.help}</div>}
    {onRefresh && <Button size="small" type="link" loading={busy} icon={<ReloadOutlined />}
      onClick={() => void refresh()}>再查一次连接</Button>}
    {refreshFailed && <span role="alert">暂时没读到状态，请稍后再试。</span>}
  </section>;
}

