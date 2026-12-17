import { useState } from 'react';
import { Button, Typography } from 'antd';
import { ExportOutlined, ReloadOutlined } from '@ant-design/icons';
import type { OnboardingStep } from '../../services/api';

type Props = { step: OnboardingStep; canCheck?: boolean; onRefresh?: () => void | Promise<void> };

const docs = {
  console: 'https://open.feishu.cn/app',
  scopes: 'https://open.feishu.cn/document/server-docs/application-scope/introduction?lang=zh-CN',
  callback: 'https://open.feishu.cn/document/faq/trouble-shooting/how-to-resolve-the-authorization-page-20029-error?lang=zh-CN',
  publish: 'https://open.feishu.cn/document/best-practices/intro-to-custom-app-review?lang=zh-CN',
  authorize: 'https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code?lang=zh-CN',
};

function Official({ page, children }: { page: keyof typeof docs; children: string }) {
  return <a href={docs[page]} target="_blank" rel="noopener noreferrer">
    {children} <ExportOutlined aria-hidden="true" />
  </a>;
}

// 只允许复制本次实例的纯回调地址；绝不展示回跳中的 code、state、认证信息或授权链接。
function callbackAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\s]+(?:\/[a-zA-Z0-9_-]+)*\/api\/feishu\/oauth\/callback\/?$/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || value.includes('\\')) return;
    return value;
  } catch { return; }
}

function AdminSteps({ step, canCheck }: Pick<Props, 'step' | 'canCheck'>) {
  const raw = step.detail?.scopes;
  const scopes = Array.isArray(raw) && raw.every((scope): scope is string =>
    typeof scope === 'string' && scope.length <= 128 &&
      /^(?:offline_access|openid|[a-z][a-z0-9_]*(?::[a-z0-9_.-]+)+)$/.test(scope)) ? [...new Set(raw)] : [];
  const callback = callbackAddress(step.detail?.redirectUri);
  return <details id="feishu-admin-guide">
    <summary>管理员：权限、回调地址和发布步骤</summary>
    <p>以下步骤由飞书应用管理员完成。普通成员等管理员开通后再登录。</p>
    <ol className="connect-card__steps" data-testid="connect-admin-steps-feishu">
      <li><strong>先选对企业和应用。</strong> <Official page="console">打开飞书开发者后台</Official>，先核对当前企业。
        在「企业自建应用」中点目标应用。已有应用不要重复建；确需新建时，点「创建企业自建应用」，填写名称、描述和图标，点「创建」。
        看不到入口或应用？让企业管理员确认开发权限，或让应用负责人把你加入应用协作人员。</li>
      <li><strong>开通用户权限。</strong> 左侧「开发配置 → 权限管理 → 开通权限」，选「用户身份权限（user_access_token）」。
        逐项搜索下列权限，勾选本次需要的项并确认开通。若页面显示「批量开通」，勾选后用该按钮提交。
        {scopes.length ? <div><Typography.Text code copyable={{ tooltips: ['复制权限清单', '已复制'] }}>{scopes.join(' ')}</Typography.Text></div>
          : <p>未读到权限清单。回 LinkHub 点「刷新状态」，仍为空请维护人核对服务设置，不要猜权限。</p>}
        <Official page="scopes">查看飞书权限说明</Official>
      </li>
      <li><strong>登记登录后的返回地址。</strong> 左侧「开发配置 → 安全设置 → 重定向 URL」，添加下方完整地址并保存。
        核对协议、域名、端口和路径，不要填开发者后台地址或登录后的浏览器地址。
        {callback ? <div><Typography.Text code copyable={{ tooltips: ['复制回调地址', '已复制'] }}>{callback}</Typography.Text></div>
          : <p>未拿到有效地址。{canCheck ? '回 LinkHub 展开「飞书接入检查」，点「检查当前应用」，核对「网页授权回调」。' : '请部署维护人核对回调地址后再点「刷新状态」。'}</p>}
        {callback && (/^http:/.test(callback) || ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(new URL(callback).hostname)) &&
          <p>本机调试地址不能直接交给外部成员使用。线上请维护人先配置可访问的 HTTPS 回调，再回来复制。</p>}
      </li>
      <li><strong>发布应用并添加成员。</strong> 左侧「应用发布 → 版本管理与发布 → 创建版本」。
        填写版本信息，在「可用范围」点「编辑」，加入需要使用的成员或部门。点「保存 → 申请线上发布」，
        按企业规则完成审核，确认新版本已上线。<Official page="publish">查看发布与审核说明</Official></li>
      <li><strong>回到 LinkHub。</strong> 首次配置时，由机主在可信的 LinkHub 中点「填写飞书应用信息」，
        将同一应用「凭证与基础信息」里的 App ID 和 App Secret 分别填入，点「保存配置」。
        不要把密钥发进聊天。按提示重新打开 LinkHub 后点「刷新状态」。如果只补了权限，不必重复填写凭据，请成员重新授权。</li>
    </ol>
  </details>;
}

function VerifyPersonal({ canCheck }: Pick<Props, 'canCheck'>) {
  return <details>
    <summary>如何检查私聊和群聊收发？</summary>
    <ol className="connect-card__steps">
      {canCheck && <>
      <li>在此卡片展开「飞书接入检查 → 检查当前应用」。核对应用、本人账号、单聊和群聊读取、本人发送及会话读取。
        「待处理」按对应提示修复，「需核实」要人工确认。检查会读取可见会话列表，不读正文，也不会发消息。</li>
      <li>要收指定群的普通发言？会话读取通过后点「查找可接收的群」，按群名查找，只复制你有权处理的群 ID。
        由机主到「高级配置 → 飞书 → 接收普通发言的群」填入，点「保存配置」，按页面提示生效。</li>
      </>}
      <li>请同事分别在私聊和目标群发两个不同编号，未指定接收普通发言的群要 @你。回「收件箱」打开各自的原会话，用本人身份回复，再向同事确认是否收到。仅有授权成功或检查通过不能证明双向送达。</li>
    </ol>
  </details>;
}

function Troubleshooting() {
  return <details>
    <summary>授权页没打开或报错？</summary>
    <ul className="connect-card__hints">
      <li>弹窗被拦：在本卡片的提示里点「打开飞书授权页」。取消或链接过期时，回这里重新发起，不要重复打开旧链接。</li>
      <li>找不到组织或提示无权使用：核对登录的飞书企业，请管理员检查已上线版本的可用范围是否包含你。</li>
      <li>20027 或提示缺少权限：请管理员检查用户身份权限，补齐后发布新版本，再由本人重新授权。<Official page="authorize">飞书授权说明</Official></li>
      <li>20029：请管理员按下面第 3 步核对同一应用的重定向 URL。桌面版重启后端口可能变化，请以本次授权提示里的地址为准，改好后重新授权。<Official page="callback">20029 排查说明</Official></li>
    </ul>
  </details>;
}

/** 本卡只解释当前一步。发起授权、录入凭据和主动检查均沿用连接页已有接口。 */
export function FeishuSetupGuide({ step, onRefresh, canCheck = true }: Props) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (step.id !== 'feishu') return null;
  const readOnly = step.detail?.readOnly === true;
  const blocked = step.detail?.personalBlocked === true;
  const modeAction = step.actions.find((a) => a.id === 'feishu-mode-real');
  const authAction = step.actions.find((a) => a.id === 'feishu-oauth');
  const checklist = step.actions.some((a) => a.id === 'feishu-admin-checklist');
  const linked = (step.detail?.identity as { linked?: boolean } | undefined)?.linked === true;
  const ready = step.state === 'ready';
  const mock = step.state === 'mock' || !!modeAction;
  const auth = step.state === 'needs_user_auth';
  const issue = readOnly || blocked || step.state === 'error';
  const heading = issue ? '查看处理方法'
    : ready ? '试着收发一条飞书消息'
    : mock ? '先开启真实收发'
    : auth ? '登录飞书并确认'
    : linked ? '请机主补齐飞书应用信息' : '先请飞书管理员开通';

  async function refresh() {
    if (!onRefresh || busy) return;
    setBusy(true);
    setFailed(false);
    try { await onRefresh(); } catch { setFailed(true); } finally { setBusy(false); }
  }

  return <section className="connect-card__instruction" style={{ overflowWrap: 'anywhere' }} aria-label="飞书开通步骤">
    <strong>{heading}</strong>
    <ol className="connect-card__steps">
      {issue ? <>
        {step.hints.length ? step.hints.map((hint, i) => <li key={i}>{hint}</li>)
          : <li>{readOnly ? '请机主完成设置。' : '请管理员检查飞书收发设置。'}</li>}
        {!readOnly && <li>修复后{authAction ? '点「重新授权飞书」，再' : ''}回「连接账号」点「刷新状态」{canCheck ? '，再展开「飞书接入检查」核对' : ''}。</li>}
      </> : ready ? <>
        <li>请同事发一条飞书消息。到「收件箱」回复，确认对方收到了。</li>
        <li>{canCheck ? '收不到？展开「飞书接入检查」，点「检查当前应用」。' : '收不到？当前版本不能自动检查应用，请机主核对授权。'}</li>
      </> : mock ? <>
        <li>{modeAction ? '点下方「改为真实模式」，再重新打开 LinkHub。' : '请管理员关闭演示模式，再重新打开 LinkHub。'}</li>
        <li>点「刷新状态」，按新提示继续。</li>
      </> : auth ? <>
        <li>{authAction ? '点「连接飞书」。' : '点「刷新状态」，看到「连接飞书」后点击。'}</li>
        <li>在飞书页面扫码或登录，核对组织和账号后点「同意」。</li>
        <li>回到这里，确认显示「已连接」。没变化就点「刷新状态」。</li>
      </> : <>
        <li>{checklist ? '点「复制开通清单」，把清单发给飞书管理员。' : '请飞书管理员按下方说明检查应用权限和发布状态。'}</li>
        <li>管理员开通后，请机主点「填写飞书应用信息」并保存，再按提示重新打开 LinkHub。</li>
        <li>{linked ? '点「刷新状态」。授权仍有效时无需重复登录。' : '点「刷新状态」，再点「连接飞书」并登录。'}</li>
      </>}
    </ol>
    {!readOnly && <>
      {(ready || blocked || auth) && <VerifyPersonal canCheck={canCheck} />}
      {!blocked && !mock && <Troubleshooting />}
      {!blocked && <AdminSteps step={step} canCheck={canCheck} />}
      {onRefresh && <Button size="small" type="link" loading={busy} icon={<ReloadOutlined aria-hidden="true" />}
        onClick={() => void refresh()}>再查一次连接</Button>}
      {failed && <span role="alert">暂时没读到状态，请稍后再试。</span>}
    </>}
  </section>;
}
