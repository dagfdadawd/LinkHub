/** 与连接卡片共用真实状态和操作。链接绝不携带用户输入、授权码或凭据。 */
import { useState, type ReactNode } from 'react';
import { Button, Input, Typography } from 'antd';
import { ExportOutlined, ReloadOutlined } from '@ant-design/icons';
import type { OnboardingStep } from '../../services/api';
import { services } from '../../store';
import { FeishuSetupGuide } from './FeishuSetupGuide';
import { NETEASE_MAIL_AUTH_GUIDE, NETEASE_MAIL_AUTH_PATH, QQ_MAIL_AUTH_GUIDE, QQ_MAIL_AUTH_PATH } from './mailProviders';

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

function mailGuide(step: OnboardingStep, isolated: boolean): Guide {
  // 连接被部署策略禁用的情况已由 blockedGuide 单独处理。
  const unverified = Number(step.detail?.unverifiedCount) > 0;
  const mailboxes = mailReceiveViews(step);
  if (mailboxes.some(({ receiveState }) => receiveState === 'pending')) return {
    title: '授权已通过 · 等待首次收件检查',
    steps: [
      '不用重新登录。LinkHub 会先记下邮箱的当前进度，不会导入历史邮件。',
      '稍等一轮后点「刷新状态」。看到对应邮箱「收信已就绪」，再发一封新邮件验证。',
    ],
  };
  if (!mailboxes.some(({ receiveState }) => receiveState === 'ready') &&
      mailboxes.some(({ receiveState }) => receiveState === 'failed' || receiveState === 'disabled')) return {
    title: '邮箱已授权 · 收信尚未就绪',
    steps: ['查看对应邮箱旁的原因。若服务器关闭了收信，请联系部署维护人；处理后回来点「刷新状态」。'],
  };
  if (step.state === 'ready') return {
    title: '邮箱已就绪，接下来去收件箱',
    steps: [
      '首次连接会先记录当前进度，之前的邮件不会补入。等首次检查完成后，再用一封新邮件验证。',
      unverified ? '另有邮箱尚未验证，在对应账号旁点「测试验证」，通过后才会收信。'
        : '没收到？核对下方的邮箱地址和状态。若授权码失效，请在邮箱服务商处重新生成，再更新该邮箱。',
    ],
  };
  if (step.state === 'mock') return {
    title: '邮箱仍是演示模式',
    steps: [
      isolated ? '请联系部署维护人检查服务器的邮件通道。' : '请按卡片里的模式提示开启真实邮箱；如配置被锁定，请联系部署维护人。',
      '回到「连接账号」核对状态，再测试邮箱。演示成功不代表真实邮件已送达。',
    ],
  };
  if (isolated) {
    if (unverified) return {
      title: '还差一步：验证邮箱',
      steps: [
        '在邮箱旁边点「测试验证」，通过后才会开始收信。',
        '验证只是登录检查，不会发邮件。',
      ],
    };
    return {
      title: '三步连上你的邮箱',
      steps: [
        '点「添加邮箱账号」，选你的邮箱（QQ、163 或其他）。',
        '照页面给的链接登录邮箱网页版，在设置里打开「收发信服务」，点「生成授权码」（网易邮箱叫「授权密码」）。',
        '把那串码粘贴回来，点「测试连接」，通过后保存。',
      ],
      help: <>
        <HelpLink href={QQ_MAIL_AUTH_GUIDE}>QQ 邮箱开通图解</HelpLink>
        {' · '}<HelpLink href={NETEASE_MAIL_AUTH_GUIDE}>网易邮箱开通图解</HelpLink>
      </>,
    };
  }
  return {
    title: unverified ? '已保存 · 在邮箱旁点「测试验证」' : '本人操作 · 准备邮箱授权码',
    steps: [
      ...(unverified ? ['先验证已保存的账号，不用重复添加。测试只会登录，不会发邮件。验证失败再按下面的步骤检查授权码。'] : []),
      '先点「添加邮箱账号」，选择你的服务商。选好后会显示对应的网页版入口、按键名称和设置路径。',
      `QQ：网页右上点「设置」，再点${QQ_MAIL_AUTH_PATH}。`,
      '没开服务先点「开启服务」；已开不用关，直接点「生成授权码」，按 QQ 邮箱提示验证身份。',
      `网易 163／126／yeah：点${NETEASE_MAIL_AUTH_PATH}，开通 IMAP/SMTP；已开通就点「新增授权密码」。`,
      '回到 LinkHub 表单填完整邮箱地址和授权码，不用输入邮箱登录密码。',
      '点「测试连接」，收信和发信都通过后点「保存账号」。首次只接收连接后新到的邮件。',
    ],
    help: <>
      <HelpLink href={QQ_MAIL_AUTH_GUIDE}>QQ 邮箱官方开通图解</HelpLink>
      {' · '}<HelpLink href={NETEASE_MAIL_AUTH_GUIDE}>网易邮箱官方授权码说明</HelpLink>
      {' · '}如果只开了 POP3，仍要打开 IMAP。授权码只填入可信的 LinkHub 表单，不是邮箱密码。
    </>,
  };
}

function dingGuide(step: OnboardingStep, isolated: boolean, available: boolean): Guide {
  if (step.state === 'ready') return {
    title: '钉钉已就绪',
    steps: ['去「新建发送」选钉钉，核对当前发送身份后再选联系人。要换账号，打开「管理钉钉本人账号」。'],
  };
  if (!available || step.state === 'needs_install') return {
    title: isolated ? '这台服务器还没准备好钉钉登录' : '先让 LinkHub 检测到钉钉登录工具',
    steps: isolated ? [
      '你自己的电脑不用装任何东西。',
      '把这句话告诉维护这个网站的人：服务器上需要装钉钉的官方登录工具。装好后回来点「再查一次连接」。',
    ] : [
      '在运行 LinkHub 的电脑上打开下方「进阶设置与排查」，按安装提示准备官方工具 dws。',
      '装好后重新检测，再登录钉钉本人账号。如果你用的是远程服务器，请让部署维护人安装。',
    ],
    help: !isolated && <HelpLink href="https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md">钉钉官方安装与授权说明</HelpLink>,
  };
  if (!isolated && step.actions.some((a) => a.id === 'dingtalk-enable-personal-only')) return {
    title: '本人已授权，但真实收发还没开启',
    steps: ['点「启用本人身份模式」，完成后再检查状态。无需重复扫码。'],
  };
  if (isolated) return {
    title: '三步连上你的钉钉',
    steps: [
      '点「登录钉钉本人账号」，再点「生成钉钉授权码」。',
      '用手机钉钉打开弹窗里的授权页，输入那串授权码，点确认。',
      '回到这个页面等它自动变成「已连接」，不用再点别的。',
    ],
    help: <details>
      <summary>提示没有权限？</summary>
      <p>说明你们公司还没开通这个功能。把这句话发给管理员：请在钉钉开发者后台打开「CLI 访问管理」，允许你的组织使用。</p>
    </details>,
  };
  return {
    title: '本人操作 · 授权自己的钉钉',
    steps: [
      ...(step.detail?.receiveEnabled === false
        ? ['服务器已关闭接收。授权后只能发送，如需接收消息请联系部署维护人。'] : []),
      isolated
        ? '点「登录钉钉本人账号 → 生成钉钉授权码」，点弹窗里的「打开授权页」，核对自动带入的授权码；输入框空白才手动粘贴。'
        : '点下方的本人账号登录，选「用浏览器登录」扫码。远程访问时选「使用设备码登录」，点「打开授权页」，核对授权码，空白才手动粘贴。',
      '选对组织后确认授权。若组织没开通 CLI 访问权限，在官方页点「立即申请」；等管理员批准后，回来重新登录。',
      '回到 LinkHub 等待自动检测。未更新就点「我已登录，刷新状态」；取消后可重试，超时请重新获取授权码。',
    ],
    help: <details>
      <summary>没看到「立即申请」或仍被拒绝？</summary>
      <p>请企业管理员在钉钉开发者平台打开「CLI 访问管理」，确认目标组织允许你使用。不要把授权码转给他人。</p>
      <HelpLink href="https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md">钉钉官方授权与审批说明</HelpLink>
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
    if (!appId.trim()) { setErr('App ID 要填。'); return; }
    if (!appSecret.trim()) { setErr('App Secret 要填。'); return; }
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
      {edit && <div style={{ fontSize: 12, color: '#8c8c8c', marginBottom: 6 }}>为了安全，App Secret 不会显示，请重新填写。</div>}
      <Input placeholder="App ID" value={appId} onChange={(e) => setAppId(e.target.value)} style={{ marginBottom: 6 }} />
      <Input.Password placeholder="App Secret" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} style={{ marginBottom: 6 }} />
      <Button type="primary" size="small" loading={busy} onClick={() => void save()}>保存</Button>
      {redirectUri && (
        <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.6 }}>
          管理员还要在飞书应用后台把「重定向 URL」填成这个地址：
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
        <Button size="small" onClick={() => void startEdit()}>修改应用凭据</Button>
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
    steps: ['去收件箱查看飞书消息。要换账号，点「重新授权飞书本人账号」。'],
  };
  if (step.detail?.configured === false) return {
    title: '先填你们公司飞书应用的凭据',
    steps: [
      '找公司的飞书管理员：让他给一个「自建应用」的 App ID 和 App Secret（管理员在 open.feishu.cn 建，不用你操作）。',
      '把拿到的两个值填在下面，点「保存」。',
      '保存后再点「连接飞书本人账号」，用你的飞书登录点同意。',
    ],
  };
  const redirectUri = typeof step.detail?.redirectUri === 'string' ? step.detail.redirectUri : '';
  return {
    title: '三步连上你的飞书',
    steps: [
      '点「连接飞书本人账号」，会打开飞书授权页。',
      '用你的飞书账号登录，点「同意」。',
      '回到这个页面等它自动变成「已连接」。',
    ],
    help: redirectUri ? (
      <details>
        <summary>飞书报「重定向 URL 有误」怎么办？</summary>
        <p>1. 复制下面这串地址。2. 发给公司的飞书管理员，请他在飞书后台打开这个应用 →「安全设置」→「重定向 URL」→ 粘贴保存（只做一次）。3. 回来再点一次「连接飞书本人账号」。</p>
        <Typography.Text code copyable={{ text: redirectUri }} style={{ wordBreak: 'break-all' }}>{redirectUri}</Typography.Text>
      </details>
    ) : undefined,
  };
}

function wechatGuide(step: OnboardingStep): Guide {
  const ready = step.state === 'ready';
  const bridge = step.detail?.bridge as { receiveMode?: string } | undefined;
  const pull = bridge?.receiveMode === 'pull';
  return {
    title: ready ? (pull ? '微信已连接 · 按需导入' : '微信已连接 · 去收件箱查看') : '本机操作 · 登录 Windows 微信',
    steps: [
      ...(ready ? [] : [
        '没安装微信？在运行 LinkHub 的那台 Windows 电脑打开下方下载页，点「下载」并安装。已经安装就直接打开。',
        '按微信提示扫码并在手机确认，等到电脑出现聊天列表。回到这里点「连接微信」。如果显示「等待微信就绪」，确认主窗口已登录，再点「重新检测」。',
      ]),
      ...(ready && !pull ? ['打开微信收件箱，查看新到的消息；需要取当前窗口时也可按下方步骤导入。'] : []),
      '打开并放大目标聊天，回到「收件箱 → 导入微信聊天 → 读取当前窗口」。按微信顶部填写聊天名称，选单聊或群聊，再点「导入消息」。本次只提取当前可见内容。',
      '窗口没读到？保持辅助程序已连接，在微信里复制带昵称和时间的记录，选「手动粘贴」。辅助程序离线时请先重新连接。',
    ],
    help: !ready && <HelpLink href="https://pc.weixin.qq.com/">打开 Windows 微信官方下载页</HelpLink>,
  };
}

function blockedGuide(step: OnboardingStep, isolated: boolean): Guide | undefined {
  // 卡片标题已经显示 summary。保留服务端的具体修复方法，不凭登录状态另造授权入口。
  if (step.detail?.personalBlocked === true || step.detail?.readOnly === true ||
      (isolated && (step.state === 'error' || step.state === 'needs_admin'))) {
    const hints = step.hints.filter(Boolean);
    if (hints.length) return { title: '接下来怎么办', steps: hints };
    if (step.state === 'error') return { title: '连接状态暂时不可用', steps: ['稍后重新检测，若仍失败请联系部署维护人。'] };
    if (step.detail?.personalBlocked === true) return {
      title: '本人收发尚未就绪', steps: ['无需重复授权。请让部署维护人检查收发设置，处理后重新检测。'],
    };
    if (isolated && step.id === 'dingtalk' && step.detail?.readOnly !== true) return dingGuide(step, true, false);
    return { title: '需要维护人处理', steps: ['请将卡片上的状态告知部署维护人，处理完成后再回这里检测。'] };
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
    step.id === 'mail' ? mailGuide(step, isolated)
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
    {refreshFailed && <span role="alert">暂时没读到状态，请检查 LinkHub 服务后再试。</span>}
  </section>;
}

