/**
 * 邮箱服务商预设：个人版最常遇到的 8 种，填好 IMAP/SMTP 地址与官方设置页深链。
 *
 * 安全：这里只放「去哪里生成授权码」的公开设置页，不包含任何账号或密钥。
 * 端口默认按服务商常用值给参考，仍可在「高级设置」里改。
 */
export const QQ_MAIL_AUTH_GUIDE = 'https://help.mail.qq.com/detail/106/985';
export const QQ_MAIL_AUTH_PATH = '左侧「账号与安全」→「安全设置」→ 含 POP3/IMAP/SMTP 的一栏';

export const NETEASE_MAIL_AUTH_GUIDE = 'https://help.mail.126.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac286624f309a1a7089';
export const NETEASE_MAIL_AUTH_PATH = '页面顶部「设置」→「POP3/SMTP/IMAP」';
const neteaseInstructions = (label: string) => `登录${label}网页版，点${NETEASE_MAIL_AUTH_PATH}。未开通先开启「IMAP/SMTP 服务」，已开通点「新增授权密码」，按提示完成验证。回到本页填授权码，点「测试连接」。`;

export type MailProviderId = 'qq' | '163' | '126' | 'yeah' | 'gmail' | 'outlook' | 'icloud' | 'custom';

export interface MailProviderPreset {
  value: MailProviderId;
  label: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /** 官方设置 / 授权码生成页（新窗口打开） */
  helpUrl?: string;
  /** 中文操作说明（去哪开 IMAP、怎么拿授权码） */
  helpText: string;
}

export const MAIL_PROVIDERS: MailProviderPreset[] = [
  {
    value: 'qq',
    label: 'QQ 邮箱',
    imapHost: 'imap.qq.com',
    imapPort: 993,
    smtpHost: 'smtp.qq.com',
    smtpPort: 465,
    helpUrl: 'https://mail.qq.com/',
    helpText: `QQ 邮箱网页版点右上「设置」，再点${QQ_MAIL_AUTH_PATH}。没开服务先点「开启服务」；已开直接点「生成授权码」。验证身份后回到本页填授权码，点「测试连接」。不要填 QQ 密码。`,
  },
  {
    value: '163',
    label: '网易 163 邮箱',
    imapHost: 'imap.163.com',
    imapPort: 993,
    smtpHost: 'smtp.163.com',
    smtpPort: 465,
    helpUrl: 'https://mail.163.com/',
    helpText: neteaseInstructions('163 邮箱'),
  },
  {
    value: '126',
    label: '网易 126 邮箱',
    imapHost: 'imap.126.com',
    imapPort: 993,
    smtpHost: 'smtp.126.com',
    smtpPort: 465,
    helpUrl: 'https://mail.126.com/',
    helpText: neteaseInstructions('126 邮箱'),
  },
  {
    value: 'yeah',
    label: '网易 yeah 邮箱',
    imapHost: 'imap.yeah.net',
    imapPort: 993,
    smtpHost: 'smtp.yeah.net',
    smtpPort: 465,
    helpUrl: 'https://mail.yeah.net/',
    helpText: neteaseInstructions('yeah 邮箱'),
  },
  {
    value: 'gmail',
    label: 'Gmail',
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 587,
    helpUrl: 'https://myaccount.google.com/apppasswords',
    helpText: '先在 Google 账号的「安全性」开启两步验证，再打开「应用专用密码」，输入 LinkHub 并生成 16 位密码。没有此选项时，请向管理员确认账号是否允许，或换用其他邮箱。',
  },
  {
    value: 'outlook',
    label: 'Outlook / Microsoft 365',
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    helpUrl: 'https://support.microsoft.com/zh-cn/outlook/pop-imap-and-smtp-settings-for-outlook-com',
    helpText: 'Outlook.com 需要 OAuth2，本表单只支持授权码，不能用登录密码代替。Microsoft 365 请先向管理员确认是否允许授权码连接 IMAP 和 SMTP；若仅支持 OAuth2，请改用其他邮箱。',
  },
  {
    value: 'icloud',
    label: 'iCloud 邮箱',
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    helpUrl: 'https://account.apple.com/',
    helpText: '先开启 Apple 账户双重认证，在「登录与安全 → App 专用密码」里点「生成 App 专用密码」，输入 LinkHub，按提示确认后复制回来。',
  },
  {
    value: 'custom',
    label: '自定义 / 企业邮箱',
    imapHost: '',
    imapPort: 993,
    smtpHost: '',
    smtpPort: 465,
    helpText: '填写企业邮箱服务商提供的 IMAP / SMTP 服务器；端口通常是 993（IMAP）和 465 / 587（SMTP）。',
  },
];

export function findMailProvider(value?: string): MailProviderPreset | undefined {
  return MAIL_PROVIDERS.find((p) => p.value === value);
}

/** 服务商显示名：未知值原样展示，避免前端把后端/旧配置的 provider 吃掉 */
export function mailProviderLabel(value?: string): string {
  if (!value) return '';
  return findMailProvider(value)?.label ?? value;
}
