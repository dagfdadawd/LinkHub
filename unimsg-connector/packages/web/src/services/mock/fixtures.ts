/**
 * Mock 种子数据：覆盖飞书 / 钉钉 / 微信三平台消息、六种状态、四类消息、降级与异常分支，
 * 让前端在没有后端的情况下也能完整演示「接收 → 展示 → 处理 → 回写 → 回流」；
 * 账号状态额外包含邮箱多账号样本（与后端 /api/accounts 同构）。
 */
import type { DeliveryInfo, PlatformIdentityView } from '@unimsg/shared';
import { MsgStatus, Platform } from '../../types';
import type { MsgType, TraceEntry, UnifiedMessage } from '../../types';
import type { AccountInfo } from '../api';

const NOW = Date.now();
const MIN = 60_000;

interface Seed {
  platform: Platform;
  senderId: string;
  senderName: string;
  externalId: string;
  body: string;
  type?: MsgType;
  status: MsgStatus;
  intent?: string;
  confidence?: number;
  replyDraft?: string;
  reply?: string;
  done?: boolean;
  needsReview?: boolean;
  minutesAgo: number;
  failReason?: string;
  /** 已回写成功的种子消息：记录一条 Mock 投递回执，供「投递方式」展示 */
  deliveryReply?: string;
}

const workspaceExamples: Seed[] = import.meta.env.VITE_WORKBUDDY_MAIN === 'true' ? [
  { platform: Platform.FEISHU, senderId: 'teacher', senderName: '林老师', externalId: 'sample-teacher',
    body: '明天下午两点答辩，请在会前把演示文稿发给我。', intent: '待办',
    replyDraft: '收到，我会提前发您确认。', minutesAgo: 1, status: MsgStatus.RECEIVED },
  { platform: Platform.DINGTALK, senderId: 'student', senderName: '陈佳', externalId: 'sample-student',
    body: '答辩教室换到 B302 了，请更新演示文稿的封面。', intent: '通知',
    replyDraft: '收到，我来更新封面。', minutesAgo: 2, status: MsgStatus.RECEIVED },
] : [];

const SEEDS: Seed[] = [
  ...workspaceExamples,
  {
    platform: Platform.FEISHU,
    senderId: 'u_zhangsan',
    senderName: '张三',
    externalId: 'om_1001',
    body: '周五前交周报，重点写一下本周联调进展和下周计划。',
    type: 'todo',
    status: MsgStatus.SYNCED,
    intent: '待办',
    confidence: 0.92,
    replyDraft: '收到，我会在截止前完成。',
    reply: '收到，周五前交周报。',
    minutesAgo: 12,
    deliveryReply: 'om_mock_1001',
  },
  {
    platform: Platform.FEISHU,
    senderId: 'u_lisi',
    senderName: '李四',
    externalId: 'om_1002',
    body: '【图片】报销单截图，金额 1,280.00 元，请确认后提交财务。',
    type: 'image',
    status: MsgStatus.RECEIVED,
    intent: '待办',
    confidence: 0.72,
    needsReview: true,
    minutesAgo: 26,
  },
  {
    platform: Platform.FEISHU,
    senderId: 'u_wangwu',
    senderName: '王五',
    externalId: 'om_1003',
    body: '新版 API 文档什么时候更新？前端联调卡在鉴权字段上了。',
    type: 'text',
    status: MsgStatus.PROCESSING,
    intent: '咨询',
    confidence: 0.8,
    replyDraft: '收到，我确认后回复你。',
    minutesAgo: 41,
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_zhaoliu',
    senderName: '赵六',
    externalId: 'msg_2001',
    body: '明天上午 10:00 评审会，会议室 A301，请提前准备演示材料。',
    type: 'todo',
    status: MsgStatus.REPLIED,
    intent: '通知',
    confidence: 0.78,
    replyDraft: '收到，我会准时参加。',
    reply: '收到，明早 10 点 A301。',
    minutesAgo: 63,
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_qianqi',
    senderName: '钱七',
    externalId: 'msg_2002',
    body: '请把本周的告警记录同步到运维群。',
    type: 'text',
    status: MsgStatus.FAILED,
    intent: '待办',
    confidence: 0.86,
    reply: '收到，稍后同步。',
    failReason: 'platform 500：重试 3 次仍失败，已写入死信队列',
    minutesAgo: 118,
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_sunba',
    senderName: '孙八',
    externalId: 'msg_2003',
    body: '【文件】Q3 预算明细.xlsx，请核对差旅部分。',
    type: 'file',
    status: MsgStatus.SENT,
    intent: '待办',
    confidence: 0.74,
    replyDraft: '收到，我今天核对完反馈。',
    reply: '收到，我今天核对完反馈。',
    minutesAgo: 176,
    deliveryReply: 'mock_dingtalk_2003',
  },
  {
    platform: Platform.WECHAT,
    senderId: 'u_zhoujiu',
    senderName: '周九',
    externalId: 'wx_3001',
    body: '报表导出按钮在哪？我这边找不到。',
    type: 'text',
    status: MsgStatus.REPLIED,
    intent: '咨询',
    confidence: 0.8,
    replyDraft: '收到，我确认后回复你。',
    reply: '右上角「导出」里，我发你截图。',
    minutesAgo: 240,
  },
  {
    platform: Platform.WECHAT,
    senderId: 'u_wushi',
    senderName: '吴十',
    externalId: 'wx_3002',
    body: '客户回访已完成，纪要见附件。',
    type: 'text',
    status: MsgStatus.SYNCED,
    intent: '未分类',
    confidence: 0.4,
    done: true,
    minutesAgo: 305,
  },
  {
    platform: Platform.FEISHU,
    senderId: 'u_zhengyi',
    senderName: '郑一',
    externalId: 'om_1004',
    body: '关于统一消息中枢下一阶段排期的讨论：本周先完成三平台真实验签联调，下周补前端收件箱与全链路回放页面，月底前完成容器化部署与演示视频。请各成员确认自己负责的部分。',
    type: 'text',
    status: MsgStatus.RECEIVED,
    intent: '通知',
    confidence: 0.6,
    minutesAgo: 358,
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_fenger',
    senderName: '冯二',
    externalId: 'msg_2004',
    body: '会议室投影仪坏了，下午的会改到线上。',
    type: 'text',
    status: MsgStatus.SYNCED,
    intent: '通知',
    confidence: 0.78,
    minutesAgo: 476,
  },
  {
    platform: Platform.WECHAT,
    senderId: 'u_chensan',
    senderName: '陈三',
    externalId: 'wx_3003',
    body: '这个权限申请需要你审批一下。',
    type: 'todo',
    status: MsgStatus.RECEIVED,
    intent: '待办',
    confidence: 0.9,
    replyDraft: '收到，我会在截止前完成。',
    minutesAgo: 540,
  },
  {
    platform: Platform.FEISHU,
    senderId: 'u_chusi',
    senderName: '褚四',
    externalId: 'om_1005',
    body: '收到，谢谢！',
    type: 'text',
    status: MsgStatus.SYNCED,
    intent: '未分类',
    confidence: 0.4,
    minutesAgo: 610,
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_weiwu',
    senderName: '卫五',
    externalId: 'msg_2005',
    body: '周报模板更新了，以后按新模板提交。',
    type: 'text',
    status: MsgStatus.REPLIED,
    intent: '通知',
    confidence: 0.7,
    replyDraft: '收到。',
    minutesAgo: 26 * 60,
  },
  {
    platform: Platform.WECHAT,
    senderId: 'u_jiangliu',
    senderName: '蒋六',
    externalId: 'wx_3004',
    body: '【图片】现场照片',
    type: 'image',
    status: MsgStatus.RECEIVED,
    intent: '未分类',
    confidence: 0.4,
    minutesAgo: 27 * 60,
  },
];

const STATUS_RANK: Record<MsgStatus, number> = {
  [MsgStatus.RECEIVED]: 0,
  [MsgStatus.PROCESSING]: 1,
  [MsgStatus.REPLIED]: 2,
  [MsgStatus.SENT]: 3,
  [MsgStatus.SYNCED]: 4,
  [MsgStatus.FAILED]: 3,
};

function traceIdFor(index: number): string {
  const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
  return `f47ac10b-58cc-4372-a567-${hex(index, 4)}0e02b2c3${hex(index + 1, 4)}66`;
}

export interface TraceSeed {
  traceId: string;
  platform: Platform;
  status: MsgStatus;
  intent?: string;
  needsReview?: boolean;
  done?: boolean;
  createdAt: string;
}

/** 按状态倒推闭环日志，保证「时间线」与状态一致 */
export function buildTrace(msg: TraceSeed, confidence = 0.9, failReason?: string): TraceEntry[] {
  const base = new Date(msg.createdAt).getTime();
  const log: TraceEntry[] = [];
  let step = 0;
  const push = (event: string, status: MsgStatus, detail?: string) => {
    step += 1;
    log.push({
      traceId: msg.traceId,
      platform: msg.platform,
      status,
      event,
      detail,
      at: new Date(base + step * 1_500).toISOString(),
    });
  };

  push('received', MsgStatus.RECEIVED);
  if (msg.needsReview) push('ocr_low_confidence', MsgStatus.RECEIVED, 'confidence=0.55，已标记待人工确认');
  if (msg.intent) push('intent', MsgStatus.RECEIVED, `${msg.intent}(${confidence})`);

  const rank = STATUS_RANK[msg.status];
  if (rank >= 1) push('processing', MsgStatus.PROCESSING);
  if (rank >= 2) push('replied', MsgStatus.REPLIED);

  if (msg.status === MsgStatus.FAILED) {
    push('failed', MsgStatus.FAILED, failReason ?? '重试耗尽');
  } else {
    if (rank >= 3) push('sent', MsgStatus.SENT);
    if (rank >= 4) push('synced', MsgStatus.SYNCED);
  }
  if (msg.done) push('done', msg.status);
  return log;
}

export interface SeedData {
  messages: UnifiedMessage[];
  traces: Map<string, TraceEntry[]>;
}

export function createSeedData(): SeedData {
  const messages: UnifiedMessage[] = SEEDS.map((seed, index) => {
    const createdAt = new Date(NOW - seed.minutesAgo * MIN).toISOString();
    const traceId = traceIdFor(index + 1);
    const confidence = seed.confidence ?? 0.85;
    const log = buildTrace(
      {
        traceId,
        platform: seed.platform,
        status: seed.status,
        intent: seed.intent,
        needsReview: seed.needsReview,
        done: seed.done,
        createdAt,
      },
      confidence,
      seed.failReason,
    );
    const updatedAt = log[log.length - 1]?.at ?? createdAt;
    const delivered = seed.status === MsgStatus.SENT || seed.status === MsgStatus.SYNCED;
    const delivery: DeliveryInfo | undefined = delivered && seed.reply
      ? { mode: 'mock', platformReply: seed.deliveryReply, at: updatedAt }
      : undefined;
    const message: UnifiedMessage = {
      traceId,
      platform: seed.platform,
      externalId: seed.externalId,
      receivedMode: 'mock',
      sender: { id: seed.senderId, name: seed.senderName },
      type: seed.type ?? 'text',
      body: seed.body,
      intent: seed.intent,
      replyDraft: seed.replyDraft,
      reply: seed.reply,
      replies: seed.reply ? [{
        text: seed.reply,
        at: log.find((entry) => entry.event === 'replied')?.at ?? updatedAt,
        mode: 'mock',
        failed: seed.status === MsgStatus.FAILED,
        failureReason: seed.failReason,
      }] : undefined,
      done: seed.done,
      needsReview: seed.needsReview,
      status: seed.status,
      createdAt,
      updatedAt,
      delivery,
      // 失败消息带上可读原因（与真实后端 failureReason 同语义），详情页可直接展示
      ...(seed.status === MsgStatus.FAILED && seed.failReason
        ? { failureReason: seed.failReason }
        : {}),
    };
    return message;
  });

  const traces = new Map<string, TraceEntry[]>();
  messages.forEach((m, i) => {
    const seed = SEEDS[i];
    traces.set(
      m.traceId,
      buildTrace(
        {
          traceId: m.traceId,
          platform: m.platform,
          status: m.status,
          intent: m.intent,
          needsReview: m.needsReview,
          done: m.done,
          createdAt: m.createdAt,
        },
        seed.confidence ?? 0.85,
        seed.failReason,
      ),
    );
  });

  return { messages, traces };
}

/** 演示模式下的「新消息」模板 */
export const INCOMING_TEMPLATES: Array<Pick<Seed, 'platform' | 'senderId' | 'senderName' | 'body' | 'type' | 'intent' | 'confidence' | 'replyDraft'>> = [
  {
    platform: Platform.FEISHU,
    senderId: 'u_demo_feishu',
    senderName: '演示·飞书',
    body: '这是刚推过来的一条飞书消息，请确认后回复。',
    type: 'text',
    intent: '待办',
    confidence: 0.88,
    replyDraft: '收到，我会尽快处理。',
  },
  {
    platform: Platform.DINGTALK,
    senderId: 'u_demo_dingtalk',
    senderName: '演示·钉钉',
    body: '【待办】下班前把演示环境准备好。',
    type: 'todo',
    intent: '待办',
    confidence: 0.91,
    replyDraft: '收到，下班前完成。',
  },
  {
    platform: Platform.WECHAT,
    senderId: 'u_demo_wechat',
    senderName: '演示·微信',
    body: '这个报表怎么导出？',
    type: 'text',
    intent: '咨询',
    confidence: 0.82,
    replyDraft: '收到，我确认后回复你。',
  },
  {
    platform: Platform.FEISHU,
    senderId: 'u_demo_image',
    senderName: '演示·飞书',
    body: '【图片】报销单截图',
    type: 'image',
    intent: '未分类',
    confidence: 0.4,
  },
];

/**
 * 纯前端演示模式的身份视图：如实显示「模拟」，不假装已连接本人账号。
 * 真实身份状态由后端 /api/accounts 下发（services/identity.ts），前端只渲染。
 */
function mockIdentity(platform: Platform): PlatformIdentityView {
  const cli = platform === Platform.DINGTALK;
  const platformName = cli ? '钉钉' : '飞书';
  return {
    policy: 'auto',
    effectiveSend: 'mock',
    effectiveReceive: 'mock',
    user: {
      state: 'unavailable',
      linked: false,
      hint: `当前是纯前端演示（Mock）：不会连接真实${platformName}账号。启动真实后端并配置${platformName}凭据后，可在这里连接本人账号。`,
      canLink: false,
      linkMethod: cli ? 'cli' : 'oauth',
      ...(cli
        ? { loginCommand: 'dws auth login' }
        : {}),
    },
    botAvailable: false,
    botHint: `演示模式未接入真实${platformName}机器人`,
    receiveHint: '演示模式：消息由前端内存生成，不会真的从平台接收',
    sendHint: '演示模式：发送不会调用真实平台接口',
  };
}

/**
 * 账号状态样本：与后端 /api/accounts 同构（四类数据源）。
 * mode 是「本次实际通道」：飞书/邮箱凭据齐全走真实，钉钉因 MOCK 开关走模拟，
 * 微信默认走模拟——前端据此打绿 / 橙 Tag，Mock 绝不显示成真实成功；
 * warnings / issues 是能力缺口与配置问题，前端逐条展示（最需要的可替换性提示）。
 */
export const ACCOUNTS: AccountInfo[] = [
  {
    platform: Platform.FEISHU,
    label: '飞书',
    configured: true,
    policy: 'auto',
    mode: 'real',
    canReceive: true,
    canSend: true,
    missing: [],
    reason: '凭据齐全，auto → 真实接口',
    identity: mockIdentity(Platform.FEISHU),
  },
  {
    platform: Platform.DINGTALK,
    label: '钉钉',
    configured: true,
    policy: 'auto',
    mode: 'mock',
    canReceive: true,
    canSend: true,
    missing: [],
    reason: '凭据齐全，但 MOCK=true → 本地模拟发送',
    identity: mockIdentity(Platform.DINGTALK),
  },
  {
    platform: Platform.WECHAT,
    label: '微信',
    configured: true,
    policy: 'auto',
    mode: 'mock',
    // 与后端 runtime 同口径：mock 不采集真实微信消息，不能报「能收」
    canReceive: false,
    canSend: true,
    missing: [],
    // 能力提示：与 missing 并列展示，评审一眼看出「这条通道靠什么跑」
    warnings: [
      '微信个人版无官方 API，走 RPA 通道：依赖本机微信桌面端 + 本地 RPA 桥。',
      'Mock 模式下不采集真实微信消息：入站仅用于演示；要真实收发请设 WECHAT_MODE=real 并启动 RPA 桥（--mode rpa）。',
    ],
    reason: '默认模拟演示；WECHAT_MODE=real 且 RPA 桥就绪后真实收发',
  },
  {
    platform: Platform.MAIL,
    label: '邮箱',
    configured: true,
    policy: 'auto',
    mode: 'real',
    canReceive: true,
    canSend: true,
    missing: [],
    reason: '2 个邮箱账号已配置',
    // 配置问题：error 红 / warn 橙，逐条展示（只给文案，不含授权码）
    issues: [
      { level: 'warn', message: 'MAIL_WORK_PROVIDER=custom：请确认自定义 IMAP / SMTP host 与端口' },
      {
        level: 'error',
        message: '邮箱 hr@example.com 缺少 MAIL_HR_AUTH_CODE（需网页端开启 IMAP/SMTP 后生成授权码），该账号已跳过',
      },
    ],
    accounts: [
      {
        key: 'qq',
        label: 'QQ邮箱',
        address: 'me@example.com',
        imapHost: 'imap.qq.com',
        smtpHost: 'smtp.qq.com',
        folders: ['INBOX', 'Junk'],
        mode: 'real',
      },
      {
        key: '163',
        label: '163邮箱',
        address: 'team@example.org',
        imapHost: 'imap.163.com',
        smtpHost: 'smtp.163.com',
        folders: ['INBOX'],
        mode: 'real',
      },
    ],
  },
];

export const HEALTH = { received: 14, deduped: 3, sent: 9, failed: 1, dlq: 1, sentMock: 9 };
