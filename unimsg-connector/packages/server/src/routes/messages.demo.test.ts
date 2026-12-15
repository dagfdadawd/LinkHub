/**
 * `POST /api/messages/demo` 的 HTTP 契约测试（离线，只走 127.0.0.1 回环）：
 *  - 账号会话令牌（Bearer）注入的示例消息归属**发起请求的账号**：
 *    A 注入后 A 的 `GET /api/messages` 有 1 条，B 的列表看不到；
 *  - 成功返回 201 `{ ok:true, data:{ traceId, duplicate } }`；
 *  - 部署令牌只可在尚未建号时注入无归属的模拟示例，首个注册账号可接管；
 *  - 「本机已建账号」的真实部署里部署令牌通道关闭 → apiAuth 先回 401（用强制登录模式模拟）；
 *  - platform 非法 / 缺失 → 400 中文提示，且不会落任何消息。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { MessageService } from '../services/message';
import { UserStore } from '../services/users';
import { resetAuthRateLimit, setUserStore } from './auth';
import { resolveApiToken } from '../middlewares/auth';
import { config } from '../config';

const DEV_TOKEN = resolveApiToken(config.apiToken);

async function withApp(fn: (ctx: { base: string; svc: MessageService }) => Promise<void>): Promise<void> {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  const server = http.createServer(createApp(svc, { corsOrigins: null }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn({ base, svc });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function register(base: string, username: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'secret123' }),
  });
  assert.equal(res.status, 201, `注册 ${username} 应成功`);
  const body: any = await res.json();
  return body.data.token as string;
}

interface Res {
  status: number;
  contentType: string;
  json: any;
}

async function demo(base: string, platform: unknown, token?: string): Promise<Res> {
  const res = await fetch(`${base}/api/messages/demo`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? auth(token) : {}),
    },
    body: JSON.stringify(platform === undefined ? {} : { platform }),
  });
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    json: await res.json(),
  };
}

async function listMessages(base: string, token: string): Promise<any[]> {
  const res = await fetch(`${base}/api/messages`, { headers: auth(token) });
  assert.equal(res.status, 200);
  return (await res.json()).data as any[];
}

beforeEach(() => {
  setUserStore(new UserStore({ persist: false }));
  resetAuthRateLimit();
});

test('两平台协作演练按账号隔离，重复启动不重复入库，所有消息明确模拟', async () => {
  await withApp(async ({ base, svc }) => {
    const alice = await register(base, 'practice-a');
    const bob = await register(base, 'practice-b');
    const start = async (token: string) => {
      const r = await fetch(base + '/api/messages/practice', { method: 'POST', headers: auth(token) });
      assert.equal(r.status, 201);
      const data = (await r.json() as { data: { ids: string[]; traceId: string } }).data;
      assert.equal(data.ids.length, 2);
      assert.equal(data.traceId, data.ids[1]);
      return data.ids;
    };
    const a = await start(alice);
    assert.deepEqual(await start(alice), a);
    const b = await start(bob);
    assert.equal(new Set([...a, ...b]).size, 4);
    assert.deepEqual(a.map(id => svc.get(id)?.platform), ['dingtalk', 'feishu']);
    assert.ok(a.every(id => svc.get(id)?.receivedMode === 'mock'));
    assert.equal(svc.get(a[0])?.conversation?.type, 'group');
    assert.equal(svc.get(a[1])?.conversation?.type, 'p2p');
    async function custom(requestId: string, text: string) {
      return fetch(base + '/api/messages/practice', {
        method: 'POST', headers: { ...auth(alice), 'Content-Type':'application/json' },
        body: JSON.stringify({ requestId, text, platform: 'dingtalk' }),
      });
    }
    const reqId = 'test-change-001';
    assert.equal((await custom('short', '1')).status, 400);
    assert.equal((await custom(reqId, 'x'.repeat(501))).status, 400);
    const first = (await (await custom(reqId, '改到 B308')).json() as any).data;
    const twice = (await (await custom(reqId, '改到 B308')).json() as any).data;
    assert.equal(twice.duplicate, true);
    assert.equal(twice.traceId, first.traceId);
    assert.equal(svc.get(first.traceId)?.conversation?.id, svc.get(a[0])?.conversation?.id);
    assert.equal(svc.get(first.traceId)?.body, '改到 B308');
  });
});

test('A 注入示例（飞书/钉钉/微信）→ 201 且带 traceId/duplicate；消息归属 A，B 看不到', async () => {
  await withApp(async ({ base }) => {
    const tokenA = await register(base, 'demo-a');

    for (const platform of ['feishu', 'dingtalk', 'wechat']) {
      const res = await demo(base, platform, tokenA);
      assert.equal(res.status, 201, `注入 ${platform} 示例应成功`);
      assert.match(res.contentType, /application\/json/);
      assert.equal(res.json.ok, true);
      assert.equal(typeof res.json.data.traceId, 'string', '响应要给出 traceId（前端据此定位消息）');
      assert.ok(res.json.data.traceId.length > 0);
      assert.equal(typeof res.json.data.duplicate, 'boolean', 'duplicate 必须是布尔（是否幂等命中）');
    }

    const listA = await listMessages(base, tokenA);
    assert.equal(listA.length, 3, 'A 注入的 3 条示例都应出现在 A 的收件箱');
    assert.deepEqual(
      listA.map((m) => m.platform).sort(),
      ['dingtalk', 'feishu', 'wechat'],
      '三个平台的示例都按请求里的 platform 入库',
    );

    const tokenB = await register(base, 'demo-b');
    const listB = await listMessages(base, tokenB);
    assert.equal(listB.length, 0, 'B 看不到 A 注入的消息（归属请求者而不是机器主人）');
  });
});

test('本机未建号时可加载模拟示例，首个注册账号接管', async () => {
  await withApp(async ({ base }) => {
    const injected = await demo(base, 'feishu', DEV_TOKEN);
    assert.equal(injected.status, 201);
    const traceId = injected.json.data.traceId;
    const [anonymous] = await listMessages(base, DEV_TOKEN);
    assert.equal(anonymous.traceId, traceId);
    assert.equal(anonymous.receivedMode, 'mock');
    assert.equal(anonymous.ownerId, undefined);

    const owner = await register(base, 'demo-new-owner');
    const [claimed] = await listMessages(base, owner);
    assert.equal(claimed.traceId, traceId);
    const other = await register(base, 'demo-other');
    assert.equal((await listMessages(base, other)).length, 0);
  });
});

test('本机已有账号时部署令牌无权注入无归属示例', async () => {
  await withApp(async ({ base }) => {
    const tokenA = await register(base, 'demo-dev-token');
    // 单测用纯内存账号库（config.usersFile 为空），loginRequired() 为 false，
    // 所以部署令牌能通过 apiAuth、走到路由的「需要先登录」分支 → 400。
    const res = await demo(base, 'feishu', DEV_TOKEN);
    assert.equal(res.status, 400, '没有用户身份时不能把示例消息丢进收件箱');
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /需要先登录/, '要告诉用户先登录，而不是静默失败');
    assert.match(res.json.error, /收件箱/, '要说明登录后消息去了哪里');

    const listA = await listMessages(base, tokenA);
    assert.equal(listA.length, 0, '被拒绝的注入不能落库');
  });
});

test('本机已要求登录（真实部署场景）：部署令牌调 demo 被 apiAuth 拦成 401', async () => {
  const prevMode = config.authRequireLoginMode;
  // 等价于「部署机已经有账号库」：apiAuth 关闭部署令牌通道。
  config.authRequireLoginMode = 'on';
  try {
    await withApp(async ({ base }) => {
      await register(base, 'demo-login-required');
      const res = await demo(base, 'feishu', DEV_TOKEN);
      assert.equal(res.status, 401, '要求登录时部署令牌不再能调业务接口');
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error, 'unauthorized');
    });
  } finally {
    config.authRequireLoginMode = prevMode;
  }
});

test('platform 非法 / 缺失 → 400 中文提示，且不落消息', async () => {
  await withApp(async ({ base }) => {
    const token = await register(base, 'demo-invalid-platform');

    const bad = await demo(base, 'slack', token);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /平台/);
    assert.match(bad.json.error, /飞书|钉钉|微信/, '提示要列出可选平台');

    const missing = await demo(base, undefined, token);
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /平台/);

    const list = await listMessages(base, token);
    assert.equal(list.length, 0, '非法请求不能落任何消息');
  });
});

test('未带任何凭证调 demo → 401（apiAuth 兜底）', async () => {
  await withApp(async ({ base }) => {
    const res = await fetch(`${base}/api/messages/demo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'feishu' }),
    });
    assert.equal(res.status, 401);
    const body: any = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'unauthorized');
  });
});
