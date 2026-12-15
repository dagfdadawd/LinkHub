import { Platform, type FeishuReadiness } from '@unimsg/shared';
import { config, modeOf } from '../config';
import { feishuUserAuth, type FeishuUserTokenStatus } from '../connectors/feishuUserAuth';
import { fetchUserChats } from '../connectors/feishuUserReceive';
import { probeFeishuToken } from '../doctor/probes';

type Status = FeishuReadiness['checks'][number]['status'];
interface CheckInput {
  mode: 'mock' | 'real';
  redirectUri: string;
  requested: readonly string[];
  configured: boolean;
  status: FeishuUserTokenStatus;
  checkApp: () => Promise<boolean>;
  list: () => Promise<{ p2pIncluded?: boolean; chats: Array<{ chatMode?: string }>; truncated: boolean }>;
}

/** 不发送消息，不请求历史、不探测非授权收件人；正式版与测试版不能靠 token 前缀推断。 */
export async function checkFeishuReadiness(input?: CheckInput): Promise<FeishuReadiness> {
  const auth = feishuUserAuth();
  const p: CheckInput = input ?? {
    mode: modeOf(Platform.FEISHU),
    redirectUri: config.feishuAuth.redirectUri,
    requested: config.feishuAuth.scopes,
    configured: auth.canAuthorize(),
    status: auth.status(),
    checkApp: async () => (await probeFeishuToken(config.platforms.feishu, 7000)).status === 'PASS',
    list: async () => fetchUserChats(await auth.accessToken(), {
      baseUrl: config.platforms.feishu.baseUrl, timeoutMs: 6000, pageSize: 100, maxChats: 100,
    }),
  };
  const checks: FeishuReadiness['checks'] = [];
  const add = (id: string, title: string, status: Status, detail: string) => checks.push({ id, title, status, detail });
  const active = p.mode === 'real';
  add('release', '目标企业与版本', 'manual', '核对正式版已发布、审批已通过，应用可用范围覆盖当前成员。测试企业的授权不会转移。');
  if (!active || !p.configured) {
    add('app', '应用凭据', 'fix', !active ? '模拟模式不会访问飞书。请填写目标企业的 App ID 和 Secret 并启用真实连接。' : '缺少应用凭据，请在平台设置填写。');
  } else {
    const ok = await p.checkApp().catch(() => false);
    add('app', '应用凭据', ok ? 'pass' : 'fix', ok
      ? '飞书已签发应用令牌。仍需核对是目标企业的正式版本。'
      : '换取应用令牌失败。请核对凭据、平台策略与网络，展开连接诊断查看错误码。');
  }
  let publicCallback = false;
  let redirectUri = '';
  try {
    const url = new URL(p.redirectUri);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      redirectUri = url.origin + url.pathname;
      publicCallback = url.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname)
        && !url.search && !url.hash;
    }
  } catch { /* 不展示配置原文，避免回显 URL 中的敏感信息 */ }
  add('callback', '网页授权回调', 'manual', publicCallback
    ? '请与飞书「安全设置 → 重定向 URL」逐字核对，并确认外部可访问。'
    : '本机调试可用 localhost。线上请设置 FEISHU_REDIRECT_URI 为站点的 HTTPS 回调地址，并在飞书登记。');
  const linked = active && p.configured && p.status.appIdMatches &&
    (p.status.state === 'active' || p.status.state === 'refreshable');
  add('identity', '本人账号', linked ? 'pass' : 'fix',
    linked ? (p.status.state === 'refreshable' ? '本地有可续期授权，会话检查将尝试续期。' : '授权与当前应用匹配，本地有效期正常。')
      : p.status.state === 'expired' ? '本人授权已过期。请用目标企业的成员账号重新授权。'
      : p.status.state === 'invalid' ? '授权无效或属于另一应用。请重新授权，旧账号凭据不会被复用。'
      : '在目标企业用成员账号连接本人身份。仅填写应用凭据无法验证本人收发。');
  const granted = new Set((p.status.scope ?? '').split(/[ ,]+/));
  for (const [id, title, permission] of [
    ['direct', '本人读取单聊', 'im:message.p2p_msg:get_as_user'],
    ['group', '本人读取群聊', 'im:message.group_msg:get_as_user'],
    ['send', '本人发送', 'im:message.send_as_user'],
    ['contact', '按姓名查通讯录', 'contact:user:search'],
    ['resource', '消息附件', 'im:resource'],
  ]) {
    const requested = p.requested.includes(permission);
    const authorized = linked && granted.has(permission);
    const detail = !requested ? (id === 'contact'
      ? '在飞书设置开启「允许按姓名查通讯录」，重启并重新授权。'
      : '当前授权未请求该权限。请检查本人身份及接收设置。')
      : !linked ? '需重新连接本人账号后检查。'
      : authorized ? '授权范围中已包含此项。' : !p.status.scope ? '平台未返回权限清单，需在后台核对。'
      : '授权范围中缺少此项。请开通、发布并重新授权。';
    add(id, title, !requested || !linked ? 'fix' : authorized ? 'pass' : !p.status.scope ? 'manual' : 'fix',
      detail + ' ' + permission);
  }
  if (linked) {
    try {
      const list = await p.list();
      const direct = list.chats.filter(c => c.chatMode === 'p2p').length;
      add('list', '会话读取', 'pass', '已读取首批 ' + list.chats.length + ' 个可见会话，含 ' + direct + ' 个单聊。未获取消息正文。');
      if (!direct) add('p2p', '单聊可见性', 'manual', list.p2pIncluded === false
        ? '当前接口仅能列群聊。需要另行验证本人单聊，不能据此认定可以收信。'
        : '本批次未列出单聊。请由同事发起一次会话，再检查收件箱。');
    } catch {
      add('list', '会话读取', 'fix', '列会话失败。请核对 im:chat:read、令牌有效性与网络，再重新授权。');
    }
  }
  add('proof', '双向验收', 'manual', '让另一名成员在指定群和单聊分别发送不同编号。原会话回复后，核对对方客户端与投递记录。自检不会代发。');
  return { checkedAt: new Date().toISOString(), mode: p.mode, redirectUri, checks };
}
