/**
 * 微信助手队列服务单测（离线、无网络）：
 *  - 令牌稳定（重启后仍是同一个）与 owner 隔离；
 *  - 入队 / 取件 / 回执（成功、失败带原因）；
 *  - 租约过期后重新发放 claimed 任务并刷新 claimedAt（不因助手崩溃永久卡住）；
 *  - 文件持久化 + 原子写（不留临时文件、POSIX 下 0600）+ 损坏文件安全回落。
 *
 * 状态文件路径由 config.sqlitePath 的目录决定：每个用例切到临时目录并清空模块缓存，
 * 不碰开发机真实数据目录；`now` 通过 takePending 的第二参数注入，时间边界确定可复现。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config';
import { makeTempDir } from '../utils/tempDir';
import {
  AGENT_LEASE_MS,
  agentLeaseMs,
  agentOnline,
  agentTokenFor,
  enqueueWechat,
  finishJob,
  ownerForToken,
  pendingCount,
  resetWechatAgentStateForTest,
  takePending,
  touchAgent,
  type AgentJob,
} from './wechatAgent';

const originalSqlitePath = config.sqlitePath;
const originalLeaseEnv = process.env.LINKHUB_WECHAT_AGENT_LEASE_MS;
let dir = '';

function stateFile(): string {
  return join(dirname(config.sqlitePath), 'wechat-agents.json');
}

interface RawState {
  tokens: Record<string, string>;
  queues: Record<string, AgentJob[]>;
  lastSeen: Record<string, number>;
}

function readState(): RawState {
  return JSON.parse(readFileSync(stateFile(), 'utf8')) as RawState;
}

function tmpFiles(): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

beforeEach(() => {
  dir = makeTempDir('linkhub-wechat-agent-');
  config.sqlitePath = join(dir, 'linkhub.db');
  resetWechatAgentStateForTest();
  delete process.env.LINKHUB_WECHAT_AGENT_LEASE_MS;
});

afterEach(() => {
  resetWechatAgentStateForTest();
  config.sqlitePath = originalSqlitePath;
  if (originalLeaseEnv === undefined) delete process.env.LINKHUB_WECHAT_AGENT_LEASE_MS;
  else process.env.LINKHUB_WECHAT_AGENT_LEASE_MS = originalLeaseEnv;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('令牌稳定：同账号反复取到同一令牌，重启后仍有效；一个令牌只对应一个 owner', () => {
  const token = agentTokenFor('owner-a');
  assert.match(token, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(agentTokenFor('owner-a'), token, '同一账号必须复用既有令牌');
  assert.equal(ownerForToken(token), 'owner-a');

  const other = agentTokenFor('owner-b');
  assert.notEqual(other, token);
  assert.equal(ownerForToken(other), 'owner-b');
  assert.equal(ownerForToken('not-a-real-token'), undefined);
  assert.equal(ownerForToken(''), undefined);

  // 模拟进程重启：清掉内存缓存，令牌从磁盘恢复
  resetWechatAgentStateForTest();
  assert.equal(agentTokenFor('owner-a'), token);
  assert.equal(ownerForToken(token), 'owner-a');

  // 在线状态：未心跳离线，心跳后在线
  assert.equal(agentOnline(token), false);
  touchAgent(token);
  assert.equal(agentOnline(token), true);
});

test('owner 隔离：队列、取件与回执按账号隔离，互不可见', () => {
  const jobA = enqueueWechat('owner-a', '给 A 的回复', '张三');
  const jobB = enqueueWechat('owner-b', '给 B 的回复', '李四');
  assert.equal(pendingCount('owner-a'), 1);
  assert.equal(pendingCount('owner-b'), 1);

  assert.deepEqual(takePending('owner-b').map((j) => j.id), [jobB.id]);
  assert.deepEqual(takePending('owner-a').map((j) => j.id), [jobA.id]);

  // 不能替别的账号回执
  assert.equal(finishJob('owner-b', jobA.id, true), false);
  assert.equal(finishJob('owner-a', jobA.id, true), true);
  assert.equal(pendingCount('owner-a'), 0);
  assert.equal(pendingCount('owner-b'), 1);

  // 给 B 新入队的任务不会出现在 A 的待处理计数里
  enqueueWechat('owner-b', 'B 的第二条', '王五');
  assert.equal(pendingCount('owner-a'), 0);
  assert.equal(pendingCount('owner-b'), 2);
});

test('入队/取件/回执：traceId 随任务透传，取走即 claimed，回执后不再下发', () => {
  const job = enqueueWechat('owner-a', '  回复内容  ', '文件传输助手', 'trace-123');
  assert.equal(job.kind, 'text');
  assert.equal(job.text, '  回复内容  ');
  assert.equal(job.target, '文件传输助手');
  assert.equal(job.status, 'pending');
  assert.equal(job.traceId, 'trace-123');
  assert.equal(job.claimedAt, undefined);

  // 不带 traceId 的旧调用方式保持兼容
  const legacy = enqueueWechat('owner-a', 'legacy', '张三');
  assert.equal(legacy.traceId, undefined);
  assert.equal(pendingCount('owner-a'), 2);

  const taken = takePending('owner-a');
  assert.deepEqual(taken.map((j) => j.id), [job.id, legacy.id]);
  assert.ok(taken.every((j) => j.status === 'claimed' && typeof j.claimedAt === 'number'));
  assert.equal(taken[0].traceId, 'trace-123');
  assert.equal(taken[0].text, '  回复内容  ');
  // 取走后的任务在租约内不会再次下发
  assert.deepEqual(takePending('owner-a'), []);
  assert.equal(pendingCount('owner-a'), 2, '在途（claimed）任务仍计入待处理');

  // 成功回执
  assert.equal(finishJob('owner-a', job.id, true), true);
  assert.equal(pendingCount('owner-a'), 1);
  // 失败回执带原因，并落盘
  assert.equal(finishJob('owner-a', legacy.id, false, '找不到聊天窗口'), true);
  assert.equal(pendingCount('owner-a'), 0);
  assert.equal(readState().queues['owner-a'].find((j) => j.id === legacy.id)?.error, '找不到聊天窗口');
  assert.equal(readState().queues['owner-a'].find((j) => j.id === job.id)?.status, 'done');
  // 不存在的任务
  assert.equal(finishJob('owner-a', 'missing', true), false);
});

test('租约过期重取：claimed 超过租约后重新发放并刷新 claimedAt，回执后不再重发', () => {
  const t0 = 1_000_000_000_000;
  const job = enqueueWechat('owner-a', '回复', '张三', 'trace-lease');
  assert.deepEqual(takePending('owner-a', t0).map((j) => j.id), [job.id]);

  // 租约内不重发
  assert.deepEqual(takePending('owner-a', t0 + AGENT_LEASE_MS - 1), []);
  // 到达租约边界：重新发放同一任务，claimedAt 刷新为本次取件时间
  const retaken = takePending('owner-a', t0 + AGENT_LEASE_MS);
  assert.equal(retaken.length, 1);
  assert.equal(retaken[0].id, job.id);
  assert.equal(retaken[0].status, 'claimed');
  assert.equal(retaken[0].claimedAt, t0 + AGENT_LEASE_MS);
  assert.equal(retaken[0].traceId, 'trace-lease');
  assert.equal(retaken[0].text, '回复');
  // 刷新后租约重新计时
  assert.deepEqual(takePending('owner-a', t0 + AGENT_LEASE_MS + 1), []);
  assert.equal(readState().queues['owner-a'][0].claimedAt, t0 + AGENT_LEASE_MS);

  // 回执后即使远超租约也不会再下发
  assert.equal(finishJob('owner-a', job.id, true), true);
  assert.deepEqual(takePending('owner-a', t0 + AGENT_LEASE_MS * 10), []);

  // 旧数据里 claimed 但缺 claimedAt：视为早已过期，避免任务永久卡住
  writeFileSync(stateFile(), JSON.stringify({
    tokens: {},
    queues: {
      'owner-legacy': [{
        id: 'old-job', kind: 'text', text: '旧任务', target: '张三',
        createdAt: new Date(t0).toISOString(), status: 'claimed',
      }],
    },
    lastSeen: {},
  }), 'utf8');
  resetWechatAgentStateForTest();
  const legacy = takePending('owner-legacy', t0);
  assert.deepEqual(legacy.map((j) => j.id), ['old-job']);
  assert.equal(legacy[0].claimedAt, t0);
});

test('租约可配置：LINKHUB_WECHAT_AGENT_LEASE_MS 覆盖默认值，非法值回落默认', () => {
  assert.equal(agentLeaseMs(), AGENT_LEASE_MS);

  process.env.LINKHUB_WECHAT_AGENT_LEASE_MS = '5000';
  assert.equal(agentLeaseMs(), 5000);
  const job = enqueueWechat('owner-a', 'x', 'y');
  const t0 = 5_000_000;
  takePending('owner-a', t0);
  assert.deepEqual(takePending('owner-a', t0 + 4999), []);
  assert.equal(takePending('owner-a', t0 + 5000)[0]?.id, job.id);

  for (const bad of ['abc', '0', '-100', '']) {
    process.env.LINKHUB_WECHAT_AGENT_LEASE_MS = bad;
    assert.equal(agentLeaseMs(), AGENT_LEASE_MS, `非法租约值 ${JSON.stringify(bad)} 应回落默认`);
  }
});

test('持久化 + 原子写：重启后令牌与队列仍在，0600，无临时文件残留', () => {
  const token = agentTokenFor('owner-a');
  const job = enqueueWechat('owner-a', '重启后还要发', '张三', 'trace-persist');

  // 已落盘且内容完整
  const path = stateFile();
  assert.equal(existsSync(path), true);
  const raw = readState();
  assert.equal(raw.tokens[token], 'owner-a');
  assert.equal(raw.queues['owner-a'][0].id, job.id);
  assert.equal(raw.queues['owner-a'][0].traceId, 'trace-persist');
  assert.equal(raw.queues['owner-a'][0].status, 'pending');

  // 原子写完成：目录里不残留临时文件
  assert.deepEqual(tmpFiles(), []);
  // POSIX 下文件权限必须是 0600（Windows 的 chmod 只支持只读位，跳过权限位断言）
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }

  // 模拟进程重启：清内存缓存后重新从磁盘 load
  resetWechatAgentStateForTest();
  assert.equal(agentTokenFor('owner-a'), token);
  assert.equal(pendingCount('owner-a'), 1);
  const taken = takePending('owner-a');
  assert.deepEqual(taken.map((j) => j.id), [job.id]);
  assert.equal(taken[0].traceId, 'trace-persist');

  // 多次保存（心跳 / 回执 / 再入队）后依旧无临时文件、JSON 仍合法
  touchAgent(token);
  assert.equal(finishJob('owner-a', job.id, true), true);
  enqueueWechat('owner-a', '再来一条', '李四');
  assert.deepEqual(tmpFiles(), []);
  assert.equal(readState().queues['owner-a'].length, 2);
  assert.equal(readState().queues['owner-a'].find((j) => j.id === job.id)?.status, 'done');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test('load 损坏安全回落：坏 JSON / 错误结构不抛错，后续可重建并覆盖', () => {
  mkdirSync(dir, { recursive: true });

  // 1) 彻底坏掉的 JSON
  writeFileSync(stateFile(), '{ not-json', 'utf8');
  resetWechatAgentStateForTest();
  assert.equal(pendingCount('owner-a'), 0);
  assert.equal(ownerForToken('whatever'), undefined);
  const token = agentTokenFor('owner-a'); // 仍能生成新令牌，不抛错
  assert.equal(ownerForToken(token), 'owner-a');
  const job = enqueueWechat('owner-a', '恢复后的任务', '张三');
  assert.equal(pendingCount('owner-a'), 1);
  assert.equal(readState().queues['owner-a'][0].id, job.id, '新写入应原子覆盖损坏文件');

  // 2) 合法 JSON 但结构损坏：坏字段/坏条目被安全丢弃，好的任务保留
  writeFileSync(stateFile(), JSON.stringify({
    tokens: null,
    queues: {
      'owner-a': 'not-an-array',
      'owner-b': [
        { id: 1 },
        null,
        { id: 'ok', text: '正常任务', target: '张三', status: 'pending' },
      ],
    },
    lastSeen: [],
  }), 'utf8');
  resetWechatAgentStateForTest();
  assert.equal(pendingCount('owner-a'), 0);
  assert.equal(agentTokenFor('owner-c'), agentTokenFor('owner-c'), '损坏文件不影响后续正常使用');
  const takenB = takePending('owner-b');
  assert.deepEqual(takenB.map((j) => j.id), ['ok']);
  assert.equal(takenB[0].text, '正常任务');
  assert.deepEqual(tmpFiles(), []);
});
