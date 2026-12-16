/**
 * 账号/凭据状态（只读视图，供前端展示"每个平台现在到底走真实接口还是 Mock"）。
 *
 * 安全约定：只返回布尔值、环境变量名、脱敏后的邮箱地址；
 * 绝不返回任何密钥 / 授权码 / 令牌 / 完整工号。
 */
import { Platform, type DeliveryMode, type PlatformIdentityView } from '@unimsg/shared';
import { config } from '../config';
import { accountIsolationEnabled, platformAccountOwner } from './platformAccountIsolation';
import { usableIsolatedMail } from './isolatedMailAccounts';
import { dingtalkAccountReady, dingtalkReceiveStatus, type DingtalkReceiveStatus } from './dingtalkAccounts';
import { mailAccountSummary } from '../config/runtime';
import { peekMailAccounts } from './mailAccounts';
import { resolveIdentity } from './identity';
import { peekWechatBridgeStatus, warmWechatBridge } from './wechatBridge';

export interface MailAccountView {
  key: string;
  label: string;
  address: string;
  provider: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  folders: string[];
  /** 该邮箱账号本次实际走的通道（与平台整体一致） */
  mode: DeliveryMode;
}

export interface AccountView {
  platform: Platform;
  label: string;
  /** 凭据是否足以真实工作（能否真实发送） */
  configured: boolean;
  /** 请求的策略 auto / real / mock */
  policy: string;
  /** 本次实际通道 real / mock */
  mode: DeliveryMode;
  canReceive: boolean;
  /** 仅独立钉钉账号有订阅生命周期，不能从发送授权反推。 */
  receiveState?: DingtalkReceiveStatus['state'];
  canSend: boolean;
  /** 缺失的环境变量名（不含值） */
  missing: string[];
  /** 能力缺口警告（例如只能发不能收、60020 风险） */
  warnings: string[];
  /** 人类可读的解析理由 */
  reason: string;
  /** 仅邮箱平台：已配置的邮箱账号明细（地址会脱敏中间部分） */
  accounts?: MailAccountView[];
  /** 邮箱配置问题（缺授权码、host 未填等） */
  issues?: { level: 'error' | 'warn'; message: string }[];
  /**
   * 仅飞书 / 钉钉：完整身份视图（本人 / 机器人 / 模拟 + 连接状态 + 修复提示）。
   * 前端据此渲染「接收身份 / 发送身份」标签与连接按钮，无需自己推导策略。
   */
  identity?: PlatformIdentityView;
}

/** 脱敏邮箱地址：只保留首字符与域名，避免把账号明文贴进截图/日志 */
export function maskAddress(address: string): string {
  const at = address.indexOf('@');
  if (at <= 0) return address;
  const name = address.slice(0, at);
  const domain = address.slice(at);
  return `${name.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(6, name.length - 1)))}${domain}`;
}

export function listAccounts(): AccountView[] {
  if (accountIsolationEnabled()) {
    const accounts = usableIsolatedMail(platformAccountOwner());
    const mail = accounts.length > 0;
    const dingtalk = dingtalkAccountReady();
    const receiver = dingtalkReceiveStatus();
    const feishuView = resolveIdentity(Platform.FEISHU);
    const feishuLinked = Boolean(feishuView.user.linked);
    return [
      { platform: Platform.DINGTALK, label: '钉钉', configured: dingtalk, policy: 'user', mode: dingtalk ? 'real' : 'mock',
        canReceive: receiver.canReceive, receiveState: receiver.state, canSend: dingtalk, missing: [],
        warnings: dingtalk && !receiver.canReceive ? [receiver.hint] : [], reason: receiver.hint,
        identity: { ...resolveIdentity(Platform.DINGTALK), receiveHint: receiver.hint } },
      { platform: Platform.FEISHU, label: '飞书', configured: feishuLinked, policy: 'user', mode: feishuLinked ? 'real' : 'mock',
        canReceive: feishuLinked, canSend: feishuLinked, missing: [], warnings: [],
        reason: feishuLinked ? '本账号的飞书已连接' : '请先连接自己的飞书账号',
        identity: feishuView },
      { platform: Platform.WECHAT, label: '微信', configured: true, policy: 'user', mode: 'real',
        canReceive: true, canSend: true, missing: [], warnings: [],
        reason: '通过你的「微信助手」收发' },
      { platform: Platform.MAIL, label: '邮箱', configured: mail, policy: 'auto', mode: mail ? 'real' : 'mock',
        canReceive: mail, canSend: mail, missing: [], warnings: [], reason: mail ? '本账号的邮箱已连接' : '请先连接并验证自己的邮箱',
        accounts: accounts.map((a) => ({ ...mailAccountSummary(a), address: maskAddress(a.address), mode: 'real' as const })) },
    ];
  }
  return Object.values(Platform).map((platform) => {
    const r = config.runtime[platform];
    const view: AccountView = {
      platform,
      label: r.label,
      configured: r.configured,
      policy: r.policy,
      mode: r.mode,
      canReceive: r.canReceive,
      canSend: r.canSend,
      missing: [...r.missing],
      warnings: [...r.warnings],
      reason: r.reason,
    };
    // 飞书 / 钉钉：统一下发身份视图（本人 / 机器人 / 模拟）
    if (platform === Platform.FEISHU || platform === Platform.DINGTALK) {
      view.identity = resolveIdentity(platform);
    }
    if (platform === Platform.MAIL) {
      const mailStore = peekMailAccounts();
      view.accounts = config.mail.accounts.map((a) => ({
        ...mailAccountSummary(a),
        // 地址脱敏下发：账号页用 key/label 区分，避免截图/日志泄露完整邮箱
        address: maskAddress(a.address),
        mode: r.mode,
        // 账号来源：.env 还是本地导入文件（个人版「连接账号」页导入的显示 file）
        source: mailStore?.sourceOf(a.key) ?? 'env',
      }));
      view.issues = config.mail.issues.map((i) => ({ level: i.level, message: i.message }));
    }
    // 微信：real 模式下"配了地址"不等于"桥活着且在 rpa 模式"。
    // 这里只读探针缓存（不发请求），把实测结果写进告警；没探测过就触发一次后台探测。
    if (platform === Platform.WECHAT && r.mode === 'real') {
      const bridge = peekWechatBridgeStatus();
      if (!bridge) {
        warmWechatBridge();
        view.canReceive = false;
        view.canSend = false;
        view.warnings.push('尚未探测到 RPA 桥运行态（正在后台探测，刷新即可）：在此之前不显示"可发送/可接收"');
      } else {
        // 4.x 的「不能自动收」是版本特性，不是配置坏了：按需拉取也是接收能力，
        // 账号页不能再报「不可接收」；用 receiveMode 把两种接收方式说清楚。
        view.canReceive = bridge.canReceive || bridge.receiveMode === 'pull';
        view.canSend = bridge.canSend;
        if (!bridge.canSend) {
          view.warnings.push('RPA 桥当前不可发送：请用 --mode rpa 重启桥，发送会被如实拒绝');
        }
        view.warnings.push(
          bridge.canReceive
            ? `RPA 桥已确认：${bridge.receiveReason}`
            : bridge.receiveMode === 'pull'
              ? '当前仅按需收取：在微信打开目标聊天，到收件箱点「导入微信聊天」。'
              : `RPA 桥不可用：${bridge.receiveReason}`,
        );
      }
    }
    return view;
  });
}
