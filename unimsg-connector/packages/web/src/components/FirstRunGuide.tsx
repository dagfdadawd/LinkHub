/**
 * 首启引导：真实服务下还没有收到任何消息时，给出「3 步上手」。
 *
 * 客户化（白号 P1-5/P2-9 / 问题④）：
 *  - 首屏只说人话（「欢迎使用」/「示例消息」），不再出现「后端已连上」这类说法；
 *  - 不把 DINGTALK_AES_TOKEN 这类环境变量名堆给客户；管理员项折叠为「需要管理员配置（N 项）」；
 *  - 主 CTA：「去连接账号」；次 CTA：「先体验演示（注入示例消息）」；
 *  - 去掉指向不存在按钮的文案（不再写「到平台账号页点连接本人账号」）；
 *  - 开发者命令收进折叠区，普通客户默认看不到。
 *
 * 设计约束（为了零学习成本 + 可独立单测）：
 *  - 纯 props 驱动：不直接读 store，页面负责把 AppState 的关键字段传进来；
 *  - localStorage 可注入：key = linkhub.firstRunDismissed，读写失败一律降级为「未关闭」；
 *  - 显示条件严格：非 Mock 演示 + **当前账号** 0 条消息 + 未点过「知道了」。
 *    不再看进程级的 `health.received`：那是「本机服务收到的消息数」（可能是别人的账号、
 *    重启后还会归零），用它判断会让成员账号的空收件箱既看不到引导、又显示「没有匹配的会话」。
 */
import type { ConnectionRole } from '../hooks/useConnectionAccess';
import { useState } from 'react';
import { Button, Tag, Typography } from 'antd';
import { ArrowRightOutlined, PlayCircleOutlined, DesktopOutlined } from '@ant-design/icons';
import type { AccountInfo } from '../services/api';
import type { RealtimeStatus } from '../services/realtime';
import { Platform } from '../types';
import { platformMeta } from '../utils/format';
import { humanizeMissingKeys } from '../features/connect/appConfigFields';
import { PlatformGlyph } from './PlatformGlyph';
import './welcome.css';
import { FIRST_RUN_DISMISS_KEY, ONBOARDING_STATE_META } from '../utils/onboarding';
import type { OnboardingStep } from '../services/api';

/** 「知道了」标记沿用统一 key（与 onboarding 横幅分开；设置里可一起重置） */
export { FIRST_RUN_DISMISS_KEY };

/** 冒烟脚本默认后端地址：VITE_API_BASE 未配置成绝对地址时的回退值 */
export const DEFAULT_SMOKE_BASE = 'http://127.0.0.1:3001';

/** 可注入的最小存储接口：测试传内存实现即可，不依赖 jsdom 的 localStorage */
export type FirstRunStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** 四类数据源的展示顺序（与侧边栏 / 账号页一致） */
const PLATFORM_ORDER: Platform[] = [Platform.FEISHU, Platform.DINGTALK, Platform.WECHAT, Platform.MAIL];

/** 本次实际通道：real=真实平台，mock=演示模式（演示模式绝不伪装成已连接） */
const MODE_META: Record<string, { label: string; color: string }> = {
  real: { label: '真实平台', color: 'success' },
  mock: { label: '演示模式', color: 'warning' },
};

/** 连接状态：用普通用户能懂的话如实说明同步质量 */
const CONNECTION_META: Record<RealtimeStatus, { label: string; color: string }> = {
  connected: { label: '消息同步正常', color: 'success' },
  reconnecting: { label: '正在重新连接…', color: 'warning' },
  offline: { label: '暂时连不上', color: 'error' },
};

const COPY_TOOLTIPS: [string, string] = ['复制命令', '已复制'];

/** 默认存储：localStorage 在隐私模式 / SSR 下可能抛错，读取失败按「未关闭」处理 */
function defaultStorage(): FirstRunStorage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** 读取「知道了」标记；存储不可用或抛错时按未关闭处理（引导优先展示） */
export function readFirstRunDismissed(storage?: FirstRunStorage): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(FIRST_RUN_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

/** 空首启判定（与「知道了」无关）：真实服务 + **当前账号** 收件箱为空 */
export function isEmptyFirstRun(input: {
  demoMode: boolean;
  messageCount: number;
}): boolean {
  return !input.demoMode && input.messageCount === 0;
}

/** 显示条件（严格）：空首启 && 用户没点过「知道了」 */
export function shouldShowFirstRun(input: {
  demoMode: boolean;
  messageCount: number;
  dismissed: boolean;
}): boolean {
  return isEmptyFirstRun(input) && !input.dismissed;
}

/** 冒烟命令里的后端地址：优先用实际 VITE_API_BASE；相对路径（同源部署）回退默认端口 */
export function smokeBaseUrl(apiBase?: string): string {
  const base = (apiBase ?? '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(base) ? base : DEFAULT_SMOKE_BASE;
}

/** 可一键复制的命令行（Typography.Text copyable，命令本身也可见可选中） */
function Command({ text }: { text: string }) {
  return (
    <Typography.Text className="first-run-guide__cmd" code copyable={{ text, tooltips: COPY_TOOLTIPS }}>
      {text}
    </Typography.Text>
  );
}

export interface FirstRunGuideProps {
  /** 前端 Mock 演示模式（true 时永不显示） */
  demoMode: boolean;
  /** 当前收件箱消息数（>0 时说明已有数据，不显示） */
  messageCount: number;
  /** /api/accounts 的平台通道状态（mode / missing 用于展示） */
  accounts: AccountInfo[];
  /** 实时连接状态（如实展示，不参与显示条件） */
  connection: RealtimeStatus;
  /** 可注入的本地存储（测试 / SSR 用）；默认 window.localStorage */
  storage?: FirstRunStorage | null;
  role?: ConnectionRole;
  steps?: OnboardingStep[];
  /** 实际后端地址（来自 VITE_API_BASE），用于生成可复制的冒烟命令 */
  apiBase?: string;
  /** 是否仍在加载：加载中不显示，避免数据未就绪时误报「空收件箱」 */
  loading?: boolean;
  /** 加载错误：请求失败时绝不显示（不能在校验服务不可用时谎称已连接） */
  error?: string | null;
  /** 来自 onboarding steps：needs_admin/needs_install 数量（与横幅统一口径） */
  needsAdminCount?: number;
  /** 来自 onboarding steps：needs_user_auth 数量（可自己登录/添加） */
  needsAuthCount?: number;
  /** 去「连接账号」授权中心（主 CTA） */
  onOpenConnect?: () => void;
  /** 先体验演示：注入一条示例消息（次 CTA） */
  onDemo?: () => Promise<void> | void;
  onDesktop?: () => void;
  /** 点「知道了」后通知页面（页面据此把注入入口放回空态） */
  onDismiss?: () => void;
}

export function FirstRunGuide({
  demoMode,
  messageCount,
  accounts,
  connection,
  storage,
  role = 'legacy',
  steps,
  apiBase,
  loading = false,
  error = null,
  needsAdminCount,
  needsAuthCount,
  onOpenConnect,
  onDemo,
  onDesktop,
  onDismiss,
}: FirstRunGuideProps) {
  const [starting, setStarting] = useState(false);
  const resolvedStorage = storage === undefined ? defaultStorage() : storage ?? undefined;
  const isolated = role === 'isolated';
  const machine = role === 'owner' || role === 'legacy';
  const platforms = isolated ? [Platform.MAIL, Platform.DINGTALK, Platform.FEISHU] : PLATFORM_ORDER;
  const [dismissed, setDismissed] = useState(() => readFirstRunDismissed(resolvedStorage));

  // 诚实性优先：加载中/加载失败时不显示引导（失败时页面上方已有错误 Alert）
  if (loading || error) return null;
  if (!shouldShowFirstRun({ demoMode, messageCount, dismissed })) return null;

  const connectionMeta = CONNECTION_META[connection];
  const smokeCommand = `python scripts/smoke.py ${smokeBaseUrl(apiBase)}`;

  /** 缺配置的平台（折叠展示数量，不暴露 env 键名） */
  const platformsMissingConfig = platforms.map((platform) => {
    const account = accounts.find((item) => item.platform === platform);
    const missing = account?.missing ?? [];
    return { platform, count: missing.length, names: humanizeMissingKeys(missing) };
  }).filter((item) => item.count > 0);
  // 本机档只有飞书需要企业管理员开通；隔离档飞书由账号自己填应用凭据（与 onboarding steps 口径一致），
  // 邮箱/钉钉/隔离档飞书都可自助。与首启横幅统一口径：管理员数量优先用 onboarding steps 的 needs_admin 计数。
  const adminPlatforms = platformsMissingConfig.filter((item) => item.platform === 'feishu' && !isolated);
  const selfServicePlatforms = platformsMissingConfig.filter((item) =>
    item.platform === 'mail' || item.platform === 'dingtalk' || (isolated && item.platform === 'feishu'));
  const adminPlatformCount = needsAdminCount ?? adminPlatforms.length;

  const handleDismiss = () => {
    try {
      resolvedStorage?.setItem(FIRST_RUN_DISMISS_KEY, '1');
    } catch {
      // 隐私模式 / 存储不可写时也不阻塞关闭：本次会话内隐藏即可
    }
    setDismissed(true);
    onDismiss?.();
  };

  return (
    <section className="first-run-guide" data-testid="first-run-guide" aria-label="首次上手引导">
      <div className="welcome">
        <div className="welcome__intro">
          <div className="welcome__title">
            <div className="welcome__brand">欢迎使用 LinkHub</div>
            <h1>把各个平台的消息<br/>放到一个收件箱</h1>
            <p>{isolated ? '连接自己的邮箱、钉钉或飞书。也可以先用两条模拟消息，试试核对信息、转待办和回复。'
              : role === 'member' ? '你是本机成员，可以先用两条模拟消息练习。平台连接由这台电脑的主人账号管理。'
              : machine ? '从群聊里核对信息，转成待办，再回到原会话答复。用两条示例试一遍，或直接连接自己的账号。'
              : '用两条模拟消息核对信息、转成待办，再回原会话答复。'}</p>
            <div className="welcome__buttons">
              {isolated && onOpenConnect && <Button type="primary" size="large" onClick={onOpenConnect}>
                去连接账号 <ArrowRightOutlined />
              </Button>}
              {onDemo && <Button size="large" type={isolated ? 'default' : 'primary'} loading={starting} icon={<PlayCircleOutlined aria-hidden="true" />}
                onClick={async () => { setStarting(true); try { await onDemo(); } finally { setStarting(false); } }}>
                体验钉钉和飞书演练
              </Button>}
              {onDesktop && <Button size="large" icon={<DesktopOutlined aria-hidden="true" />} onClick={onDesktop}>使用桌面客户端</Button>}
            </div>
            {!isolated && onOpenConnect && <button type="button" className="welcome__link" onClick={onOpenConnect}>{machine ? '去连接账号' : '查看连接权限'} <ArrowRightOutlined /></button>}
          </div>
          <section className="welcome__case" aria-label="钉钉和飞书模拟案例">
            <div className="welcome__case-head"><strong>答辩安排</strong><span>模拟示例</span></div>
            {([
              [Platform.FEISHU, '陈老师', '请核对教室、签到时间和设备情况。'],
              [Platform.DINGTALK, '赛务协调群', '实训楼 B302，13:30 前签到，投影仪和麦克风已调试好。'],
            ] as const).map(([platform, title, note]) => (
              <div key={platform} className="welcome__case-row">
                <span className={'welcome__icon welcome__icon--' + platform}><PlatformGlyph platform={platform} size={21} /></span>
                <div><strong>{title}</strong><span>{platformMeta(platform).name}</span><p>{note}</p></div>
              </div>
            ))}
            <p className="welcome__privacy">演练中的飞书和钉钉都是模拟消息，回复不会外发。</p>
          </section>
        </div>
        <div className="welcome__state"><div><strong>平台连接</strong><Tag color={connectionMeta.color}>{connectionMeta.label}</Tag></div>
          {onOpenConnect && <Button type="link" size="small" onClick={onOpenConnect}>{machine || isolated ? '去「连接账号」查看状态' : '查看本机权限说明'} <ArrowRightOutlined /></Button>}
        </div>

        <div className="first-run-guide__modes" data-testid="first-run-modes">

          {platforms.map((platform) => {
            const account = accounts.find((item) => item.platform === platform);
            const meta = platformMeta(platform);
            const modeMeta = account?.mode ? MODE_META[account.mode] : undefined;
            const step = steps?.find((s) => s.id === platform);
            const status = step ? ONBOARDING_STATE_META[step.state] : undefined;
            return (
              <span
                className="first-run-guide__mode-item"
                key={platform}
                data-testid={`first-run-mode-${platform}`}
              >
                <Tag color={isolated ? status?.tagColor : modeMeta?.color ?? 'default'}>
                  {meta.name} · {isolated ? status?.label ?? '待检测' : modeMeta?.label ?? '通道未知'}
                </Tag>
              </span>
            );
          })}
          {machine && (adminPlatformCount > 0 || adminPlatforms.length > 0 || selfServicePlatforms.length > 0) ? (
            <details className="first-run-guide__admin" data-testid="first-run-admin-config">
              <summary>
                {adminPlatformCount > 0 ? `需要管理员配置（${adminPlatformCount} 个平台）` : '还缺账号配置'}
                {(needsAuthCount ?? 0) > 0
                  ? ` · 另有 ${needsAuthCount} 项可自己登录/添加`
                  : ''}
              </summary>
              <ul>
                {adminPlatforms.map((item) => (
                  <li key={item.platform}>
                    {platformMeta(item.platform).name}：{item.count} 项待配置（{item.names.join('、')}）
                    ——需要企业管理员在平台后台开通；也可以把「连接账号」里的清单发给管理员。
                  </li>
                ))}
                {selfServicePlatforms.length > 0 ? (
                  <li>
                    {selfServicePlatforms.map((item) => platformMeta(item.platform).name).join('、')}
                    ：可以自己添加/登录（打开「连接账号」按卡片操作即可；邮箱只需授权码，钉钉需企业已开启 CLI 访问）。
                  </li>
                ) : null}
              </ul>
            </details>
          ) : null}
        </div>

        <div className="welcome__footer">
        {machine && <details className="first-run-guide__dev">
          <summary>开发者工具（源码版）</summary>
          <div className="first-run-guide__dev-body">
            <div className="first-run-guide__dev-row">
              <span>冒烟脚本（在 unimsg-connector/ 下）：</span>
              <Command text={smokeCommand} />
            </div>
            <div className="first-run-guide__dev-row">
              <span>平台自检：</span>
              <Command text="pnpm run doctor" />
            </div>
            <div className="first-run-guide__dev-row">
              <span>启动后端：</span>
              <Command text="pnpm --filter @unimsg/server start" />
            </div>
            <div className="first-run-guide__dev-row">
              <span>启动前端：</span>
              <Command text="pnpm --filter @unimsg/web dev" />
            </div>
          </div>
        </details>}

          <Button size="small" type="text" onClick={handleDismiss}>知道了</Button>
        </div>
      </div>
    </section>
  );
}
