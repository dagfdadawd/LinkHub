/** 飞书、钉钉本人账号的会话与人员查询。 */
import { Platform, type DingtalkRecipient } from '@unimsg/shared';
import { config } from '../config';
import { identityChannelsReal } from './identity';
import {
  classifyDwsFailure, createSpawnRunner, dingtalkPersonalClient, scopedDingtalkReady,
} from '../connectors/dingtalkPersonal';
import { dingtalkAccountsEnabled } from './dingtalkAccountContext';
import { feishuOwnerReady, feishuUserAuth } from '../connectors/feishuUserAuth';
import { fetchUserChats } from '../connectors/feishuUserReceive';

export interface DirectoryEntry {
  /** 已有会话 ID，或用于发起单聊的人员 ID */
  id: string;
  name: string;
  type: 'p2p' | 'group';
  dingtalkRecipient?: DingtalkRecipient;
}

export interface DirectoryResult {
  platform: Platform;
  /** 本平台能不能提供名录 */
  available: boolean;
  /** 不可用时的中文原因（给用户看） */
  reason?: string;
  items: DirectoryEntry[];
  /** 名单来源：本人会话列表 / 平台通讯录 */
  source?: string;
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; result: DirectoryResult }>();

function unavailable(platform: Platform, reason: string): DirectoryResult {
  return { platform, available: false, reason, items: [] };
}

async function listFeishu(): Promise<DirectoryResult> {
  try {
    const token = await feishuUserAuth().accessToken();
    const res = await fetchUserChats(token, { pageSize: 100, maxChats: 2000, baseUrl: config.platforms.feishu.baseUrl });
    const items: DirectoryEntry[] = res.chats
      .filter((c) => Boolean(c.chatId))
      .map((c) => ({
        id: c.chatId,
        name: (c.name ?? '').trim() || c.chatId,
        type: c.chatMode === 'p2p' ? 'p2p' : 'group',
      }));
    return {
      platform: Platform.FEISHU,
      available: true,
      items,
      source: (res.p2pIncluded === false ? '飞书当前仅能列群聊，请通过通讯录查找同事' : '飞书本人账号可见的会话')
        + (res.truncated ? '（前 2000 个）' : ''),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 未授权这类错误自带「去哪点哪」的指引，别再追加一遍，否则同一句授权说明会出现两次
    const hint = msg.includes('授权') ? '' : '需要先在「连接账号」页完成飞书本人账号授权。';
    return unavailable(Platform.FEISHU, `飞书会话名录不可用：${msg}${hint}`);
  }
}

interface FeishuContactResponse {
  code?: number;
  data?: {
    items?: Array<{
      id?: string;
      meta_data?: { chat_id?: string; i18n_names?: Record<string, string> };
    }>;
    has_more?: boolean;
  };
}

async function searchFeishu(query: string): Promise<DirectoryResult> {
  const platform = Platform.FEISHU;
  try {
    const token = await feishuUserAuth().accessToken();
    const res = await fetch(`${config.platforms.feishu.baseUrl}/open-apis/contact/v3/users/search?page_size=20`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(8_000),
    });
    const result = await res.json() as FeishuContactResponse;
    if (!res.ok || result.code !== 0) {
      const scopeHint = config.feishuAuth.scopes.includes('contact:user:search')
        ? ''
        : '在「平台设置 → 飞书」启用按姓名查通讯录，重启后再';
      return unavailable(platform, `飞书通讯录查询失败。请确认飞书应用已开通「搜索用户」权限，${scopeHint}在「连接账号」中重新授权飞书本人账号。`);
    }
    const items = (result.data?.items ?? []).flatMap((row): DirectoryEntry[] => {
      if (!row.id?.startsWith('ou_')) return [];
      const names = row.meta_data?.i18n_names ?? {};
      const id = row.meta_data?.chat_id?.startsWith('oc_') ? row.meta_data.chat_id : row.id;
      return [{ id, name: names.zh_cn || names.en_us || Object.values(names)[0] || row.id, type: 'p2p' }];
    });
    const source = result.data?.has_more ? '飞书通讯录（还有更多结果，请缩小搜索范围）' : '飞书通讯录';
    return { platform, available: true, items, source };
  } catch {
    return unavailable(platform, '飞书通讯录暂时不可用。请确认本人账号已授权并检查网络连接。');
  }
}

async function runDingtalk(args: string[]) {
  const { bin, profile } = config.identity.dingtalk;
  const result = dingtalkAccountsEnabled()
    ? await dingtalkPersonalClient().run([...args, '-f', 'json'], { timeoutMs: 20_000 })
    : await createSpawnRunner(bin)([...args, '-f', 'json', ...(profile ? ['--profile', profile] : [])], {
      timeoutMs: 20_000,
    });
  if (result.code !== 0) {
    throw new Error(classifyDwsFailure(result, 'dws').message);
  }
  const parsed = JSON.parse(result.stdout);
  if (parsed?.error || parsed?.success === false) throw new Error('钉钉未返回可用名录');
  return parsed;
}

async function searchDingtalk(query: string): Promise<DirectoryResult> {
  const platform = Platform.DINGTALK;
  try {
    const response = await runDingtalk(['contact', 'user', 'search', '--query', query]);
    const rows = response?.result ?? response?.data?.result;
    const items = (Array.isArray(rows) ? rows : []).flatMap((row): DirectoryEntry[] => {
      const employee = row?.orgEmployeeModel;
      const openId = row?.openDingTalkId ?? employee?.openDingTalkId;
      const userId = row?.userId ?? employee?.userId;
      const id = openId || userId;
      if (typeof id !== 'string' || !id.trim()) return [];
      const name = row?.name || row?.userName || employee?.orgUserName || row?.nick;
      return [{
        id,
        name: typeof name === 'string' ? name : id,
        type: 'p2p',
        dingtalkRecipient: { id, type: openId ? 'openDingTalkId' : 'userId' },
      }];
    }).slice(0, 20);
    return { platform, available: true, items, source: '钉钉通讯录' };
  } catch {
    return unavailable(platform, '钉钉通讯录暂时不可用。请先连接钉钉本人账号，并确认企业已开启 CLI 访问。');
  }
}

/**
 * 钉钉会话名录读取最近可见的群聊与单聊。
 */
async function listDingtalk(): Promise<DirectoryResult> {
  let parsed;
  try {
    parsed = await runDingtalk(['chat', '+chat-list', '--types', 'group,p2p', '--page-size', '100',
      '--page-all', '--page-limit', '2']);
  } catch {
    return unavailable(Platform.DINGTALK, '连接钉钉本人账号后可查看该账号的会话名录。');
  }
  const rows = parsed?.chats ?? parsed?.data?.chats ?? parsed?.result?.chats;
  const chats: any[] = Array.isArray(rows) ? rows : [];
  const items: DirectoryEntry[] = chats
    .filter((c) => Boolean(c?.openConversationId))
    .map((c) => ({
      id: String(c.openConversationId),
      name: String(c.name ?? '').trim() || String(c.openConversationId),
      // 钉钉把单聊投影成 conversationType=direct
      type: (c.conversationType === 'direct' || c.conversationType === 'p2p' || c.chatMode === 'p2p') ? 'p2p' : 'group',
    }));
  return {
    platform: Platform.DINGTALK,
    available: true,
    items,
    source: '钉钉本人账号加入的会话（群聊 + 单聊，含真实群名）',
  };
}

/** 列出某平台可用于「发送给」的目标（带缓存，避免每次开弹窗都打平台接口） */
export async function listDirectory(platform: Platform, query?: string): Promise<DirectoryResult> {
  if (dingtalkAccountsEnabled()) {
    // 隔离档：只查当前登录账号自己的平台授权，且不复用进程级缓存（避免串号）
    if (platform === Platform.DINGTALK) {
      if (!scopedDingtalkReady()) return unavailable(platform, '请先在当前 LinkHub 账号连接自己的钉钉。');
      return query ? searchDingtalk(query) : listDingtalk();
    }
    if (platform === Platform.FEISHU) {
      if (!feishuOwnerReady()) return unavailable(platform, '请先在当前 LinkHub 账号连接自己的飞书。');
      return query ? searchFeishu(query) : listFeishu();
    }
    return unavailable(platform, '请先在当前 LinkHub 账号连接自己的钉钉或飞书。');
  }
  if (!identityChannelsReal(platform)) return unavailable(platform, '当前为模拟通道，可使用收件箱中的演示会话。');
  if (query && platform === Platform.FEISHU) return searchFeishu(query);
  if (query && platform === Platform.DINGTALK) return searchDingtalk(query);
  const hit = cache.get(platform);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.result;

  let result: DirectoryResult;
  if (platform === Platform.FEISHU) {
    result = await listFeishu();
  } else if (platform === Platform.DINGTALK) {
    result = await listDingtalk();
  } else if (platform === Platform.WECHAT) {
    result = unavailable(Platform.WECHAT, '微信走 RPA 通道，按好友昵称/群名定位，无通讯录名录。');
  } else {
    result = unavailable(platform, '该通道可通过已收到的会话选择收件人。');
  }

  if (result.available) cache.set(platform, { at: Date.now(), result });
  return result;
}

/** 用户更换授权或注销时，不继续展示旧账号的会话名录。 */
export function resetDirectoryCache(): void {
  cache.clear();
}
