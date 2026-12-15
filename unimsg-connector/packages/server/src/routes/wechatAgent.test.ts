/**
 * 微信助手 HTTP 契约测试（127.0.0.1 回环，不触真实网络）：
 *  - 非隔离档：/api/wechat-agent/* 不挂载（有登录态时是 404；只有助手令牌时不走助手鉴权通道）；
 *  - 隔离档：/me 需登录（未登录 401），登录后返回稳定令牌；助手令牌错误/缺失 401；
 *  - 助手令牌可 heartbeat / pending / result / inbound（token 支持 query / header / body），
 *    取件只看到本账号任务、带 traceId，回执 400/200，inbound 超 200 条 400、非数组宽容、
 *    正常消息归到本账号收件箱且其他账号不可见。
 *
 * 通过 process.env.LINKHUB_ACCOUNT_ISOLATION 控制 createApp 的挂载条件（只在建 app 前设置，
 * 与 isolatedAccounts.test.ts 相同做法）；状态文件用临时目录隔离。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../app';
import { config } from '../config';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { MessageService } from '../services/message';
import { UserStore } from '../services/users';
import { makeTempDir } from '../utils/tempDir';
import { resetAuthRateLimit, setUserStore } from './auth';
import {
  agentTokenFor, enqueueWechat, pendingCount, resetWechatAgentStateForTest,
} from '../services/wechatAgent';
import { WECHAT_AGENT_MAX_INBOUND } from './wechatAgent';

const originalIsolation = process.env.LINKHUB_ACCOUNT_ISOLATION;
const originalSqlitePath = config.sqlitePath;
let dir = '';

interface Ctx {
  base: string;
  svc: MessageService;
}

interface Res {
  status: number;
  json: any;
  headers: Headers;
}

/**
 * 启动一个真实 HTTP 服务（127.0.0.1 随机端口）。
 * isolation 在 createApp 之前写入环境变量（app 内按 accountIsolationEnabled() 动态判断挂载），
 * 结束时恢复，避免影响同进程后续用例。
 */
async function withApp(isolation: boolean, fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  if (isolation) process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  else delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  const svc = new MessageService(
    new InMemoryRepository(), connectors, new LlmService({ mode: 'mock' }), new OcrService(),
    new RateLimiter(0, 1), () => undefined,
  );
  const server = http.createServer(createApp(svc, { corsOrigins: null }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn({ base, svc });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalIsolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
    else process.env.LINKHUB_ACCOUNT_ISOLATION = originalIsolation;
  }
}

async function request(
  base: string,
  method: string,
  path: string,
  opts: { bearer?: string; body?: unknown } = {},
): Promise<Res> {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.bearer ? { authorization: 'Bearer ' + opts.bearer } : {}),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, headers: res.headers };
}

async function register(base: string, username: string): Promise<{ token: string; id: string }> {
  const res = await request(base, 'POST', '/api/auth/register', {
    body: { username, password: 'wechat-agent-test!123' },
  });
  assert.equal(res.status, 201, `注册 ${username} 应成功：${JSON.stringify(res.json)}`);
  return { token: res.json.data.token, id: res.json.data.user.id };
}

const agentQuery = (token: string) => `?token=${encodeURIComponent(token)}`;

beforeEach(() => {
  dir = makeTempDir('linkhub-wechat-agent-routes-');
  config.sqlitePath = join(dir, 'linkhub.db');
  resetWechatAgentStateForTest();
  setUserStore(new UserStore({ persist: false }));
  resetAuthRateLimit();
});

afterEach(() => {
  resetWechatAgentStateForTest();
  if (originalIsolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  else process.env.LINKHUB_ACCOUNT_ISOLATION = originalIsolation;
  config.sqlitePath = originalSqlitePath;
  setUserStore(new UserStore({ persist: false }));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('非隔离档不挂载 /api/wechat-agent/*：有登录态为 404，只有助手令牌不会被当作助手通道', async () => {
  // 直接造一个有效助手令牌：若路由被误挂载，用它请求 heartbeat 会得到 200 而不是 401/404
  const validAgentToken = agentTokenFor('legacy-owner');
  await withApp(false, async ({ base }) => {
    const user = await register(base, 'non-isolated-user');

    // 带登录态：路由不存在 → 统一 JSON 404（不是 200/401）
    const me = await request(base, 'GET', '/api/wechat-agent/me', { bearer: user.token });
    assert.equal(me.status, 404, '非隔离档 /me 不应挂载');
    assert.equal(me.json.ok, false);

    const heartbeat = await request(base, 'POST', '/api/wechat-agent/heartbeat', {
      bearer: user.token, body: { token: validAgentToken },
    });
    assert.equal(heartbeat.status, 404, '非隔离档 heartbeat 不应挂载');
    const pending = await request(base, 'GET', `/api/wechat-agent/pending${agentQuery(validAgentToken)}`, {
      bearer: user.token,
    });
    assert.equal(pending.status, 404, '非隔离档 pending 不应挂载');
    const inbound = await request(base, 'POST', '/api/wechat-agent/inbound', {
      bearer: user.token, body: { token: validAgentToken, messages: [] },
    });
    assert.equal(inbound.status, 404, '非隔离档 inbound 不应挂载');

    // 只有助手令牌（不带 Bearer）：由 apiAuth 先回 401，若助手路由被误挂载则会 200
    const agentOnly = await request(base, 'POST', '/api/wechat-agent/heartbeat', {
      body: { token: validAgentToken },
    });
    assert.equal(agentOnly.status, 401, '非隔离档不存在助手令牌鉴权通道');
    // 未带任何凭证的 /me 也是 401（先鉴权，不泄露路由是否存在）
    const anon = await request(base, 'GET', '/api/wechat-agent/me');
    assert.equal(anon.status, 401);
  });
});

test('隔离档：/me 需登录且令牌稳定；助手 token 鉴权与取件/回执/上报全流程', async () => {
  await withApp(true, async ({ base }) => {
    // 未登录 → 401（登录态接口）
    const anon = await request(base, 'GET', '/api/wechat-agent/me');
    assert.equal(anon.status, 401);
    assert.equal(anon.json.ok, false);

    const owner = await register(base, 'agent-owner');
    const other = await register(base, 'agent-other');

    // 登录后可读取本账号助手令牌，且反复读取稳定；两个账号令牌不同
    const me1 = await request(base, 'GET', '/api/wechat-agent/me', { bearer: owner.token });
    assert.equal(me1.status, 200);
    assert.equal(me1.json.ok, true);
    assert.equal(me1.headers.get('cache-control'), 'no-store');
    const agentToken = me1.json.data.token as string;
    assert.ok(agentToken.length >= 20);
    assert.equal(me1.json.data.online, false);
    assert.equal(me1.json.data.pending, 0);
    const me2 = await request(base, 'GET', '/api/wechat-agent/me', { bearer: owner.token });
    assert.equal(me2.json.data.token, agentToken, '/me 每次返回同一令牌');
    const otherMe = await request(base, 'GET', '/api/wechat-agent/me', { bearer: other.token });
    assert.notEqual(otherMe.json.data.token, agentToken);

    // 助手端点：缺少 / 错误令牌一律 401（4 个端点都覆盖）
    for (const [method, path, body] of [
      ['POST', '/api/wechat-agent/heartbeat', { token: 'not-the-token' }],
      ['GET', `/api/wechat-agent/pending${agentQuery('not-the-token')}`, undefined],
      ['POST', '/api/wechat-agent/result', { token: 'not-the-token', id: 'x', ok: true }],
      ['POST', '/api/wechat-agent/inbound', { token: 'not-the-token', messages: [] }],
    ] as Array<[string, string, unknown]>) {
      const bad = await request(base, method, path, body === undefined ? {} : { body });
      assert.equal(bad.status, 401, `${method} ${path} 错误令牌应 401`);
      assert.equal(bad.json.ok, false);
    }
    // 完全缺令牌：4 个端点同样 401
    for (const [method, path] of [
      ['POST', '/api/wechat-agent/heartbeat'],
      ['GET', '/api/wechat-agent/pending'],
      ['POST', '/api/wechat-agent/result'],
      ['POST', '/api/wechat-agent/inbound'],
    ] as Array<[string, string]>) {
      const missing = await request(base, method, path, method === 'POST' ? { body: {} } : {});
      assert.equal(missing.status, 401, `${method} ${path} 缺令牌应 401`);
    }

    // 心跳：token 放 body；随后 /me 显示在线
    const heartbeat = await request(base, 'POST', '/api/wechat-agent/heartbeat', { body: { token: agentToken } });
    assert.equal(heartbeat.status, 200);
    assert.equal(heartbeat.json.ok, true);
    const meOnline = await request(base, 'GET', '/api/wechat-agent/me', { bearer: owner.token });
    assert.equal(meOnline.json.data.online, true);

    // 入队：owner 的任务 + 其他账号的任务（直接调服务，模拟隔离档回复的 dispatch）
    const job = enqueueWechat(owner.id, '你好，这是回复', '张三', 'trace-reply-1');
    enqueueWechat(other.id, '别人的任务', '李四');
    const mePending = await request(base, 'GET', '/api/wechat-agent/me', { bearer: owner.token });
    assert.equal(mePending.json.data.pending, 1, '/me 的 pending 只统计本账号');

    // 取件：token 放 query；只拿到本账号任务，traceId 随任务下发
    const pending = await request(base, 'GET', `/api/wechat-agent/pending${agentQuery(agentToken)}`);
    assert.equal(pending.status, 200);
    assert.equal(pending.json.ok, true);
    assert.deepEqual(pending.json.data.jobs.map((j: any) => j.id), [job.id]);
    assert.equal(pending.json.data.jobs[0].text, '你好，这是回复');
    assert.equal(pending.json.data.jobs[0].target, '张三');
    assert.equal(pending.json.data.jobs[0].traceId, 'trace-reply-1');
    assert.equal(pending.json.data.jobs[0].status, 'claimed');
    assert.equal(typeof pending.json.data.jobs[0].claimedAt, 'number');
    // 已取走且在租约内：再次取件为空
    const pendingAgain = await request(base, 'GET', `/api/wechat-agent/pending${agentQuery(agentToken)}`);
    assert.deepEqual(pendingAgain.json.data.jobs, []);
    assert.equal(pendingCount(other.id), 1, '取 owner 的任务不影响其他账号队列');

    // 回执：缺 id → 400；成功回执 token 放 body → 200；其他账号任务不受影响
    const missingId = await request(base, 'POST', '/api/wechat-agent/result', { body: { token: agentToken } });
    assert.equal(missingId.status, 400);
    assert.equal(missingId.json.ok, false);
    const result = await request(base, 'POST', '/api/wechat-agent/result', {
      body: { token: agentToken, id: job.id, ok: true },
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(pendingCount(owner.id), 0);
    assert.equal(pendingCount(other.id), 1);

    // inbound：超过单次上限 → 400，且一条都不入库
    const tooMany = Array.from({ length: WECHAT_AGENT_MAX_INBOUND + 1 }, (_, i) => ({
      id: 'over-' + i, conversation: '超限群', sender: '张三', text: '超限消息-' + i,
    }));
    const over = await request(base, 'POST', '/api/wechat-agent/inbound', {
      body: { token: agentToken, messages: tooMany },
    });
    assert.equal(over.status, 400);
    assert.equal(over.json.ok, false);
    assert.match(over.json.error, new RegExp(String(WECHAT_AGENT_MAX_INBOUND)));
    const afterOver = await request(base, 'GET', '/api/messages', { bearer: owner.token });
    assert.equal(afterOver.status, 200);
    assert.doesNotMatch(JSON.stringify(afterOver.json), /超限消息-/, '超限请求不能部分入库');

    // 非数组 messages：宽容处理为 0 条，不报 400/500
    const notArray = await request(base, 'POST', '/api/wechat-agent/inbound', {
      body: { token: agentToken, messages: 'oops' },
    });
    assert.equal(notArray.status, 200);
    assert.equal(notArray.json.ok, true);
    assert.equal(notArray.json.data.ingested, 0);

    // 正常上报：token 放 header（query/body 已分别在其他端点覆盖）
    const inboundOkRes = await fetch(`${base}/api/wechat-agent/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-token': agentToken },
      body: JSON.stringify({
        messages: [{ id: 'wx-msg-1', conversation: '项目群', sender: '张三', text: '收到，谢谢', ts: Date.now() }],
      }),
    });
    assert.equal(inboundOkRes.status, 200);
    const inboundOk = (await inboundOkRes.json()) as any;
    assert.equal(inboundOk.ok, true);
    assert.equal(inboundOk.data.ingested, 1);

    // 消息归到 owner 账号的收件箱，其他账号看不到
    const ownerInbox = await request(base, 'GET', '/api/messages', { bearer: owner.token });
    assert.equal(ownerInbox.status, 200);
    assert.match(JSON.stringify(ownerInbox.json), /收到，谢谢/);
    const otherInbox = await request(base, 'GET', '/api/messages', { bearer: other.token });
    assert.equal(otherInbox.status, 200);
    assert.doesNotMatch(JSON.stringify(otherInbox.json), /收到，谢谢/);
  });
});
