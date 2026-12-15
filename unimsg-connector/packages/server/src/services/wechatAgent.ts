/**
 * 账号隔离档的「微信助手」：脚本在用户自己的电脑上跑 RPA，主动连云端（不用公网 IP / 隧道）。
 * - 每个 LinkHub 账号一个助手令牌；
 * - 待发队列：网页「新建发送 → 微信」排队，助手来取走并回执；
 * - 上报：助手把本机收到的微信消息推到云端，归到这个账号的收件箱。
 *
 * 状态落在 `config.sqlitePath` 同目录的 `wechat-agents.json`：整文件原子写（临时文件 + rename），
 * 读取失败/内容损坏时安全回落到空状态，绝不让坏文件把助手整条链路带崩。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from '../config';

export interface AgentJob {
  id: string;
  kind: 'text';
  text: string;
  target: string;
  createdAt: string;
  status: 'pending' | 'claimed' | 'done' | 'failed';
  error?: string;
  /** 来源消息 traceId（隔离档回复消息时写入），便于回执排障与脚本侧幂等 */
  traceId?: string;
  /** 最近一次被助手取走的时间（epoch 毫秒），用于判断租约是否过期 */
  claimedAt?: number;
}

interface AgentState {
  tokens: Record<string, string>;
  queues: Record<string, AgentJob[]>;
  lastSeen: Record<string, number>;
}

/**
 * 默认租约：助手把任务取走后超过该时长仍未回执，就视为助手崩溃/响应丢失并重新发放，
 * 避免任务永久卡在 claimed 状态。可用 LINKHUB_WECHAT_AGENT_LEASE_MS 覆盖（毫秒）。
 */
export const AGENT_LEASE_MS = 120_000;
const LEASE_ENV = 'LINKHUB_WECHAT_AGENT_LEASE_MS';

/** 当前生效的租约时长；环境变量非法（非正数）时回落默认值 */
export function agentLeaseMs(): number {
  const raw = Number(process.env[LEASE_ENV]);
  return Number.isFinite(raw) && raw > 0 ? raw : AGENT_LEASE_MS;
}

let state: AgentState | undefined;

function file(): string {
  return join(dirname(config.sqlitePath), 'wechat-agents.json');
}

function emptyState(): AgentState {
  return { tokens: {}, queues: {}, lastSeen: {} };
}

/** 把读到的任意 JSON 收敛成合法状态：坏条目丢弃，缺字段补默认，绝不让损坏文件把服务带崩 */
function normalizeJob(raw: unknown): AgentJob | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const j = raw as Record<string, unknown>;
  if (typeof j.id !== 'string' || !j.id) return undefined;
  const status = j.status === 'pending' || j.status === 'claimed' || j.status === 'done' || j.status === 'failed'
    ? j.status
    : 'pending';
  const job: AgentJob = {
    id: j.id,
    kind: 'text',
    text: typeof j.text === 'string' ? j.text : '',
    target: typeof j.target === 'string' ? j.target : '',
    createdAt: typeof j.createdAt === 'string' ? j.createdAt : new Date().toISOString(),
    status,
  };
  if (typeof j.error === 'string') job.error = j.error;
  if (typeof j.traceId === 'string' && j.traceId) job.traceId = j.traceId;
  if (typeof j.claimedAt === 'number' && Number.isFinite(j.claimedAt)) job.claimedAt = j.claimedAt;
  return job;
}

function normalizeState(raw: unknown): AgentState {
  const out = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as { tokens?: unknown; queues?: unknown; lastSeen?: unknown };
  if (src.tokens && typeof src.tokens === 'object' && !Array.isArray(src.tokens)) {
    for (const [token, owner] of Object.entries(src.tokens as Record<string, unknown>)) {
      if (typeof owner === 'string' && owner) out.tokens[token] = owner;
    }
  }
  if (src.queues && typeof src.queues === 'object' && !Array.isArray(src.queues)) {
    for (const [owner, jobs] of Object.entries(src.queues as Record<string, unknown>)) {
      if (!Array.isArray(jobs)) continue;
      const kept: AgentJob[] = [];
      for (const rawJob of jobs) {
        const job = normalizeJob(rawJob);
        if (job) kept.push(job);
      }
      if (kept.length > 0) out.queues[owner] = kept;
    }
  }
  if (src.lastSeen && typeof src.lastSeen === 'object' && !Array.isArray(src.lastSeen)) {
    for (const [token, at] of Object.entries(src.lastSeen as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) out.lastSeen[token] = at;
    }
  }
  return out;
}

function load(): AgentState {
  if (state) return state;
  try {
    state = normalizeState(JSON.parse(readFileSync(file(), 'utf8')));
  } catch {
    // 文件不存在 / JSON 损坏 / 权限不足：安全回落到空状态，后续写入会原子覆盖旧文件
    state = emptyState();
  }
  return state;
}

/**
 * 原子写：先写同目录临时文件（0600），再 rename 覆盖目标。
 * rename 在同一文件系统内是原子的，读者要么看到完整的旧文件，要么看到完整的新文件；
 * 失败时清理临时文件，内存状态继续可用（落盘失败不影响本进程内使用）。
 */
function save(): void {
  if (!state) return;
  const target = file();
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    try {
      // Windows 的 chmod 能力有限（只支持只读位），失败时忽略；POSIX 下确保 0600。
      chmodSync(tmp, 0o600);
    } catch {
      // 忽略：不因权限位设置失败而丢弃本次写入
    }
    renameSync(tmp, target);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件可能根本没创建成功；清理失败不影响内存状态
    }
  }
}

/** 仅测试用：丢弃内存中的状态缓存，下一次访问重新从磁盘 load（模拟进程重启/切换数据目录） */
export function resetWechatAgentStateForTest(): void {
  state = undefined;
}

export function agentTokenFor(ownerId: string): string {
  const s = load();
  const existing = Object.entries(s.tokens).find(([, o]) => o === ownerId);
  if (existing) return existing[0];
  const token = randomBytes(24).toString('base64url');
  s.tokens[token] = ownerId;
  save();
  return token;
}

export function ownerForToken(token: string): string | undefined {
  const owner = load().tokens[token];
  return owner || undefined;
}

export function touchAgent(token: string): void {
  const s = load();
  s.lastSeen[token] = Date.now();
  save();
}

export function agentOnline(token: string): boolean {
  const t = load().lastSeen[token];
  return Boolean(t && Date.now() - t < 20_000);
}

export function enqueueWechat(ownerId: string, text: string, target: string, traceId?: string): AgentJob {
  const s = load();
  const job: AgentJob = {
    id: randomBytes(6).toString('hex'),
    kind: 'text',
    text,
    target,
    createdAt: new Date().toISOString(),
    status: 'pending',
    ...(typeof traceId === 'string' && traceId ? { traceId } : {}),
  };
  (s.queues[ownerId] ??= []).push(job);
  save();
  return { ...job };
}

/**
 * 取件：pending 的当然要发；claimed 但超过租约（助手崩溃/丢响应）的也重新发放，
 * 并把 claimedAt 刷新为本次取件时间（租约从重新发放起重新计时）。
 * `now` 可注入，便于单测确定性地验证租约边界。
 */
export function takePending(ownerId: string, now: number = Date.now()): AgentJob[] {
  const s = load();
  const lease = agentLeaseMs();
  const due = (s.queues[ownerId] ?? []).filter((j) =>
    j.status === 'pending'
    // 旧数据可能没有 claimedAt：视为早已过期，别让任务永久卡住
    || (j.status === 'claimed' && (typeof j.claimedAt !== 'number' || now - j.claimedAt >= lease)));
  if (due.length === 0) return [];
  for (const j of due) {
    j.status = 'claimed';
    j.claimedAt = now;
  }
  save();
  return due.map((j) => ({ ...j }));
}

export function finishJob(ownerId: string, id: string, ok: boolean, error?: string): boolean {
  const s = load();
  const job = (s.queues[ownerId] ?? []).find((j) => j.id === id);
  if (!job) return false;
  job.status = ok ? 'done' : 'failed';
  if (ok) delete job.error;
  else job.error = error;
  save();
  return true;
}

/** 待处理总数（含已被取走但尚未回执的在途任务） */
export function pendingCount(ownerId: string): number {
  return (load().queues[ownerId] ?? []).filter((j) => j.status === 'pending' || j.status === 'claimed').length;
}
